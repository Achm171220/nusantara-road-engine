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
  quadTangent,
  quadLength,
  cubicPoint,
  cubicTangent,
  closestPointOnQuad,
  splitQuad,
  findQuadIntersections,
  clamp,
} from './geometry.js';
import {
  computeRoundaboutSpec,
  evalRoundaboutParam,
  worldToRoundaboutTheta,
  computeRoundaboutArcCtrl,
} from './roundaboutGeometry.js';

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
  const isPed = seg.type === 'pedestrian';
  const lanes = isPed ? 1 : Math.max(1, Math.min(12, seg.lanes || 2));
  const lw = isPed ? 1.6 : clamp(Number(seg.laneWidth) || LANE_WIDTH, 2.8, 4.8);
  const laneDirs = Array.isArray(seg.laneDirs) && seg.laneDirs.length === lanes
    ? seg.laneDirs
    : defaultLaneDirs(lanes, seg.direction || 'both');

  const hasMedian = !isPed && Boolean(seg.median && lanes >= 2 && laneDirs.includes(1) && laneDirs.includes(-1));
  const medianW = hasMedian ? MEDIAN_WIDTH : 0;
  const shoulderW = !isPed && seg.shoulder ? SHOULDER_WIDTH : 0;
  const sidewalkW = isPed ? 0.35 : (seg.sidewalk ? SIDEWALK_WIDTH : 0);

  const carriagewayW = lanes * lw + medianW;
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
      offset: cursor + lw * 0.5,
      width: lw,
    });
    cursor += lw;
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

/**
 * Shared exact junction arm setback calculation used by BOTH Renderer and LaneGraph.
 * Ensures Zebra Cross, Red Motorcycle Stop Zone (RHK), Yellow Box, and Vehicle Stop Lines
 * align to the millimeter on T, Y, +, skewed X, and 5-way+ Perlimaan intersections.
 */
export function computeJunctionArmSetbacks(roadGraph, node, connected) {
  let maxCarriage = 8;
  for (const s of connected) {
    const sp = computeRoadGeometrySpec(s);
    if (sp.carriagewayW > maxCarriage) maxCarriage = sp.carriagewayW;
  }

  const arms = connected.map((s) => {
    const isStart = s.n0 === node.id;
    const n0 = roadGraph.nodes.get(s.n0);
    const n1 = roadGraph.nodes.get(s.n1);
    const tan = n0 && n1 ? quadTangent(n0, s.ctrl, n1, isStart ? 0.03 : 0.97) : { x: 1, y: 0 };
    const dir = isStart ? tan : { x: -tan.x, y: -tan.y };
    const angle = Math.atan2(dir.y, dir.x);
    const sp = computeRoadGeometrySpec(s);
    const segLen = n0 && n1 ? Math.max(1, dist(n0.x, n0.y, n1.x, n1.y)) : 40;
    return {
      seg: s,
      dir,
      norm: { x: -dir.y, y: dir.x },
      angle,
      halfC: sp.carriagewayW * 0.5,
      halfP: sp.pavedW * 0.5,
      halfT: sp.totalW * 0.5,
      isStart,
      isRoundabout: Boolean(s.isRoundabout),
      segLen,
      setback: 8,
    };
  });
  arms.sort((a, b) => a.angle - b.angle);

  const apronR = maxCarriage * 0.58;
  const multiArmBoost = arms.length >= 5 ? 1.18 : 1.0;
  const baseSetback = node.roundaboutId
    ? Math.max(apronR + 2.2, maxCarriage * 0.65)
    : Math.max(apronR + 3.4, maxCarriage * 0.78) * multiArmBoost;

  const hasSlipArm = arms.some((a) => Boolean(a.seg.isSlipRoad));
  const isSlipJunction = !node.roundaboutId && (Boolean(node.isSlipNode) || (hasSlipArm && node.signalMode === 'priority'));

  if (node.roundaboutId) {
    let rbHalfP = 5.5;
    let maxApproachHalfC = 3.5;
    for (const a of arms) {
      if (a.isRoundabout) rbHalfP = Math.max(rbHalfP, a.halfP);
      else maxApproachHalfC = Math.max(maxApproachHalfC, a.halfC);
    }
    for (const a of arms) {
      if (a.isRoundabout) {
        a.setback = Math.min(Math.max(8.4, maxApproachHalfC + 4.6), a.segLen * 0.44);
      } else {
        a.setback = Math.min(rbHalfP + 4.4 + Math.min(6.8, a.halfC * 0.44), a.segLen * 0.42);
      }
    }
  } else if (isSlipJunction) {
    // Slip Road merge/branch node: keep main road tight & continuous, trim slip arm cleanly to main road edge!
    let maxMainHalfP = 5.0;
    for (const a of arms) {
      if (!a.seg.isSlipRoad) maxMainHalfP = Math.max(maxMainHalfP, a.halfP);
    }
    for (const a of arms) {
      if (a.seg.isSlipRoad) {
        a.setback = Math.min(maxMainHalfP + 2.6, a.segLen * 0.34);
      } else {
        a.setback = Math.min(Math.max(6.0, maxMainHalfP * 0.62), a.segLen * 0.25);
      }
    }
  } else {
    for (const a of arms) {
      a.setback = Math.min(baseSetback, a.segLen * 0.40);
    }
  }

  // Exact sweeping corner fillet clearance for every adjacent turning arm pair (T, Y, +, skewed X, Perlimaan)
  // Computes true per-arm curb intersection distance + generous width-aware turning radius so vehicles
  // turn smoothly between roads of DIFFERENT widths (e.g. 4-6 lane Arteri <-> 2 lane Lokal)!
  if (!isSlipJunction) {
    for (let i = 0; i < arms.length; i++) {
      const a = arms[i];
      const b = arms[(i + 1) % arms.length];
      let delta = b.angle - a.angle;
      if (delta <= 0) delta += Math.PI * 2;
      if (delta < 2.45 && !(a.isRoundabout && b.isRoundabout)) {
        const sinD = Math.max(0.22, Math.sin(delta));
        const cosD = Math.cos(delta);
        const halfAng = Math.max(0.24, delta * 0.5);
        const widthDiff = Math.abs(a.halfP - b.halfP);
        // Generous sweeping turning radius (wider when road widths differ so buses/trucks exit cleanly)
        const turnRadius = Math.min(11.5, 6.2 + widthDiff * 0.58);
        const filletArmLen = turnRadius / Math.tan(halfAng);

        // Exact distance from junction center along each arm to the theoretical curb-line corner vertex
        const cornerDistA = Math.max(0, (b.halfT + a.halfT * cosD) / sinD);
        const cornerDistB = Math.max(0, (a.halfT + b.halfT * cosD) / sinD);

        const neededA = cornerDistA + filletArmLen;
        const neededB = cornerDistB + filletArmLen;

        const maxAllowA = Math.min(Math.max(baseSetback * 2.5, 26), a.segLen * 0.44);
        const maxAllowB = Math.min(Math.max(baseSetback * 2.5, 26), b.segLen * 0.44);
        if (!a.isRoundabout) a.setback = Math.max(a.setback, Math.min(maxAllowA, neededA));
        if (!b.isRoundabout) b.setback = Math.max(b.setback, Math.min(maxAllowB, neededB));
      }
    }
  }

  return { arms, maxCarriage, baseSetback, isSlipJunction };
}

/**
 * Shared Bottleneck / Width-Transition Geometry Helper for degree-2 nodes where two
 * road segments of different lane counts, widths, or median types meet (e.g. 6 -> 4, 6 -> 2, 2 -> 6).
 * Used identically by LaneGraph (smooth S-curve merge/fan-out connectors) and GameRenderer
 * (tapered asphalt funnel, curb lines, chevron gore hatching, and merge arrows).
 */
export function computeBottleneckTransition(roadGraph, node, connected) {
  if (!connected || connected.length !== 2 || node.roundaboutId) return null;
  const sA = connected[0];
  const sB = connected[1];
  if (sA.isSlipRoad || sB.isSlipRoad) return null;
  const n0a = roadGraph.nodes.get(sA.n0);
  const n1a = roadGraph.nodes.get(sA.n1);
  const n0b = roadGraph.nodes.get(sB.n0);
  const n1b = roadGraph.nodes.get(sB.n1);
  if (!n0a || !n1a || !n0b || !n1b) return null;

  const isStartA = sA.n0 === node.id;
  const isStartB = sB.n0 === node.id;
  const tanA0 = quadTangent(n0a, sA.ctrl, n1a, isStartA ? 0.02 : 0.98);
  const tanB0 = quadTangent(n0b, sB.ctrl, n1b, isStartB ? 0.02 : 0.98);
  const dirA0 = isStartA ? tanA0 : { x: -tanA0.x, y: -tanA0.y };
  const dirB0 = isStartB ? tanB0 : { x: -tanB0.x, y: -tanB0.y };
  const dot = Math.max(-1, Math.min(1, dirA0.x * dirB0.x + dirA0.y * dirB0.y));
  const theta = Math.acos(dot);

  const spA = computeRoadGeometrySpec(sA);
  const spB = computeRoadGeometrySpec(sB);
  const lenA = Math.max(1, dist(n0a.x, n0a.y, n1a.x, n1a.y));
  const lenB = Math.max(1, dist(n0b.x, n0b.y, n1b.x, n1b.y));

  const widthDiff = Math.abs(spA.pavedW - spB.pavedW);
  const laneDiff = Math.abs(spA.lanes - spB.lanes);
  const medianDiff = spA.hasMedian !== spB.hasMedian;
  const isBottleneck = widthDiff >= 0.85 || laneDiff >= 1 || medianDiff;
  const isStraight = theta > Math.PI - 0.14;

  if (!isBottleneck && theta > Math.PI - 0.08) return null;

  const maxHalfP = Math.max(spA.pavedW, spB.pavedW) * 0.5;
  const maxHalfT = Math.max(spA.totalW, spB.totalW) * 0.5;

  let bendDesired = 0;
  if (theta <= Math.PI - 0.08) {
    const halfTheta = Math.max(0.28, theta * 0.5);
    const minInner = maxHalfT / Math.tan(halfTheta);
    bendDesired = Math.max(maxHalfP * 1.45 + 3.2, minInner + maxHalfP * 0.45 + 1.8);
  }

  let taperDesired = 0;
  if (isBottleneck) {
    // Realistic highway bottleneck funnel length proportional to lane & width difference
    taperDesired = Math.min(28, Math.max(10.5, widthDiff * 1.55 + laneDiff * 2.4 + (medianDiff ? 3.5 : 0)));
  }

  const desiredBase = Math.max(bendDesired, taperDesired);
  // Allocate slightly more taper length on the wider arm so narrowing feels natural & gradual
  const aIsWider = spA.pavedW > spB.pavedW + 0.2 || (Math.abs(spA.pavedW - spB.pavedW) <= 0.2 && spA.lanes > spB.lanes);
  const bIsWider = spB.pavedW > spA.pavedW + 0.2 || (Math.abs(spA.pavedW - spB.pavedW) <= 0.2 && spB.lanes > spA.lanes);
  const desiredA = isBottleneck && isStraight ? desiredBase * (aIsWider ? 1.18 : bIsWider ? 0.82 : 1.0) : desiredBase;
  const desiredB = isBottleneck && isStraight ? desiredBase * (bIsWider ? 1.18 : aIsWider ? 0.82 : 1.0) : desiredBase;

  const setbackA = Math.min(desiredA, lenA * 0.42);
  const setbackB = Math.min(desiredB, lenB * 0.42);
  if (setbackA < 1.5 || setbackB < 1.5) return null;

  return {
    isBottleneck,
    isStraight,
    theta,
    sA,
    sB,
    spA,
    spB,
    lenA,
    lenB,
    setbackA,
    setbackB,
    setback: Math.max(setbackA, setbackB),
    wideSegId: aIsWider ? sA.id : bIsWider ? sB.id : null,
    narrowSegId: aIsWider ? sB.id : bIsWider ? sA.id : null,
    widthDiff,
    laneDiff,
  };
}

/**
 * SINGLE SOURCE OF TRUTH for Engineered 1-Lane Slip Road Geometry (Highway Ramp Design):
 * Produces C1-continuous Cubic Bezier centerline, outer/inner curbs, 14m gradual diverge & merge
 * tapers, painted gore noses, and exact leftmost-lane-to-leftmost-lane vehicle trajectory.
 * Used identically by GameRenderer, LaneGraph, TrafficSimulation, and Live Build Preview!
 */
export function computeSlipRoadGeometry(roadGraph, seg) {
  const n0 = roadGraph.nodes.get(seg.n0);
  const n1 = roadGraph.nodes.get(seg.n1);
  if (!n0 || !n1) return null;

  const dxChord = n1.x - n0.x;
  const dyChord = n1.y - n0.y;
  const rawChord = Math.hypot(dxChord, dyChord);
  if (rawChord < 4) return null;
  const chordDir = { x: dxChord / rawChord, y: dyChord / rawChord };

  // Helper: find main road tangent & carriageway half-width at a slip node aligned with desired travel direction
  const inspectEnd = (node, towardVec) => {
    const connected = roadGraph.getNodeSegments(node.id).filter((s) => s.id !== seg.id && !s.isSlipRoad);
    if (connected.length === 0) {
      return {
        dir: { ...towardVec },
        halfC: 0,
        halfP: 0,
        asphalt: (ROAD_TYPES[seg.type] || ROAD_TYPES.arterial).asphalt,
        hasMain: false,
      };
    }
    // Pick the widest main road segment at this node
    let mainSeg = connected[0];
    let bestW = 0;
    for (const s of connected) {
      const sp = computeRoadGeometrySpec(s);
      if (sp.carriagewayW >= bestW) {
        bestW = sp.carriagewayW;
        mainSeg = s;
      }
    }
    const s0 = roadGraph.nodes.get(mainSeg.n0);
    const s1 = roadGraph.nodes.get(mainSeg.n1);
    const isStart = mainSeg.n0 === node.id;
    const rawTan = s0 && s1 ? quadTangent(s0, mainSeg.ctrl, s1, isStart ? 0.03 : 0.97) : towardVec;
    const dot = rawTan.x * towardVec.x + rawTan.y * towardVec.y;
    const dir = dot >= 0 ? rawTan : { x: -rawTan.x, y: -rawTan.y };
    const sp = computeRoadGeometrySpec(mainSeg);
    const preset = ROAD_TYPES[mainSeg.type] || ROAD_TYPES.arterial;
    return {
      dir,
      halfC: sp.carriagewayW * 0.5,
      halfP: sp.pavedW * 0.5,
      asphalt: preset.asphalt,
      hasMain: true,
    };
  };

  const endA = inspectEnd(n0, chordDir);
  const endB = inspectEnd(n1, chordDir);
  const dirA = endA.dir;
  const dirB = endB.dir;

  // In Canvas y-down coordinates, driver's LEFT normal for travel direction T=(tx,ty) is (ty, -tx)
  const leftA = { x: dirA.y, y: -dirA.x };
  const leftB = { x: dirB.y, y: -dirB.x };

  const slipHalfC = LANE_WIDTH * 0.5; // 1.75m (strictly 1 lane)
  const slipHalfP = slipHalfC + 0.55; // 2.30m paved edge

  // Exact tangent points RIGHT OUTSIDE the main road outer curb (0.00m seam, ZERO intrusion into main road!)
  const pRamp0 = {
    x: n0.x + leftA.x * (endA.halfC + slipHalfC),
    y: n0.y + leftA.y * (endA.halfC + slipHalfC),
  };
  const pRamp3 = {
    x: n1.x + leftB.x * (endB.halfC + slipHalfC),
    y: n1.y + leftB.y * (endB.halfC + slipHalfC),
  };

  // Compute optimal C1-tangential Cubic Bezier control points (pRamp1, pRamp2)
  const rDx = pRamp3.x - pRamp0.x;
  const rDy = pRamp3.y - pRamp0.y;
  const rChord = Math.max(4, Math.hypot(rDx, rDy));
  let h0 = clamp(rChord * 0.36, 4, 26);
  let h1 = h0;
  const denom = dirA.x * (-dirB.y) - dirA.y * (-dirB.x);
  if (Math.abs(denom) > 0.12) {
    const t = (rDx * (-dirB.y) - rDy * (-dirB.x)) / denom;
    const u = (rDx * (-dirA.y) - rDy * (-dirA.x)) / denom;
    if (t > 2 && u > 2 && t < rChord * 1.65 && u < rChord * 1.65) {
      // Circular-arc optimal cubic Bezier kappa (~0.58) -> smooth constant-radius feel!
      h0 = clamp(t * 0.58, 3.5, rChord * 0.62);
      h1 = clamp(u * 0.58, 3.5, rChord * 0.62);
    }
  }
  const pRamp1 = { x: pRamp0.x + dirA.x * h0, y: pRamp0.y + dirA.y * h0 };
  const pRamp2 = { x: pRamp3.x - dirB.x * h1, y: pRamp3.y - dirB.y * h1 };

  // Sample main curved 1-lane ramp centerline + left/right curb polylines
  const rampSteps = 32;
  const rampPts = [];
  const outerCurbPts = []; // driver's LEFT outer curb of Slip Road
  const innerCurbPts = []; // driver's RIGHT inner curb of Slip Road (faces intersection corner)
  for (let i = 0; i <= rampSteps; i++) {
    const t = i / rampSteps;
    const p = cubicPoint(pRamp0, pRamp1, pRamp2, pRamp3, t);
    const tan = cubicTangent(pRamp0, pRamp1, pRamp2, pRamp3, t);
    const lN = { x: tan.y, y: -tan.x };
    rampPts.push({ x: p.x, y: p.y, tx: tan.x, ty: tan.y, lx: lN.x, ly: lN.y });
    outerCurbPts.push({ x: p.x + lN.x * slipHalfC, y: p.y + lN.y * slipHalfC });
    innerCurbPts.push({ x: p.x - lN.x * slipHalfC, y: p.y - lN.y * slipHalfC });
  }

  // Gradual 14m Highway Diverge Taper (Road A leftmost lane -> pRamp0)
  const taperLen = Math.min(14, Math.max(8, rChord * 0.25));
  const divergeEdgeStart = {
    x: n0.x - dirA.x * taperLen + leftA.x * endA.halfC,
    y: n0.y - dirA.y * taperLen + leftA.y * endA.halfC,
  };
  const divergeEdgeEnd = {
    x: n0.x + leftA.x * endA.halfC,
    y: n0.y + leftA.y * endA.halfC,
  };
  const divergeOuterEnd = {
    x: pRamp0.x + leftA.x * slipHalfC,
    y: pRamp0.y + leftA.y * slipHalfC,
  };
  const divergeOuterPts = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    divergeOuterPts.push(
      cubicPoint(
        divergeEdgeStart,
        { x: divergeEdgeStart.x + dirA.x * (taperLen * 0.48), y: divergeEdgeStart.y + dirA.y * (taperLen * 0.48) },
        { x: divergeOuterEnd.x - dirA.x * (taperLen * 0.48), y: divergeOuterEnd.y - dirA.y * (taperLen * 0.48) },
        divergeOuterEnd,
        t
      )
    );
  }

  // Gradual 14m Highway Merge Taper (pRamp3 -> Road B leftmost lane)
  const mergeEdgeStart = {
    x: n1.x + leftB.x * endB.halfC,
    y: n1.y + leftB.y * endB.halfC,
  };
  const mergeEdgeEnd = {
    x: n1.x + dirB.x * taperLen + leftB.x * endB.halfC,
    y: n1.y + dirB.y * taperLen + leftB.y * endB.halfC,
  };
  const mergeOuterStart = {
    x: pRamp3.x + leftB.x * slipHalfC,
    y: pRamp3.y + leftB.y * slipHalfC,
  };
  const mergeOuterPts = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    mergeOuterPts.push(
      cubicPoint(
        mergeOuterStart,
        { x: mergeOuterStart.x + dirB.x * (taperLen * 0.48), y: mergeOuterStart.y + dirB.y * (taperLen * 0.48) },
        { x: mergeEdgeEnd.x - dirB.x * (taperLen * 0.48), y: mergeEdgeEnd.y - dirB.y * (taperLen * 0.48) },
        mergeEdgeEnd,
        t
      )
    );
  }

  // Exact leftmost-lane-to-leftmost-lane C1-continuous vehicle path (Diverge S-shift -> Ramp -> Merge S-shift)
  const pLaneA = {
    x: n0.x - dirA.x * taperLen + leftA.x * Math.max(0, endA.halfC - slipHalfC),
    y: n0.y - dirA.y * taperLen + leftA.y * Math.max(0, endA.halfC - slipHalfC),
  };
  const pLaneB = {
    x: n1.x + dirB.x * taperLen + leftB.x * Math.max(0, endB.halfC - slipHalfC),
    y: n1.y + dirB.y * taperLen + leftB.y * Math.max(0, endB.halfC - slipHalfC),
  };

  const divergePathPts = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    divergePathPts.push(
      cubicPoint(
        pLaneA,
        { x: pLaneA.x + dirA.x * (taperLen * 0.48), y: pLaneA.y + dirA.y * (taperLen * 0.48) },
        { x: pRamp0.x - dirA.x * (taperLen * 0.48), y: pRamp0.y - dirA.y * (taperLen * 0.48) },
        pRamp0,
        t
      )
    );
  }

  const mergePathPts = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    mergePathPts.push(
      cubicPoint(
        pRamp3,
        { x: pRamp3.x + dirB.x * (taperLen * 0.48), y: pRamp3.y + dirB.y * (taperLen * 0.48) },
        { x: pLaneB.x - dirB.x * (taperLen * 0.48), y: pLaneB.y - dirB.y * (taperLen * 0.48) },
        pLaneB,
        t
      )
    );
  }

  // Unified outer curb continuous polyline (diverge taper -> ramp outer -> merge taper)
  const fullOuterCurb = [...divergeOuterPts, ...outerCurbPts.slice(1), ...mergeOuterPts.slice(1)];

  return {
    n0,
    n1,
    dirA,
    dirB,
    leftA,
    leftB,
    halfCA: endA.halfC,
    halfCB: endB.halfC,
    hasMainA: endA.hasMain,
    hasMainB: endB.hasMain,
    asphaltColor: endA.hasMain ? endA.asphalt : endB.asphalt,
    slipHalfC,
    slipHalfP,
    taperLen,
    pRamp0,
    pRamp1,
    pRamp2,
    pRamp3,
    pLaneA,
    pLaneB,
    rampPts,
    outerCurbPts,
    innerCurbPts,
    fullOuterCurb,
    divergeOuterPts,
    mergeOuterPts,
    divergeEdgeStart,
    divergeEdgeEnd,
    mergeEdgeStart,
    mergeEdgeEnd,
    divergePathPts,
    mergePathPts,
  };
}

export class RoadGraph {
  constructor() {
    this.nodes = new Map();
    this.segments = new Map();
    this.roundabouts = []; // metadata for central tropical islands
    this.slipRoads = new Map(); // independent graph-based Slip Roads (never split host segments)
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
    if (recordHistory && (this.nodes.size > 0 || this.segments.size > 0 || this.slipRoads.size > 0)) {
      this.pushHistory();
    }
    this.nodes.clear();
    this.segments.clear();
    this.roundabouts = [];
    this.slipRoads.clear();
    this.version++;
  }

  addNode(x, y, elevation = 0) {
    const id = this._id('n');
    const node = {
      id,
      x,
      y,
      elevation: clamp(Math.round(elevation || 0), -2, 2),
      signalMode: 'auto', // 'auto' | 'manual' | 'priority'
      signalPhase: 0,
      signalState: 'green', // 'green' | 'yellow' | 'allred'
      signalTimer: 0,
      roundaboutId: null,
      leftTurnOnRed: true, // Belok Kiri Jalan Terus (khas Indonesia)
      allowedTurns: { left: true, straight: true, right: true },
    };
    this.nodes.set(id, node);
    this.version++;
    return node;
  }

  upgradeSegment(segId, config = {}) {
    const seg = this.segments.get(segId);
    if (!seg || seg.isRoundabout) return false;
    this.pushHistory();
    const preset = ROAD_TYPES[config.type] || ROAD_TYPES[seg.type] || ROAD_TYPES.local;
    const lanes = clamp(config.lanes ?? preset.defaultLanes, 1, 12);
    const direction = config.direction ?? preset.defaultDir;
    const laneDirs =
      Array.isArray(config.laneDirs) && config.laneDirs.length === lanes
        ? [...config.laneDirs]
        : defaultLaneDirs(lanes, direction);

    seg.type = preset.id;
    seg.lanes = lanes;
    seg.direction = direction;
    seg.laneDirs = laneDirs;
    seg.median = config.median ?? preset.median;
    seg.medianStyle = config.medianStyle ?? (preset.id === 'toll' ? 'concrete' : seg.medianStyle || 'trees');
    seg.sidewalk = config.sidewalk ?? preset.sidewalk;
    seg.shoulder = config.shoulder ?? preset.shoulder;
    seg.barrier = config.barrier ?? preset.barrier;
    seg.busway = config.busway ?? preset.busway;
    seg.speedLimit = config.speedLimit ?? preset.speedLimit;
    this.version++;
    return true;
  }

  getSegmentElevations(seg) {
    const n0 = this.nodes.get(seg.n0);
    const n1 = this.nodes.get(seg.n1);
    const e0 = n0 ? (n0.elevation || 0) : (seg.elevation || 0);
    const e1 = n1 ? (n1.elevation || 0) : (seg.elevation || 0);
    const minE = Math.min(e0, e1);
    const maxE = Math.max(e0, e1);
    const isSloped = e0 !== e1;
    // Elevated ramps render on their higher level (above ground); subterranean ramps tuck cleanly under ground
    const renderLayer = isSloped ? (maxE > 0 ? maxE : minE) : e0;
    return { e0, e1, minE, maxE, avgE: (e0 + e1) * 0.5, isSloped, renderLayer };
  }

  getSegmentElevationAt(seg, t) {
    const { e0, e1 } = this.getSegmentElevations(seg);
    return e0 + (e1 - e0) * clamp(t, 0, 1);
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

    const avgElev = ((n0.elevation || 0) + (n1.elevation || 0)) * 0.5;
    const seg = {
      id: this._id('s'),
      n0: n0Id,
      n1: n1Id,
      ctrl: ctrl ? { x: ctrl.x, y: ctrl.y } : { x: (n0.x + n1.x) * 0.5, y: (n0.y + n1.y) * 0.5 },
      type: preset.id,
      lanes,
      laneWidth: config.laneWidth || null,
      direction,
      laneDirs,
      median: config.median ?? preset.median,
      medianStyle: config.medianStyle ?? (preset.id === 'toll' ? 'concrete' : 'trees'),
      sidewalk: config.sidewalk ?? preset.sidewalk,
      shoulder: config.shoulder ?? preset.shoulder,
      barrier: config.barrier ?? preset.barrier,
      busway: config.busway ?? preset.busway,
      elevation: avgElev,
      speedLimit: config.speedLimit ?? preset.speedLimit,
      isSlipRoad: Boolean(config.isSlipRoad),
      isRoundabout: Boolean(config.isRoundabout),
      roundaboutId: config.roundaboutId || null,
    };

    this.segments.set(seg.id, seg);
    this._syncJunctionDefaults(n0Id);
    this._syncJunctionDefaults(n1Id);
    this.version++;
    return seg;
  }

  /**
   * Auto-configure junction defaults based on connected road types:
   * Rural dirt, residential paving, and plain black asphalt junctions start
   * unsignalized (no traffic lights, yellow box, or zebra cross) unless the
   * player explicitly configures them in the intersection properties panel.
   */
  _syncJunctionDefaults(nodeId) {
    const node = this.nodes.get(nodeId);
    if (!node || node.roundaboutId || node._userConfiguredSignals) return;
    const connected = this.getNodeSegments(nodeId);
    if (connected.length < 3) return;
    const motorSegs = connected.filter((s) => s.type !== 'pedestrian');
    const allUnsignalized = connected.every(
      (s) => s.type === 'dirt' || s.type === 'paving' || s.type === 'plain_asphalt' || s.type === 'pedestrian'
    );
    const pedSidewalkTee = motorSegs.length <= 2 && connected.length > motorSegs.length;
    if (allUnsignalized || pedSidewalkTee) {
      node.signalMode = 'priority';
      node.showYellowBox = false;
      node.showZebraCross = false;
      node._autoUnsignalized = true;
    } else if (node._autoUnsignalized) {
      node.signalMode = 'auto';
      delete node.showYellowBox;
      delete node.showZebraCross;
      node._autoUnsignalized = false;
    }
  }

  /**
   * Insert a road segment and AUTOMATICALLY split & form real junctions wherever it
   * crosses existing segments at matching physical height (allowing flyovers, stack interchanges,
   * sloped ramps, and underpasses to pass cleanly over/under without false intersections!).
   */
  insertSegmentWithIntersections(n0Id, n1Id, config = {}, ctrl = null) {
    if (n0Id === n1Id) return [];
    const n0 = this.nodes.get(n0Id);
    const n1 = this.nodes.get(n1Id);
    if (!n0 || !n1) return [];

    const e0 = n0.elevation || 0;
    const e1 = n1.elevation || 0;
    const minNewE = Math.min(e0, e1);
    const maxNewE = Math.max(e0, e1);
    const segCtrl = ctrl ? { x: ctrl.x, y: ctrl.y } : { x: (n0.x + n1.x) * 0.5, y: (n0.y + n1.y) * 0.5 };

    // Collect intersections ONLY where physical elevations actually meet (< 0.45 level vertical separation)
    const crossings = [];
    for (const other of this.segments.values()) {
      const oEl = this.getSegmentElevations(other);
      if (oEl.maxE < minNewE - 0.45 || oEl.minE > maxNewE + 0.45) continue;
      // Ignore segments that already share an endpoint node with this new segment
      if (other.n0 === n0Id || other.n1 === n0Id || other.n0 === n1Id || other.n1 === n1Id) continue;
      const o0 = this.nodes.get(other.n0);
      const o1 = this.nodes.get(other.n1);
      if (!o0 || !o1) continue;

      const hits = findQuadIntersections(n0, segCtrl, n1, o0, other.ctrl, o1, 28);
      for (const h of hits) {
        const newElevHere = e0 + (e1 - e0) * h.tA;
        const otherElevHere = oEl.e0 + (oEl.e1 - oEl.e0) * h.tB;
        if (Math.abs(newElevHere - otherElevHere) >= 0.45) continue;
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

    // If a non-roundabout GROUND road crossed straight through an existing roundabout,
    // remove any sub-segment sitting inside the central island so it connects cleanly to the ring!
    // (Flyovers +1/+2 and Underpasses -1/-2 can freely pass over or under roundabouts!)
    if (!config.isRoundabout && e0 === 0 && e1 === 0 && this.roundabouts.length > 0) {
      for (let i = addedSegs.length - 1; i >= 0; i--) {
        const s = addedSegs[i];
        const s0 = this.nodes.get(s.n0);
        const s1 = this.nodes.get(s.n1);
        if (!s0 || !s1) continue;
        const mid = quadPoint(s0, s.ctrl, s1, 0.5);
        const insideIsland = this.roundabouts.some((rb) => dist(mid.x, mid.y, rb.cx, rb.cy) < rb.radius * 0.86);
        if (insideIsland) {
          this.segments.delete(s.id);
          addedSegs.splice(i, 1);
        }
      }
    }

    this.version++;
    return addedSegs;
  }

  // Create a smooth, mathematically circular or oval clockwise roundabout (Indonesia LHT, 1..6 lanes, mini to mega)
  addRoundabout(cx, cy, radiusOrOpts = 26, lanes = 2, type = 'arterial') {
    this.pushHistory();
    const opts = typeof radiusOrOpts === 'object' && radiusOrOpts !== null
      ? { ...radiusOrOpts, cx, cy }
      : { cx, cy, radius: radiusOrOpts, lanes, type };
    const spec = computeRoundaboutSpec(opts);
    const rbId = this._id('rb');
    const segType = opts.type || type || 'arterial';
    const segCount = spec.isOval ? 12 : 8;
    const stepAngle = (Math.PI * 2) / segCount;

    const nodeIds = [];
    // Clockwise in Canvas y-down coords starting from North (-PI/2)
    for (let i = 0; i < segCount; i++) {
      const th = -Math.PI * 0.5 + i * stepAngle;
      const pt = evalRoundaboutParam(spec, th, 0);

      // If this ring node lands directly on an existing ground road, split & reuse that junction node!
      const hitSeg = this.findNearestSegment(pt.x, pt.y, 5.5, 0);
      let n;
      if (hitSeg && !hitSeg.seg.isRoundabout && hitSeg.t > 0.04 && hitSeg.t < 0.96) {
        n = this.splitSegment(hitSeg.seg.id, hitSeg.t);
      } else {
        const hitNode = this.findNearestNode(pt.x, pt.y, 5.5);
        n = hitNode && !hitNode.roundaboutId ? hitNode : this.addNode(pt.x, pt.y, 0);
      }
      n.x = pt.x;
      n.y = pt.y;
      n.signalMode = 'priority';
      n.roundaboutId = rbId;
      nodeIds.push(n.id);
    }

    const segCfg = {
      type: segType,
      lanes: spec.lanes,
      laneWidth: spec.laneWidth,
      direction: 'forward',
      laneDirs: Array(spec.lanes).fill(1),
      median: false,
      sidewalk: false,
      shoulder: true,
      barrier: false,
      elevation: 0,
      speedLimit: spec.radius < 18 ? 24 : spec.radius > 42 ? 40 : 32,
      isRoundabout: true,
      roundaboutId: rbId,
    };

    for (let i = 0; i < segCount; i++) {
      const n0 = nodeIds[i];
      const n1 = nodeIds[(i + 1) % segCount];
      const th0 = -Math.PI * 0.5 + i * stepAngle;
      const th1 = -Math.PI * 0.5 + (i + 1) * stepAngle;
      const ctrl = computeRoundaboutArcCtrl(spec, th0, th1);
      this.insertSegmentWithIntersections(n0, n1, segCfg, ctrl);
    }

    const rbMeta = {
      id: rbId,
      cx,
      cy,
      radius: spec.radius,
      lanes: spec.lanes,
      laneWidth: spec.laneWidth,
      aspectRatio: spec.aspectRatio,
      rotation: spec.rotation,
      kerbStyle: spec.kerbStyle,
      markingMode: spec.markingMode,
      showZebraCross: spec.showZebraCross,
      islandScale: opts.islandScale ?? 1.0,
    };
    const clearR = Math.min(spec.rx, spec.ry) * 0.88;
    for (const seg of Array.from(this.segments.values())) {
      if (seg.isRoundabout || (seg.elevation || 0) !== 0) continue;
      const s0 = this.nodes.get(seg.n0);
      const s1 = this.nodes.get(seg.n1);
      if (!s0 || !s1) continue;
      const mid = quadPoint(s0, seg.ctrl, s1, 0.5);
      if (dist(mid.x, mid.y, cx, cy) < clearR) {
        this.segments.delete(seg.id);
      }
    }
    // Remove orphaned interior nodes left behind from replaced intersections
    for (const n of Array.from(this.nodes.values())) {
      if (n.roundaboutId === rbId) continue;
      if (dist(n.x, n.y, cx, cy) < clearR * 1.02 && this.getNodeDegree(n.id) === 0) {
        this.nodes.delete(n.id);
      }
    }

    this.roundabouts.push(rbMeta);
    this.version++;
    return rbId;
  }

  getRoundaboutInnerRadius(rb) {
    return computeRoundaboutSpec(rb).islandRadius;
  }

  /**
   * Find an existing roundabout whose central island or ring covers world point (wx, wy).
   */
  findRoundaboutAt(wx, wy, extraTol = 4) {
    for (const rb of this.roundabouts) {
      const spec = computeRoundaboutSpec(rb);
      const dx = wx - spec.cx;
      const dy = wy - spec.cy;
      const lx = dx * spec.cosRot + dy * spec.sinRot;
      const ly = -dx * spec.sinRot + dy * spec.cosRot;
      const normD = Math.hypot(lx / Math.max(1, spec.rx + spec.halfP + extraTol), ly / Math.max(1, spec.ry + spec.halfP + extraTol));
      if (normD <= 1.0) return rb;
    }
    return null;
  }

  /**
   * Live real-time editor: updates an existing roundabout's geometry, lanes, width, oval shape,
   * kerb style, and markings while keeping every connected road seamlessly attached!
   */
  updateRoundabout(rbId, patch, saveHistory = false) {
    const rb = this.roundabouts.find((r) => r.id === rbId);
    if (!rb) return false;
    if (saveHistory) this.pushHistory();

    const oldSpec = computeRoundaboutSpec(rb);
    Object.assign(rb, patch);
    const newSpec = computeRoundaboutSpec(rb);

    // Sync normalized fields back onto rb metadata
    rb.radius = newSpec.radius;
    rb.lanes = newSpec.lanes;
    rb.laneWidth = newSpec.laneWidth;
    rb.aspectRatio = newSpec.aspectRatio;
    rb.rotation = newSpec.rotation;
    rb.kerbStyle = newSpec.kerbStyle;
    rb.markingMode = newSpec.markingMode;
    rb.showZebraCross = newSpec.showZebraCross;

    // 1. Reposition every ring node cleanly onto the new circle/oval perimeter preserving its exact theta!
    const movedNodes = new Map();
    for (const node of this.nodes.values()) {
      if (node.roundaboutId !== rbId) continue;
      const theta = worldToRoundaboutTheta(oldSpec, node.x, node.y);
      const pt = evalRoundaboutParam(newSpec, theta, 0);
      const oldX = node.x;
      const oldY = node.y;
      node.x = pt.x;
      node.y = pt.y;
      movedNodes.set(node.id, { dx: node.x - oldX, dy: node.y - oldY, theta });
    }

    // 2. Recompute ring segment Bezier control points & lane properties
    for (const seg of this.segments.values()) {
      if (seg.roundaboutId === rbId && seg.isRoundabout) {
        seg.lanes = newSpec.lanes;
        seg.laneWidth = newSpec.laneWidth;
        seg.laneDirs = Array(newSpec.lanes).fill(1);
        seg.speedLimit = newSpec.radius < 18 ? 24 : newSpec.radius > 42 ? 40 : 32;
        const m0 = movedNodes.get(seg.n0);
        const m1 = movedNodes.get(seg.n1);
        if (m0 && m1) {
          let th0 = m0.theta;
          let th1 = m1.theta;
          while (th1 <= th0) th1 += Math.PI * 2;
          seg.ctrl = computeRoundaboutArcCtrl(newSpec, th0, th1);
        }
      } else if (!seg.isRoundabout) {
        // Gently shift connected arm's Bezier control point so straight/curved approaches stay smooth
        const m0 = movedNodes.get(seg.n0);
        const m1 = movedNodes.get(seg.n1);
        if (m0 && !m1) {
          seg.ctrl.x += m0.dx * 0.5;
          seg.ctrl.y += m0.dy * 0.5;
        } else if (m1 && !m0) {
          seg.ctrl.x += m1.dx * 0.5;
          seg.ctrl.y += m1.dy * 0.5;
        }
      }
    }

    this.version++;
    return true;
  }

  /**
   * List all non-roundabout approach road arms connected to a roundabout (sorted clockwise).
   */
  getRoundaboutArms(rbId) {
    const rb = this.roundabouts.find((r) => r.id === rbId);
    if (!rb) return [];
    const spec = computeRoundaboutSpec(rb);
    const arms = [];
    for (const seg of this.segments.values()) {
      if (seg.isRoundabout) continue;
      const n0 = this.nodes.get(seg.n0);
      const n1 = this.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      let rbNode = null;
      let isStart = false;
      if (n0.roundaboutId === rbId) {
        rbNode = n0;
        isStart = true;
      } else if (n1.roundaboutId === rbId) {
        rbNode = n1;
        isStart = false;
      }
      if (!rbNode) continue;
      const theta = worldToRoundaboutTheta(spec, rbNode.x, rbNode.y);
      arms.push({
        segId: seg.id,
        seg,
        nodeId: rbNode.id,
        isStart,
        theta,
        angleDeg: Math.round(((theta * 180) / Math.PI + 360) % 360),
        lanes: seg.lanes || 2,
      });
    }
    arms.sort((a, b) => a.theta - b.theta);
    return arms;
  }

  /**
   * Rotate a connected approach arm's connection node smoothly along the roundabout ring by deltaDeg.
   */
  rotateRoundaboutArm(rbId, segId, deltaDeg) {
    const rb = this.roundabouts.find((r) => r.id === rbId);
    const seg = this.segments.get(segId);
    if (!rb || !seg || seg.isRoundabout) return false;
    const n0 = this.nodes.get(seg.n0);
    const n1 = this.nodes.get(seg.n1);
    const rbNode = n0?.roundaboutId === rbId ? n0 : n1?.roundaboutId === rbId ? n1 : null;
    if (!rbNode) return false;

    const spec = computeRoundaboutSpec(rb);
    const curTheta = worldToRoundaboutTheta(spec, rbNode.x, rbNode.y);
    const deltaRad = (deltaDeg * Math.PI) / 180;
    let nextTheta = curTheta + deltaRad;
    while (nextTheta < 0) nextTheta += Math.PI * 2;
    while (nextTheta >= Math.PI * 2) nextTheta -= Math.PI * 2;

    // Prevent crossing over adjacent ring nodes
    const ringSegs = this.getNodeSegments(rbNode.id).filter((s) => s.isRoundabout && s.roundaboutId === rbId);
    for (const rs of ringSegs) {
      const other = this.nodes.get(rs.n0 === rbNode.id ? rs.n1 : rs.n0);
      if (!other) continue;
      const oTh = worldToRoundaboutTheta(spec, other.x, other.y);
      let diff = Math.abs(nextTheta - oTh);
      if (diff > Math.PI) diff = Math.PI * 2 - diff;
      if (diff < 0.14) return false; // Too close to neighboring ring node
    }

    this.pushHistory();
    const oldX = rbNode.x;
    const oldY = rbNode.y;
    const pt = evalRoundaboutParam(spec, nextTheta, 0);
    rbNode.x = pt.x;
    rbNode.y = pt.y;
    const dx = rbNode.x - oldX;
    const dy = rbNode.y - oldY;

    // Recompute Bezier control points of the two incident ring segments + connected approach arm
    for (const rs of ringSegs) {
      const a = this.nodes.get(rs.n0);
      const b = this.nodes.get(rs.n1);
      if (!a || !b) continue;
      let th0 = worldToRoundaboutTheta(spec, a.x, a.y);
      let th1 = worldToRoundaboutTheta(spec, b.x, b.y);
      while (th1 <= th0) th1 += Math.PI * 2;
      rs.ctrl = computeRoundaboutArcCtrl(spec, th0, th1);
    }
    seg.ctrl.x += dx * 0.5;
    seg.ctrl.y += dy * 0.5;
    this.version++;
    return true;
  }

  /**
   * Cleanly delete an entire roundabout ring (leaving external approach roads intact).
   */
  deleteRoundabout(rbId) {
    const idx = this.roundabouts.findIndex((r) => r.id === rbId);
    if (idx === -1) return false;
    this.pushHistory();
    for (const seg of Array.from(this.segments.values())) {
      if (seg.roundaboutId === rbId && seg.isRoundabout) {
        this.segments.delete(seg.id);
      }
    }
    for (const n of Array.from(this.nodes.values())) {
      if (n.roundaboutId === rbId) {
        n.roundaboutId = null;
        if (this.getNodeDegree(n.id) === 0) {
          this.nodes.delete(n.id);
        }
      }
    }
    this.roundabouts.splice(idx, 1);
    this.version++;
    return true;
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
    let mx = qA.p2.x;
    let my = qA.p2.y;
    let ctrlA = qA.p1;
    let ctrlB = qB.p1;

    // Keep roundabout ring segments mathematically exact (circular OR oval!) when split at any custom angle
    if (seg.isRoundabout && seg.roundaboutId) {
      const rb = this.roundabouts.find((r) => r.id === seg.roundaboutId);
      if (rb) {
        const spec = computeRoundaboutSpec(rb);
        const thMid = worldToRoundaboutTheta(spec, mx, my);
        const midPt = evalRoundaboutParam(spec, thMid, 0);
        mx = midPt.x;
        my = midPt.y;

        const th0 = worldToRoundaboutTheta(spec, n0.x, n0.y);
        const th1 = worldToRoundaboutTheta(spec, n1.x, n1.y);
        let thMidAdj = thMid;
        let th1Adj = th1;
        while (thMidAdj <= th0) thMidAdj += Math.PI * 2;
        while (th1Adj <= thMidAdj) th1Adj += Math.PI * 2;

        ctrlA = computeRoundaboutArcCtrl(spec, th0, thMidAdj);
        ctrlB = computeRoundaboutArcCtrl(spec, thMidAdj, th1Adj);
      }
    }

    const midElev = Math.round((n0.elevation || 0) + ((n1.elevation || 0) - (n0.elevation || 0)) * ct);
    const midNode = this.addNode(mx, my, midElev);
    if (seg.isRoundabout) {
      midNode.signalMode = 'priority';
      midNode.roundaboutId = seg.roundaboutId;
    }

    const baseCfg = {
      type: seg.type,
      lanes: seg.lanes,
      laneWidth: seg.laneWidth || null,
      direction: seg.direction,
      laneDirs: [...seg.laneDirs],
      median: seg.median,
      medianStyle: seg.medianStyle || (seg.type === 'toll' ? 'concrete' : 'trees'),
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
    this.addSegment(n0.id, midNode.id, baseCfg, ctrlA);
    this.addSegment(midNode.id, n1.id, baseCfg, ctrlB);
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
    this._cleanupSlipRoads();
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
    this._cleanupSlipRoads();
    this.version++;
    return true;
  }

  /**
   * Add an independent graph-based Slip Road referencing persistent host segment & lane IDs.
   * NEVER splits or mutates host segments, so multiple Slip Roads coexist cleanly!
   */
  addSlipRoad(startAnchor, endAnchor, config = {}, recordHistory = true) {
    if (!startAnchor || !endAnchor) return null;
    if (!this.segments.has(startAnchor.segId) || !this.segments.has(endAnchor.segId)) return null;
    if (recordHistory) this.pushHistory();

    const slipId = this._id('slip');
    const startElev = Math.round(config.startElev ?? startAnchor.elevation ?? config.elevation ?? 0);
    const endElev = Math.round(config.endElev ?? endAnchor.elevation ?? config.elevation ?? startElev);
    const slip = {
      id: slipId,
      startAnchor: {
        id: this._id('anch'),
        segId: startAnchor.segId,
        t: clamp(startAnchor.t, 0.06, 0.94),
        laneIndex: startAnchor.laneIndex,
        dir: startAnchor.dir >= 0 ? 1 : -1,
        laneId: startAnchor.laneId || `${startAnchor.segId}_L${startAnchor.laneIndex}_${startAnchor.dir >= 0 ? 'f' : 'r'}`,
        elevation: startElev,
      },
      endAnchor: {
        id: this._id('anch'),
        segId: endAnchor.segId,
        t: clamp(endAnchor.t, 0.06, 0.94),
        laneIndex: endAnchor.laneIndex,
        dir: endAnchor.dir >= 0 ? 1 : -1,
        laneId: endAnchor.laneId || `${endAnchor.segId}_L${endAnchor.laneIndex}_${endAnchor.dir >= 0 ? 'f' : 'r'}`,
        elevation: endElev,
      },
      type: config.type || startAnchor.type || 'ramp',
      lanes: Math.max(1, Math.min(2, Math.round(config.lanes || 1))),
      rampStyle: config.rampStyle === 'loop' ? 'loop' : 'direct',
      loopRadius: config.loopRadius || null,
      speedLimit: config.speedLimit || Math.max(38, Math.min(60, startAnchor.speedLimit || 45)),
      startElev,
      endElev,
      elevation: Math.max(startElev, endElev),
    };
    this.slipRoads.set(slipId, slip);
    this.version++;
    return slip;
  }

  updateSlipRoad(slipId, patch = {}, recordHistory = true) {
    const slip = this.slipRoads.get(slipId);
    if (!slip) return false;
    if (recordHistory) this.pushHistory();
    if (patch.lanes !== undefined) slip.lanes = Math.max(1, Math.min(2, Math.round(patch.lanes)));
    if (patch.rampStyle !== undefined) slip.rampStyle = patch.rampStyle === 'loop' ? 'loop' : 'direct';
    if (patch.loopRadius !== undefined) slip.loopRadius = patch.loopRadius;
    this.version++;
    return true;
  }

  deleteSlipRoad(slipId, recordHistory = true) {
    if (!this.slipRoads.has(slipId)) return false;
    if (recordHistory) this.pushHistory();
    this.slipRoads.delete(slipId);
    this.version++;
    return true;
  }

  _cleanupSlipRoads() {
    for (const [id, slip] of Array.from(this.slipRoads.entries())) {
      if (!this.segments.has(slip.startAnchor.segId) || !this.segments.has(slip.endAnchor.segId)) {
        this.slipRoads.delete(id);
      }
    }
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
    this._syncJunctionDefaults(seg.n0);
    this._syncJunctionDefaults(seg.n1);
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
      const n0 = this.nodes.get(seg.n0);
      const n1 = this.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      const res = closestPointOnQuad(n0, seg.ctrl, n1, x, y, 28);
      if (elevationFilter !== null) {
        const segElev = this.getSegmentElevationAt(seg, res.t);
        if (Math.abs(segElev - elevationFilter) > 0.55) continue;
      }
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
   * Prefers matching elevation, and smoothly falls back to cross-elevation nodes/segments
   * so players can effortlessly pull sloped ramps between Ground (0), Flyover (+1/+2), and Underpass (-1/-2).
   */
  findSnapPoint(x, y, snapRadius = 15, excludeNodeId = null, elevation = 0, allowCrossElev = true) {
    // Priority 1a: Snap to existing node at matching elevation
    let bestSameNode = null;
    let bestSameD = snapRadius;
    let bestCrossNode = null;
    let bestCrossD = snapRadius * 0.9;
    for (const node of this.nodes.values()) {
      if (node.id === excludeNodeId) continue;
      const d = dist(node.x, node.y, x, y);
      const nElev = node.elevation || 0;
      if (nElev === elevation) {
        if (d < bestSameD) {
          bestSameD = d;
          bestSameNode = node;
        }
      } else if (allowCrossElev && Math.abs(nElev - elevation) <= 2 && d < bestCrossD) {
        bestCrossD = d;
        bestCrossNode = node;
      }
    }
    if (bestSameNode) {
      return { type: 'node', x: bestSameNode.x, y: bestSameNode.y, node: bestSameNode };
    }
    if (bestCrossNode) {
      return {
        type: 'node',
        x: bestCrossNode.x,
        y: bestCrossNode.y,
        node: bestCrossNode,
        crossElev: true,
      };
    }

    // Priority 2a: Snap to existing segment at matching elevation (will split on commit!)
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

    // Priority 2b: Cross-elevation segment snap (allows pulling a ramp directly onto a flyover/underpass!)
    if (allowCrossElev) {
      const anyHit = this.findNearestSegment(x, y, snapRadius * 0.72, null);
      if (anyHit && anyHit.t > 0.08 && anyHit.t < 0.92 && !anyHit.seg.isRoundabout) {
        const hitElev = Math.round(this.getSegmentElevationAt(anyHit.seg, anyHit.t));
        if (Math.abs(hitElev - elevation) <= 1) {
          return {
            type: 'segment',
            x: anyHit.point.x,
            y: anyHit.point.y,
            seg: anyHit.seg,
            t: anyHit.t,
            crossElev: true,
          };
        }
      }
    }

    return { type: 'free', x, y };
  }

  /**
   * Build protected clockwise APILL phases (1 dedicated phase per incoming approach arm).
   * Automatically adapts to 3-way (T/Y), 4-way (X), 5-way+, and ignores strictly outgoing one-way arms.
   * Zero opposing-turn conflicts -> eliminates intersection stacking completely!
   */
  getJunctionPhases(nodeId) {
    const segs = this.getNodeSegments(nodeId);
    if (segs.length <= 2) return [];
    const node = this.nodes.get(nodeId);
    if (!node) return [];

    const incomingArms = [];
    for (const seg of segs) {
      const isStart = seg.n0 === nodeId;
      const spec = computeRoadGeometrySpec(seg);
      // Does this segment have at least one lane entering this node?
      const hasIncoming = spec.laneOffsets.some((l) => (isStart ? l.dir === -1 : l.dir === 1));
      if (!hasIncoming) continue;

      const p = quadPoint(
        this.nodes.get(seg.n0),
        seg.ctrl,
        this.nodes.get(seg.n1),
        isStart ? 0.14 : 0.86
      );
      let angle = Math.atan2(p.y - node.y, p.x - node.x); // -PI..PI (North = -PI/2)
      if (angle < -Math.PI * 0.5) angle += Math.PI * 2; // sort clockwise starting from North
      incomingArms.push({ segId: seg.id, angle });
    }

    incomingArms.sort((a, b) => a.angle - b.angle);
    return incomingArms.map((a) => [a.segId]);
  }

  requestManualPhase(nodeId, targetPhaseIdx) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    const phases = this.getJunctionPhases(nodeId);
    if (phases.length < 2) return;
    const target = ((targetPhaseIdx % phases.length) + phases.length) % phases.length;
    if (target === node.signalPhase && node.signalState === 'green') return;
    node.pendingPhase = target;
    if (node.signalState === 'green') {
      node.signalState = 'yellow';
      node.signalTimer = 0;
    }
  }

  isResidentialUnsignalizedNode(node) {
    if (!node || node.signalMode === 'manual') return false;
    const segs = this.getNodeSegments(node.id);
    if (segs.length === 0) return false;
    return segs.every((s) => s.type === 'dirt' || s.type === 'paving' || s.type === 'plain_asphalt' || s.type === 'pedestrian');
  }

  updateTrafficLights(dt, demandByNode = null) {
    for (const node of this.nodes.values()) {
      const deg = this.getNodeDegree(node.id);
      if (deg < 3 || node.signalMode === 'priority' || node.roundaboutId || this.isResidentialUnsignalizedNode(node)) {
        node.signalState = 'green';
        node.pendingPhase = null;
        continue;
      }
      const phases = this.getJunctionPhases(node.id);
      if (phases.length < 2) {
        node.signalState = 'green';
        node.pendingPhase = null;
        continue;
      }
      node.signalPhase = node.signalPhase % phases.length;

      const demand = demandByNode ? demandByNode.get(node.id) : null;
      const boxOccupied = Boolean(demand && demand.boxOccupied);

      // Manual mode: holds active green indefinitely, transitions safely via yellow -> allred when user switches phase
      if (node.signalMode === 'manual') {
        if (node.pendingPhase !== null && node.pendingPhase !== undefined) {
          node.signalTimer += dt;
          if (node.signalState === 'yellow' && node.signalTimer >= 1.6) {
            node.signalState = 'allred';
            node.signalTimer = 0;
          } else if (node.signalState === 'allred' && ((!boxOccupied && node.signalTimer >= 0.7) || node.signalTimer >= 2.6)) {
            node.signalPhase = node.pendingPhase % phases.length;
            node.pendingPhase = null;
            node.signalState = 'green';
            node.signalTimer = 0;
          }
        } else {
          node.signalState = 'green';
        }
        continue;
      }

      // Automatic adaptive APILL mode
      let activeDemand = 0;
      let otherDemand = 0;
      if (demand) {
        for (let pi = 0; pi < phases.length; pi++) {
          let sum = 0;
          for (const segId of phases[pi]) sum += demand.bySeg.get(segId) || 0;
          if (pi === node.signalPhase) activeDemand = sum;
          else otherDemand += sum;
        }
      }

      // Scale cycle cleanly to arm count with generous queue-draining green & crisp clearance
      const customGreen = node.signalGreenSec || SIGNAL_GREEN_TIME;
      const armScale = phases.length <= 3 ? 0.96 : phases.length === 4 ? 0.92 : 0.82;
      const baseGreen = Math.max(7.5, customGreen * armScale);
      const minGreen = 3.2;
      const maxGreen = baseGreen + 5.5;
      const allRedDuration = Math.min(1.15, SIGNAL_ALL_RED_TIME + 0.15);

      node.signalTimer += dt;
      if (node.signalState === 'green') {
        const emptyEarlySwitch = demand && node.signalTimer >= minGreen && activeDemand === 0 && otherDemand > 0;
        const keepDraining = demand && activeDemand >= 2 && node.signalTimer < maxGreen;
        const normalEnd = node.signalTimer >= baseGreen && !keepDraining;
        if (emptyEarlySwitch || normalEnd || node.signalTimer >= maxGreen) {
          node.signalState = 'yellow';
          node.signalTimer = 0;
        }
      } else if (node.signalState === 'yellow' && node.signalTimer >= SIGNAL_YELLOW_TIME) {
        node.signalState = 'allred';
        node.signalTimer = 0;
      } else if (node.signalState === 'allred') {
        // Hold all-red until the central yellow box is empty (capped at 2.2s)
        if ((node.signalTimer >= allRedDuration && !boxOccupied) || node.signalTimer >= 2.2) {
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
    if (node.signalMode === 'priority' || node.roundaboutId || this.isResidentialUnsignalizedNode(node)) return 'green';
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
      slipRoads: Array.from(this.slipRoads.values()),
    };
  }

  fromJSON(data) {
    this.nodes.clear();
    this.segments.clear();
    this.slipRoads.clear();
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
    for (const sl of data.slipRoads || []) {
      if (!sl || !sl.startAnchor || !sl.endAnchor) continue;
      this.slipRoads.set(sl.id, {
        ...sl,
        startAnchor: { ...sl.startAnchor },
        endAnchor: { ...sl.endAnchor },
      });
    }
    this._nextId = data.nextId || (this.nodes.size + this.segments.size + this.slipRoads.size + 10);
    this.version++;
  }
}
