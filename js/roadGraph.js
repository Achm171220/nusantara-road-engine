// Core RoadGraph: nodes, Bezier segments, roundabouts, splitting, snapping,
// automatic lane layout (Indonesian Left-Hand Traffic), traffic light state, and undo/redo.

import {
  LANE_WIDTH,
  MEDIAN_WIDTH,
  SHOULDER_WIDTH,
  SIDEWALK_WIDTH,
  ROAD_TYPES,
  SIGNAL_GREEN_TIME,
  SIGNAL_YELLOW_TIME,
  SIGNAL_ALL_RED_TIME,
} from './constants.js';
import {
  dist,
  quadPoint,
  quadLength,
  closestPointOnQuad,
  splitQuad,
  findQuadIntersections,
  clamp,
} from './geometry.js';

export function defaultLaneDirs(lanes, direction) {
  const arr = [];
  if (direction === 'forward') {
    for (let i = 0; i < lanes; i++) arr.push(1);
    return arr;
  }
  if (direction === 'reverse') {
    for (let i = 0; i < lanes; i++) arr.push(-1);
    return arr;
  }
  // Two-way (Indonesia LHT): left half of road goes forward (+1), right half goes reverse (-1)
  const fwdCount = Math.ceil(lanes / 2);
  for (let i = 0; i < lanes; i++) {
    arr.push(i < fwdCount ? 1 : -1);
  }
  return arr;
}

export function computeRoadGeometrySpec(seg) {
  const lanes = Math.max(1, Math.min(12, seg.lanes || 2));
  const laneDirs = Array.isArray(seg.laneDirs) && seg.laneDirs.length === lanes
    ? seg.laneDirs
    : defaultLaneDirs(lanes, seg.direction || 'both');

  const hasMedian = Boolean(seg.median && lanes >= 2 && laneDirs.includes(1) && laneDirs.includes(-1));
  const medianW = hasMedian ? MEDIAN_WIDTH : 0;
  const shoulderW = seg.shoulder ? SHOULDER_WIDTH : 0;
  const sidewalkW = seg.sidewalk ? SIDEWALK_WIDTH : 0;

  const carriagewayW = lanes * LANE_WIDTH + medianW;
  const pavedW = carriagewayW + shoulderW * 2;
  const totalW = pavedW + sidewalkW * 2;

  // Compute exact perpendicular offset from centerline for each lane (negative = left, positive = right)
  const laneOffsets = [];
  // Find split boundary between forward (+1) and reverse (-1) if median is present
  let splitIdx = -1;
  if (hasMedian) {
    for (let i = 0; i < lanes - 1; i++) {
      if (laneDirs[i] !== laneDirs[i + 1]) {
        splitIdx = i + 1;
        break;
      }
    }
  }

  let cursor = -carriagewayW * 0.5;
  let medianOffset = null;
  for (let i = 0; i < lanes; i++) {
    if (hasMedian && i === splitIdx) {
      medianOffset = cursor + medianW * 0.5;
      cursor += medianW;
    }
    laneOffsets.push({
      index: i,
      dir: laneDirs[i],
      offset: cursor + LANE_WIDTH * 0.5,
      width: LANE_WIDTH,
    });
    cursor += LANE_WIDTH;
  }

  return {
    lanes,
    laneDirs,
    hasMedian,
    medianW,
    medianOffset,
    shoulderW,
    sidewalkW,
    carriagewayW,
    pavedW,
    totalW,
    laneOffsets,
  };
}

export class RoadGraph {
  constructor() {
    this.nodes = new Map();
    this.segments = new Map();
    this.roundabouts = []; // metadata for central tropical islands
    this._nextId = 1;
    this.version = 1;

    this.undoStack = [];
    this.redoStack = [];
    this._maxHistory = 40;
  }

  _id(prefix) {
    return `${prefix}_${this._nextId++}`;
  }

  pushHistory() {
    this.undoStack.push(JSON.stringify(this.toJSON()));
    if (this.undoStack.length > this._maxHistory) this.undoStack.shift();
    this.redoStack = [];
  }

  undo() {
    if (this.undoStack.length === 0) return false;
    this.redoStack.push(JSON.stringify(this.toJSON()));
    const snap = JSON.parse(this.undoStack.pop());
    this.fromJSON(snap);
    return true;
  }

  redo() {
    if (this.redoStack.length === 0) return false;
    this.undoStack.push(JSON.stringify(this.toJSON()));
    const snap = JSON.parse(this.redoStack.pop());
    this.fromJSON(snap);
    return true;
  }

  clear(recordHistory = true) {
    if (recordHistory && (this.nodes.size > 0 || this.segments.size > 0)) this.pushHistory();
    this.nodes.clear();
    this.segments.clear();
    this.roundabouts = [];
    this.version++;
  }

  addNode(x, y, elevation = 0) {
    const id = this._id('n');
    const node = {
      id,
      x,
      y,
      elevation,
      signalMode: 'auto', // 'auto' | 'manual' | 'priority'
      signalPhase: 0,
      signalState: 'green', // 'green' | 'yellow' | 'allred'
      signalTimer: 0,
      roundaboutId: null,
    };
    this.nodes.set(id, node);
    this.version++;
    return node;
  }

  addSegment(n0Id, n1Id, config = {}, ctrl = null) {
    if (n0Id === n1Id) return null;
    const n0 = this.nodes.get(n0Id);
    const n1 = this.nodes.get(n1Id);
    if (!n0 || !n1) return null;

    // Prevent exact duplicate segment between same nodes
    for (const s of this.segments.values()) {
      if ((s.n0 === n0Id && s.n1 === n1Id) || (s.n0 === n1Id && s.n1 === n0Id)) {
        if (!config.isRoundabout) return s;
      }
    }

    const preset = ROAD_TYPES[config.type] || ROAD_TYPES.local;
    const lanes = clamp(config.lanes ?? preset.defaultLanes, 1, 12);
    const direction = config.direction ?? preset.defaultDir;
    const laneDirs = Array.isArray(config.laneDirs) && config.laneDirs.length === lanes
      ? [...config.laneDirs]
      : defaultLaneDirs(lanes, direction);

    const seg = {
      id: this._id('s'),
      n0: n0Id,
      n1: n1Id,
      ctrl: ctrl ? { x: ctrl.x, y: ctrl.y } : { x: (n0.x + n1.x) * 0.5, y: (n0.y + n1.y) * 0.5 },
      type: preset.id,
      lanes,
      direction,
      laneDirs,
      median: config.median ?? preset.median,
      sidewalk: config.sidewalk ?? preset.sidewalk,
      shoulder: config.shoulder ?? preset.shoulder,
      barrier: config.barrier ?? preset.barrier,
      busway: config.busway ?? preset.busway,
      elevation: config.elevation ?? preset.elevation ?? 0,
      speedLimit: config.speedLimit ?? preset.speedLimit,
      isRoundabout: Boolean(config.isRoundabout),
      roundaboutId: config.roundaboutId || null,
    };

    this.segments.set(seg.id, seg);
    this.version++;
    return seg;
  }

  /**
   * Insert a road segment and AUTOMATICALLY split & form real junctions wherever it
   * crosses existing segments at the same elevation (including roundabouts).
   */
  insertSegmentWithIntersections(n0Id, n1Id, config = {}, ctrl = null) {
    if (n0Id === n1Id) return [];
    const n0 = this.nodes.get(n0Id);
    const n1 = this.nodes.get(n1Id);
    if (!n0 || !n1) return [];

    const elev = config.elevation ?? (ROAD_TYPES[config.type]?.elevation ?? 0);
    const segCtrl = ctrl ? { x: ctrl.x, y: ctrl.y } : { x: (n0.x + n1.x) * 0.5, y: (n0.y + n1.y) * 0.5 };

    // Collect intersections with all existing same-elevation segments
    const crossings = [];
    for (const other of this.segments.values()) {
      if ((other.elevation || 0) !== elev) continue;
      // Ignore segments that already share an endpoint node with this new segment
      if (other.n0 === n0Id || other.n1 === n0Id || other.n0 === n1Id || other.n1 === n1Id) continue;
      const o0 = this.nodes.get(other.n0);
      const o1 = this.nodes.get(other.n1);
      if (!o0 || !o1) continue;

      const hits = findQuadIntersections(n0, segCtrl, n1, o0, other.ctrl, o1, 28);
      for (const h of hits) {
        crossings.push({
          tNew: h.tA,
          tOther: h.tB,
          x: h.x,
          y: h.y,
          otherId: other.id,
        });
      }
    }

    if (crossings.length === 0) {
      const s = this.addSegment(n0Id, n1Id, config, segCtrl);
      return s ? [s] : [];
    }

    // Deduplicate crossings very close along the new curve
    crossings.sort((a, b) => a.tNew - b.tNew);
    const uniqueCrossings = [];
    for (const c of crossings) {
      const prev = uniqueCrossings[uniqueCrossings.length - 1];
      if (prev && dist(prev.x, prev.y, c.x, c.y) < 4.5) continue;
      uniqueCrossings.push(c);
    }

    // Split each crossed existing segment into a real junction node (handle multiple hits on same segment safely)
    const createdNodes = []; // [{ tNew, node }]
    const hitsBySeg = new Map();
    for (const c of uniqueCrossings) {
      if (!hitsBySeg.has(c.otherId)) hitsBySeg.set(c.otherId, []);
      hitsBySeg.get(c.otherId).push(c);
    }

    for (const [otherId, segHits] of hitsBySeg.entries()) {
      // Sort descending by tOther so splitting doesn't invalidate earlier t values
      segHits.sort((a, b) => b.tOther - a.tOther);
      let currentSegId = otherId;
      for (const h of segHits) {
        const curSeg = this.segments.get(currentSegId);
        if (!curSeg) continue;
        const c0 = this.nodes.get(curSeg.n0);
        const c1 = this.nodes.get(curSeg.n1);
        if (!c0 || !c1) continue;
        // Re-project onto current sub-segment in case it was already split
        const proj = closestPointOnQuad(c0, curSeg.ctrl, c1, h.x, h.y, 24);
        const midNode = this.splitSegment(currentSegId, proj.t);
        if (midNode) {
          createdNodes.push({ tNew: h.tNew, node: midNode });
          // The lower half (n0 -> midNode) keeps the smaller t parameter for subsequent descending hits
          for (const s of this.segments.values()) {
            if (s.n0 === c0.id && s.n1 === midNode.id) {
              currentSegId = s.id;
              break;
            }
          }
        }
      }
    }

    if (createdNodes.length === 0) {
      const s = this.addSegment(n0Id, n1Id, config, segCtrl);
      return s ? [s] : [];
    }

    // Split the new segment sequentially along createdNodes sorted by tNew
    createdNodes.sort((a, b) => a.tNew - b.tNew);
    const addedSegs = [];
    let remP0 = { x: n0.x, y: n0.y };
    let remP1 = { x: segCtrl.x, y: segCtrl.y };
    let remP2 = { x: n1.x, y: n1.y };
    let remStartNodeId = n0Id;
    let prevT = 0;

    for (const item of createdNodes) {
      const localT = clamp((item.tNew - prevT) / Math.max(1e-4, 1 - prevT), 0.04, 0.96);
      const [qLeft, qRight] = splitQuad(remP0, remP1, remP2, localT);
      const seg = this.addSegment(remStartNodeId, item.node.id, config, qLeft.p1);
      if (seg) addedSegs.push(seg);

      remStartNodeId = item.node.id;
      remP0 = qRight.p0;
      remP1 = qRight.p1;
      remP2 = qRight.p2;
      prevT = item.tNew;
    }

    const lastSeg = this.addSegment(remStartNodeId, n1Id, config, remP1);
    if (lastSeg) addedSegs.push(lastSeg);

    this.version++;
    return addedSegs;
  }

  // Create a smooth, mathematically circular 8-segment clockwise roundabout (Indonesia LHT)
  addRoundabout(cx, cy, radius = 26, lanes = 2, type = 'arterial') {
    this.pushHistory();
    const rbId = this._id('rb');
    const laneCount = clamp(lanes, 1, 4);
    const r = clamp(radius, 18, 76);
    const segCount = 8;
    const stepAngle = (Math.PI * 2) / segCount;
    // Exact quadratic Bezier control-point radius for tangent continuity around a circle
    const ctrlRadius = r / Math.cos(stepAngle * 0.5);

    const nodeIds = [];
    // Clockwise in Canvas y-down coords starting from North (-PI/2)
    for (let i = 0; i < segCount; i++) {
      const a = -Math.PI * 0.5 + i * stepAngle;
      const x = cx + Math.cos(a) * r;
      const y = cy + Math.sin(a) * r;

      // If this ring node lands directly on an existing ground road, split & reuse that junction node!
      const hitSeg = this.findNearestSegment(x, y, 5.5, 0);
      let n;
      if (hitSeg && !hitSeg.seg.isRoundabout && hitSeg.t > 0.04 && hitSeg.t < 0.96) {
        n = this.splitSegment(hitSeg.seg.id, hitSeg.t);
      } else {
        const hitNode = this.findNearestNode(x, y, 5.5);
        n = hitNode && !hitNode.roundaboutId ? hitNode : this.addNode(x, y, 0);
      }
      n.signalMode = 'priority';
      n.roundaboutId = rbId;
      nodeIds.push(n.id);
    }

    const segCfg = {
      type,
      lanes: laneCount,
      direction: 'forward',
      laneDirs: Array(laneCount).fill(1),
      median: false,
      sidewalk: false,
      shoulder: true,
      barrier: false,
      elevation: 0,
      speedLimit: 32,
      isRoundabout: true,
      roundaboutId: rbId,
    };

    for (let i = 0; i < segCount; i++) {
      const n0 = nodeIds[i];
      const n1 = nodeIds[(i + 1) % segCount];
      const midA = -Math.PI * 0.5 + (i + 0.5) * stepAngle;
      const ctrl = {
        x: cx + Math.cos(midA) * ctrlRadius,
        y: cy + Math.sin(midA) * ctrlRadius,
      };
      this.insertSegmentWithIntersections(n0, n1, segCfg, ctrl);
    }

    const rbMeta = { id: rbId, cx, cy, radius: r, lanes: laneCount };
    const innerR = this.getRoundaboutInnerRadius(rbMeta);
    for (const seg of Array.from(this.segments.values())) {
      if (seg.isRoundabout || (seg.elevation || 0) !== 0) continue;
      const s0 = this.nodes.get(seg.n0);
      const s1 = this.nodes.get(seg.n1);
      if (!s0 || !s1) continue;
      const mid = quadPoint(s0, seg.ctrl, s1, 0.5);
      if (dist(mid.x, mid.y, cx, cy) < innerR * 0.92) {
        this.segments.delete(seg.id);
      }
    }

    this.roundabouts.push(rbMeta);
    this.version++;
    return rbId;
  }

  getRoundaboutInnerRadius(rb) {
    const spec = computeRoadGeometrySpec({
      lanes: rb.lanes,
      direction: 'forward',
      median: false,
      sidewalk: false,
      shoulder: true,
    });
    return Math.max(6, rb.radius - spec.pavedW * 0.5 - 0.6);
  }

  // Split an existing segment at parameter t and return the new junction node
  splitSegment(segId, t) {
    const seg = this.segments.get(segId);
    if (!seg) return null;
    const n0 = this.nodes.get(seg.n0);
    const n1 = this.nodes.get(seg.n1);
    if (!n0 || !n1) return null;

    const ct = clamp(t, 0.08, 0.92);
    const [qA, qB] = splitQuad(n0, seg.ctrl, n1, ct);
    const midNode = this.addNode(qA.p2.x, qA.p2.y, seg.elevation);
    if (seg.isRoundabout) {
      midNode.signalMode = 'priority';
      midNode.roundaboutId = seg.roundaboutId;
    }

    const baseCfg = {
      type: seg.type,
      lanes: seg.lanes,
      direction: seg.direction,
      laneDirs: [...seg.laneDirs],
      median: seg.median,
      sidewalk: seg.sidewalk,
      shoulder: seg.shoulder,
      barrier: seg.barrier,
      busway: seg.busway,
      elevation: seg.elevation,
      speedLimit: seg.speedLimit,
      isRoundabout: seg.isRoundabout,
      roundaboutId: seg.roundaboutId,
    };

    this.segments.delete(segId);
    this.addSegment(n0.id, midNode.id, baseCfg, qA.p1);
    this.addSegment(midNode.id, n1.id, baseCfg, qB.p1);
    this.version++;
    return midNode;
  }

  deleteSegment(segId, recordHistory = true) {
    const seg = this.segments.get(segId);
    if (!seg) return false;
    if (recordHistory) this.pushHistory();
    this.segments.delete(segId);
    // Clean up orphaned nodes
    for (const nId of [seg.n0, seg.n1]) {
      if (this.getNodeDegree(nId) === 0) {
        this.nodes.delete(nId);
      }
    }
    this._cleanupRoundabouts();
    this.version++;
    return true;
  }

  deleteNode(nodeId, recordHistory = true) {
    const node = this.nodes.get(nodeId);
    if (!node) return false;
    if (recordHistory) this.pushHistory();
    const toRemove = [];
    for (const seg of this.segments.values()) {
      if (seg.n0 === nodeId || seg.n1 === nodeId) toRemove.push(seg.id);
    }
    for (const sid of toRemove) this.segments.delete(sid);
    this.nodes.delete(nodeId);
    // Clean up orphaned neighbor nodes
    for (const n of Array.from(this.nodes.values())) {
      if (this.getNodeDegree(n.id) === 0) this.nodes.delete(n.id);
    }
    this._cleanupRoundabouts();
    this.version++;
    return true;
  }

  _cleanupRoundabouts() {
    this.roundabouts = this.roundabouts.filter((rb) => {
      for (const s of this.segments.values()) {
        if (s.roundaboutId === rb.id) return true;
      }
      return false;
    });
  }

  moveNode(nodeId, x, y) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    const dx = x - node.x;
    const dy = y - node.y;
    node.x = x;
    node.y = y;
    // Shift attached segment control points gently so curves stay natural
    for (const seg of this.segments.values()) {
      if (seg.n0 === nodeId || seg.n1 === nodeId) {
        seg.ctrl.x += dx * 0.5;
        seg.ctrl.y += dy * 0.5;
      }
    }
    this.version++;
  }

  flipSegmentDirection(segId) {
    const seg = this.segments.get(segId);
    if (!seg) return;
    this.pushHistory();
    if (seg.direction === 'forward') {
      seg.direction = 'reverse';
    } else if (seg.direction === 'reverse') {
      seg.direction = 'forward';
    } else {
      seg.laneDirs = seg.laneDirs.map((d) => -d).reverse();
    }
    if (seg.direction !== 'both') {
      seg.laneDirs = defaultLaneDirs(seg.lanes, seg.direction);
    }
    this.version++;
  }

  updateSegmentProps(segId, patch) {
    const seg = this.segments.get(segId);
    if (!seg) return;
    Object.assign(seg, patch);
    if (patch.type && ROAD_TYPES[patch.type]) {
      const p = ROAD_TYPES[patch.type];
      seg.speedLimit = p.speedLimit;
      seg.busway = p.busway;
    }
    if (patch.lanes !== undefined) {
      seg.lanes = clamp(patch.lanes, 1, 12);
      if (!patch.laneDirs) seg.laneDirs = defaultLaneDirs(seg.lanes, seg.direction);
    }
    if (patch.direction !== undefined && !patch.laneDirs) {
      seg.laneDirs = defaultLaneDirs(seg.lanes, seg.direction);
    }
    this.version++;
  }

  getNodeSegments(nodeId) {
    const out = [];
    for (const seg of this.segments.values()) {
      if (seg.n0 === nodeId || seg.n1 === nodeId) out.push(seg);
    }
    return out;
  }

  getNodeDegree(nodeId) {
    let count = 0;
    for (const seg of this.segments.values()) {
      if (seg.n0 === nodeId || seg.n1 === nodeId) count++;
    }
    return count;
  }

  getTotalRoadLengthMeters() {
    let total = 0;
    for (const seg of this.segments.values()) {
      const n0 = this.nodes.get(seg.n0);
      const n1 = this.nodes.get(seg.n1);
      if (n0 && n1) total += quadLength(n0, seg.ctrl, n1, 14);
    }
    return total;
  }

  findNearestNode(x, y, maxDist = 14) {
    let best = null;
    let bestD = maxDist;
    for (const node of this.nodes.values()) {
      const d = dist(node.x, node.y, x, y);
      if (d < bestD) {
        bestD = d;
        best = node;
      }
    }
    return best;
  }

  findNearestSegment(x, y, maxDist = 12, elevationFilter = null) {
    let best = null;
    let bestD = maxDist;
    for (const seg of this.segments.values()) {
      if (elevationFilter !== null && seg.elevation !== elevationFilter) continue;
      const n0 = this.nodes.get(seg.n0);
      const n1 = this.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      const res = closestPointOnQuad(n0, seg.ctrl, n1, x, y, 28);
      const hitRadius = Math.max(maxDist, spec.totalW * 0.55);
      if (res.dist < hitRadius && res.dist < bestD + hitRadius * 0.5) {
        bestD = res.dist;
        best = { seg, ...res };
      }
    }
    return best;
  }

  /**
   * Snap pointer position to an existing node or midpoint on an existing road segment.
   */
  findSnapPoint(x, y, snapRadius = 15, excludeNodeId = null, elevation = 0) {
    // Priority 1: Snap to existing node (prefer matching elevation)
    let bestNode = null;
    let bestNodeD = snapRadius;
    for (const node of this.nodes.values()) {
      if (node.id === excludeNodeId) continue;
      const d = dist(node.x, node.y, x, y);
      if (d < bestNodeD) {
        bestNodeD = d;
        bestNode = node;
      }
    }
    if (bestNode) {
      return { type: 'node', x: bestNode.x, y: bestNode.y, node: bestNode };
    }

    // Priority 2: Snap to existing segment at the same elevation (will split on commit!)
    const segHit = this.findNearestSegment(x, y, snapRadius * 0.9, elevation);
    if (segHit && segHit.t > 0.06 && segHit.t < 0.94) {
      return {
        type: 'segment',
        x: segHit.point.x,
        y: segHit.point.y,
        seg: segHit.seg,
        t: segHit.t,
      };
    }

    return { type: 'free', x, y };
  }

  // Determine how many signal phases a junction has based on connected approach angles
  getJunctionPhases(nodeId) {
    const segs = this.getNodeSegments(nodeId);
    if (segs.length <= 2) return [];
    const node = this.nodes.get(nodeId);
    if (!node) return [];

    // Group roughly opposing approaches (within 35 deg of 180 deg) into same green phase
    const approaches = segs.map((seg) => {
      const isStart = seg.n0 === nodeId;
      const p = quadPoint(
        this.nodes.get(seg.n0),
        seg.ctrl,
        this.nodes.get(seg.n1),
        isStart ? 0.12 : 0.88
      );
      return {
        segId: seg.id,
        angle: Math.atan2(p.y - node.y, p.x - node.x),
      };
    });

    const groups = [];
    const used = new Set();
    for (let i = 0; i < approaches.length; i++) {
      if (used.has(i)) continue;
      const group = [approaches[i].segId];
      used.add(i);
      for (let j = i + 1; j < approaches.length; j++) {
        if (used.has(j)) continue;
        let diff = Math.abs(approaches[i].angle - approaches[j].angle);
        if (diff > Math.PI) diff = Math.PI * 2 - diff;
        if (Math.abs(diff - Math.PI) < 0.65) {
          group.push(approaches[j].segId);
          used.add(j);
        }
      }
      groups.push(group);
    }
    return groups;
  }

  updateTrafficLights(dt, demandByNode = null) {
    for (const node of this.nodes.values()) {
      const deg = this.getNodeDegree(node.id);
      if (deg < 3 || node.signalMode === 'priority' || node.roundaboutId) {
        node.signalState = 'green';
        continue;
      }
      const phases = this.getJunctionPhases(node.id);
      if (phases.length < 2) {
        node.signalState = 'green';
        continue;
      }
      node.signalPhase = node.signalPhase % phases.length;
      if (node.signalMode === 'manual') {
        node.signalState = 'green';
        continue;
      }

      // Compute demand (queued/approaching vehicles per phase) if supplied by simulation
      const demand = demandByNode ? demandByNode.get(node.id) : null;
      let activeDemand = 0;
      let otherDemand = 0;
      let boxOccupied = false;
      if (demand) {
        boxOccupied = Boolean(demand.boxOccupied);
        for (let pi = 0; pi < phases.length; pi++) {
          let sum = 0;
          for (const segId of phases[pi]) sum += demand.bySeg.get(segId) || 0;
          if (pi === node.signalPhase) activeDemand = sum;
          else otherDemand += sum;
        }
      }

      // Scale base green duration slightly by phase count (fewer arms -> snappier cycles)
      const baseGreen = phases.length >= 3 ? SIGNAL_GREEN_TIME * 0.85 : SIGNAL_GREEN_TIME;
      const minGreen = 4.0;
      const maxGreen = baseGreen + 4.5;
      const allRedDuration = Math.min(2.2, SIGNAL_ALL_RED_TIME + (deg >= 4 ? 0.55 : 0.35));

      node.signalTimer += dt;
      if (node.signalState === 'green') {
        // Smart early switch if current phase is empty and another phase is waiting
        const emptyEarlySwitch = demand && node.signalTimer >= minGreen && activeDemand === 0 && otherDemand > 0;
        const normalEnd = node.signalTimer >= baseGreen && !(demand && activeDemand >= 2 && otherDemand <= activeDemand && node.signalTimer < maxGreen);
        if (emptyEarlySwitch || normalEnd || node.signalTimer >= maxGreen) {
          node.signalState = 'yellow';
          node.signalTimer = 0;
        }
      } else if (node.signalState === 'yellow' && node.signalTimer >= SIGNAL_YELLOW_TIME) {
        node.signalState = 'allred';
        node.signalTimer = 0;
      } else if (node.signalState === 'allred') {
        // Keep all-red briefly until yellow box clears (capped at 2.8s so lights never stall)
        if ((node.signalTimer >= allRedDuration && !boxOccupied) || node.signalTimer >= 2.8) {
          // Pick next phase that has waiting demand, or simple round-robin
          let nextPhase = (node.signalPhase + 1) % phases.length;
          if (demand && otherDemand > 0) {
            for (let step = 1; step < phases.length; step++) {
              const cand = (node.signalPhase + step) % phases.length;
              let cSum = 0;
              for (const segId of phases[cand]) cSum += demand.bySeg.get(segId) || 0;
              if (cSum > 0) {
                nextPhase = cand;
                break;
              }
            }
          }
          node.signalPhase = nextPhase;
          node.signalState = 'green';
          node.signalTimer = 0;
        }
      }
    }
  }

  getApproachSignalColor(nodeId, segId) {
    const node = this.nodes.get(nodeId);
    if (!node) return 'green';
    if (node.signalMode === 'priority' || node.roundaboutId) return 'green';
    const phases = this.getJunctionPhases(nodeId);
    if (phases.length < 2) return 'green';
    const activeGroup = phases[node.signalPhase % phases.length];
    if (activeGroup && activeGroup.includes(segId)) {
      return node.signalState;
    }
    return 'red';
  }

  toJSON() {
    return {
      nextId: this._nextId,
      nodes: Array.from(this.nodes.values()),
      segments: Array.from(this.segments.values()),
      roundabouts: this.roundabouts,
    };
  }

  fromJSON(data) {
    this.nodes.clear();
    this.segments.clear();
    this.roundabouts = Array.isArray(data.roundabouts) ? data.roundabouts.map((r) => ({ ...r })) : [];
    for (const n of data.nodes || []) {
      this.nodes.set(n.id, { ...n });
    }
    for (const s of data.segments || []) {
      this.segments.set(s.id, {
        ...s,
        ctrl: { ...s.ctrl },
        laneDirs: [...(s.laneDirs || defaultLaneDirs(s.lanes || 2, s.direction || 'both'))],
      });
    }
    this._nextId = data.nextId || (this.nodes.size + this.segments.size + 10);
    this.version++;
  }
}
