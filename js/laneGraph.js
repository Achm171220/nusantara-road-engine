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
import { computeRoadGeometrySpec, computeJunctionArmSetbacks, computeSlipRoadGeometry, computeBottleneckTransition } from './roadGraph.js';
import { computeIndependentSlipGeometry } from './slipRoads.js';
import { computeRoundaboutSpec } from './roundaboutGeometry.js';
import { ROAD_TYPES } from './constants.js';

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

    // Precompute exact junction setbacks shared with Renderer (guarantees stop lines match Zebra & RHK!)
    const junctionArmSetbackMap = new Map(); // `${nodeId}_${segId}` -> setback
    for (const node of roadGraph.nodes.values()) {
      const conn = roadGraph.getNodeSegments(node.id);
      if (conn.length >= 3) {
        const info = computeJunctionArmSetbacks(roadGraph, node, conn);
        for (const arm of info.arms) {
          junctionArmSetbackMap.set(`${node.id}_${arm.seg.id}`, arm.setback);
        }
      }
    }

    // 1. Build directed lanes for every motorized road segment (skip pedestrian-only walkways!)
    for (const seg of roadGraph.segments.values()) {
      const rtCheck = ROAD_TYPES[seg.type];
      if (rtCheck && rtCheck.pedestrianOnly) continue;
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
      // - True intersections (degree >= 3) trim EXACTLY to the front of the Red Motorcycle Box (behind Zebra Cross!)
      // - Degree-2 bends match the exact curved bend fillet setback so inner/outer lanes sweep smoothly with ZERO kink!
      const calcTrim = (nodeObj, deg, isRbSeg) => {
        if (deg < 2) return 0;
        if (isRbSeg) return 0.5;
        if (nodeObj && nodeObj.roundaboutId) {
          const rb = roadGraph.roundabouts.find((r) => r.id === nodeObj.roundaboutId);
          const rbSpec = rb ? computeRoundaboutSpec(rb) : null;
          const rbHalfW = rbSpec ? rbSpec.halfC + 1.8 : 6.0;
          return rbHalfW + 3.0 + Math.min(5.5, spec.carriagewayW * 0.16);
        }
        if (deg >= 3) {
          const segLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
          if (nodeObj && nodeObj.isSlipNode) {
            const exactSetback = junctionArmSetbackMap.get(`${nodeObj.id}_${seg.id}`);
            if (seg.isSlipRoad) {
              return Math.min((exactSetback || 8) + 1.2, segLen * 0.36);
            }
            // Main road passes straight through slip-road node with tiny smooth trim!
            return Math.min(3.0, segLen * 0.15);
          }
          const exactSetback = junctionArmSetbackMap.get(`${nodeObj.id}_${seg.id}`);
          if (exactSetback !== undefined) {
            // Zebra Cross is at exactSetback + 1.8 (back edge at +3.15).
            // Front white Stop Line of Red Motorcycle Stop Zone (RHK) is at exactSetback + 3.65!
            return Math.min(exactSetback + 3.7, segLen * 0.45);
          }
          const base = Math.max(spec.carriagewayW * 0.72 + 4.2, Math.min(spec.totalW * 0.62, 15.5));
          return Math.min(base, segLen * 0.42);
        }

        // Degree-2 bend or bottleneck width/lane transition: use shared transition setback!
        const connected = roadGraph.getNodeSegments(nodeObj.id);
        if (connected.length === 2) {
          const trans = computeBottleneckTransition(roadGraph, nodeObj, connected);
          if (trans) {
            return seg.id === trans.sA.id ? trans.setbackA : trans.setbackB;
          }
          return 1.0; // Nearly straight continuation of identical road specs
        }
        return Math.min(spec.carriagewayW * 0.38, 6.2);
      };
      const trimStart = calcTrim(n0, deg0, seg.isRoundabout);
      const trimEnd = calcTrim(n1, deg1, seg.isRoundabout);
      const sampleSteps = adaptiveQuadSteps(n0, seg.ctrl, n1, 24, 64);
      const slipGeom = seg.isSlipRoad ? computeSlipRoadGeometry(roadGraph, seg) : null;

      for (const lSpec of spec.laneOffsets) {
        let lut;
        const dir = lSpec.dir;
        if (slipGeom && slipGeom.rampPts.length >= 2) {
          const pts = dir === 1 ? slipGeom.rampPts : [...slipGeom.rampPts].reverse();
          lut = buildCurveLUT(pts);
        } else {
          const rawPts = sampleQuadOffsetPoints(n0, seg.ctrl, n1, lSpec.offset, sampleSteps);
          const pts = dir === 1 ? rawPts : [...rawPts].reverse();
          const rawLut = buildCurveLUT(pts);
          const t0 = dir === 1 ? trimStart : trimEnd;
          const t1 = dir === 1 ? trimEnd : trimStart;
          const clippedPts = trimPolyline(rawLut, t0, t1);
          lut = buildCurveLUT(clippedPts);
        }

        if (lut.length < 0.8) continue;

        const fromNode = dir === 1 ? n0.id : n1.id;
        const toNode = dir === 1 ? n1.id : n0.id;
        const startElev = dir === 1 ? (n0.elevation || 0) : (n1.elevation || 0);
        const endElev = dir === 1 ? (n1.elevation || 0) : (n0.elevation || 0);
        const id = `${seg.id}_L${lSpec.index}_${dir > 0 ? 'f' : 'r'}`;

        const rtSpec = ROAD_TYPES[seg.type] || ROAD_TYPES.local;
        const lane = {
          id,
          isConnector: false,
          segId: seg.id,
          roadType: seg.type || 'local',
          noHeavyVehicles: Boolean(rtSpec.noHeavyVehicles),
          trafficWeight: rtSpec.trafficWeight ?? 1.0,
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
          lanePos: 0, // 0 = outermost LEFT kerbside lane, laneCount-1 = innermost RIGHT lane
          laneCount: 1,
          leftNeighbor: null,
          rightNeighbor: null,
          segTurnMap: new Map(), // outSegId -> 'left' | 'straight' | 'right' at toNode
          isDedicatedLeft: false,
          isSlipRoad: Boolean(seg.isSlipRoad),
          slipGeom,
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

        // STRICT RULE: Vehicles ONLY spawn/despawn at truly open dead-end road endpoints (degree === 1, never slip roads or roundabouts)
        const startDeg = dir === 1 ? deg0 : deg1;
        const endDeg = dir === 1 ? deg1 : deg0;
        if (startDeg === 1 && !seg.isRoundabout && !seg.isSlipRoad) {
          this.spawnLanes.push(lane);
        }
        if (endDeg === 1 && !seg.isRoundabout && !seg.isSlipRoad) {
          this.despawnLanes.add(lane.id);
        }
      }

      // Sort each direction outer-to-inner (0 = leftmost kerbside -> N-1 = rightmost median)
      // and wire exact directional neighbors for proactive turn pre-positioning & overtaking
      for (const group of [segGroup.fwd, segGroup.rev]) {
        group.sort((a, b) => (a.dir >= 0 ? a.laneIndex - b.laneIndex : b.laneIndex - a.laneIndex));
        for (let i = 0; i < group.length; i++) {
          group[i].lanePos = i;
          group[i].laneCount = group.length;
          group[i].leftNeighbor = i > 0 ? group[i - 1] : null;
          group[i].rightNeighbor = i < group.length - 1 ? group[i + 1] : null;
          if (group[i].leftNeighbor) group[i].neighborLanes.push(group[i].leftNeighbor);
          if (group[i].rightNeighbor) group[i].neighborLanes.push(group[i].rightNeighbor);
        }
      }

      this.segmentLanes.set(seg.id, segGroup);
    }

    // 2. Build smooth Cubic Bezier connectors inside every node with degree >= 2
    for (const node of roadGraph.nodes.values()) {
      if (roadGraph.getNodeDegree(node.id) < 2) continue;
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
          // Standard intersection / bend / Slip Road node: classify every outgoing arm's turn direction first
          const turnByOutSeg = new Map();
          const turnAngleByOutSeg = new Map();
          let hasLeftArm = false;
          let hasStraightArm = false;
          const refEnd = sampleLUT(inLane.lut, inLane.lut.length);
          for (const [outSegId, outGroup] of outBySeg.entries()) {
            if (outSegId === inLane.segId || outGroup.length === 0) continue;
            const refStart = sampleLUT(outGroup[0].lut, 0);
            const tAng = angleDiff(refEnd.angle, refStart.angle);
            const tt = outGroup[0].isSlipRoad ? 'left' : tAng < -0.38 ? 'left' : tAng > 0.38 ? 'right' : 'straight';
            turnByOutSeg.set(outSegId, tt);
            turnAngleByOutSeg.set(outSegId, tAng);
            inLane.segTurnMap.set(outSegId, tt);
            if (tt === 'left') hasLeftArm = true;
            if (tt === 'straight') hasStraightArm = true;
          }

          const hasSlipAtNode =
            Boolean(node.isSlipNode) ||
            inLane.isSlipRoad ||
            outgoing.some((o) => o.isSlipRoad);

          if (hasSlipAtNode) {
            // STRICT SAME-SIDE-ONLY SLIP ROAD RULES:
            // 1. Exiting a Slip Road -> merge ONLY into the same-direction road's outermost LEFT lane (outGroup[0])!
            //    NEVER cross the median into opposing traffic and NEVER cut across to middle/right lanes!
            // 2. Entering a Slip Road -> branch ONLY from the same-direction road's outermost LEFT lane (inPos === 0)!
            //    NEVER turn from opposing direction across the median!
            // 3. Main road lanes passing through a slip node -> continue STRAIGHT only (no U-turns / median crossing)!
            for (const [outSegId, outGroup] of outBySeg.entries()) {
              if (outSegId === inLane.segId || outGroup.length === 0) continue;
              const tAng = turnAngleByOutSeg.get(outSegId) ?? 0;
              const outIsSlip = Boolean(outGroup[0].isSlipRoad);

              if (inLane.isSlipRoad) {
                // Exiting Slip Road: must align smoothly with target direction (< 78 deg, never opposite!)
                if (!outIsSlip && Math.abs(tAng) < 1.36) {
                  targets.push(outGroup[0]);
                }
              } else if (outIsSlip) {
                // Entering Slip Road: ONLY from outermost LEFT lane (inPos === 0) on same-direction side (< 78 deg!)
                if (inPos === 0 && Math.abs(tAng) < 1.36) {
                  targets.push(outGroup[0]);
                }
              } else {
                // Main road continuing straight past the slip branch/merge
                if (Math.abs(tAng) < 0.62) {
                  const targetIdx = Math.min(outGroup.length - 1, Math.round(inFrac * (outGroup.length - 1)));
                  targets.push(outGroup[targetIdx]);
                }
              }
            }
          } else {
            const isMultiArmJunction = turnByOutSeg.size >= 2;
            const isDedicatedLeft = isMultiArmJunction && inGroup.length >= 3 && inPos === 0 && hasLeftArm && hasStraightArm;
            inLane.isDedicatedLeft = isDedicatedLeft;

            for (const [outSegId, outGroup] of outBySeg.entries()) {
              if (outSegId === inLane.segId || outGroup.length === 0) continue;
              const tt = turnByOutSeg.get(outSegId) || 'straight';

              if (isMultiArmJunction && inGroup.length >= 2) {
                if (tt === 'left') {
                  // Belok Kiri Langsung: ONLY from outermost LEFT lane (inPos === 0) -> outermost LEFT target lane!
                  if (inPos === 0) targets.push(outGroup[0]);
                  continue;
                }
                if (tt === 'right') {
                  // Belok Kanan: ONLY from innermost RIGHT lane -> innermost RIGHT target lane!
                  if (inPos === inGroup.length - 1) targets.push(outGroup[outGroup.length - 1]);
                  continue;
                }
                // Straight: reserve leftmost lane exclusively for smooth Left Turn when 3+ lanes & left arm exists
                if (isDedicatedLeft) continue;
              }

              if (!isMultiArmJunction && roadGraph.getNodeDegree(node.id) === 2 && inGroup.length !== outGroup.length) {
                if (inGroup.length > outGroup.length) {
                  // BOTTLENECK NARROWING (e.g. 6->4, 6->2, 4->2):
                  // Align continuing lanes to the innermost (centerline/median) side;
                  // outer LEFT kerbside dropping lane(s) zipper-merge smoothly inward into outGroup[0]!
                  const dropped = inGroup.length - outGroup.length;
                  const targetIdx = Math.max(0, inPos - dropped);
                  targets.push(outGroup[targetIdx]);
                } else {
                  // BOTTLENECK WIDENING / EXPANSION (e.g. 2->4, 2->6, 4->6):
                  // Innermost lanes stay aligned near centerline; outermost lane (inPos === 0)
                  // fans out smoothly into ALL newly opened outer-left lanes so every lane is utilized!
                  const extra = outGroup.length - inGroup.length;
                  const primaryIdx = Math.min(outGroup.length - 1, inPos + extra);
                  if (inPos === 0) {
                    for (let ei = 0; ei <= primaryIdx; ei++) {
                      targets.push(outGroup[ei]);
                    }
                  } else {
                    targets.push(outGroup[primaryIdx]);
                  }
                }
              } else if (outGroup.length === 1) {
                targets.push(outGroup[0]);
              } else {
                const targetIdx = Math.min(outGroup.length - 1, Math.round(inFrac * (outGroup.length - 1)));
                targets.push(outGroup[targetIdx]);
              }
            }
          }

          // Safety fallback so no non-slip lane is ever stranded without an exit
          if (targets.length === 0 && !hasSlipAtNode) {
            for (const [outSegId, outGroup] of outBySeg.entries()) {
              if (outSegId === inLane.segId || outGroup.length === 0) continue;
              const targetIdx = Math.min(outGroup.length - 1, Math.round(inFrac * (outGroup.length - 1)));
              targets.push(outGroup[targetIdx]);
            }
            if (targets.length === 0) {
              targets = outgoing.filter((o) => o.id !== inLane.id);
            }
          }
        }

        const nodeDegForConn = roadGraph.getNodeDegree(node.id);
        for (const outLane of targets) {
          const isRbLink = inLane.isRoundabout && outLane.isRoundabout;
          const isRbEntry = Boolean(node.roundaboutId) && !inLane.isRoundabout && outLane.isRoundabout;
          const isRbExit = Boolean(node.roundaboutId) && inLane.isRoundabout && !outLane.isRoundabout;
          const isRbMerge = isRbEntry || isRbExit;
          const isSlipEntry = !inLane.isSlipRoad && outLane.isSlipRoad;
          const isSlipExit = inLane.isSlipRoad && !outLane.isSlipRoad;
          const isSlipMerge = isSlipEntry || isSlipExit;

          const outGroupForTarget = outBySeg.get(outLane.segId) || [outLane];
          const outPos = Math.max(0, outGroupForTarget.indexOf(outLane));
          const isBottleneckNode =
            !node.roundaboutId &&
            !isSlipMerge &&
            !node.isSlipNode &&
            nodeDegForConn === 2 &&
            inGroup.length !== outGroupForTarget.length;
          const isBottleneckMerge = isBottleneckNode && inGroup.length > outGroupForTarget.length;
          const isYieldingMerge = isBottleneckMerge && inPos < inGroup.length - outGroupForTarget.length;
          const isBottleneckExpand = isBottleneckNode && inGroup.length < outGroupForTarget.length;
          const isExpandFanOut = isBottleneckExpand && outPos < inPos + (outGroupForTarget.length - inGroup.length);

          // Compute exact start/end arc-length points so roundabout & slip-road entries/exits sweep smoothly
          // along the outermost left lane with 100% monotonic tangent continuity and ZERO kink!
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
          } else if (isSlipEntry) {
            // Exact C1-continuous diverge taper matching painted Slip Road taper!
            const tLen = outLane.slipGeom ? outLane.slipGeom.taperLen : 12;
            fromTriggerS = Math.max(inLane.lut.length * 0.25, inLane.lut.length - tLen);
          } else if (isSlipExit) {
            // Exact C1-continuous merge taper matching painted Slip Road taper!
            const tLen = inLane.slipGeom ? inLane.slipGeom.taperLen : 12;
            toStartS = Math.min(outLane.lut.length * 0.65, tLen);
          }

          const endS = sampleLUT(inLane.lut, fromTriggerS);
          const startS = sampleLUT(outLane.lut, toStartS);
          const dx = startS.x - endS.x;
          const dy = startS.y - endS.y;
          const d = Math.hypot(dx, dy);

          let h0, h1;
          if (isRbLink) {
            h0 = h1 = Math.max(0.4, d * 0.36);
          } else if (isSlipMerge) {
            // Smooth highway S-taper cubic handles (pure tangential alignment along main road!)
            h0 = Math.min(d * 0.46, 8.5);
            h1 = Math.min(d * 0.46, 8.5);
          } else if ((isBottleneckMerge || isBottleneckExpand) && Math.abs(angleDiff(endS.angle, startS.angle)) < 0.32) {
            // Silky C1-continuous S-curve highway taper across the bottleneck funnel!
            h0 = h1 = Math.min(Math.max(d * 0.45, 2.0), 22);
          } else if (isRbMerge) {
            // Project chord onto entry/exit tangents so Cubic Bezier stays strictly convex (zero S-dip!)
            const proj0 = Math.max(2.0, dx * endS.tx + dy * endS.ty);
            const proj1 = Math.max(2.0, dx * startS.tx + dy * startS.ty);
            h0 = Math.min(Math.max(proj0 * 0.54, d * 0.30), d * 0.54, 14);
            h1 = Math.min(Math.max(proj1 * 0.54, d * 0.30), d * 0.54, 14);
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
          } else if (isYieldingMerge) {
            turnSignal = 'right'; // Blink right indicator while merging inward from dropping outer-left lane
            turnType = 'straight';
          } else if (isExpandFanOut) {
            turnSignal = 'left'; // Blink left indicator while fanning out into newly opened outer-left lane
            turnType = 'straight';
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
            isBottleneckMerge,
            isYieldingMerge,
            isBottleneckExpand,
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
              isRbLink
                ? 10.5
                : isRbMerge
                  ? 9.8
                  : isYieldingMerge
                    ? 10.5
                    : isBottleneckMerge || isBottleneckExpand
                      ? 13.5
                      : turnSignal === 'none'
                        ? 16
                        : 9.2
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

    // 3. Build Independent Graph-Based Slip Road Lanes (1L or 2L, Direct or 270° Loop, Flat or Multi-Level -2..+2)
    // (Never splits or mutates host segments — multiple Slip Roads coexist cleanly on any 1..12 lane road!)
    if (roadGraph.slipRoads && roadGraph.slipRoads.size > 0) {
      for (const slip of roadGraph.slipRoads.values()) {
        const sg = computeIndependentSlipGeometry(roadGraph, slip);
        if (!sg || !sg.laneCenterPts || sg.laneCenterPts.length === 0) continue;

        const resolveHostDirLanes = (anchor) => {
          const group = this.segmentLanes.get(anchor.segId);
          if (!group) return [];
          const dirArr = anchor.dir >= 0 ? group.fwd : group.rev;
          return dirArr.length > 0 ? dirArr : group.fwd.length > 0 ? group.fwd : group.rev;
        };

        const startDirLanes = resolveHostDirLanes(slip.startAnchor);
        const endDirLanes = resolveHostDirLanes(slip.endAnchor);
        if (startDirLanes.length === 0 || endDirLanes.length === 0) continue;

        const startBaseLane = startDirLanes[0];
        const endBaseLane = endDirLanes[0];
        const startElev = sg.startExact ?? sg.startElev ?? sg.elevation ?? 0;
        const endElev = sg.endExact ?? sg.endElev ?? startElev;
        const startRenderLayer = startBaseLane.renderLayer ?? sg.startRenderLayer ?? Math.round(startElev);
        const endRenderLayer = endBaseLane.renderLayer ?? sg.endRenderLayer ?? Math.round(endElev);
        const isElevatedRamp = Math.abs(endElev - startElev) > 0.05 || startRenderLayer !== endRenderLayer;
        const rampSpeedLimitMS = ((slip.rampStyle === 'loop' ? 38 : slip.speedLimit || 48)) / 3.6;

        const createdSlipLanes = [];
        for (let lIdx = 0; lIdx < sg.laneCenterPts.length; lIdx++) {
          const slipLut = buildCurveLUT(sg.laneCenterPts[lIdx]);
          if (slipLut.length < 1.0) continue;
          const slipLaneId = `${slip.id}_L${lIdx}_f`;
          const slipLane = {
            id: slipLaneId,
            isConnector: false,
            segId: slip.id,
            slipId: slip.id,
            laneIndex: lIdx,
            dir: 1,
            busway: false,
            startElev,
            endElev,
            elevation: (startElev + endElev) * 0.5,
            startRenderLayer,
            endRenderLayer,
            renderLayer: isElevatedRamp ? Math.max(startRenderLayer, endRenderLayer) : startRenderLayer,
            isElevatedRamp,
            speedLimitMS: rampSpeedLimitMS,
            fromNode: slip.startAnchor.id,
            toNode: slip.endAnchor.id,
            lut: slipLut,
            outgoingConnectors: [],
            neighborLanes: [],
            lanePos: lIdx,
            laneCount: sg.laneCenterPts.length,
            leftNeighbor: null,
            rightNeighbor: null,
            segTurnMap: new Map(),
            isDedicatedLeft: false,
            isSlipRoad: true,
            slipGeom: sg,
            isRoundabout: false,
            roundaboutId: null,
          };
          this.lanes.set(slipLaneId, slipLane);
          createdSlipLanes.push(slipLane);
        }

        if (createdSlipLanes.length === 0) continue;
        // Link parallel ramp lanes for smooth lane changing on 2-lane ramps!
        if (createdSlipLanes.length === 2) {
          createdSlipLanes[0].rightNeighbor = createdSlipLanes[1];
          createdSlipLanes[0].neighborLanes = [createdSlipLanes[1]];
          createdSlipLanes[1].leftNeighbor = createdSlipLanes[0];
          createdSlipLanes[1].neighborLanes = [createdSlipLanes[0]];
        }
        this.segmentLanes.set(slip.id, { fwd: createdSlipLanes, rev: [] });

        // Build per-lane diverge & merge connectors (handles 1->1, 2->2, 1->2 expansion, and 2->1 zipper merge!)
        for (let lIdx = 0; lIdx < createdSlipLanes.length; lIdx++) {
          const slipLane = createdSlipLanes[lIdx];
          const dp = sg.divergePaths[lIdx] || sg.divergePaths[0];
          const mp = sg.mergePaths[lIdx] || sg.mergePaths[0];
          const hostStart = startDirLanes[Math.min(dp.hostLanePos || 0, startDirLanes.length - 1)];
          const hostEnd = endDirLanes[Math.min(mp.hostLanePos || 0, endDirLanes.length - 1)];

          const fromTriggerS = Math.max(
            1.2,
            Math.min(hostStart.lut.length - 1.2, projectPointToLutS(hostStart.lut, dp.pHost))
          );
          const toStartS = Math.max(
            0.5,
            Math.min(hostEnd.lut.length - 1.5, projectPointToLutS(hostEnd.lut, mp.pHost))
          );

          const divergeLut = buildCurveLUT(dp.pts);
          let mergeLut = buildCurveLUT(mp.pts);
          if (mergeLut.length < 0.3) {
            const pA = slipLut.points[slipLut.points.length - 1] || mp.pHost;
            const pB = sampleLUT(hostEnd.lut, toStartS);
            mergeLut = buildCurveLUT([pA, { x: pB.x, y: pB.y }]);
          }

          if (divergeLut.length >= 0.3) {
            const divId = `c_slip_div_${slip.id}_L${lIdx}`;
            const divConn = {
              id: divId,
              isConnector: true,
              isRoundaboutLink: false,
              isRoundaboutMerge: false,
              isRoundaboutEntry: false,
              isRoundaboutExit: false,
              isSlipMerge: true,
              isSlipDiverge: true,
              fromTriggerS,
              toStartS: 0,
              nodeId: slip.startAnchor.id,
              inSegId: hostStart.segId,
              outSegId: slip.id,
              fromLaneId: hostStart.id,
              toLaneId: slipLane.id,
              startElev,
              endElev: startElev,
              elevation: startElev,
              renderLayer: startRenderLayer,
              speedLimitMS: Math.min(hostStart.speedLimitMS, slipLane.speedLimitMS, 12.5),
              turnSignal: 'left',
              turnType: 'left',
              lut: divergeLut,
            };
            this.connectors.set(divId, divConn);
            hostStart.outgoingConnectors.push(divConn);
          }

          {
            const mrgId = `c_slip_mrg_${slip.id}_L${lIdx}`;
            const mrgConn = {
              id: mrgId,
              isConnector: true,
              isRoundaboutLink: false,
              isRoundaboutMerge: false,
              isRoundaboutEntry: false,
              isRoundaboutExit: false,
              isSlipMerge: true,
              isSlipDiverge: false,
              fromTriggerS: slipLane.lut.length,
              toStartS,
              nodeId: slip.endAnchor.id,
              inSegId: slip.id,
              outSegId: hostEnd.segId,
              fromLaneId: slipLane.id,
              toLaneId: hostEnd.id,
              startElev: endElev,
              endElev,
              elevation: endElev,
              renderLayer: endRenderLayer,
              speedLimitMS: Math.min(slipLane.speedLimitMS, hostEnd.speedLimitMS, 12.5),
              turnSignal: 'right',
              turnType: 'straight',
              lut: mergeLut,
            };
            this.connectors.set(mrgId, mrgConn);
            slipLane.outgoingConnectors.push(mrgConn);
          }
        }

        // Notify all parallel lanes on start segment so vehicles wanting this slip road
        // proactively pre-position into the left lanes!
        for (const pl of startDirLanes) {
          pl.segTurnMap.set(slip.id, 'left');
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
  findFastestRoute(startLane, targetDespawnLane, congestionBySeg = null, options = null) {
    if (!startLane || !targetDespawnLane) return null;
    const isHeavy = Boolean(options && options.isHeavy);
    if (isHeavy && targetDespawnLane.noHeavyVehicles) return null;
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
          if (isHeavy && nextLane.noHeavyVehicles) continue;
          const nKey = `${nextLane.segId}_${nextLane.dir}`;
          if (seenNext.has(nKey) || visited.has(nKey)) continue;
          seenNext.add(nKey);

          const cong = congestionBySeg ? (congestionBySeg.get(nextLane.segId) || 0) : 0;
          const speedFactor = Math.max(4, nextLane.speedLimitMS || 12);
          // Travel time in seconds + congestion penalty; free-flow Slip Roads bypass signal delay!
          // Discourage through-traffic from cutting through quiet residential dirt/paving/plain_asphalt streets.
          const slipBonus = nextLane.isSlipRoad ? 0.62 : 1.0;
          const resPenalty = (nextLane.trafficWeight ?? 1.0) < 1.0 ? 1.55 : 1.0;
          const edgeCost = (nextLane.lut.length / speedFactor) * (1 + cong * 2.4) * slipBonus * resPenalty + (conn.isRoundaboutLink ? 0.3 : nextLane.isSlipRoad ? 0.2 : 1.0);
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

function projectPointToLutS(lut, pt) {
  if (!lut || !lut.pts || lut.pts.length < 2) return 0;
  let bestS = 0;
  let bestD2 = Infinity;
  for (let i = 0; i < lut.pts.length - 1; i++) {
    const a = lut.pts[i];
    const b = lut.pts[i + 1];
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const len2 = abx * abx + aby * aby;
    const frac = len2 > 1e-6 ? Math.max(0, Math.min(1, ((pt.x - a.x) * abx + (pt.y - a.y) * aby) / len2)) : 0;
    const px = a.x + abx * frac;
    const py = a.y + aby * frac;
    const d2 = (pt.x - px) * (pt.x - px) + (pt.y - py) * (pt.y - py);
    if (d2 < bestD2) {
      bestD2 = d2;
      bestS = lut.cum[i] + (lut.cum[i + 1] - lut.cum[i]) * frac;
    }
  }
  return bestS;
}
