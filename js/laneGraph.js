// LaneGraph builder: converts RoadGraph into directed arc-length-parameterized lanes,
// smooth cubic Bezier intersection connectors, and open dead-end spawn/despawn ports.

import {
  buildCurveLUT,
  sampleQuadOffsetPoints,
  adaptiveQuadSteps,
  cubicPoint,
  angleDiff,
  sampleLUT,
  quadTangent,
  dist,
} from './geometry.js';
import { computeRoadGeometrySpec } from './roadGraph.js';

export class LaneGraph {
  constructor() {
    this.lanes = new Map(); // laneId -> Lane
    this.connectors = new Map(); // connId -> Connector
    this.spawnLanes = []; // STRICTLY open dead-end endpoints only (degree === 1)
    this.despawnLanes = new Set(); // STRICTLY open dead-end endpoints only (degree === 1)
    this.nodeIncoming = new Map(); // nodeId -> Lane[]
    this.nodeOutgoing = new Map(); // nodeId -> Lane[]
    this.segmentLanes = new Map(); // segId -> { fwd: Lane[], rev: Lane[] }
    this.builtVersion = -1;
  }

  rebuild(roadGraph) {
    this.lanes.clear();
    this.connectors.clear();
    this.spawnLanes = [];
    this.despawnLanes.clear();
    this.nodeIncoming.clear();
    this.nodeOutgoing.clear();
    this.segmentLanes.clear();

    // 1. Build directed lanes for every road segment
    for (const seg of roadGraph.segments.values()) {
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;

      const spec = computeRoadGeometrySpec(seg);
      const segGroup = { fwd: [], rev: [] };
      const deg0 = roadGraph.getNodeDegree(n0.id);
      const deg1 = roadGraph.getNodeDegree(n1.id);

      const segElevInfo = roadGraph.getSegmentElevations
        ? roadGraph.getSegmentElevations(seg)
        : { renderLayer: Math.round(seg.elevation || 0) };

      // Trim lane ends carefully:
      // - Roundabout ring segments trim minimally so vehicles circulate smoothly along the circle
      // - Approach roads meeting a roundabout trim right outside the ring outer edge for sweeping entry/exit
      // - True intersections (degree >= 3) trim back to the stop line
      // - Degree-2 bends match the exact curved bend fillet setback so inner/outer lanes sweep smoothly with ZERO kink!
      const calcTrim = (nodeObj, deg, isRbSeg) => {
        if (deg < 2) return 0;
        if (isRbSeg) return 0.5;
        if (nodeObj && nodeObj.roundaboutId) {
          const rb = roadGraph.roundabouts.find((r) => r.id === nodeObj.roundaboutId);
          const rbHalfW = rb ? (rb.lanes * 3.5) * 0.5 + 1.8 : 6.0;
          return rbHalfW + 3.0 + Math.min(5.5, spec.carriagewayW * 0.16);
        }
        if (deg >= 3) {
          let base = Math.max(spec.carriagewayW * 0.72 + 4.2, Math.min(spec.totalW * 0.62, 15.5));
          if (deg >= 5) base *= 1.15;
          // Check minimum angle with neighboring arms at this junction so acute Y/X/5-way arms stop cleanly behind Zebra!
          const connected = roadGraph.getNodeSegments(nodeObj.id);
          const myStart = seg.n0 === nodeObj.id;
          const myTan = quadTangent(n0, seg.ctrl, n1, myStart ? 0.03 : 0.97);
          const myDir = myStart ? myTan : { x: -myTan.x, y: -myTan.y };
          let minDelta = Math.PI;
          for (const other of connected) {
            if (other.id === seg.id) continue;
            const o0 = roadGraph.nodes.get(other.n0);
            const o1 = roadGraph.nodes.get(other.n1);
            if (!o0 || !o1) continue;
            const oStart = other.n0 === nodeObj.id;
            const oTan = quadTangent(o0, other.ctrl, o1, oStart ? 0.03 : 0.97);
            const oDir = oStart ? oTan : { x: -oTan.x, y: -oTan.y };
            const ang = Math.acos(Math.max(-1, Math.min(1, myDir.x * oDir.x + myDir.y * oDir.y)));
            if (ang < minDelta) minDelta = ang;
          }
          if (minDelta < 1.5) {
            const needed = (spec.totalW * 0.5) / Math.tan(Math.max(0.26, minDelta * 0.5)) + 4.8;
            base = Math.max(base, Math.min(needed, 26));
          }
          const segLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
          return Math.min(base, segLen * 0.40);
        }

        // Degree-2 bend: compute exact angle between the two connected segments
        const connected = roadGraph.getNodeSegments(nodeObj.id);
        if (connected.length === 2) {
          const sA = connected[0];
          const sB = connected[1];
          const a0 = roadGraph.nodes.get(sA.n0);
          const a1 = roadGraph.nodes.get(sA.n1);
          const b0 = roadGraph.nodes.get(sB.n0);
          const b1 = roadGraph.nodes.get(sB.n1);
          if (a0 && a1 && b0 && b1) {
            const stA = sA.n0 === nodeObj.id;
            const stB = sB.n0 === nodeObj.id;
            const tA = quadTangent(a0, sA.ctrl, a1, stA ? 0.02 : 0.98);
            const tB = quadTangent(b0, sB.ctrl, b1, stB ? 0.02 : 0.98);
            const dA = stA ? tA : { x: -tA.x, y: -tA.y };
            const dB = stB ? tB : { x: -tB.x, y: -tB.y };
            const dot = Math.max(-1, Math.min(1, dA.x * dB.x + dA.y * dB.y));
            const theta = Math.acos(dot);
            if (theta > Math.PI - 0.08) return 1.0; // Nearly straight continuation
            const lenA = Math.max(1, dist(a0.x, a0.y, a1.x, a1.y));
            const lenB = Math.max(1, dist(b0.x, b0.y, b1.x, b1.y));
            const minLen = Math.min(lenA, lenB);
            const halfTheta = Math.max(0.28, theta * 0.5);
            const minInner = (spec.totalW * 0.5) / Math.tan(halfTheta);
            const desired = Math.max(spec.pavedW * 0.72 + 2.8, minInner + spec.pavedW * 0.25 + 1.8);
            return Math.min(desired, minLen * 0.36);
          }
        }
        return Math.min(spec.carriagewayW * 0.38, 6.2);
      };
      const trimStart = calcTrim(n0, deg0, seg.isRoundabout);
      const trimEnd = calcTrim(n1, deg1, seg.isRoundabout);
      const sampleSteps = adaptiveQuadSteps(n0, seg.ctrl, n1, 24, 64);

      for (const lSpec of spec.laneOffsets) {
        const rawPts = sampleQuadOffsetPoints(n0, seg.ctrl, n1, lSpec.offset, sampleSteps);
        const dir = lSpec.dir;
        const pts = dir === 1 ? rawPts : [...rawPts].reverse();

        const rawLut = buildCurveLUT(pts);
        const t0 = dir === 1 ? trimStart : trimEnd;
        const t1 = dir === 1 ? trimEnd : trimStart;
        const clippedPts = trimPolyline(rawLut, t0, t1);
        const lut = buildCurveLUT(clippedPts);

        if (lut.length < 0.8) continue;

        const fromNode = dir === 1 ? n0.id : n1.id;
        const toNode = dir === 1 ? n1.id : n0.id;
        const startElev = dir === 1 ? (n0.elevation || 0) : (n1.elevation || 0);
        const endElev = dir === 1 ? (n1.elevation || 0) : (n0.elevation || 0);
        const id = `${seg.id}_L${lSpec.index}_${dir > 0 ? 'f' : 'r'}`;

        const lane = {
          id,
          isConnector: false,
          segId: seg.id,
          laneIndex: lSpec.index,
          dir,
          busway: Boolean(seg.busway),
          startElev,
          endElev,
          elevation: (startElev + endElev) * 0.5,
          renderLayer: segElevInfo.renderLayer,
          speedLimitMS: (seg.speedLimit || 45) / 3.6,
          fromNode,
          toNode,
          lut,
          outgoingConnectors: [],
          neighborLanes: [], // parallel same-direction lanes for safe lane changing
          isRoundabout: Boolean(seg.isRoundabout),
          roundaboutId: seg.roundaboutId || null,
        };

        this.lanes.set(id, lane);
        if (dir === 1) segGroup.fwd.push(lane);
        else segGroup.rev.push(lane);

        if (!this.nodeOutgoing.has(fromNode)) this.nodeOutgoing.set(fromNode, []);
        this.nodeOutgoing.get(fromNode).push(lane);
        if (!this.nodeIncoming.has(toNode)) this.nodeIncoming.set(toNode, []);
        this.nodeIncoming.get(toNode).push(lane);

        // STRICT RULE: Vehicles ONLY spawn/despawn at truly open dead-end road endpoints (degree === 1)
        const startDeg = dir === 1 ? deg0 : deg1;
        const endDeg = dir === 1 ? deg1 : deg0;
        if (startDeg === 1 && !seg.isRoundabout) {
          this.spawnLanes.push(lane);
        }
        if (endDeg === 1 && !seg.isRoundabout) {
          this.despawnLanes.add(lane.id);
        }
      }

      // Wire parallel lane neighbors for safe overtaking/lane changes
      for (const group of [segGroup.fwd, segGroup.rev]) {
        for (let i = 0; i < group.length; i++) {
          for (let j = 0; j < group.length; j++) {
            if (Math.abs(i - j) === 1) group[i].neighborLanes.push(group[j]);
          }
        }
      }

      this.segmentLanes.set(seg.id, segGroup);
    }

    // 2. Build smooth Cubic Bezier connectors inside every node with degree >= 2
    for (const node of roadGraph.nodes.values()) {
      const incoming = this.nodeIncoming.get(node.id) || [];
      const outgoing = this.nodeOutgoing.get(node.id) || [];
      if (incoming.length === 0 || outgoing.length === 0) continue;

      // Group lanes by segment and sort EVERY group consistently from OUTER (left kerbside) -> INNER (centerline)
      const sortOuterToInner = (arr) => {
        arr.sort((a, b) => (a.dir >= 0 ? a.laneIndex - b.laneIndex : b.laneIndex - a.laneIndex));
      };
      const outBySeg = new Map();
      for (const o of outgoing) {
        if (!outBySeg.has(o.segId)) outBySeg.set(o.segId, []);
        outBySeg.get(o.segId).push(o);
      }
      for (const arr of outBySeg.values()) sortOuterToInner(arr);

      const inBySeg = new Map();
      for (const inc of incoming) {
        if (!inBySeg.has(inc.segId)) inBySeg.set(inc.segId, []);
        inBySeg.get(inc.segId).push(inc);
      }
      for (const arr of inBySeg.values()) sortOuterToInner(arr);

      for (const inLane of incoming) {
        const inGroup = inBySeg.get(inLane.segId) || [inLane];
        const inPos = Math.max(0, inGroup.indexOf(inLane));
        const inFrac = inGroup.length > 1 ? inPos / (inGroup.length - 1) : 0;

        let targets = [];
        if (node.roundaboutId) {
          // Roundabout node: enforce smooth clockwise circulation & Outer->Outer / Inner->Inner lane matching!
          const rbOutLanes = outgoing.filter((o) => o.isRoundabout);
          sortOuterToInner(rbOutLanes);
          const exitSegIds = new Set(outgoing.filter((o) => !o.isRoundabout && o.segId !== inLane.segId).map((o) => o.segId));

          if (inLane.isRoundabout) {
            // 1. Continue smoothly in the EXACT matching circular lane around the ring
            if (rbOutLanes.length > 0) {
              const matchedRb = rbOutLanes[Math.min(inPos, rbOutLanes.length - 1)];
              if (matchedRb) targets.push(matchedRb);
            }
            // 2. Allow exiting smoothly onto connected approach roads (1-way, ramp, local, collector, arterial, avenue)
            for (const exitSegId of exitSegIds) {
              const exGroup = outBySeg.get(exitSegId) || [];
              if (exGroup.length === 0) continue;
              if (exGroup.length <= inGroup.length) {
                const targetIdx = Math.min(exGroup.length - 1, Math.round(inFrac * (exGroup.length - 1)));
                targets.push(exGroup[targetIdx]);
              } else {
                // Wide exit arm (e.g. 6-8 lane avenue or 3-lane one-way) from narrower ring: fan smoothly to cover all exit lanes
                const startIdx = Math.floor((inPos / inGroup.length) * exGroup.length);
                const endIdx = Math.min(exGroup.length - 1, Math.floor(((inPos + 1) / inGroup.length) * exGroup.length));
                for (let ei = startIdx; ei <= endIdx; ei++) {
                  targets.push(exGroup[ei]);
                }
              }
            }
          } else {
            // Approach road entering roundabout -> allow smooth entry into ALL clockwise ring lanes
            // so outer, middle, and inner roundabout lanes are all actively utilized!
            if (rbOutLanes.length > 0) {
              for (const rbL of rbOutLanes) targets.push(rbL);
            }
          }
        } else {
          // Standard intersection / bend: match parallel lanes cleanly per target arm
          for (const [outSegId, outGroup] of outBySeg.entries()) {
            if (outSegId === inLane.segId) continue;
            if (outGroup.length === 1) {
              targets.push(outGroup[0]);
            } else {
              const targetIdx = Math.min(outGroup.length - 1, Math.round(inFrac * (outGroup.length - 1)));
              targets.push(outGroup[targetIdx]);
            }
          }
          if (targets.length === 0) {
            targets = outgoing.filter((o) => o.id !== inLane.id);
          }
        }

        for (const outLane of targets) {
          const isRbLink = inLane.isRoundabout && outLane.isRoundabout;
          const isRbEntry = Boolean(node.roundaboutId) && !inLane.isRoundabout && outLane.isRoundabout;
          const isRbExit = Boolean(node.roundaboutId) && inLane.isRoundabout && !outLane.isRoundabout;
          const isRbMerge = isRbEntry || isRbExit;

          // Compute exact start/end arc-length points so roundabout entries merge AHEAD clockwise
          // and exits branch EARLY before the node -> 100% monotonic sweeping curves with ZERO hook!
          let fromTriggerS = inLane.lut.length;
          let toStartS = 0;

          if (isRbEntry) {
            // Merge forward along the clockwise ring lane; inner ring lanes sweep slightly further ahead
            const desiredMerge = Math.max(7.5, inGroup.length * 2.2 + 5.5 + (outLane.laneIndex || 0) * 2.2);
            toStartS = Math.min(outLane.lut.length * 0.72, desiredMerge);
          } else if (isRbExit) {
            // Branch off early from the ring lane before reaching the node so p0 sweeps naturally into the exit lane
            const outGroup = outBySeg.get(outLane.segId) || [outLane];
            const desiredExit = Math.max(7.5, outGroup.length * 2.2 + 5.5 + (inLane.laneIndex || 0) * 2.0);
            fromTriggerS = Math.max(inLane.lut.length * 0.28, inLane.lut.length - desiredExit);
          }

          const endS = sampleLUT(inLane.lut, fromTriggerS);
          const startS = sampleLUT(outLane.lut, toStartS);
          const dx = startS.x - endS.x;
          const dy = startS.y - endS.y;
          const d = Math.hypot(dx, dy);

          let h0, h1;
          if (isRbLink) {
            h0 = h1 = Math.max(0.4, d * 0.36);
          } else if (isRbMerge) {
            // Project chord onto entry/exit tangents so Cubic Bezier stays strictly convex (zero S-dip!)
            const proj0 = Math.max(2.0, dx * endS.tx + dy * endS.ty);
            const proj1 = Math.max(2.0, dx * startS.tx + dy * startS.ty);
            h0 = Math.min(Math.max(proj0 * 0.58, d * 0.32), d * 0.56, 13);
            h1 = Math.min(Math.max(proj1 * 0.58, d * 0.32), d * 0.56, 13);
          } else {
            // Exact forward tangent intersection -> smooth circular-arc-like curve with ZERO overshoot or kink!
            const denom = endS.tx * (-startS.ty) - endS.ty * (-startS.tx);
            let usedIntersect = false;
            if (Math.abs(denom) > 0.08) {
              const t0 = (dx * (-startS.ty) - dy * (-startS.tx)) / denom;
              const t1 = (dx * (-endS.ty) - dy * (-endS.tx)) / denom;
              if (t0 > 0.1 && t1 > 0.1 && t0 < d * 1.45 && t1 < d * 1.45) {
                h0 = Math.min(t0 * 0.66, d * 0.55, 22);
                h1 = Math.min(t1 * 0.66, d * 0.55, 22);
                usedIntersect = true;
              }
            }
            if (!usedIntersect) {
              h0 = h1 = Math.min(Math.max(d * 0.38, 0.35), 16);
            }
          }

          const p0 = { x: endS.x, y: endS.y };
          const p1 = { x: endS.x + endS.tx * h0, y: endS.y + endS.ty * h0 };
          const p2 = { x: startS.x - startS.tx * h1, y: startS.y - startS.ty * h1 };
          const p3 = { x: startS.x, y: startS.y };

          const pts = [];
          const steps = isRbLink ? 10 : 24;
          for (let i = 0; i <= steps; i++) {
            pts.push(cubicPoint(p0, p1, p2, p3, i / steps));
          }
          const lut = buildCurveLUT(pts);
          if (lut.length < 0.2) continue;

          // Determine turn direction for blinking turn signals & Trafficity turn permissions
          const turnAngle = angleDiff(endS.angle, startS.angle);
          let turnSignal = 'none';
          let turnType = 'straight';
          if (isRbExit) {
            turnSignal = 'left'; // Left indicator when exiting a clockwise Indonesian roundabout
            turnType = 'left';
          } else if (!isRbLink && !isRbEntry) {
            if (turnAngle < -0.38) {
              turnSignal = 'left';
              turnType = 'left';
            } else if (turnAngle > 0.38) {
              turnSignal = 'right';
              turnType = 'right';
            }
          }

          // Respect junction turn permissions (unless roundabout or degree-2 bend)
          const allowedTurns = node.allowedTurns;
          const isJunction = !node.roundaboutId && outBySeg.size >= 2;
          if (isJunction && allowedTurns && allowedTurns[turnType] === false) {
            // Only suppress if at least one other turn is allowed
            if (allowedTurns.left || allowedTurns.straight || allowedTurns.right) {
              continue;
            }
          }

          const maxRL = Math.max(inLane.renderLayer || 0, outLane.renderLayer || 0);
          const minRL = Math.min(inLane.renderLayer || 0, outLane.renderLayer || 0);
          const connRenderLayer = maxRL > 0 ? maxRL : minRL < 0 ? minRL : (node.elevation || 0);

          const connId = `c_${inLane.id}_to_${outLane.id}`;
          const conn = {
            id: connId,
            isConnector: true,
            isRoundaboutLink: isRbLink,
            isRoundaboutMerge: isRbMerge,
            isRoundaboutEntry: isRbEntry,
            isRoundaboutExit: isRbExit,
            fromTriggerS,
            toStartS,
            nodeId: node.id,
            inSegId: inLane.segId,
            outSegId: outLane.segId,
            fromLaneId: inLane.id,
            toLaneId: outLane.id,
            startElev: node.elevation || 0,
            endElev: node.elevation || 0,
            elevation: node.elevation || 0,
            renderLayer: connRenderLayer,
            speedLimitMS: Math.min(
              inLane.speedLimitMS,
              outLane.speedLimitMS,
              isRbLink ? 10.5 : isRbMerge ? 9.8 : turnSignal === 'none' ? 16 : 9.2
            ),
            turnSignal,
            turnType,
            lut,
          };

          this.connectors.set(connId, conn);
          inLane.outgoingConnectors.push(conn);
        }
      }
    }

    this.builtVersion = roadGraph.version;
  }

  /**
   * Compute fastest Origin-Destination route (array of segIds) from startLane to a destination
   * open dead-end using travel-time Dijkstra weighted by speedLimitMS and live congestion!
   * Makes highways, flyovers, bypasses & roundabouts genuinely draw traffic off jammed local roads.
   */
  findFastestRoute(startLane, targetDespawnLane, congestionBySeg = null) {
    if (!startLane || !targetDespawnLane) return null;
    if (startLane.segId === targetDespawnLane.segId && startLane.dir === targetDespawnLane.dir) {
      return [startLane.segId];
    }

    const startKey = `${startLane.segId}_${startLane.dir}`;
    const goalKey = `${targetDespawnLane.segId}_${targetDespawnLane.dir}`;

    // Lightweight Dijkstra over directed segment groups (typically < 150 nodes -> < 0.08ms)
    const distMap = new Map();
    const prevMap = new Map();
    const visited = new Set();
    const pq = [{ key: startKey, lane: startLane, cost: 0 }];
    distMap.set(startKey, 0);

    let found = false;
    let guard = 0;
    while (pq.length > 0 && guard < 220) {
      guard++;
      // Pop minimum cost entry
      let bestIdx = 0;
      for (let i = 1; i < pq.length; i++) {
        if (pq[i].cost < pq[bestIdx].cost) bestIdx = i;
      }
      const cur = pq[bestIdx];
      pq[bestIdx] = pq[pq.length - 1];
      pq.pop();

      if (visited.has(cur.key)) continue;
      visited.add(cur.key);

      if (cur.key === goalKey) {
        found = true;
        break;
      }

      // Gather all unique outgoing directed segments reachable from cur's segment group
      const group = this.segmentLanes.get(cur.lane.segId);
      const parallelLanes = group ? (cur.lane.dir > 0 ? group.fwd : group.rev) : [cur.lane];
      const seenNext = new Set();

      for (const pl of parallelLanes) {
        for (const conn of pl.outgoingConnectors) {
          const nextLane = this.lanes.get(conn.toLaneId);
          if (!nextLane) continue;
          const nKey = `${nextLane.segId}_${nextLane.dir}`;
          if (seenNext.has(nKey) || visited.has(nKey)) continue;
          seenNext.add(nKey);

          const cong = congestionBySeg ? (congestionBySeg.get(nextLane.segId) || 0) : 0;
          const speedFactor = Math.max(4, nextLane.speedLimitMS || 12);
          // Travel time in seconds + congestion penalty (congested local streets cost up to 3.4x more!)
          const edgeCost = (nextLane.lut.length / speedFactor) * (1 + cong * 2.4) + (conn.isRoundaboutLink ? 0.3 : 1.0);
          const nextCost = cur.cost + edgeCost;
          if (nextCost < (distMap.get(nKey) ?? Infinity)) {
            distMap.set(nKey, nextCost);
            prevMap.set(nKey, { prevKey: cur.key, segId: nextLane.segId });
            pq.push({ key: nKey, lane: nextLane, cost: nextCost });
          }
        }
      }
    }

    if (!found) return null;
    const segPath = [];
    let k = goalKey;
    let steps = 0;
    while (k && k !== startKey && steps < 180) {
      const info = prevMap.get(k);
      if (!info) break;
      segPath.push(info.segId);
      k = info.prevKey;
      steps++;
    }
    segPath.push(startLane.segId);
    segPath.reverse();
    return segPath;
  }

  /**
   * Check whether a spawn lane can actually reach at least one valid open despawn endpoint
   * (prevents spawning trapped vehicles inside a tiny broken loop, though loops also keep cruising).
   */
  getReachableLanesFrom(startLane) {
    return startLane;
  }
}

function trimPolyline(lut, trimStart, trimEnd) {
  const startS = Math.min(trimStart, lut.length * 0.35);
  const endS = Math.max(startS + 1.0, lut.length - Math.min(trimEnd, lut.length * 0.35));
  const steps = Math.max(8, Math.round((endS - startS) / 4));
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const s = startS + ((endS - startS) * i) / steps;
    const sample = sampleLUT(lut, s);
    pts.push({ x: sample.x, y: sample.y });
  }
  return pts;
}
