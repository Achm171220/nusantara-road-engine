// Smooth fixed-timestep Traffic Simulation Engine
// Features: IDM car-following, curve speed adaptation, safe lane changing,
// traffic light compliance, blinking turn signals, object pooling,
// and STRICT open-endpoint spawn/despawn rules.

import { VEHICLE_TYPES } from './constants.js';
import { sampleLUT, buildCurveLUT, cubicPoint, angleDiff, clamp, lerp, SpatialHashGrid, quadPoint, quadTangent, dist } from './geometry.js';
import { computeRoadGeometrySpec } from './roadGraph.js';
import { getLotAccessSpec } from './zoning.js';
import { sampleTerrainElevation } from './osm.js';

const MAX_VEHICLES_CAP = 180;

export class TrafficSimulation {
  constructor(roadGraph, laneGraph, zoneManager = null) {
    this.roadGraph = roadGraph;
    this.laneGraph = laneGraph;
    this.zoneManager = zoneManager;
    this.terrain = null;

    this.vehicles = [];
    this.pool = [];
    this.nextVehicleId = 1;
    this.spawnTimer = 0;
    this.time = 0;
    this.simSpeed = 1; // 0 = paused, 1, 2, 4
    this.trafficLevelPct = 100; // 25 | 50 | 75 | 100
    this.spatialGrid = new SpatialHashGrid(28);
    // Smooth vehicle entry/parking/exit tracking for residential, commercial & industrial buildings
    this._lotOccupancy = new Map(); // zoneId -> Map(slotIdx -> vehicleId)
    this._lotSpawnTimer = 0;

    // Fase C: Real OSM Railway Tracks, Periodic KRL Commuter Line Trains & Auto Level Crossings
    this.railTracks = []; // { id, name, lut, nextTrainTimer, nextDir }
    this.trains = []; // { id, trackIdx, s, dir, speed, carCount, carLen, carGap }
    this.railCrossings = []; // { id, segId, segT, x, y, roadAngle, railAngle, trackIdx, railS, roadHalfP, gateClosed, flashing }
    this._nextTrainId = 1;

    // Pre-allocated weighted list for natural Indonesian traffic mix
    this._weightedTypes = [];
    for (const v of Object.values(VEHICLE_TYPES)) {
      for (let i = 0; i < v.weight; i++) this._weightedTypes.push(v.id);
    }

    // Metrics
    this.stats = {
      count: 0,
      avgSpeedKmh: 0,
      congestionPct: 0,
      spbuRefuels: 0,
      spbuEarnedBuffer: 0,
    };
    this.spbuPopups = []; // Lightweight floating +Rp popups when vehicles exit SPBU
    this.congestionBySeg = new Map();
  }

  /**
   * Bind real OSM terrain railways to the simulation and build smooth KRL track LUTs.
   */
  setTerrain(terrain) {
    this.terrain = terrain || null;
    this.railTracks = [];
    this.trains = [];
    this.railCrossings = [];
    if (!terrain || !Array.isArray(terrain.railways) || terrain.railways.length === 0) return;

    for (let i = 0; i < terrain.railways.length; i++) {
      const rw = terrain.railways[i];
      if (!rw || !Array.isArray(rw.points) || rw.points.length < 2) continue;
      const lut = buildCurveLUT(rw.points);
      if (lut.length < 35) continue;
      this.railTracks.push({
        id: `rail_${i}`,
        name: rw.name || 'Rel KRL',
        lut,
        // Stagger initial train arrival (5s..12s) so players see periodic KRL trains naturally!
        nextTrainTimer: 5 + (i * 4) % 8,
        nextDir: i % 2 === 0 ? 1 : -1,
      });
    }
    this.rebuildRailCrossings();
  }

  /**
   * Automatically detect all Ground-Level (Elev 0) road-railway level crossings (Perlintasan Sebidang).
   * Flyovers (+1/+2) and Underpasses (-1/-2) are excluded -> zero barrier stops for grade-separated roads!
   */
  rebuildRailCrossings() {
    const prevState = new Map();
    for (const c of this.railCrossings) {
      prevState.set(`${c.segId}_${c.trackIdx}`, { gateClosed: c.gateClosed, flashing: c.flashing });
    }
    this.railCrossings = [];
    if (!this.roadGraph || this.railTracks.length === 0) return;

    const segIntersect = (ax, ay, bx, by, cx, cy, dx, dy) => {
      const rX = bx - ax, rY = by - ay;
      const sX = dx - cx, sY = dy - cy;
      const denom = rX * sY - rY * sX;
      if (Math.abs(denom) < 1e-6) return null;
      const qpX = cx - ax, qpY = cy - ay;
      const u = (qpX * sY - qpY * sX) / denom;
      const v = (qpX * rY - qpY * rX) / denom;
      if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
        return { x: ax + u * rX, y: ay + u * rY, u, v };
      }
      return null;
    };

    for (const seg of this.roadGraph.segments.values()) {
      if (seg.isSlipRoad || seg.isRoundabout) continue;
      const n0 = this.roadGraph.nodes.get(seg.n0);
      const n1 = this.roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      const steps = 16;
      const roadPts = [];
      for (let i = 0; i <= steps; i++) {
        roadPts.push(quadPoint(n0, seg.ctrl, n1, i / steps));
      }

      for (let tIdx = 0; tIdx < this.railTracks.length; tIdx++) {
        const track = this.railTracks[tIdx];
        const rPts = track.lut.points;
        const rCum = track.lut.cumLen;
        let foundOnTrack = false;

        for (let i = 0; i < steps && !foundOnTrack; i++) {
          const pA = roadPts[i];
          const pB = roadPts[i + 1];
          for (let j = 0; j < rPts.length - 1; j++) {
            const hit = segIntersect(pA.x, pA.y, pB.x, pB.y, rPts[j].x, rPts[j].y, rPts[j + 1].x, rPts[j + 1].y);
            if (!hit) continue;
            const segT = (i + hit.u) / steps;
            const elevAt = this.roadGraph.getSegmentElevationAt
              ? this.roadGraph.getSegmentElevationAt(seg, segT)
              : (seg.elevation || 0);
            // ONLY ground-level roads (Elev 0) create level crossings! Flyovers/Underpasses pass freely!
            if (Math.abs(elevAt) >= 0.45) continue;

            const rTan = quadTangent(n0, seg.ctrl, n1, segT);
            const railS = rCum[j] + (rCum[j + 1] - rCum[j]) * hit.v;
            const railPose = sampleLUT(track.lut, railS);
            const key = `${seg.id}_${tIdx}`;
            const prev = prevState.get(key);
            this.railCrossings.push({
              id: `rc_${key}`,
              segId: seg.id,
              segT,
              x: hit.x,
              y: hit.y,
              roadAngle: Math.atan2(rTan.y, rTan.x),
              railAngle: railPose.angle,
              trackIdx: tIdx,
              railS,
              roadHalfP: spec.pavedW * 0.5,
              gateClosed: prev ? prev.gateClosed : 0,
              flashing: prev ? prev.flashing : false,
            });
            foundOnTrack = true;
            break;
          }
        }
      }
    }
  }

  _updateTrainsAndCrossings(dt) {
    if (this.railTracks.length === 0) return;

    // 1. Periodic KRL Commuter Line spawning (every ~28..40s per track)
    for (let i = 0; i < this.railTracks.length; i++) {
      const tr = this.railTracks[i];
      const hasActive = this.trains.some((t) => t.trackIdx === i);
      if (!hasActive) {
        tr.nextTrainTimer -= dt;
        if (tr.nextTrainTimer <= 0) {
          const dir = tr.nextDir;
          tr.nextDir *= -1;
          tr.nextTrainTimer = 28 + Math.random() * 14;
          this.trains.push({
            id: this._nextTrainId++,
            trackIdx: i,
            s: dir === 1 ? -10 : tr.lut.length + 10,
            dir,
            speed: 19.5, // ~70 km/h KRL Commuter Line cruising speed
            carCount: 4,
            carLen: 15.0,
            carGap: 1.2,
          });
        }
      }
    }

    // 2. Advance active KRL trains along real OSM tracks
    const aliveTrains = [];
    for (let i = 0; i < this.trains.length; i++) {
      const t = this.trains[i];
      const tr = this.railTracks[t.trackIdx];
      if (!tr) continue;
      t.s += t.dir * t.speed * dt;
      const totalLen = t.carCount * (t.carLen + t.carGap);
      if (t.dir === 1 && t.s - totalLen > tr.lut.length + 18) continue;
      if (t.dir === -1 && t.s + totalLen < -18) continue;
      aliveTrains.push(t);
    }
    this.trains = aliveTrains;

    // 3. Automatic Crossing Barrier Control & Flashing Red Beacons
    for (let i = 0; i < this.railCrossings.length; i++) {
      const c = this.railCrossings[i];
      let trainNear = false;
      for (let j = 0; j < this.trains.length; j++) {
        const t = this.trains[j];
        if (t.trackIdx !== c.trackIdx) continue;
        const totalLen = t.carCount * (t.carLen + t.carGap);
        const headS = t.s;
        const tailS = t.s - t.dir * totalLen;
        const minS = Math.min(headS, tailS) - (t.dir === -1 ? 115 : 22);
        const maxS = Math.max(headS, tailS) + (t.dir === 1 ? 115 : 22);
        if (c.railS >= minS && c.railS <= maxS) {
          trainNear = true;
          break;
        }
      }
      c.flashing = trainNear;
      const targetGate = trainNear ? 1 : 0;
      c.gateClosed = clamp(c.gateClosed + (targetGate > c.gateClosed ? 1 : -1) * dt * 2.4, 0, 1);
    }
  }

  _acquireVehicle() {
    if (this.pool.length > 0) return this.pool.pop();
    return {
      id: 0,
      type: 'car',
      spec: VEHICLE_TYPES.car,
      color: '#f4f5f2',
      lane: null,
      nextConnector: null,
      s: 0,
      speed: 0,
      accel: 0,
      targetSpeed: 10,
      desiredCruiseFactor: 1,
      x: 0,
      y: 0,
      angle: 0,
      elevation: 0,
      braking: false,
      signal: 'none', // 'none' | 'left' | 'right'
      signalCooldown: 0,
      laneChangeBlend: 0,
      laneChangeFromOffset: 0,
      laneChangeProgress: 1,
      laneChangeDuration: 1.6,
      prevX: 0,
      prevY: 0,
      laneChangeCooldown: 0,
      waitTime: 0,
      dead: false,
      alpha: 1,
      lotState: null, // null | 'entering' | 'dwelling' | 'exiting'
      lotLut: null,
      lotS: 0,
      lotZoneId: null,
      lotSlotIdx: -1,
      lotDisappear: false,
      lotDwellTimer: 0,
      lotExitLaneId: null,
      lotExitS: 0,
      lotCooldown: 0,
    };
  }

  _releaseVehicle(v) {
    this._releaseLotSlot(v);
    v.lane = null;
    v.nextConnector = null;
    v.dead = false;
    v.alpha = 1;
    v.lotState = null;
    v.lotLut = null;
    v.lotS = 0;
    v.lotZoneId = null;
    v.lotSlotIdx = -1;
    v.lotDisappear = false;
    v.lotDwellTimer = 0;
    v.lotExitLaneId = null;
    v.lotExitS = 0;
    v.lotCooldown = 0;
    this.pool.push(v);
  }

  _releaseLotSlot(v) {
    if (!v || !v.lotZoneId) return;
    const occ = this._lotOccupancy.get(v.lotZoneId);
    if (occ && v.lotSlotIdx >= 0 && occ.get(v.lotSlotIdx) === v.id) {
      occ.delete(v.lotSlotIdx);
      if (occ.size === 0) this._lotOccupancy.delete(v.lotZoneId);
    }
    v.lotZoneId = null;
    v.lotSlotIdx = -1;
  }

  _findFreeLotSlot(zoneId, capacity) {
    const occ = this._lotOccupancy.get(zoneId);
    for (let i = 0; i < capacity; i++) {
      if (!occ || !occ.has(i)) return i;
    }
    return -1;
  }

  _occupyLotSlot(zoneId, slotIdx, vehicleId) {
    let occ = this._lotOccupancy.get(zoneId);
    if (!occ) {
      occ = new Map();
      this._lotOccupancy.set(zoneId, occ);
    }
    occ.set(slotIdx, vehicleId);
  }

  _buildBezierLUT(p0, p1, p2, p3, steps = 16) {
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      pts.push(cubicPoint(p0, p1, p2, p3, i / steps));
    }
    return buildCurveLUT(pts);
  }

  reset() {
    for (const v of this.vehicles) this._releaseVehicle(v);
    this.vehicles = [];
    this._lotOccupancy.clear();
    this._lotSpawnTimer = 0;
    this.spawnTimer = 0;
    this.congestionBySeg.clear();
    this.spatialGrid.clear();
    this.stats.count = 0;
    this.stats.avgSpeedKmh = 0;
    this.stats.congestionPct = 0;
  }

  syncWithLaneGraph() {
    // Keep only vehicles that are still on a valid lane or connector after a road edit
    const kept = [];
    for (const v of this.vehicles) {
      if (!v.lane) {
        this._releaseVehicle(v);
        continue;
      }
      const valid = v.lane.isConnector
        ? this.laneGraph.connectors.get(v.lane.id)
        : this.laneGraph.lanes.get(v.lane.id);
      if (!valid) {
        this._releaseVehicle(v);
        continue;
      }
      v.lane = valid;
      v.s = clamp(v.s, 0, valid.lut.length);
      if (v.nextConnector && !this.laneGraph.connectors.has(v.nextConnector.id)) {
        v.nextConnector = null;
      }
      kept.push(v);
    }
    this.vehicles = kept;
  }

  _assignODRoute(v, spawnLane) {
    v.routeSegs = null;
    v.routeIdx = 0;
    if (!this.laneGraph.findFastestRoute || this.laneGraph.despawnLanes.size < 2) return;
    const isHeavy = Boolean(v && v.spec && v.spec.heavy);
    // Collect candidate open destination lanes on different segments (heavy vehicles skip residential dirt/paving/plain_asphalt!)
    const candidates = [];
    for (const id of this.laneGraph.despawnLanes) {
      const dl = this.laneGraph.lanes.get(id);
      if (!dl || dl.segId === spawnLane.segId) continue;
      if (isHeavy && dl.noHeavyVehicles) continue;
      candidates.push(dl);
    }
    if (candidates.length === 0) return;
    const dest = candidates[Math.floor(Math.random() * candidates.length)];
    const route = this.laneGraph.findFastestRoute(spawnLane, dest, this.congestionBySeg, { isHeavy });
    if (route && route.length >= 2) {
      v.routeSegs = route;
      v.routeIdx = 0;
    }
  }

  _pickNextConnector(lane, minTriggerS = 0, v = null) {
    const conns = lane.outgoingConnectors;
    if (!conns || conns.length === 0) return null;
    const eligible = minTriggerS > 0
      ? conns.filter((c) => (c.fromTriggerS !== undefined ? c.fromTriggerS : lane.lut.length) >= minTriggerS)
      : conns;
    let pool = eligible.length > 0 ? eligible : conns;

    // Hard restriction: Buses & Trucks (heavy vehicles) NEVER enter residential dirt, paving, or plain_asphalt roads!
    if (v && v.spec && v.spec.heavy) {
      pool = pool.filter((c) => {
        const tl = this.laneGraph.lanes.get(c.toLaneId);
        return !tl || !tl.noHeavyVehicles;
      });
      if (pool.length === 0) return null;
    }

    // Phase 4: Dedicated Busway / TransJakarta Corridor Enforcement
    if (v && pool.length > 1) {
      if (v.type !== 'bus') {
        const nonBusway = pool.filter((c) => {
          const tl = this.laneGraph.lanes.get(c.toLaneId);
          return !tl || !tl.busway;
        });
        if (nonBusway.length > 0) pool = nonBusway;
      } else {
        const buswayOnly = pool.filter((c) => {
          const tl = this.laneGraph.lanes.get(c.toLaneId);
          return tl && tl.busway;
        });
        if (buswayOnly.length > 0 && Math.random() < 0.8) pool = buswayOnly;
      }
    }
    if (pool.length === 1) return pool[0];

    // Follow planned OD fastest-path route when available
    if (v && v.routeSegs && v.routeIdx < v.routeSegs.length - 1) {
      // Advance routeIdx if current lane matches a later planned segment
      if (v.routeSegs[v.routeIdx] !== lane.segId) {
        const foundIdx = v.routeSegs.indexOf(lane.segId, v.routeIdx);
        if (foundIdx >= 0) v.routeIdx = foundIdx;
      }
      const nextWantedSeg = v.routeSegs[v.routeIdx + 1];
      if (nextWantedSeg) {
        const matching = pool.filter((c) => c.outSegId === nextWantedSeg);
        if (matching.length > 0) {
          // If entering a roundabout, still distribute evenly across all roundabout lanes!
          return matching[Math.floor(Math.random() * matching.length)];
        }
      }
    }

    // Distribute evenly across all roundabout entry lanes or bottleneck expansion lanes!
    const allRbEntry = pool.every((c) => c.isRoundaboutEntry);
    const allBottleneckExpand = pool.length > 1 && pool.every((c) => c.isBottleneckExpand);
    if (allRbEntry || allBottleneckExpand) {
      if (allBottleneckExpand) {
        // Prefer the least-crowded target lane near the expansion mouth so all widened lanes fill evenly!
        let best = pool[0];
        let bestScore = Infinity;
        for (let i = 0; i < pool.length; i++) {
          const c = pool[i];
          let crowd = 0;
          for (let j = 0; j < this.vehicles.length; j++) {
            const o = this.vehicles[j];
            if (o.lane && (o.lane.id === c.toLaneId || o.lane.id === c.id) && o.s < 32) {
              crowd++;
            }
          }
          const score = crowd + Math.random() * 0.65;
          if (score < bestScore) {
            bestScore = score;
            best = c;
          }
        }
        return best;
      }
      return pool[Math.floor(Math.random() * pool.length)];
    }
    let totalW = 0;
    const weights = pool.map((c) => {
      const tl = this.laneGraph.lanes.get(c.toLaneId);
      const roadFactor = tl && tl.trafficWeight !== undefined ? tl.trafficWeight : 1.0;
      const w = (c.isRoundaboutLink ? 1.8 : c.turnSignal === 'none' ? 2.2 : 1.0) * roadFactor;
      totalW += w;
      return w;
    });
    let r = Math.random() * totalW;
    for (let i = 0; i < pool.length; i++) {
      r -= weights[i];
      if (r <= 0) return pool[i];
    }
    return pool[0];
  }

  _isSpawnClear(lane, minClearDist = 11) {
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (v.lane === lane && v.s < minClearDist) return false;
    }
    return true;
  }

  _trySpawn() {
    const spawns = this.laneGraph.spawnLanes;
    if (!spawns || spawns.length === 0) return false;

    let effectiveSpawns = 0;
    for (let i = 0; i < spawns.length; i++) {
      effectiveSpawns += spawns[i].trafficWeight ?? 1.0;
    }
    const levelFactor = clamp((this.trafficLevelPct || 100) / 100, 0.25, 1.0);
    const popBoost = this.zoneManager ? Math.min(48, Math.floor((this.zoneManager.stats.population || 0) * 0.14)) : 0;
    const baseMax = Math.min(MAX_VEHICLES_CAP, Math.max(8, Math.floor(effectiveSpawns * 10) + popBoost));
    const targetMax = Math.max(3, Math.round(baseMax * levelFactor));
    if (this.vehicles.length >= targetMax) return false;

    // Count currently active emergency vehicles so Ambulance & Damkar appear occasionally (max 3 active)
    let activeEmergencyCount = 0;
    for (let i = 0; i < this.vehicles.length; i++) {
      if (this.vehicles[i].spec && this.vehicles[i].spec.emergency) activeEmergencyCount++;
    }

    // Try a few random open dead-end lanes
    for (let attempt = 0; attempt < 5; attempt++) {
      const lane = spawns[Math.floor(Math.random() * spawns.length)];
      if (!lane || lane.lut.length < 10 || lane.isSlipRoad || lane.isRoundabout) continue;

      // Reduce traffic spawn intensity on residential dirt, paving & plain_asphalt roads
      const tw = lane.trafficWeight ?? 1.0;
      if (tw < 1.0 && Math.random() > tw) continue;

      let typeId = this._weightedTypes[Math.floor(Math.random() * this._weightedTypes.length)];
      if (VEHICLE_TYPES[typeId]?.emergency && activeEmergencyCount >= 3) {
        typeId = 'car';
      }
      // Zone-driven traffic mix: active Industrial zones generate extra logistics trucks (only on heavy-allowed roads!)
      if (!lane.noHeavyVehicles && !VEHICLE_TYPES[typeId]?.emergency && this.zoneManager && (this.zoneManager.stats.iCells || 0) >= 2 && Math.random() < 0.16) {
        typeId = 'truck';
      }
      // Block heavy vehicles (bus/truck) from spawning on residential dirt, paving & plain_asphalt roads
      if (lane.noHeavyVehicles && VEHICLE_TYPES[typeId]?.heavy) {
        const lightPool = ['motorcycle', 'motorcycle', 'ojol', 'car', 'car', 'angkot'];
        typeId = lightPool[Math.floor(Math.random() * lightPool.length)];
      }
      const spec = VEHICLE_TYPES[typeId];
      // Respect busway preference: buses dominate busway lanes (emergency vehicles may also use busway!)
      if (lane.busway && typeId !== 'bus' && !spec.emergency && Math.random() > 0.1) continue;

      if (!this._isSpawnClear(lane, spec.length + spec.minGap + 5)) continue;

      const v = this._acquireVehicle();
      v.id = this.nextVehicleId++;
      v.type = typeId;
      v.spec = spec;
      v.color = spec.colors[Math.floor(Math.random() * spec.colors.length)];
      v.lane = lane;
      this._assignODRoute(v, lane);
      v.nextConnector = this._pickNextConnector(lane, 0, v);
      v.s = 0.5;
      v.desiredCruiseFactor = spec.emergency ? 1.06 : 0.86 + Math.random() * 0.24;
      v.speed = Math.min(lane.speedLimitMS * (spec.emergency ? 1.25 : 1), spec.maxSpeed * v.desiredCruiseFactor) * 0.65;
      v.braking = false;
      v.signal = 'none';
      v.signalCooldown = 0;
      v.laneChangeBlend = 0;
      v.emergencyOffset = 0;
      v.yieldOffset = 0;
      v.inContraflow = false;
      v.laneChangeCooldown = 2 + Math.random() * 3;
      v.waitTime = 0;
      v.dead = false;
      v.busDwellTimer = 0;
      v.servedBusStopId = null;
      v.streetDwellTimer = 0;
      v.servedOjolId = null;
      v.servedTollId = null;
      v.angkotNgetemDone = null;

      const pose = sampleLUT(lane.lut, v.s);
      v.x = pose.x;
      v.y = pose.y;
      v.prevX = pose.x;
      v.prevY = pose.y;
      v.angle = pose.angle;
      v.elevation = lane.elevation || 0;

      this.vehicles.push(v);
      return true;
    }
    return false;
  }

  step(rawDt) {
    if (this.simSpeed <= 0) return;
    const dt = rawDt * this.simSpeed;
    this.time += dt;
    this._updateTrainsAndCrossings(dt);

    // Spawn vehicles strictly from open dead-end endpoints
    const spawns = this.laneGraph.spawnLanes;
    if (spawns.length > 0) {
      const interval = clamp(1.35 / Math.sqrt(Math.max(1, spawns.length)), 0.18, 0.9);
      this.spawnTimer += dt;
      let spawned = 0;
      while (this.spawnTimer >= interval && spawned < 3) {
        this.spawnTimer -= interval;
        if (!this._trySpawn()) break;
        spawned++;
      }
    }

    // Periodically spawn motorcycles/ojol/cars smoothly out of residential homes!
    if (this.zoneManager && this.zoneManager.zones && this.zoneManager.zones.size > 0) {
      this._lotSpawnTimer += dt;
      const homeInterval = 3.2 / clamp((this.trafficLevelPct || 100) / 100, 0.25, 1.0);
      if (this._lotSpawnTimer >= homeInterval) {
        this._lotSpawnTimer = 0;
        this._trySpawnFromHouse();
      }
    }

    // Build per-lane sorted occupancy list & live junction demand for smart traffic lights
    const laneMap = new Map();
    const demandByNode = new Map();
    this.spatialGrid.clear();
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (!v.lane) continue;
      // Vehicles inside lots (entering/dwelling/exiting) do NOT block road lanes behind them!
      if (v.lotState) continue;
      let arr = laneMap.get(v.lane.id);
      if (!arr) {
        arr = [];
        laneMap.set(v.lane.id, arr);
      }
      arr.push(v);
      this.spatialGrid.insert(v, v.x, v.y);

      if (v.lane.isConnector) {
        // Outer-left kerb-hugging turns (Belok Kiri / LTOR) do NOT cross the central yellow box
        // and must NEVER stall green-light arms or extend all-red clearance!
        if (v.lane.turnType !== 'left') {
          let d = demandByNode.get(v.lane.nodeId);
          if (!d) {
            d = { bySeg: new Map(), boxOccupied: false, boxInSegs: new Set() };
            demandByNode.set(v.lane.nodeId, d);
          }
          d.boxOccupied = true;
          if (v.lane.inSegId && v.s < v.lane.lut.length * 0.65) {
            d.boxInSegs.add(v.lane.inSegId);
          }
        }
      } else if (v.lane.lut.length - v.s < 46) {
        let d = demandByNode.get(v.lane.toNode);
        if (!d) {
          d = { bySeg: new Map(), boxOccupied: false, boxInSegs: new Set() };
          demandByNode.set(v.lane.toNode, d);
        }
        d.bySeg.set(v.lane.segId, (d.bySeg.get(v.lane.segId) || 0) + 1);
      }
    }
    for (const arr of laneMap.values()) {
      if (arr.length > 1) arr.sort((a, b) => a.s - b.s);
    }

    // Tick Gerbang Tol Otomatis (GTO), Smart Demand-Adaptive Pak Ogah & Polantas queue boost
    const pakOgahByNode = new Map();
    if (this.zoneManager && this.zoneManager.streetProps && this.zoneManager.streetProps.size > 0) {
      for (const sp of this.zoneManager.streetProps.values()) {
        if (sp.type === 'pakogah' && sp.nodeId) {
          pakOgahByNode.set(sp.nodeId, sp);
          const nd = this.roadGraph.nodes.get(sp.nodeId);
          if (nd) {
            const nodeSegs = this.roadGraph
              .getNodeSegments(nd.id)
              .filter((s) => !s.isSlipRoad && !s.isRoundabout && s.type !== 'pedestrian');
            if (nodeSegs.length >= 2) {
              const d = demandByNode.get(nd.id);
              const qMap = d ? d.bySeg : null;
              if (!sp.armWait) sp.armWait = {};
              if (typeof sp.phaseTimer !== 'number') sp.phaseTimer = 0;
              if (typeof sp.allClearTimer !== 'number') sp.allClearTimer = 0;
              if (typeof sp.posX !== 'number') {
                sp.posX = sp.x;
                sp.posY = sp.y;
                sp.walkPhase = 0;
                sp.facingAngle = sp.angle || 0;
              }

              // Count total approaching vehicles across all arms of this intersection
              let totalApproaching = 0;
              for (const s of nodeSegs) {
                totalApproaching += qMap ? (qMap.get(s.id) || 0) : 0;
              }
              const boxBusy = Boolean(d && d.boxOccupied);
              const hasTraffic = totalApproaching > 0 || boxBusy;
              sp.isActive = hasTraffic;

              // Track waiting time per queued arm so no road starves
              for (const s of nodeSegs) {
                const q = qMap ? (qMap.get(s.id) || 0) : 0;
                if (!hasTraffic || (s.id === sp.activeSegId && sp.allClearTimer <= 0)) {
                  sp.armWait[s.id] = 0;
                } else if (q > 0) {
                  sp.armWait[s.id] = Math.min(25, (sp.armWait[s.id] || 0) + dt);
                } else {
                  sp.armWait[s.id] = Math.max(0, (sp.armWait[s.id] || 0) - dt * 2.5);
                }
              }

              const curValid = nodeSegs.some((s) => s.id === sp.activeSegId);
              if (!curValid) {
                sp.activeSegId = nodeSegs[0].id;
                sp.phaseTimer = 0;
              }

              // Pick highest-priority arm based on queue length + wait fairness (effectively breaks jams)
              const pickBestArm = (excludeId = null) => {
                let bestSeg = nodeSegs[0];
                let bestScore = -1;
                for (const s of nodeSegs) {
                  if (excludeId && s.id === excludeId && nodeSegs.length > 1) continue;
                  const q = qMap ? (qMap.get(s.id) || 0) : 0;
                  const w = sp.armWait[s.id] || 0;
                  const score = q * 3.0 + w * 1.05 + (q > 0 ? 1.2 : 0);
                  if (score > bestScore) {
                    bestScore = score;
                    bestSeg = s;
                  }
                }
                return { seg: bestSeg, score: bestScore };
              };

              if (!hasTraffic) {
                // Calm idle state: stand still at exact intersection center until a vehicle approaches
                sp.allClearTimer = 0;
                sp.allClear = false;
                sp.boxHold = 0;
                sp.phaseTimer = 0;
                const dx = nd.x - sp.posX;
                const dy = nd.y - sp.posY;
                const dMove = Math.hypot(dx, dy);
                if (dMove > 0.08) {
                  const step = Math.min(dMove, 2.2 * dt);
                  sp.posX += (dx / dMove) * step;
                  sp.posY += (dy / dMove) * step;
                  sp.walkPhase = (sp.walkPhase || 0) + dt * 7.5;
                  sp.isMoving = true;
                } else {
                  sp.posX = nd.x;
                  sp.posY = nd.y;
                  sp.isMoving = false;
                }
              } else {
                if (sp.allClearTimer > 0) {
                  sp.allClearTimer = Math.max(0, sp.allClearTimer - dt);
                  if (sp.allClearTimer <= 0 && boxBusy && (sp.boxHold || 0) < 1.1) {
                    sp.boxHold = (sp.boxHold || 0) + dt;
                    sp.allClearTimer = 0.08;
                  } else if (sp.allClearTimer <= 0) {
                    sp.boxHold = 0;
                    if (sp.pendingSegId && nodeSegs.some((s) => s.id === sp.pendingSegId)) {
                      sp.activeSegId = sp.pendingSegId;
                    } else {
                      sp.activeSegId = pickBestArm().seg.id;
                    }
                    sp.pendingSegId = null;
                    sp.phaseTimer = 0;
                  }
                } else {
                  sp.phaseTimer += dt;
                  const curQ = qMap ? (qMap.get(sp.activeSegId) || 0) : 0;
                  const other = pickBestArm(sp.activeSegId);
                  const otherQ = qMap ? (qMap.get(other.seg.id) || 0) : 0;
                  // Immediately switch to an approaching arm if active arm is empty, or rotate fairly on congestion
                  const maxPhase = curQ >= 4 ? 6.2 : 4.6;
                  const shouldSwitch =
                    (curQ === 0 && otherQ > 0 && sp.phaseTimer >= 0.45) ||
                    (otherQ > 0 && sp.phaseTimer >= maxPhase) ||
                    (otherQ >= curQ + 3 && sp.phaseTimer >= 2.2);
                  if (shouldSwitch) {
                    sp.pendingSegId = other.seg.id;
                    sp.allClearTimer = curQ === 0 && !boxBusy ? 0.25 : 0.65;
                    sp.boxHold = 0;
                  }
                }

                sp.allClear = sp.allClearTimer > 0;

                // Subtle, realistic positioning near intersection center (never wanders far across the road)
                const activeSeg = nodeSegs.find((s) => s.id === sp.activeSegId) || nodeSegs[0];
                const otherNodeId = activeSeg.n0 === nd.id ? activeSeg.n1 : activeSeg.n0;
                const otherNd = this.roadGraph.nodes.get(otherNodeId);
                if (otherNd) {
                  const armAng = Math.atan2(otherNd.y - nd.y, otherNd.x - nd.x);
                  const sideAng = armAng - Math.PI * 0.5;
                  const distFromCenter = sp.allClear ? 0.3 : 1.75;
                  const sideOffset = sp.allClear ? 0 : 1.1;
                  const tx = nd.x + Math.cos(armAng) * distFromCenter + Math.cos(sideAng) * sideOffset;
                  const ty = nd.y + Math.sin(armAng) * distFromCenter + Math.sin(sideAng) * sideOffset;
                  const dx = tx - sp.posX;
                  const dy = ty - sp.posY;
                  const dMove = Math.hypot(dx, dy);
                  if (dMove > 0.1) {
                    const step = Math.min(dMove, 2.5 * dt);
                    sp.posX += (dx / dMove) * step;
                    sp.posY += (dy / dMove) * step;
                    sp.walkPhase = (sp.walkPhase || 0) + dt * 8.5;
                    sp.isMoving = true;
                  } else {
                    sp.isMoving = false;
                  }
                  const desiredFace = armAng;
                  let diff = desiredFace - (sp.facingAngle || 0);
                  while (diff > Math.PI) diff -= Math.PI * 2;
                  while (diff < -Math.PI) diff += Math.PI * 2;
                  sp.facingAngle = (sp.facingAngle || 0) + diff * Math.min(1, dt * 6.5);
                }
              }
            }
          }
        } else if (sp.type === 'tollgate' && sp.gateTimers) {
          for (const k of Object.keys(sp.gateTimers)) {
            sp.gateTimers[k] = Math.max(0, sp.gateTimers[k] - dt);
          }
        }
      }
      // Polantas adaptive boost: intersections inside a Pos Polisi radius react faster to queues
      for (const [nodeId, d] of demandByNode.entries()) {
        const nd = this.roadGraph.nodes.get(nodeId);
        if (nd && nd.signalMode !== 'priority' && !nd.roundaboutId && this.zoneManager.isCoveredByPolantas(nd.x, nd.y)) {
          for (const [sid, cnt] of d.bySeg.entries()) {
            d.bySeg.set(sid, Math.ceil(cnt * 1.45));
          }
        }
      }
    }

    // Update smart demand-adaptive traffic lights
    this.roadGraph.updateTrafficLights(dt, demandByNode);

    // Advance floating SPBU fuel purchase popups
    if (this.spbuPopups && this.spbuPopups.length > 0) {
      for (let i = this.spbuPopups.length - 1; i >= 0; i--) {
        const pop = this.spbuPopups[i];
        pop.age += dt;
        if (pop.age >= pop.duration) this.spbuPopups.splice(i, 1);
      }
    }

    let sumSpeed = 0;
    let congestedCount = 0;

    // Collect active emergency vehicles (Ambulance & Damkar) for O(1) yielding & contraflow checks
    const emergencyVehicles = [];
    for (let i = 0; i < this.vehicles.length; i++) {
      const ev = this.vehicles[i];
      if (ev.spec && ev.spec.emergency && ev.lane && !ev.lotState) emergencyVehicles.push(ev);
    }

    // Update each vehicle
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (v.lotState) {
        this._stepLotVehicle(v, dt, laneMap);
        continue;
      }
      const lane = v.lane;
      if (!lane) {
        v.dead = true;
        continue;
      }

      const spec = v.spec;
      const isEmergency = Boolean(spec.emergency);
      const pose = sampleLUT(lane.lut, v.s);

      if (v.lotCooldown > 0) v.lotCooldown -= dt;
      if (!isEmergency && v.lotCooldown <= 0 && this._tryEnterNearbyLot(v, lane, pose)) {
        continue;
      }

      // Lookahead curvature anticipation (real drivers ease speed BEFORE entering a curve or roundabout)
      const lookDist = Math.max(10, Math.min(22, v.speed * 1.15));
      let peakCurvature = pose.curvature;
      if (v.s + lookDist <= lane.lut.length) {
        const aheadPose = sampleLUT(lane.lut, v.s + lookDist);
        if (aheadPose.curvature > peakCurvature) peakCurvature = aheadPose.curvature;
      } else if (v.nextConnector) {
        const rem = Math.min(v.nextConnector.lut.length * 0.5, v.s + lookDist - lane.lut.length);
        const connPose = sampleLUT(v.nextConnector.lut, rem);
        if (connPose.curvature > peakCurvature) peakCurvature = connPose.curvature;
      }
      const curvLimit = peakCurvature > 0.01 ? Math.max(4.5, Math.sqrt(4.6 / peakCurvature)) : 99;
      let desiredSpeed = Math.min(
        lane.speedLimitMS * (isEmergency ? 1.25 : 1.0),
        spec.maxSpeed * v.desiredCruiseFactor,
        curvLimit
      );

      // O(1) Topographic Slope Physics: heavy vehicles & cars gently slow on uphill climbs (tanjakan)
      if (this.terrain && this.terrain.heightfield && (v.elevation || 0) === 0 && !isEmergency) {
        const tEl = sampleTerrainElevation(v.x, v.y, this.terrain);
        if (!tEl.isTunnelRidge && tEl.slope > 0.03) {
          const alongGrade = tEl.gx * Math.cos(v.angle) + tEl.gy * Math.sin(v.angle);
          if (alongGrade > 0.025) {
            const drag = spec.heavy ? Math.min(0.28, alongGrade * 2.1) : Math.min(0.14, alongGrade * 1.1);
            desiredSpeed *= (1 - drag);
          } else if (alongGrade < -0.06 && spec.heavy) {
            // Heavy trucks brake carefully on steep descents (turunan curam)
            desiredSpeed *= 0.90;
          }
        }
      }

      // Emergency Yielding: Regular vehicles smoothly pull over to the outer LEFT kerb & ease speed
      // whenever an Ambulance or Damkar approaches from behind (or passes in contraflow)!
      let targetYieldOffset = 0;
      if (!isEmergency && emergencyVehicles.length > 0 && !lane.isRoundabout) {
        for (let ei = 0; ei < emergencyVehicles.length; ei++) {
          const em = emergencyVehicles[ei];
          if (Math.abs((em.elevation || 0) - (v.elevation || 0)) > 0.6) continue;
          const dx = em.x - v.x;
          const dy = em.y - v.y;
          const dSq = dx * dx + dy * dy;
          if (dSq > 38 * 38) continue;
          const sameSeg = em.lane.segId === lane.segId;
          const headingDot = Math.cos(v.angle - em.angle);
          if (sameSeg && headingDot > 0.5 && em.s < v.s + 6 && v.s - em.s < 38) {
            // Emergency vehicle behind us on same road -> pull left toward kerb & slow gently
            targetYieldOffset = -0.82;
            desiredSpeed = Math.min(desiredSpeed, 4.2);
            break;
          } else if (sameSeg && headingDot < -0.5 && em.inContraflow && dSq < 34 * 34) {
            // Opposing emergency vehicle overtaking in contraflow -> pull left to give space!
            targetYieldOffset = -0.85;
            desiredSpeed = Math.min(desiredSpeed, 5.5);
            break;
          } else if (dSq < 22 * 22 && headingDot > 0.4) {
            targetYieldOffset = -0.72;
            desiredSpeed = Math.min(desiredSpeed, 4.8);
            break;
          }
        }
      }
      v.yieldOffset = lerp(v.yieldOffset || 0, targetYieldOffset, Math.min(1, dt * 5.2));
      if (Math.abs(v.yieldOffset) < 0.015 && targetYieldOffset === 0) v.yieldOffset = 0;

      // Find nearest leader in same lane (or ahead on the chosen next connector)
      const arr = laneMap.get(lane.id);
      const idx = arr ? arr.indexOf(v) : -1;
      let gap = Infinity;
      let leaderSpeed = desiredSpeed;
      let hardStop = false;
      let sameLaneLeader = null;

      if (idx >= 0 && idx < arr.length - 1) {
        const leader = arr[idx + 1];
        sameLaneLeader = leader;
        gap = (leader.s - v.s) - (leader.spec.length * 0.5 + spec.length * 0.5);
        leaderSpeed = leader.speed;
      } else if (v.nextConnector) {
        const triggerS =
          v.nextConnector.fromTriggerS !== undefined ? v.nextConnector.fromTriggerS : lane.lut.length;
        const distToEnd = triggerS - v.s;
        const cArr = laneMap.get(v.nextConnector.id);
        if (cArr && cArr.length > 0) {
          const leader = cArr[0];
          gap = distToEnd + leader.s - (leader.spec.length * 0.5 + spec.length * 0.5);
          leaderSpeed = leader.speed;
        }
      }

      // Emergency Contraflow Overtaking: When Ambulance or Damkar hits a traffic jam on a regular road,
      // smoothly cross the centerline (+3.2m right) into the opposing lane to bypass queued traffic!
      let targetContraOffset = 0;
      if (isEmergency) {
        const distToLaneEndNow = lane.lut.length - v.s;
        const segObj = !lane.isConnector ? this.roadGraph.segments.get(lane.segId) : null;
        const canContraflowRoad =
          segObj &&
          !lane.isConnector &&
          !lane.isRoundabout &&
          !lane.isSlipRoad &&
          (segObj.lanes || 2) >= 2 &&
          distToLaneEndNow > 10 &&
          v.s > 4;
        const jammedAhead =
          sameLaneLeader &&
          !sameLaneLeader.spec?.emergency &&
          gap < 15.5 &&
          (leaderSpeed < 4.5 || v.waitTime > 0.65);

        if (canContraflowRoad && (jammedAhead || (v.inContraflow && sameLaneLeader && gap < 20))) {
          v.inContraflow = true;
          targetContraOffset = 3.25;
        } else {
          v.inContraflow = false;
          targetContraOffset = 0;
        }
        v.emergencyOffset = lerp(v.emergencyOffset || 0, targetContraOffset, Math.min(1, dt * 4.8));
        if (Math.abs(v.emergencyOffset) < 0.02 && !v.inContraflow) v.emergencyOffset = 0;

        // While shifted into contraflow, glide past slow queued vehicles in the original lane!
        if (v.inContraflow && (v.emergencyOffset || 0) > 1.35 && sameLaneLeader && !sameLaneLeader.spec?.emergency) {
          gap = Infinity;
          leaderSpeed = desiredSpeed;
          desiredSpeed = Math.min(desiredSpeed, 14.5);
        }
      } else {
        v.inContraflow = false;
        v.emergencyOffset = 0;
      }

      // Check traffic light, Red Motorcycle Box (RHK), Anti-Yellow-Box-Stacking, Cross-Arm Conflict & Roundabout Yield
      let mustStopForSignal = false;
      if (!lane.isConnector && v.nextConnector && !v.nextConnector.isRoundaboutLink) {
        const triggerS =
          v.nextConnector.fromTriggerS !== undefined ? v.nextConnector.fromTriggerS : lane.lut.length;
        const isSlipConn = Boolean(v.nextConnector.isSlipMerge);
        const sigColor = isSlipConn ? 'green' : this.roadGraph.getApproachSignalColor(lane.toNode, lane.segId);
        const junctionNode = isSlipConn ? null : this.roadGraph.nodes.get(lane.toNode);
        const hasRhk =
          !isSlipConn &&
          !v.nextConnector.isRoundaboutMerge &&
          !v.nextConnector.isRoundaboutExit &&
          junctionNode &&
          junctionNode.signalMode !== 'priority' &&
          lane.lut.length > 14;
        // Motorcycles stop at the front white line inside the Red RHK Box;
        // Cars, angkots, buses, and trucks stop cleanly behind the rear white line of the Red RHK Box!
        const rhkStopBack = hasRhk && v.type !== 'motorcycle' ? 4.6 : 0.25;
        const distToStop = triggerS - rhkStopBack - v.s - spec.length * 0.5;
        // Belok Kiri Jalan Terus (Indonesia Left-Turn-On-Red):
        // ONLY vehicles positioned in the outermost LEFT lane (lanePos === 0) proceed smoothly on red!
        const canLeftTurnOnRed =
          sigColor === 'red' &&
          lane.lanePos === 0 &&
          v.nextConnector.turnType === 'left' &&
          !v.nextConnector.isRoundaboutMerge &&
          junctionNode &&
          junctionNode.leftTurnOnRed !== false;
        // Emergency vehicles (Ambulance & Damkar) may cautiously proceed through red lights
        const signalBlocks =
          !isEmergency &&
          !isSlipConn &&
          !v.nextConnector.isRoundaboutExit &&
          !canLeftTurnOnRed &&
          (sigColor === 'red' ||
            sigColor === 'allred' ||
            (sigColor === 'yellow' && distToStop > Math.max(3.2, v.speed * 0.8)));
        if (isEmergency && sigColor !== 'green' && distToStop >= -2 && distToStop < 18) {
          desiredSpeed = Math.min(desiredSpeed, 9.2);
        }

        let boxConflict = false;
        let exitBlocked = false;

        if (!signalBlocks && distToStop >= -0.8 && distToStop < 20) {
          const isBottleneckConn = Boolean(v.nextConnector.isBottleneckMerge || v.nextConnector.isBottleneckExpand);
          // 1. Intersection cross-arm clearance check: only yield to vehicles from NON-GREEN (cross-phase) arms
          // so opposing green arms (e.g. North & South in same phase) launch and flow simultaneously!
          if (!isSlipConn && !v.nextConnector.isRoundaboutMerge && !isBottleneckConn) {
            const nodeDemand = demandByNode.get(lane.toNode);
            if (nodeDemand && nodeDemand.boxInSegs.size > 0) {
              for (const activeSegId of nodeDemand.boxInSegs) {
                if (activeSegId !== lane.segId) {
                  const otherSig = this.roadGraph.getApproachSignalColor(lane.toNode, activeSegId);
                  if (otherSig !== 'green') {
                    boxConflict = true;
                    break;
                  }
                }
              }
            }
          }

          // 2. Roundabout ENTRY yield: lane-aware priority yield with natural Indonesian zipper-merge patience
          if (!boxConflict && v.nextConnector.isRoundaboutEntry) {
            const targetRbLane = this.laneGraph.lanes.get(v.nextConnector.toLaneId);
            const targetPos = targetRbLane ? targetRbLane.lanePos : 0;
            // Patience factor: after waiting >1.5s, drivers smoothly accept tighter gaps so queues never stall!
            const patience = clamp((v.waitTime - 1.2) / 2.5, 0, 1);
            const yieldDist = 12.0 - patience * 6.0; // 12m -> 6m
            const incomingAtNode = this.laneGraph.nodeIncoming.get(lane.toNode) || [];
            for (const incL of incomingAtNode) {
              if (!incL.isRoundabout) continue;
              // Only yield to circulating vehicles in the EXACT target lane (or adjacent if very close)
              const laneDiff = Math.abs((incL.lanePos || 0) - targetPos);
              if (laneDiff > 1) continue;
              const laneYieldDist = laneDiff === 0 ? yieldDist : yieldDist * 0.45;
              const incArr = laneMap.get(incL.id);
              if (incArr && incArr.length > 0) {
                const closestRbVeh = incArr[incArr.length - 1];
                if (incL.lut.length - closestRbVeh.s < laneYieldDist && closestRbVeh.speed > 0.6) {
                  boxConflict = true;
                  break;
                }
              }
            }
            // Also check vehicles already inside the exact same target entry connector at this node
            if (!boxConflict && patience < 0.85) {
              const nodeDemand = demandByNode.get(lane.toNode);
              if (nodeDemand && nodeDemand.boxOccupied) {
                const nearbyNode = this.spatialGrid.queryRadius(v.x, v.y, 12);
                for (let k = 0; k < nearbyNode.length; k++) {
                  const o = nearbyNode[k];
                  if (o === v || o.dead || !o.lane || !o.lane.isConnector) continue;
                  if (o.lane.nodeId === lane.toNode && o.lane.toLaneId === v.nextConnector.toLaneId && o.s < o.lane.lut.length * 0.55) {
                    boxConflict = true;
                    break;
                  }
                }
              }
            }
          }

          // 2b. Bottleneck Zipper-Merge Yield: dropping outer lane(s) yield smoothly to continuing inner lane(s)
          if (!boxConflict && v.nextConnector.isYieldingMerge) {
            const nearbyFunnel = this.spatialGrid.queryRadius(v.x, v.y, 20);
            for (let k = 0; k < nearbyFunnel.length; k++) {
              const o = nearbyFunnel[k];
              if (o === v || o.dead || !o.lane) continue;
              if (o.lane.isConnector && o.lane.nodeId === lane.toNode && o.lane.toLaneId === v.nextConnector.toLaneId) {
                if (o.s < o.lane.lut.length * 0.85) {
                  boxConflict = true;
                  break;
                }
              } else if (
                !o.lane.isConnector &&
                o.lane.segId === lane.segId &&
                o.lane.dir === lane.dir &&
                o.lane.lanePos > lane.lanePos &&
                o.nextConnector &&
                o.nextConnector.toLaneId === v.nextConnector.toLaneId
              ) {
                const oRem = o.lane.lut.length - o.s;
                if (oRem < 11.5 && oRem <= distToStop + 2.5) {
                  boxConflict = true;
                  break;
                }
              }
            }
          }

          // 3. Exact target merge-zone check around toStartS (prevents overlap on roundabout, slip & bottleneck merges!)
          if (!boxConflict) {
            const outLane = this.laneGraph.lanes.get(v.nextConnector.toLaneId);
            if (outLane) {
              const outArr = laneMap.get(outLane.id);
              const mergeS = v.nextConnector.toStartS || 0;
              if (outArr && outArr.length > 0) {
                const rbPatience = v.nextConnector.isRoundaboutMerge ? clamp((v.waitTime - 1.5) / 2.5, 0, 1) : 0;
                for (let k = 0; k < outArr.length; k++) {
                  const o = outArr[k];
                  const extraBack = v.nextConnector.isRoundaboutMerge ? (2.2 - rbPatience * 1.1) : 4.0;
                  const extraFwd = v.nextConnector.isRoundaboutMerge ? (2.8 - rbPatience * 1.2) : 5.5;
                  const clearBack = o.spec.length * 0.5 + spec.length * 0.5 + extraBack;
                  const clearFwd = o.spec.length * 0.5 + spec.length * 0.5 + extraFwd;
                  if (v.nextConnector.isRoundaboutMerge || (isSlipConn && !v.nextConnector.isSlipDiverge)) {
                    if (o.s >= mergeS - clearBack && o.s <= mergeS + clearFwd) {
                      exitBlocked = true;
                      break;
                    }
                  } else if (v.nextConnector.isYieldingMerge && o.s < spec.length + 7.0) {
                    exitBlocked = true;
                    break;
                  } else if (o.s < spec.length + 3.2 && o.speed < 0.75) {
                    exitBlocked = true;
                    break;
                  }
                }
              }
            }
          }
        }

        if (signalBlocks || boxConflict || exitBlocked) {
          if (distToStop >= -1.2 && distToStop < 45) {
            const stopGap = Math.max(0.05, distToStop - 0.35);
            if (stopGap < gap) {
              gap = stopGap;
              leaderSpeed = 0;
              mustStopForSignal = true;
              if (distToStop <= 0.25) hardStop = true;
            }
          }
        }
      }

      // Sudirman / TransJabodetabek Roadside Bus Stop Boarding Behavior:
      // 1. Project bs.bayCenter directly onto the (trimmed) lane LUT so stopS is sub-meter exact
      //    even on curved roads or segments trimmed by intersections.
      // 2. If the bus is on a multi-lane road in an inner lane, steer smoothly into the kerbside lane.
      // 3. Brake smoothly to a crisp stop dead-center over the red "BUS STOP" bay next to the shelter,
      //    dwell ~2.6s for passengers, then accelerate cleanly back into traffic!
      let busStopTargetNb = null;
      let busStopSideSignal = null;
      if (
        v.type === 'bus' &&
        !lane.isConnector &&
        this.zoneManager &&
        this.zoneManager.busStops &&
        this.zoneManager.busStops.size > 0
      ) {
        for (const bs of this.zoneManager.busStops.values()) {
          if (bs.segId !== lane.segId || bs.dir !== lane.dir) continue;
          if (v.servedBusStopId === bs.id) continue;

          const stopS = this._projectPointOntoLUT(lane.lut, bs.bayCenter.x, bs.bayCenter.y);
          const distToBay = stopS - v.s;
          if (distToBay < -2.2 || distToBay > 68) continue;

          // Multi-lane road: if not yet in the kerbside bay lane, smoothly pull over toward it
          const onBayLane = lane.laneCount <= 1 || lane.laneIndex === bs.laneIndex;
          if (!onBayLane) {
            if (distToBay > 6) {
              // Pick neighbor lane closer to bs.laneIndex
              const leftNb = lane.leftNeighbor;
              const rightNb = lane.rightNeighbor;
              const curDiff = Math.abs(lane.laneIndex - bs.laneIndex);
              if (leftNb && Math.abs(leftNb.laneIndex - bs.laneIndex) < curDiff) {
                busStopTargetNb = leftNb;
                busStopSideSignal = 'left';
                v.signal = 'left';
              } else if (rightNb && Math.abs(rightNb.laneIndex - bs.laneIndex) < curDiff) {
                busStopTargetNb = rightNb;
                busStopSideSignal = 'right';
                v.signal = 'right';
              }
              if (distToBay < 34) {
                desiredSpeed = Math.min(desiredSpeed, 5.5);
              }
            }
            break;
          }

          // On the kerbside BUS STOP lane: brake smoothly to stop dead-center over the red bay!
          if (distToBay < 46) {
            v.signal = bs.sideSign === (lane.dir === 1 ? -1 : 1) ? 'left' : 'right';
            if (distToBay >= -1.6 && distToBay <= 1.25 && v.speed < 0.95) {
              v.busDwellTimer = (v.busDwellTimer || 0) + dt;
              if (v.busDwellTimer >= 2.6) {
                v.servedBusStopId = bs.id;
                v.busDwellTimer = 0;
                bs.waitingCount = 2 + Math.floor(Math.random() * 4);
              } else {
                gap = 0;
                leaderSpeed = 0;
                hardStop = true;
                mustStopForSignal = true;
              }
            } else if (distToBay > -1.0) {
              // Compensate for IDM minGap so the bus naturally decelerates to rest right at distToBay ≈ 0
              const bayGap = Math.max(0.05, distToBay + spec.minGap * 0.96);
              if (bayGap < gap) {
                gap = bayGap;
                leaderSpeed = 0;
                mustStopForSignal = true;
                if (distToBay <= 0.35) hardStop = true;
              }
            }
            break;
          }
        }
      }

      // Indonesian Street Life Behaviors (Fase 1 & Fase 2):
      // 1. Smart Demand-Adaptive Pak Ogah: regulates unsignalized intersections dynamically!
      if (!lane.isConnector && v.nextConnector && !v.nextConnector.isSlipMerge && !v.nextConnector.isRoundaboutLink && pakOgahByNode.size > 0) {
        const toNodeObj = this.roadGraph.nodes.get(lane.toNode);
        const isUnsignalized =
          toNodeObj &&
          (toNodeObj.signalMode === 'priority' || this.roadGraph.isResidentialUnsignalizedNode(toNodeObj));
        const pakOgah = isUnsignalized ? pakOgahByNode.get(toNodeObj.id) : null;
        if (pakOgah && pakOgah.activeSegId) {
          const distToStop = lane.lut.length - v.s;
          const isLeftFree = v.nextConnector.turnType === 'left';
          if (!isLeftFree && distToStop >= -0.8 && distToStop < 36) {
            if (pakOgah.allClear || lane.segId !== pakOgah.activeSegId) {
              const poGap = Math.max(0.05, distToStop - 0.35);
              if (poGap < gap) {
                gap = poGap;
                leaderSpeed = 0;
                mustStopForSignal = true;
                if (distToStop <= 0.3) hardStop = true;
              }
            }
          }
        }
      }

      // 2. Pangkalan Ojol (Ojol pick-up dwell) & Gerbang Tol Otomatis (GTO e-Toll tap dwell)
      if (!lane.isConnector && this.zoneManager && this.zoneManager.streetProps && this.zoneManager.streetProps.size > 0) {
        for (const sp of this.zoneManager.streetProps.values()) {
          // 2a. Pangkalan Ojol: passing 'ojol' bikes pull into green OJOL bay for ~2.0s to pick up passengers/orders
          if (
            sp.type === 'ojol' &&
            v.type === 'ojol' &&
            sp.segId === lane.segId &&
            sp.dir === lane.dir &&
            v.servedOjolId !== sp.id
          ) {
            const onBayLane = lane.laneCount <= 1 || lane.laneIndex === sp.laneIndex;
            if (onBayLane) {
              const stopS = this._projectPointOntoLUT(lane.lut, sp.bayCenter.x, sp.bayCenter.y);
              const distToBay = stopS - v.s;
              if (distToBay >= -1.8 && distToBay < 34) {
                v.signal = 'left';
                if (distToBay >= -1.5 && distToBay <= 1.25 && v.speed < 0.95) {
                  v.streetDwellTimer = (v.streetDwellTimer || 0) + dt;
                  if (v.streetDwellTimer >= 2.0) {
                    v.servedOjolId = sp.id;
                    v.streetDwellTimer = 0;
                    sp.waitingCount = 2 + Math.floor(Math.random() * 3);
                  } else {
                    gap = 0;
                    leaderSpeed = 0;
                    hardStop = true;
                    mustStopForSignal = true;
                  }
                } else if (distToBay > -0.8) {
                  const bayGap = Math.max(0.05, distToBay + spec.minGap * 0.96);
                  if (bayGap < gap) {
                    gap = bayGap;
                    leaderSpeed = 0;
                    mustStopForSignal = true;
                    if (distToBay <= 0.35) hardStop = true;
                  }
                }
                break;
              }
            }
          }

          // 2b. Gerbang Tol Otomatis (GTO / e-Toll): all vehicles slow down, tap e-Toll (~1.25s), raise barrier & proceed!
          if (sp.type === 'tollgate' && sp.segId === lane.segId && v.servedTollId !== sp.id) {
            const gateS = Math.max(2, this._projectPointOntoLUT(lane.lut, sp.x, sp.y) - 2.2);
            const distToGate = gateS - v.s;
            if (distToGate >= -2.0 && distToGate < 42) {
              if (distToGate >= -1.8 && distToGate <= 1.35 && v.speed < 1.15) {
                v.streetDwellTimer = (v.streetDwellTimer || 0) + dt;
                if (v.streetDwellTimer >= 1.25) {
                  v.servedTollId = sp.id;
                  v.streetDwellTimer = 0;
                  if (!sp.gateTimers) sp.gateTimers = {};
                  sp.gateTimers[lane.laneIndex] = 1.8; // Raise animated barrier arm for this lane!
                } else {
                  gap = 0;
                  leaderSpeed = 0;
                  hardStop = true;
                  mustStopForSignal = true;
                }
              } else if (distToGate > -0.8) {
                const gGap = Math.max(0.05, distToGate + spec.minGap * 0.96);
                if (gGap < gap) {
                  gap = gGap;
                  leaderSpeed = 0;
                  mustStopForSignal = true;
                  if (distToGate <= 0.35) hardStop = true;
                }
              }
              break;
            }
          }
        }
      }

      // 3. Angkot Ngetem near Commercial zones (strictly prevented inside a Polantas Pos Polisi 75m patrol radius!)
      if (
        v.type === 'angkot' &&
        !lane.isConnector &&
        !lane.isRoundabout &&
        lane.lanePos === 0 &&
        v.angkotNgetemDone !== lane.segId &&
        this.zoneManager &&
        this.zoneManager.segActivity
      ) {
        const act = this.zoneManager.segActivity.get(lane.segId);
        if (act && act.C > 0 && lane.lut.length > 36) {
          const stopS = lane.lut.length * 0.56;
          const distToNgetem = stopS - v.s;
          if (distToNgetem >= -1.2 && distToNgetem < 24) {
            // If a Polantas Pos Polisi is guarding within 75m, Angkot stays disciplined and does NOT ngetem!
            if (this.zoneManager.isCoveredByPolantas(v.x, v.y)) {
              v.angkotNgetemDone = lane.segId;
            } else {
              v.signal = 'left';
              if (distToNgetem <= 1.4 && v.speed < 0.95) {
                v.streetDwellTimer = (v.streetDwellTimer || 0) + dt;
                if (v.streetDwellTimer >= 2.0) {
                  v.angkotNgetemDone = lane.segId;
                  v.streetDwellTimer = 0;
                } else {
                  gap = 0;
                  leaderSpeed = 0;
                  hardStop = true;
                  mustStopForSignal = true;
                }
              } else if (distToNgetem > 0) {
                const nGap = Math.max(0.05, distToNgetem + spec.minGap * 0.92);
                if (nGap < gap) {
                  gap = nGap;
                  leaderSpeed = 0;
                  mustStopForSignal = true;
                  if (distToNgetem <= 0.35) hardStop = true;
                }
              }
            }
          }
        }
      }

      // 4. Railway Level Crossing (Perlintasan Sebidang KRL) Automatic Barrier Compliance:
      // Ground vehicles brake smoothly before closed/flashing skewed railway barriers and resume once KRL clears!
      if (!lane.isConnector && this.railCrossings.length > 0 && Math.abs(v.elevation || 0) < 0.45) {
        for (let ci = 0; ci < this.railCrossings.length; ci++) {
          const rc = this.railCrossings[ci];
          if (rc.segId !== lane.segId) continue;
          if (!rc.flashing && rc.gateClosed < 0.25) continue;
          const relA = ((rc.railAngle || 0) - (rc.roadAngle || 0));
          const sinA = Math.max(0.28, Math.abs(Math.sin(relA)));
          const cotA = Math.abs(Math.cos(relA)) / sinA;
          const skewStopBack = 5.6 / sinA + (rc.roadHalfP || 6.5) * cotA * 0.55;
          const crossStopS = Math.max(1.5, this._projectPointOntoLUT(lane.lut, rc.x, rc.y) - skewStopBack);
          const distToBar = crossStopS - v.s;
          if (distToBar >= -0.8 && distToBar < 48) {
            const barGap = Math.max(0.05, distToBar - 0.25);
            if (barGap < gap) {
              gap = barGap;
              leaderSpeed = 0;
              mustStopForSignal = true;
              if (distToBar <= 0.35) hardStop = true;
            }
            break;
          }
        }
      }

      // Universal 2D Oriented-Bounding-Box Forward-Cone Collision Avoidance
      // Runs EVERYWHERE: straight lanes, curves, left/right turns, roundabout ring, entry & exit!
      const cosA = Math.cos(v.angle);
      const sinA = Math.sin(v.angle);
      const nearby = this.spatialGrid.queryRadius(v.x, v.y, 15.5);
      for (let k = 0; k < nearby.length; k++) {
        const o = nearby[k];
        if (o === v || o.dead || Math.abs(o.elevation - v.elevation) > 0.4) continue;
        const dx = o.x - v.x;
        const dy = o.y - v.y;
        const forwardDot = dx * cosA + dy * sinA;
        if (forwardDot <= 0.1 || forwardDot > 15.0) continue;

        const sideDot = Math.abs(-dx * sinA + dy * cosA);
        const relAng = o.angle - v.angle;
        const absCos = Math.abs(Math.cos(relAng));
        const absSin = Math.abs(Math.sin(relAng));
        // Ignore opposing-lane vehicles moving completely in the opposite direction unless directly intersecting
        const headingDot = Math.cos(relAng);
        if (headingDot < -0.78 && !lane.isConnector && !(o.lane && o.lane.isConnector)) continue;

        // 2-Lane Left-Turn Bus/Truck Fix:
        // A kerb-hugging left-turn connector (turnType === 'left') stays strictly on the outer-left curb
        // and NEVER crosses into opposing lanes of the entry or exit road!
        // Ignore vehicles on opposing non-connector lanes so long buses (9.5m) never phantom-brake on 2-lane turns!
        const myLeftTurnConn = lane.isConnector && lane.turnType === 'left';
        if (myLeftTurnConn && o.lane && !o.lane.isConnector) {
          const toLaneObj = this.laneGraph.lanes.get(lane.toLaneId);
          const fromLaneObj = this.laneGraph.lanes.get(lane.fromLaneId);
          const isOpposingOnExit = toLaneObj && o.lane.segId === lane.outSegId && o.lane.dir !== toLaneObj.dir;
          const isOpposingOnEntry = fromLaneObj && o.lane.segId === lane.inSegId && o.lane.dir !== fromLaneObj.dir;
          if (isOpposingOnExit || isOpposingOnEntry || headingDot < -0.25) {
            continue;
          }
        }

        // On skewed X-intersections, a stopped red-light car waiting behind its stop line on ANOTHER road arm
        // must NEVER freeze vehicles launching on GREEN!
        if (
          !mustStopForSignal &&
          o.speed < 0.5 &&
          o.lane &&
          !o.lane.isConnector &&
          o.lane.segId !== (lane.isConnector ? lane.inSegId : lane.segId) &&
          (!lane.isConnector || o.lane.segId !== lane.outSegId)
        ) {
          continue;
        }
        // Left-turn vehicles in leftmost lane (LTOR) glide smoothly past cars stopped on red in adjacent straight/right lanes
        const isMyLeftTurn =
          myLeftTurnConn ||
          (!lane.isConnector && lane.lanePos === 0 && v.nextConnector && v.nextConnector.turnType === 'left');
        if (
          isMyLeftTurn &&
          o.speed < 0.4 &&
          o.lane &&
          !o.lane.isConnector &&
          o.lane.segId === (lane.isConnector ? lane.inSegId : lane.segId) &&
          o.lane.lanePos > 0
        ) {
          continue;
        }

        const effOLong = o.spec.length * absCos + o.spec.width * absSin;
        const effOLat = o.spec.length * absSin + o.spec.width * absCos;
        // Tighter lateral envelope during curved connector turns so long buses glide cleanly on 2-lane roads
        const minLong = spec.length * 0.5 + effOLong * 0.5 + (myLeftTurnConn ? 0.9 : 1.3);
        const minLat = lane.isConnector
          ? spec.width * 0.45 + effOLat * 0.42 + 0.28
          : spec.width * 0.5 + effOLat * 0.5 + 0.42;

        if (sideDot < minLat) {
          // Deadlock-free tie-breaker ONLY if both vehicles are dead-stopped for >2.2s
          if (v.speed < 0.35 && o.speed < 0.35 && v.waitTime > 2.2 && o.waitTime > 2.2 && v.id > o.id) {
            continue;
          }
          const g = forwardDot - minLong;
          if (g < gap) {
            gap = g;
            leaderSpeed = Math.min(leaderSpeed, headingDot > 0 ? o.speed * headingDot * 0.85 : 0);
          }
          if (g <= 0.15) {
            hardStop = true;
          }
        }
      }

      // Proactive Early Turn Pre-Positioning + Safe Overtaking on Multi-Lane Roads
      v.laneChangeCooldown -= dt;
      let wantedTurn = null;
      if (!lane.isConnector && !lane.isRoundabout && lane.laneCount >= 2 && lane.segTurnMap && lane.segTurnMap.size > 0) {
        if (v.routeSegs && v.routeIdx < v.routeSegs.length - 1) {
          if (v.routeSegs[v.routeIdx] !== lane.segId) {
            const foundIdx = v.routeSegs.indexOf(lane.segId, v.routeIdx);
            if (foundIdx >= 0) v.routeIdx = foundIdx;
          }
          const nextWantedSeg = v.routeSegs[v.routeIdx + 1];
          if (nextWantedSeg) wantedTurn = lane.segTurnMap.get(nextWantedSeg) || null;
        }
      }

      const executeFluidLaneChange = (targetNb, sideSign, cooldownSec = 2.0) => {
        const oldPose = sampleLUT(lane.lut, v.s);
        const newPose = sampleLUT(targetNb.lut, v.s);
        v.laneChangeBlend = ((newPose.x - oldPose.x) * -newPose.ty + (newPose.y - oldPose.y) * newPose.tx) * -1;
        v.lane = targetNb;
        v.nextConnector = this._pickNextConnector(targetNb, v.s + 0.5, v);
        v.signal = sideSign;
        v.signalCooldown = 2.0;
        v.laneChangeCooldown = cooldownSec;
      };

      const distToLaneEnd = lane.lut.length - v.s;
      let didPrePosition = false;
      if (busStopTargetNb && v.laneChangeCooldown <= 0 && v.s > 2 && distToLaneEnd > 6) {
        if (this._isLaneSafeForMerge(busStopTargetNb, v.s, spec.length + 4.2, laneMap)) {
          executeFluidLaneChange(busStopTargetNb, busStopSideSignal || 'left', 1.25);
          didPrePosition = true;
        }
      }
      if (
        !didPrePosition &&
        !lane.isConnector &&
        !lane.isRoundabout &&
        lane.laneCount >= 2 &&
        wantedTurn &&
        v.s > 4 &&
        distToLaneEnd > 10 &&
        distToLaneEnd < 160
      ) {
        // 1. Turning LEFT -> move smoothly to outermost LEFT lane FAR before the intersection!
        if (wantedTurn === 'left' && lane.lanePos > 0 && lane.leftNeighbor) {
          const nb = lane.leftNeighbor;
          if (!nb.busway || v.type === 'bus') {
            v.signal = 'left';
            if (v.laneChangeCooldown <= 0 && this._isLaneSafeForMerge(nb, v.s, spec.length + 4.8, laneMap)) {
              executeFluidLaneChange(nb, 'left', 1.35);
              didPrePosition = true;
            } else if (distToLaneEnd < 44) {
              // Gently ease speed to find a clean gap before the intersection
              desiredSpeed = Math.min(desiredSpeed, 6.2);
            }
          }
        }
        // 2. Turning RIGHT -> move smoothly to innermost RIGHT lane well before the intersection!
        else if (wantedTurn === 'right' && lane.lanePos < lane.laneCount - 1 && lane.rightNeighbor) {
          const nb = lane.rightNeighbor;
          if (!nb.busway || v.type === 'bus') {
            v.signal = 'right';
            if (v.laneChangeCooldown <= 0 && this._isLaneSafeForMerge(nb, v.s, spec.length + 4.8, laneMap)) {
              executeFluidLaneChange(nb, 'right', 1.35);
              didPrePosition = true;
            } else if (distToLaneEnd < 44) {
              desiredSpeed = Math.min(desiredSpeed, 6.2);
            }
          }
        }
        // 3. Going STRAIGHT while in a dedicated Left-Turn lane -> shift smoothly RIGHT to keep LTOR flowing!
        else if (wantedTurn === 'straight' && lane.isDedicatedLeft && lane.rightNeighbor) {
          const nb = lane.rightNeighbor;
          if (!nb.busway || v.type === 'bus') {
            v.signal = 'right';
            if (v.laneChangeCooldown <= 0 && this._isLaneSafeForMerge(nb, v.s, spec.length + 4.8, laneMap)) {
              executeFluidLaneChange(nb, 'right', 1.5);
              didPrePosition = true;
            }
          }
        }
      }

      // Normal overtaking when slowed by a leader (respecting upcoming turn lane discipline!)
      const lockedInTurnLane =
        (wantedTurn === 'left' && lane.lanePos === 0 && distToLaneEnd < 140) ||
        (wantedTurn === 'right' && lane.lanePos === lane.laneCount - 1 && distToLaneEnd < 140);
      if (
        !didPrePosition &&
        !lockedInTurnLane &&
        !lane.isConnector &&
        !mustStopForSignal &&
        !hardStop &&
        lane.neighborLanes.length > 0 &&
        v.laneChangeCooldown <= 0 &&
        v.speed < desiredSpeed * 0.76 &&
        gap < 16 &&
        v.s > 8 &&
        v.s < lane.lut.length - 22
      ) {
        for (const nb of lane.neighborLanes) {
          if (nb.busway && v.type !== 'bus') continue;
          // Don't overtake into a dedicated left-turn lane if going straight/right!
          if (nb.isDedicatedLeft && wantedTurn !== 'left') continue;
          if (this._isLaneSafeForMerge(nb, v.s, spec.length + 6.5, laneMap)) {
            const sideSign = nb.lanePos < lane.lanePos ? 'left' : 'right';
            executeFluidLaneChange(nb, sideSign, 3.2 + Math.random() * 2.5);
            break;
          }
        }
      }

      // IDM-inspired acceleration & smooth braking with hard anti-overlap safety
      if (hardStop) {
        v.speed = Math.max(0, v.speed - spec.decel * 2.6 * dt);
        if (gap <= 0) v.speed = 0;
        v.braking = true;
      } else {
        const safeDist = spec.minGap + Math.max(0, v.speed * spec.headway + (v.speed * (v.speed - leaderSpeed)) / (2 * Math.sqrt(spec.accel * spec.decel)));
        const freeAccel = spec.accel * (1 - Math.pow(v.speed / Math.max(0.5, desiredSpeed), 4));
        const intAccel = gap < 60 ? -spec.accel * Math.pow(safeDist / Math.max(0.2, gap), 2) : 0;
        const accel = clamp(freeAccel + intAccel, -spec.decel * 1.65, spec.accel);

        v.speed = clamp(v.speed + accel * dt, 0, Math.max(desiredSpeed * 1.05, 0.1));
        v.braking = accel < -1.1 || v.speed < 0.4;
      }

      if (v.speed < 1.2) {
        v.waitTime += dt;
        congestedCount++;
      } else {
        v.waitTime = Math.max(0, v.waitTime - dt * 0.5);
      }

      // Turn signal management (auto blink before & during turn, then auto off)
      if (v.signalCooldown > 0) {
        v.signalCooldown -= dt;
        if (v.signalCooldown <= 0 && !lane.isConnector) v.signal = 'none';
      } else if (lane.isConnector) {
        v.signal = lane.turnSignal;
      } else if (v.nextConnector && v.nextConnector.turnSignal !== 'none' && lane.lut.length - v.s < 32) {
        v.signal = v.nextConnector.turnSignal;
      } else if (wantedTurn === 'left' && lane.lanePos > 0 && distToLaneEnd < 160) {
        v.signal = 'left';
      } else if (wantedTurn === 'right' && lane.lanePos < lane.laneCount - 1 && distToLaneEnd < 160) {
        v.signal = 'right';
      } else {
        v.signal = 'none';
      }

      // Smoothly decay visual lateral offset from lane change (fluid organic motion)
      if (Math.abs(v.laneChangeBlend) > 0.02) {
        v.laneChangeBlend *= Math.exp(-4.2 * dt);
      } else {
        v.laneChangeBlend = 0;
      }

      // Advance along current arc-length LUT with strict same-lane anti-penetration clamp
      let nextS = v.s + v.speed * dt;
      const bypassingInContraflow = isEmergency && v.inContraflow && (v.emergencyOffset || 0) > 1.35;
      if (idx >= 0 && idx < arr.length - 1 && v.lane === lane) {
        const leader = arr[idx + 1];
        if (!bypassingInContraflow || leader.spec?.emergency) {
          const maxAllowedS = leader.s - (leader.spec.length * 0.5 + spec.length * 0.5 + 0.65);
          if (nextS > maxAllowedS) {
            nextS = Math.max(v.s, maxAllowedS);
            v.speed = Math.min(v.speed, leader.speed);
          }
        }
      }
      v.s = nextS;
      const transitionS =
        !v.lane.isConnector && v.nextConnector && v.nextConnector.fromTriggerS !== undefined
          ? v.nextConnector.fromTriggerS
          : v.lane.lut.length;

      if (v.s >= transitionS) {
        const overflow = v.s - transitionS;
        if (v.lane.isConnector) {
          const outLane = this.laneGraph.lanes.get(v.lane.toLaneId);
          if (outLane) {
            const startOffset = v.lane.toStartS || 0;
            v.lane = outLane;
            v.s = Math.min(startOffset + overflow, Math.max(0.1, outLane.lut.length - 0.1));
            v.nextConnector = this._pickNextConnector(outLane, v.s + 0.5, v);
            v.signal = 'none';
          } else {
            v.dead = true;
            continue;
          }
        } else if (v.nextConnector) {
          v.lane = v.nextConnector;
          v.s = Math.min(overflow, v.nextConnector.lut.length * 0.5);
          v.nextConnector = null;
        } else {
          // Slip roads NEVER despawn: always follow their merge connector onto the target road!
          if (v.lane.isSlipRoad && v.lane.outgoingConnectors.length > 0) {
            const mrg = v.lane.outgoingConnectors[0];
            v.lane = mrg;
            v.s = Math.min(overflow, mrg.lut.length * 0.5);
            v.nextConnector = null;
          } else if (this.laneGraph.despawnLanes.has(v.lane.id) || v.lane.outgoingConnectors.length === 0) {
            // STRICT RULE: despawn ONLY at truly open dead-end endpoint
            v.dead = true;
            continue;
          } else {
            const conn = this._pickNextConnector(v.lane, 0, v);
            if (conn) {
              v.lane = conn;
              v.s = Math.min(overflow, conn.lut.length * 0.5);
            } else {
              v.dead = true;
              continue;
            }
          }
        }
      }

      // Compute exact world position & smooth orientation (with lane-change, yield & emergency contraflow offsets)
      const newPose = sampleLUT(v.lane.lut, v.s);
      const totalLat = (v.laneChangeBlend || 0) + (v.emergencyOffset || 0) + (v.yieldOffset || 0);
      v.prevX = v.x;
      v.prevY = v.y;
      v.x = newPose.x + newPose.nx * totalLat;
      v.y = newPose.y + newPose.ny * totalLat;

      // Smooth angular interpolation to avoid micro-snapping at connector seams
      const da = angleDiff(v.angle, newPose.angle);
      v.angle = v.angle + da * Math.min(1, dt * 16);
      const sFrac = v.lane.lut.length > 0.1 ? clamp(v.s / v.lane.lut.length, 0, 1) : 0;
      const eStart = v.lane.startElev ?? v.lane.elevation ?? 0;
      const eEnd = v.lane.endElev ?? v.lane.elevation ?? 0;
      const elevFrac = v.lane.isElevatedRamp ? sFrac * sFrac * (3 - 2 * sFrac) : sFrac;
      const targetElev = eStart + (eEnd - eStart) * elevFrac;
      v.elevation = lerp(v.elevation, targetElev, Math.min(1, dt * 14));

      sumSpeed += v.speed;
    }

    // Recycle dead vehicles back to object pool
    let write = 0;
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (v.dead) {
        this._releaseVehicle(v);
      } else {
        this.vehicles[write++] = v;
      }
    }
    this.vehicles.length = write;

    // Update live smoothed per-segment congestion [0..1] for Traffic Heatmap & OD routing
    const segStats = new Map();
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      const sid = v.lane && !v.lane.isConnector ? v.lane.segId : v.lane && v.lane.inSegId;
      if (!sid) continue;
      let st = segStats.get(sid);
      if (!st) {
        st = { count: 0, slow: 0 };
        segStats.set(sid, st);
      }
      st.count++;
      const limit = v.lane.speedLimitMS || 12;
      if (v.speed < limit * 0.45) st.slow++;
    }
    const alpha = Math.min(1, dt * 2.5);
    for (const seg of this.roadGraph.segments.values()) {
      const st = segStats.get(seg.id);
      const prev = this.congestionBySeg.get(seg.id) || 0;
      let target = 0;
      if (st && st.count > 0) {
        const density = Math.min(1, st.count / Math.max(3, seg.lanes * 3.5));
        const slowRatio = st.slow / st.count;
        target = Math.min(1, density * 0.55 + slowRatio * 0.65);
      }
      const next = prev + (target - prev) * alpha;
      if (next > 0.01) this.congestionBySeg.set(seg.id, next);
      else this.congestionBySeg.delete(seg.id);
    }

    const count = this.vehicles.length;
    this.stats.count = count;
    this.stats.avgSpeedKmh = count > 0 ? Math.round((sumSpeed / count) * 3.6) : 0;
    this.stats.congestionPct = count > 0 ? Math.round((congestedCount / count) * 100) : 0;
  }

  _trySpawnFromHouse() {
    if (!this.zoneManager || !this.zoneManager.zones || this.vehicles.length >= MAX_VEHICLES_CAP) return false;
    const homes = [];
    for (const z of this.zoneManager.zones.values()) {
      if (z.kind === 'building' && z.type === 'residential' && z.hasRoadAccess && z.roadSegId) {
        homes.push(z);
      }
    }
    if (homes.length === 0) return false;

    const home = homes[Math.floor(Math.random() * homes.length)];
    const access = getLotAccessSpec(home);
    if (!access || access.parkSlots.length === 0) return false;

    const group = this.laneGraph.segmentLanes.get(home.roadSegId);
    if (!group) return false;
    const candidateLanes = [...(group.fwd || []), ...(group.rev || [])].filter(
      (l) => l && !l.isConnector && !l.isSlipRoad && !l.isRoundabout && Math.abs(l.elevation || 0) < 0.3 && l.lut.length >= 16
    );
    if (candidateLanes.length === 0) return false;

    // Pick the outermost lane on the same side as the house so the vehicle exits cleanly on the left kerb
    let bestLane = null;
    let bestScore = Infinity;
    for (const l of candidateLanes) {
      const s0 = this._projectPointOntoLUT(l.lut, access.exitPt.x, access.exitPt.y);
      const p = sampleLUT(l.lut, s0);
      const d = dist(p.x, p.y, access.exitPt.x, access.exitPt.y);
      if (d < bestScore) {
        bestScore = d;
        bestLane = l;
      }
    }
    if (!bestLane || bestScore > 26) return false;

    const exitRoadS = this._projectPointOntoLUT(bestLane.lut, access.exitPt.x, access.exitPt.y);
    const mergeS = Math.min(bestLane.lut.length - 3, exitRoadS + 10);
    if (mergeS <= 2) return false;

    // Safe gap check on target lane before emerging from house
    for (let i = 0; i < this.vehicles.length; i++) {
      const o = this.vehicles[i];
      if (!o.lotState && o.lane === bestLane && Math.abs(o.s - exitRoadS) < 12) return false;
    }

    const lightPool = ['motorcycle', 'motorcycle', 'ojol', 'car', 'car'];
    const typeId = lightPool[Math.floor(Math.random() * lightPool.length)];
    const spec = VEHICLE_TYPES[typeId];
    const startPt = access.parkSlots[Math.floor(Math.random() * access.parkSlots.length)];
    const endPose = sampleLUT(bestLane.lut, mergeS);
    const outAng = Math.atan2(access.exitPt.y - startPt.y, access.exitPt.x - startPt.x);
    const chord = dist(startPt.x, startPt.y, endPose.x, endPose.y);
    const h = Math.max(2.5, Math.min(7.5, chord * 0.42));

    const lut = this._buildBezierLUT(
      startPt,
      { x: startPt.x + Math.cos(outAng) * h, y: startPt.y + Math.sin(outAng) * h },
      { x: endPose.x - Math.cos(endPose.angle) * h, y: endPose.y - Math.sin(endPose.angle) * h },
      { x: endPose.x, y: endPose.y },
      16
    );
    if (lut.length < 1.5) return false;

    const v = this._acquireVehicle();
    v.id = this.nextVehicleId++;
    v.type = typeId;
    v.spec = spec;
    v.color = spec.colors[Math.floor(Math.random() * spec.colors.length)];
    v.lane = bestLane;
    v.s = mergeS;
    this._assignODRoute(v, bestLane);
    v.nextConnector = this._pickNextConnector(bestLane, 0, v);
    v.desiredCruiseFactor = 0.88 + Math.random() * 0.2;
    v.speed = 3.2;
    v.x = startPt.x;
    v.y = startPt.y;
    v.prevX = startPt.x;
    v.prevY = startPt.y;
    v.angle = outAng;
    v.elevation = 0;
    v.alpha = 0; // fade-in smoothly as vehicle emerges from home!
    v.lotState = 'exiting';
    v.lotLut = lut;
    v.lotS = 0;
    v.lotDisappear = true; // flag for fade-in curve
    v.lotExitLaneId = bestLane.id;
    v.lotExitS = mergeS;
    v.lotCooldown = 9;
    this.vehicles.push(v);
    return true;
  }

  _tryEnterNearbyLot(v, lane, pose) {
    if (!this.zoneManager || !this.zoneManager.zones || this.zoneManager.zones.size === 0) return false;
    if (!lane || lane.isConnector || lane.isSlipRoad || lane.isRoundabout) return false;
    if (Math.abs(lane.elevation || 0) >= 0.3) return false;
    if (v.laneChangeProgress < 0.99 || v.inContraflow) return false;
    if (lane.lut.length - v.s < 8) return false;
    // Only check from outermost kerbside lane (lanePos === 0 on left-hand drive) so turning never crosses other lanes
    if (lane.lanePos !== undefined && lane.lanePos !== 0) return false;

    const fx = Math.cos(pose.angle);
    const fy = Math.sin(pose.angle);
    // Left-hand side normal in screen coords (Y down): left = (fy, -fx)
    const lx = fy;
    const ly = -fx;

    for (const z of this.zoneManager.zones.values()) {
      if (z.kind !== 'building' || z.roadSegId !== lane.segId || !z.hasRoadAccess) continue;
      const access = getLotAccessSpec(z);
      if (!access) continue;
      if (v.spec.heavy && !access.allowHeavy) continue;
      if (access.type === 'residential' && v.type !== 'motorcycle' && v.type !== 'ojol' && v.type !== 'car') continue;

      const dx = access.entryPt.x - pose.x;
      const dy = access.entryPt.y - pose.y;
      const forward = dx * fx + dy * fy;
      if (forward < 3.5 || forward > 17.5) continue;
      const leftDist = dx * lx + dy * ly;
      if (leftDist < 1.0 || leftDist > 22) continue;

      // Natural entry probability per building type
      const chance =
        access.type === 'spbu'
          ? 0.46
          : access.type === 'residential'
            ? 0.28
            : access.type === 'commercial'
              ? 0.36
              : 0.42;
      if (Math.random() > chance) {
        v.lotCooldown = 3.5;
        return false;
      }

      const slotIdx = this._findFreeLotSlot(z.id, access.capacity);
      if (slotIdx < 0) continue;

      const parkPt = access.parkSlots[slotIdx];
      // Entry tangent: for 1-way SPBU drive-through, glide smoothly parallel to road; for parking bays, perpendicular!
      const inAng = access.parkAngleIn;
      const inDx = Math.cos(inAng);
      const inDy = Math.sin(inAng);
      const chord = dist(pose.x, pose.y, parkPt.x, parkPt.y);
      const hIn = access.oneWayDriveThrough
        ? Math.max(4.0, Math.min(9.5, chord * 0.46))
        : Math.max(2.6, Math.min(7.2, chord * 0.48));
      const hOut = access.oneWayDriveThrough
        ? Math.max(4.2, Math.min(9.5, chord * 0.46))
        : Math.max(2.8, Math.min(7.8, chord * 0.46));

      const lut = this._buildBezierLUT(
        { x: pose.x, y: pose.y },
        { x: pose.x + fx * hOut, y: pose.y + fy * hOut },
        { x: parkPt.x - inDx * hIn, y: parkPt.y - inDy * hIn },
        parkPt,
        access.oneWayDriveThrough ? 22 : 18
      );
      if (lut.length < 1.5) continue;

      this._occupyLotSlot(z.id, slotIdx, v.id);
      v.lotState = 'entering';
      v.lotLut = lut;
      v.lotS = 0;
      v.lotZoneId = z.id;
      v.lotSlotIdx = slotIdx;
      v.lotParkAngle = access.parkAngleIn;
      v.lotDisappear = access.disappearOnEnter;
      v.lotDwellTimer =
        access.type === 'spbu'
          ? 2.8 + Math.random() * 2.6
          : access.type === 'commercial'
            ? 3.5 + Math.random() * 5.0
            : 5.0 + Math.random() * 7.0;
      v.lotExitLaneId = lane.id;
      v.lotExitS = this._projectPointOntoLUT(
        lane.lut,
        access.oneWayDriveThrough ? access.exitPt.x : parkPt.x,
        access.oneWayDriveThrough ? access.exitPt.y : parkPt.y
      );
      v.signal = 'left';
      v.braking = true;
      v.alpha = 1;
      return true;
    }
    return false;
  }

  _stepLotVehicle(v, dt, laneMap) {
    v.prevX = v.x;
    v.prevY = v.y;

    if (v.lotState === 'entering') {
      const lut = v.lotLut;
      if (!lut || lut.length < 0.5) {
        v.dead = true;
        return;
      }
      const frac = clamp(v.lotS / lut.length, 0, 1);
      const spd = lerp(Math.max(3.6, v.speed * 0.82), 2.2, frac);
      v.speed = clamp(spd, 1.9, 6.0);
      v.lotS = Math.min(lut.length, v.lotS + v.speed * dt);
      const p = sampleLUT(lut, v.lotS);
      v.x = p.x;
      v.y = p.y;
      v.angle = p.angle;
      v.elevation = 0;
      v.braking = frac > 0.55;
      if (v.lotDisappear) {
        // Residential: fade smoothly into garage/carport then disappear!
        v.alpha = frac > 0.55 ? clamp(1 - (frac - 0.55) / 0.45, 0, 1) : 1;
      }
      if (v.lotS >= lut.length - 0.05) {
        if (v.lotDisappear) {
          v.dead = true;
          this._releaseLotSlot(v);
        } else {
          // Commercial / Industrial / City Hall / SPBU: dwell smoothly at bay or dispenser
          v.lotState = 'dwelling';
          if (v.lotParkAngle !== undefined) v.angle = v.lotParkAngle;
          v.speed = 0;
          v.braking = false;
          v.signal = 'none';
          v.alpha = 1;
        }
      }
      return;
    }

    if (v.lotState === 'dwelling') {
      v.speed = 0;
      v.lotDwellTimer -= dt;
      if (v.lotDwellTimer > 0) return;

      let lane = this.laneGraph.lanes.get(v.lotExitLaneId);
      const zone = this.zoneManager && v.lotZoneId ? this.zoneManager.zones.get(v.lotZoneId) : null;
      if (!zone) {
        v.dead = true;
        this._releaseLotSlot(v);
        return;
      }
      const access = getLotAccessSpec(zone);
      if (!access) {
        v.dead = true;
        this._releaseLotSlot(v);
        return;
      }

      let isCarefulUturn = false;
      let crossCheckLane = null;
      let crossCheckS = 0;

      if (access.oneWayDriveThrough && zone.roadSegId) {
        // SPBU 1-way exit: find BOTH same-direction kerbside lane AND opposite-direction lane (for careful U-turn!)
        const outDx = Math.cos(access.parkAngleOut);
        const outDy = Math.sin(access.parkAngleOut);
        const seg = this.roadGraph && this.roadGraph.segments ? this.roadGraph.segments.get(zone.roadSegId) : null;
        const hasMedianBarrier = Boolean(seg && (seg.median || seg.type === 'toll'));
        let sameDirLane = null;
        let oppDirLane = null;

        for (const cand of this.laneGraph.lanes.values()) {
          if (cand.isConnector || cand.segId !== zone.roadSegId || !cand.lut || cand.lut.length < 3) continue;
          if (v.spec.heavy && cand.noHeavyVehicles) continue;
          const projS = this._projectPointOntoLUT(cand.lut, access.exitPt.x, access.exitPt.y);
          const cp = sampleLUT(cand.lut, projS);
          const dot = Math.cos(cp.angle) * outDx + Math.sin(cp.angle) * outDy;
          if (dot > 0.35) {
            // Prefer kerbside lane (lanePos === 0) matching the SPBU side
            if (!sameDirLane || (cand.lanePos === 0 && sameDirLane.lanePos !== 0) || cand.id === v.lotExitLaneId) {
              sameDirLane = cand;
            }
          } else if (dot < -0.35 && !hasMedianBarrier) {
            if (!oppDirLane || (cand.lanePos === 0 && oppDirLane.lanePos !== 0)) {
              oppDirLane = cand;
            }
          }
        }

        // Decide once per SPBU visit: ~72% continue straight in same direction, ~28% careful U-turn to opposite lane!
        if (v.lotWantsUturn === undefined) {
          v.lotWantsUturn = Boolean(oppDirLane) && Math.random() < 0.28;
        }
        if (v.lotWantsUturn && oppDirLane) {
          lane = oppDirLane;
          isCarefulUturn = true;
          crossCheckLane = sameDirLane;
          if (sameDirLane) {
            crossCheckS = this._projectPointOntoLUT(sameDirLane.lut, access.exitPt.x, access.exitPt.y);
          }
        } else if (sameDirLane) {
          lane = sameDirLane;
        }
        if (lane) v.lotExitLaneId = lane.id;
      } else {
        // Non-SPBU lots: if saved exit lane was rebuilt/missing or is a dead-end, pick a live lane on the same segment
        const isBadExitLane = (l) =>
          !l || !l.lut || l.lut.length < 3 ||
          (l.outgoingConnectors && l.outgoingConnectors.length === 0) ||
          (this.laneGraph.despawnLanes && this.laneGraph.despawnLanes.has(l.id));
        if (isBadExitLane(lane) && zone.roadSegId) {
          let bestAlt = null;
          for (const cand of this.laneGraph.lanes.values()) {
            if (cand.isConnector || cand.segId !== zone.roadSegId) continue;
            if (v.spec.heavy && cand.noHeavyVehicles) continue;
            if (!isBadExitLane(cand)) {
              bestAlt = cand;
              break;
            }
            if (!bestAlt && cand.lut && cand.lut.length >= 3) bestAlt = cand;
          }
          if (bestAlt) {
            lane = bestAlt;
            v.lotExitLaneId = lane.id;
            v.lotExitS = this._projectPointOntoLUT(lane.lut, v.x, v.y);
          }
        }
      }

      if (!lane || !lane.lut || lane.lut.length < 2) {
        v.dead = true;
        this._releaseLotSlot(v);
        return;
      }

      // Clamp mergeS safely ahead of the bay/exit gate but BEFORE any lane connector trigger so the vehicle continues smoothly on the road
      const laneLen = lane.lut.length;
      let maxMergeS = Math.max(1.5, laneLen - 3.5);
      if (lane.outgoingConnectors && lane.outgoingConnectors.length > 0) {
        for (let ci = 0; ci < lane.outgoingConnectors.length; ci++) {
          const c = lane.outgoingConnectors[ci];
          if (c.fromTriggerS !== undefined && c.fromTriggerS > 4) {
            maxMergeS = Math.min(maxMergeS, c.fromTriggerS - 2.0);
          }
        }
      }
      const exitAnchorS = access.oneWayDriveThrough
        ? this._projectPointOntoLUT(lane.lut, access.exitPt.x, access.exitPt.y) + (isCarefulUturn ? 7.5 : 6.5)
        : (v.lotExitS || 0) + 9.5;
      const rawMergeS = Math.max(2, exitAnchorS);
      const mergeS = clamp(Math.min(rawMergeS, maxMergeS), 1.0, Math.max(1.0, laneLen - 1.5));

      // Safety check: for careful U-turn, verify BOTH the near lane being crossed AND the opposite target lane are clear!
      const mergeClearGap = isCarefulUturn ? v.spec.length + 10.0 : v.spec.length + 6.5;
      if (!this._isLaneSafeForMerge(lane, mergeS, mergeClearGap, laneMap)) {
        v.lotDwellTimer = 0.35;
        return;
      }
      if (isCarefulUturn && crossCheckLane && !this._isLaneSafeForMerge(crossCheckLane, crossCheckS, v.spec.length + 8.5, laneMap)) {
        v.lotDwellTimer = 0.35;
        return;
      }

      if (access.type === 'spbu' && !v._spbuCounted) {
        v._spbuCounted = true;
        this.stats.spbuRefuels = (this.stats.spbuRefuels || 0) + 1;
        // Realistic Indonesian fuel purchase per vehicle type & SPBU brand
        const isBike = v.type === 'motorcycle' || v.type === 'ojol';
        const isHeavy = Boolean(v.spec && v.spec.heavy);
        const brandMult = zone.type === 'spbu_shell' ? 1.15 : 1.0;
        const baseAmt = isBike
          ? (25 + Math.floor(Math.random() * 4) * 5) * 1000
          : isHeavy
            ? (550 + Math.floor(Math.random() * 5) * 80) * 1000
            : (180 + Math.floor(Math.random() * 5) * 40) * 1000;
        const purchaseAmt = Math.round((baseAmt * brandMult) / 5000) * 5000;
        this.stats.spbuEarnedBuffer = (this.stats.spbuEarnedBuffer || 0) + purchaseAmt;
        const rbVal = Math.round(purchaseAmt / 1000);
        const popLabel = rbVal >= 1000 ? `+Rp ${(rbVal / 1000).toFixed(1).replace('.', ',')}jt` : `+Rp ${rbVal}rb`;
        if (this.spbuPopups && this.spbuPopups.length < 28) {
          // Place cleanly beside the SPBU building (right/exit side of canopy, clear of road & vehicles)
          const b = zone.bounds;
          const sideX = b ? b.maxX + 3.5 : (access.exitPt ? access.exitPt.x + 5 : v.x);
          const sideY = b ? b.cy - 2.0 : (access.exitPt ? access.exitPt.y : v.y);
          // Slight vertical stagger if another popup just spawned at this same SPBU
          let stackOffset = 0;
          for (let k = 0; k < this.spbuPopups.length; k++) {
            const ep = this.spbuPopups[k];
            if (ep.age < 0.45 && Math.hypot(ep.x - sideX, ep.y - sideY) < 10) {
              stackOffset += 5.5;
            }
          }
          this.spbuPopups.push({
            x: sideX,
            y: sideY - stackOffset,
            text: popLabel,
            age: 0,
            duration: 1.35,
          });
        }
      }

      const endPose = sampleLUT(lane.lut, mergeS);
      // Exit smoothly: same-direction glides straight out; careful U-turn curves wider & slower across to opposite lane!
      const outAng = access.parkAngleOut;
      const outDx = Math.cos(outAng);
      const outDy = Math.sin(outAng);
      const chord = dist(v.x, v.y, endPose.x, endPose.y);
      const hStart = isCarefulUturn
        ? Math.max(3.8, Math.min(7.5, chord * 0.38))
        : access.oneWayDriveThrough
          ? Math.max(4.0, Math.min(9.5, chord * 0.46))
          : Math.max(2.6, Math.min(7.2, chord * 0.48));
      const hEnd = isCarefulUturn
        ? Math.max(4.5, Math.min(9.0, chord * 0.42))
        : access.oneWayDriveThrough
          ? Math.max(4.2, Math.min(9.5, chord * 0.46))
          : Math.max(2.8, Math.min(8.2, chord * 0.48));
      const lut = this._buildBezierLUT(
        { x: v.x, y: v.y },
        { x: v.x + outDx * hStart, y: v.y + outDy * hStart },
        { x: endPose.x - Math.cos(endPose.angle) * hEnd, y: endPose.y - Math.sin(endPose.angle) * hEnd },
        { x: endPose.x, y: endPose.y },
        isCarefulUturn ? 26 : access.oneWayDriveThrough ? 22 : 18
      );
      this._releaseLotSlot(v);
      v.lane = lane;
      v.lotState = 'exiting';
      v.lotLut = lut;
      v.lotS = 0;
      v.lotDisappear = false;
      v.lotWantsUturn = undefined;
      v._spbuCounted = false;
      v.lotExitS = mergeS;
      v.signal = isCarefulUturn ? 'right' : 'left';
      return;
    }

    if (v.lotState === 'exiting') {
      const lut = v.lotLut;
      const lane = this.laneGraph.lanes.get(v.lotExitLaneId) || v.lane;
      if (!lut || lut.length < 0.5 || !lane || !lane.lut) {
        v.dead = true;
        return;
      }
      const frac = clamp(v.lotS / lut.length, 0, 1);
      v.speed = lerp(2.6, Math.min(lane.speedLimitMS || 8, v.spec.maxSpeed * 0.72), frac);
      v.lotS = Math.min(lut.length, v.lotS + v.speed * dt);
      const p = sampleLUT(lut, v.lotS);
      v.x = p.x;
      v.y = p.y;
      v.angle = p.angle;
      v.elevation = 0;
      v.braking = false;
      if (v.lotDisappear) {
        v.alpha = clamp(frac / 0.45, 0, 1); // fade-in smoothly exiting home!
      }
      if (v.lotS >= lut.length - 0.05) {
        v.alpha = 1;
        v.dead = false;
        v.lotState = null;
        v.lotLut = null;
        v.lotS = 0;
        v.lotDisappear = false;
        v.lane = lane;
        v.laneChangeBlend = 0;
        v.laneChangeProgress = 1;
        v.emergencyOffset = 0;
        v.yieldOffset = 0;
        v.inContraflow = false;
        v.waitTime = 0;
        v.s = clamp(v.lotExitS, 0.5, Math.max(0.5, lane.lut.length - 0.5));
        const nextC = this._pickNextConnector(lane, v.s + 0.5, v);
        // Never assign a connector whose trigger is already behind v.s (prevents instant jump/despawn)
        if (nextC && (nextC.fromTriggerS === undefined || nextC.fromTriggerS > v.s + 0.25)) {
          v.nextConnector = nextC;
        } else {
          v.nextConnector = null;
        }
        v.signal = 'none';
        v.lotCooldown = 12.0;
      }
    }
  }

  _projectPointOntoLUT(lut, px, py) {
    const pts = lut && lut.points;
    const cumLen = lut && lut.cumLen;
    if (!pts || pts.length < 2) return 0;
    let bestD2 = Infinity;
    let bestS = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const abx = b.x - a.x;
      const aby = b.y - a.y;
      const len2 = abx * abx + aby * aby;
      const u = len2 > 1e-6 ? clamp(((px - a.x) * abx + (py - a.y) * aby) / len2, 0, 1) : 0;
      const cx = a.x + abx * u;
      const cy = a.y + aby * u;
      const d2 = (px - cx) * (px - cx) + (py - cy) * (py - cy);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestS = cumLen[i] + (cumLen[i + 1] - cumLen[i]) * u;
      }
    }
    return bestS;
  }

  _isLaneSafeForMerge(targetLane, s, minClear, laneMap) {
    const arr = laneMap.get(targetLane.id);
    if (!arr) return true;
    for (let i = 0; i < arr.length; i++) {
      if (Math.abs(arr[i].s - s) < minClear) return false;
    }
    return true;
  }
}
