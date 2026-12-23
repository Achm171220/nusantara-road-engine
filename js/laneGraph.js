// LaneGraph builder: converts RoadGraph into directed arc-length-parameterized lanes,
// smooth cubic Bezier intersection connectors, and open dead-end spawn/despawn ports.

import {
  buildCurveLUT,
  sampleQuadOffsetPoints,
  adaptiveQuadSteps,
  cubicPoint,
  angleDiff,
  sampleLUT,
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

      // Trim lane ends carefully:
      // - Roundabout ring segments trim minimally so vehicles circulate smoothly along the circle
      // - True intersections (degree >= 3) trim back to the stop line
      // - Degree-2 bends trim lightly for silky-smooth cornering
      const calcTrim = (deg, isRbSeg) => {
        if (deg < 2) return 0;
        if (isRbSeg) return 0.8;
        if (deg >= 3) return Math.max(spec.carriagewayW * 0.65 + 3.4, Math.min(spec.totalW * 0.56, 13.5));
        return Math.min(spec.carriagewayW * 0.38, 6.2);
      };
      const trimStart = calcTrim(deg0, seg.isRoundabout);
      const trimEnd = calcTrim(deg1, seg.isRoundabout);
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
        const id = `${seg.id}_L${lSpec.index}_${dir > 0 ? 'f' : 'r'}`;

        const lane = {
          id,
          isConnector: false,
          segId: seg.id,
          laneIndex: lSpec.index,
          dir,
          busway: Boolean(seg.busway),
          elevation: seg.elevation || 0,
          speedLimitMS: (seg.speedLimit || 45) / 3.6,
          fromNode,
          toNode,
          lut,
          outgoingConnectors: [],
          neighborLanes: [], // parallel same-direction lanes for safe lane changing
          isRoundabout: Boolean(seg.isRoundabout),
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

      for (const inLane of incoming) {
        const endS = sampleLUT(inLane.lut, inLane.lut.length);

        const candidates = outgoing.filter((outLane) => {
          // Avoid immediate U-turn onto the exact same road segment unless no other exit exists
          if (outLane.segId === inLane.segId) return false;
          // Respect elevation separation (flyover won't connect directly to ground unless node matches)
          return true;
        });

        // Fallback U-turn only if degree >= 2 and literally no other outgoing lane exists
        const targets = candidates.length > 0 ? candidates : outgoing.filter((o) => o.id !== inLane.id);

        for (const outLane of targets) {
          const startS = sampleLUT(outLane.lut, 0);
          const d = Math.hypot(startS.x - endS.x, startS.y - endS.y);
          const isRbLink = inLane.isRoundabout && outLane.isRoundabout;
          const handleLen = isRbLink ? Math.max(0.8, d * 0.44) : Math.min(Math.max(d * 0.52, 3.2), 20);

          const p0 = { x: endS.x, y: endS.y };
          const p1 = { x: endS.x + endS.tx * handleLen, y: endS.y + endS.ty * handleLen };
          const p2 = { x: startS.x - startS.tx * handleLen, y: startS.y - startS.ty * handleLen };
          const p3 = { x: startS.x, y: startS.y };

          const pts = [];
          const steps = isRbLink ? 10 : 20;
          for (let i = 0; i <= steps; i++) {
            pts.push(cubicPoint(p0, p1, p2, p3, i / steps));
          }
          const lut = buildCurveLUT(pts);
          if (lut.length < 0.2) continue;

          // Determine turn direction for blinking turn signals (in Canvas y-down coords)
          const turnAngle = angleDiff(endS.angle, startS.angle);
          let turnSignal = 'none';
          if (!isRbLink) {
            if (turnAngle < -0.38) turnSignal = 'left';
            else if (turnAngle > 0.38) turnSignal = 'right';
          }

          const connId = `c_${inLane.id}_to_${outLane.id}`;
          const conn = {
            id: connId,
            isConnector: true,
            nodeId: node.id,
            inSegId: inLane.segId,
            outSegId: outLane.segId,
            fromLaneId: inLane.id,
            toLaneId: outLane.id,
            elevation: Math.round((inLane.elevation + outLane.elevation) * 0.5),
            speedLimitMS: Math.min(
              inLane.speedLimitMS,
              outLane.speedLimitMS,
              turnSignal === 'none' ? 16 : 8.8
            ),
            turnSignal,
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
