// Modular Graph-Based Slip Road & Smart Anchor Node Engine
// Architecture:
// - Slip Roads are stored as INDEPENDENT network objects referencing persistent segment & lane IDs.
// - Main road segments are NEVER split or mutated when adding/removing Slip Roads.
// - Single Source of Truth: computeIndependentSlipGeometry() drives Rendering, LaneGraph, Simulation, and Preview.

import { LANE_WIDTH, ROAD_TYPES } from './constants.js';
import {
  dist,
  clamp,
  quadPoint,
  quadTangent,
  quadNormal,
  cubicPoint,
  cubicTangent,
  closestPointOnQuad,
  angleDiff,
} from './geometry.js';
import { computeRoadGeometrySpec } from './roadGraph.js';
import { isPointInBoundary } from './osm.js';

export const MIN_ANCHOR_SPACING = 16; // Minimum distance (m) between two slip anchors on the same segment & side
export const MIN_SLIP_LENGTH = 14; // Minimum chord length (m) between start and end anchor
export const ELEV_LEVEL_METERS = 5.5; // Standard Indonesian highway vertical clearance per level (5.5m)
export const MAX_RAMP_GRADE_PCT = 14.5; // Maximum realistic ramp slope (%) for smooth vehicle climbing
export const MIN_RAMP_TURN_RADIUS = 8.0; // Minimum turning radius (m) to prevent sharp kinks

/**
 * Evaluate exact world-space geometry of a Slip Road Anchor on its host road segment.
 * Works on ALL road categories (Lokal, Kolektor, Arteri, Utama, Tol, Busway, Satu Arah)
 * including 1-lane and multi-lane configurations, across ALL elevations (-1, 0, +1)!
 */
export function evaluateSlipAnchor(roadGraph, anchor) {
  if (!anchor || !anchor.segId) return null;
  const seg = roadGraph.segments.get(anchor.segId);
  if (!seg) return null;
  const n0 = roadGraph.nodes.get(seg.n0);
  const n1 = roadGraph.nodes.get(seg.n1);
  if (!n0 || !n1) return null;

  const spec = computeRoadGeometrySpec(seg);
  const t = clamp(anchor.t ?? 0.5, 0.06, 0.94);
  const centerPt = quadPoint(n0, seg.ctrl, n1, t);
  const rawTan = quadTangent(n0, seg.ctrl, n1, t);
  const rawNorm = quadNormal(n0, seg.ctrl, n1, t); // (-ty, tx)

  // Resolve exact lane specification by laneIndex (fallback to outermost left lane of matching dir)
  let lSpec = spec.laneOffsets.find((l) => l.index === anchor.laneIndex);
  if (!lSpec) {
    const dirMatch = spec.laneOffsets.filter((l) => l.dir === (anchor.dir || 1));
    lSpec = dirMatch.length > 0 ? dirMatch[0] : spec.laneOffsets[0];
  }
  if (!lSpec) return null;

  const dir = lSpec.dir >= 0 ? 1 : -1;
  // Travel direction tangent along this lane
  const travelDir = dir === 1 ? rawTan : { x: -rawTan.x, y: -rawTan.y };
  // In Canvas y-down coords, driver's LEFT normal for travelDir (tx, ty) is (ty, -tx)
  const leftN = { x: travelDir.y, y: -travelDir.x };

  // World position of the snapped lane centerline
  const laneX = centerPt.x + rawNorm.x * lSpec.offset;
  const laneY = centerPt.y + rawNorm.y * lSpec.offset;

  // Outer kerbside edge of this direction's carriageway (toward driver's LEFT)
  const halfC = spec.carriagewayW * 0.5;
  const curbX = centerPt.x + leftN.x * halfC;
  const curbY = centerPt.y + leftN.y * halfC;

  // Exact ramp centerline anchor right outside the outer curb (0.00m seam, ZERO intrusion!)
  const slipHalfC = LANE_WIDTH * 0.5;
  const rampX = centerPt.x + leftN.x * (halfC + slipHalfC);
  const rampY = centerPt.y + leftN.y * (halfC + slipHalfC);

  const preset = ROAD_TYPES[seg.type] || ROAD_TYPES.arterial;
  const segLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
  const exactElev = roadGraph.getSegmentElevationAt ? roadGraph.getSegmentElevationAt(seg, t) : (seg.elevation || 0);
  const hostRenderLayer = roadGraph.getSegmentElevations
    ? roadGraph.getSegmentElevations(seg).renderLayer
    : Math.round(exactElev);

  return {
    seg,
    segId: seg.id,
    t,
    segLen,
    laneIndex: lSpec.index,
    dir,
    laneId: `${seg.id}_L${lSpec.index}_${dir > 0 ? 'f' : 'r'}`,
    laneCount: spec.lanes,
    centerPt,
    x: laneX,
    y: laneY,
    curbX,
    curbY,
    rampX,
    rampY,
    tx: travelDir.x,
    ty: travelDir.y,
    lx: leftN.x,
    ly: leftN.y,
    halfC,
    halfP: spec.pavedW * 0.5,
    asphalt: preset.asphalt,
    type: seg.type,
    speedLimit: seg.speedLimit || preset.speedLimit || 45,
    elevation: Math.round(exactElev),
    exactElevation: exactElev,
    hostRenderLayer,
  };
}

/**
 * Interactive Elevation-Aware & Lane-Aware Anchor Snapping:
 * Snaps to ANY road elevation (-1 Underpass, 0 Ground, +1 Flyover) so players can effortlessly
 * build multi-level elevated slip roads! When two stacked roads overlap at the same XY spot,
 * preferredElev (the user's active elevation selector) gently breaks ties.
 */
export function snapSlipAnchor(roadGraph, wx, wy, preferredElev = null, maxDist = 26) {
  let best = null;
  let bestScore = maxDist;

  for (const seg of roadGraph.segments.values()) {
    if (seg.isRoundabout || seg.isSlipRoad) continue;
    const n0 = roadGraph.nodes.get(seg.n0);
    const n1 = roadGraph.nodes.get(seg.n1);
    if (!n0 || !n1) continue;

    const segLen = dist(n0.x, n0.y, n1.x, n1.y);
    if (segLen < 18) continue;

    const hit = closestPointOnQuad(n0, seg.ctrl, n1, wx, wy, 20);
    const spec = computeRoadGeometrySpec(seg);
    const reach = spec.totalW * 0.5 + maxDist;
    if (hit.dist > reach) continue;

    const t = clamp(hit.t, 0.08, 0.92);
    const elevAt = roadGraph.getSegmentElevationAt ? Math.round(roadGraph.getSegmentElevationAt(seg, t)) : (seg.elevation || 0);

    const centerPt = quadPoint(n0, seg.ctrl, n1, t);
    const rawNorm = quadNormal(n0, seg.ctrl, n1, t);

    // Find the closest lane centerline on this segment, then snap cleanly to that direction's outermost left lane
    let closestLane = spec.laneOffsets[0];
    let minLaneD = Infinity;
    for (const l of spec.laneOffsets) {
      const lx = centerPt.x + rawNorm.x * l.offset;
      const ly = centerPt.y + rawNorm.y * l.offset;
      const d = dist(wx, wy, lx, ly);
      if (d < minLaneD) {
        minLaneD = d;
        closestLane = l;
      }
    }

    if (minLaneD > maxDist) continue;

    // Soft tiebreaker when roads are stacked at the same XY: prefer the user's selected elevation
    const elevBonus = preferredElev !== null && Math.abs(elevAt - preferredElev) < 0.45 ? -3.5 : 0;
    const score = minLaneD + elevBonus;

    if (score < bestScore) {
      // Snap to the outermost LEFT kerbside lane of that chosen travel direction
      // (Works seamlessly on 1-lane, 2-lane, 4-lane, 6-lane, 8-lane, and 1-way roads!)
      const sameDirLanes = spec.laneOffsets.filter((l) => l.dir === closestLane.dir);
      sameDirLanes.sort((a, b) => (closestLane.dir >= 0 ? a.index - b.index : b.index - a.index));
      const outerLeftLane = sameDirLanes[0] || closestLane;

      bestScore = score;
      best = evaluateSlipAnchor(roadGraph, {
        segId: seg.id,
        t,
        laneIndex: outerLeftLane.index,
        dir: outerLeftLane.dir,
      });
    }
  }

  return best;
}

/**
 * Validate a candidate Slip Road (Flat OR Multi-Level Elevated -2..+2, 1L or 2L, Direct or 270° Loop):
 * - Horizontal checks: min length, anchor spacing, flow direction alignment, turning radius, region boundary
 * - Vertical checks: elevation delta (-2..+2), max grade (%), and 3D vertical clearance against crossed roads.
 * Returns { valid, reason, startElev, endElev, deltaElev, rampLength, gradePct, minRadius, lanes, rampStyle }
 */
export function validateSlipRoadCandidate(roadGraph, startAnchor, endAnchor, ignoreSlipId = null, terrain = null, options = {}) {
  if (!startAnchor || !endAnchor) {
    return { valid: false, reason: 'Pilih titik awal & akhir pada lajur jalan' };
  }

  const a = startAnchor.tx !== undefined ? startAnchor : evaluateSlipAnchor(roadGraph, startAnchor);
  const b = endAnchor.tx !== undefined ? endAnchor : evaluateSlipAnchor(roadGraph, endAnchor);
  if (!a || !b) {
    return { valid: false, reason: 'Anchor tidak terhubung ke jalan valid' };
  }

  const lanes = Math.max(1, Math.min(2, Math.round(options.lanes || 1)));
  const rampStyle = options.rampStyle === 'loop' ? 'loop' : 'direct';
  const startElev = a.elevation;
  const endElev = b.elevation;
  const deltaElev = endElev - startElev;
  const absDelta = Math.abs(deltaElev);

  if (terrain && (!isPointInBoundary(a.x, a.y, terrain) || !isPointInBoundary(b.x, b.y, terrain))) {
    return { valid: false, reason: 'Anchor harus di dalam batas wilayah', startElev, endElev, deltaElev, lanes, rampStyle };
  }

  if (absDelta > 3) {
    return { valid: false, reason: 'Perbedaan elevasi terlalu ekstrem (maks 3 tingkat)', startElev, endElev, deltaElev, lanes, rampStyle };
  }

  const chord = dist(a.rampX, a.rampY, b.rampX, b.rampY);
  if (chord < MIN_SLIP_LENGTH) {
    return { valid: false, reason: `Jarak terlalu pendek (min ${MIN_SLIP_LENGTH}m)`, startElev, endElev, deltaElev, lanes, rampStyle };
  }

  if (a.segId === b.segId && a.dir === b.dir && Math.abs(a.t - b.t) * a.segLen < 24) {
    return { valid: false, reason: 'Titik awal & akhir terlalu dekat di lajur yang sama', startElev, endElev, deltaElev, lanes, rampStyle };
  }

  // Prevent reversing backward along the exact same direction of the same segment (for direct ramps)
  if (rampStyle === 'direct' && a.segId === b.segId && a.dir === b.dir) {
    const forwardOrder = a.dir === 1 ? b.t > a.t : b.t < a.t;
    if (!forwardOrder) {
      return { valid: false, reason: 'Arah Slip Road melawan arus lajur', startElev, endElev, deltaElev, lanes, rampStyle };
    }
  }

  // Direct ramps must progress forward; 270° Cloverleaf Loop ramps intentionally sweep around 270°!
  if (rampStyle === 'direct') {
    const chordDirX = (b.rampX - a.rampX) / chord;
    const chordDirY = (b.rampY - a.rampY) / chord;
    const startAlign = a.tx * chordDirX + a.ty * chordDirY;
    const endAlign = b.tx * chordDirX + b.ty * chordDirY;
    if (startAlign < -0.35 || endAlign < -0.35) {
      return { valid: false, reason: 'Sudut terlalu tajam — gunakan mode Loop 270°', startElev, endElev, deltaElev, lanes, rampStyle };
    }
  }

  // Check minimum spacing against ALL existing Slip Road anchors on the same host segment & side
  if (roadGraph.slipRoads) {
    for (const existing of roadGraph.slipRoads.values()) {
      if (existing.id === ignoreSlipId) continue;
      for (const exAnc of [existing.startAnchor, existing.endAnchor]) {
        const ev = evaluateSlipAnchor(roadGraph, exAnc);
        if (!ev) continue;
        if (ev.segId === a.segId && ev.dir === a.dir && dist(ev.x, ev.y, a.x, a.y) < MIN_ANCHOR_SPACING) {
          return {
            valid: false,
            reason: `Titik awal terlalu dekat dengan Slip Road lain (<${MIN_ANCHOR_SPACING}m)`,
            startElev,
            endElev,
            deltaElev,
            lanes,
            rampStyle,
          };
        }
        if (ev.segId === b.segId && ev.dir === b.dir && dist(ev.x, ev.y, b.x, b.y) < MIN_ANCHOR_SPACING) {
          return {
            valid: false,
            reason: `Titik akhir terlalu dekat dengan Slip Road lain (<${MIN_ANCHOR_SPACING}m)`,
            startElev,
            endElev,
            deltaElev,
            lanes,
            rampStyle,
          };
        }
      }
    }
  }

  // Compute full 3D geometry to validate ramp length, grade %, turning radius, boundary & 3D clearances
  const sg = computeIndependentSlipGeometry(roadGraph, {
    startAnchor: a,
    endAnchor: b,
    lanes,
    rampStyle,
    loopRadius: options.loopRadius,
  });
  if (!sg || !sg.rampPts || sg.rampPts.length < 2) {
    return { valid: false, reason: 'Geometri Slip Road tidak valid', startElev, endElev, deltaElev, lanes, rampStyle };
  }

  const meta = {
    startElev,
    endElev,
    deltaElev,
    rampLength: sg.rampLength,
    gradePct: sg.gradePct,
    minRadius: sg.minRadius,
    lanes,
    rampStyle,
  };

  // Vertical Grade & Ramp Length Validation for Multi-Level Connections (-2..+2)
  if (absDelta > 0) {
    const minReqLen = Math.round((absDelta * ELEV_LEVEL_METERS) / (MAX_RAMP_GRADE_PCT / 100));
    if (sg.gradePct > MAX_RAMP_GRADE_PCT || sg.rampLength < minReqLen) {
      return {
        valid: false,
        reason: `Ramp terlalu curam (${sg.gradePct.toFixed(1)}%, maks ${MAX_RAMP_GRADE_PCT}% · min ${minReqLen}m)`,
        ...meta,
      };
    }
  }

  // Horizontal Curvature Validation (prevent tight un-drivable kinks on ramps)
  const minRadReq = rampStyle === 'loop' ? 6.5 : MIN_RAMP_TURN_RADIUS;
  if (absDelta > 0 && sg.minRadius < minRadReq) {
    return {
      valid: false,
      reason: `Radius tikungan ramp terlalu sempit (${sg.minRadius.toFixed(1)}m, min ${minRadReq}m)`,
      ...meta,
    };
  }

  // Region Boundary Check along entire curved ramp
  if (terrain) {
    for (let i = 0; i < sg.rampPts.length; i += 2) {
      if (!isPointInBoundary(sg.rampPts[i].x, sg.rampPts[i].y, terrain)) {
        return { valid: false, reason: 'Slip Road keluar dari batas wilayah', ...meta };
      }
    }
  }

  // 3D Vertical Clearance Check against other road segments:
  // Allows visually crossing OVER/UNDER another road when |zRamp - zOther| >= 0.55 levels,
  // but prevents colliding with another road at the same elevation!
  if (absDelta > 0) {
    const nPts = sg.rampPts.length;
    const iStart = Math.max(2, Math.floor(nPts * 0.16));
    const iEnd = Math.min(nPts - 3, Math.ceil(nPts * 0.84));
    for (const other of roadGraph.segments.values()) {
      if (other.id === a.segId || other.id === b.segId || other.isSlipRoad) continue;
      const o0 = roadGraph.nodes.get(other.n0);
      const o1 = roadGraph.nodes.get(other.n1);
      if (!o0 || !o1) continue;
      const oSpec = computeRoadGeometrySpec(other);
      const hitThreshold = oSpec.pavedW * 0.5 + sg.slipHalfC * 0.85;

      for (let i = iStart; i <= iEnd; i += 2) {
        const pt = sg.rampPts[i];
        const hit = closestPointOnQuad(o0, other.ctrl, o1, pt.x, pt.y, 12);
        if (hit.dist < hitThreshold) {
          const otherElev = roadGraph.getSegmentElevationAt
            ? roadGraph.getSegmentElevationAt(other, hit.t)
            : (other.elevation || 0);
          if (Math.abs(pt.elev - otherElev) < 0.55) {
            return {
              valid: false,
              reason: 'Konflik elevasi: ramp menabrak jalan lain pada level yang sama',
              ...meta,
            };
          }
        }
      }
    }
  }

  return { valid: true, reason: null, ...meta };
}

/**
 * SINGLE SOURCE OF TRUTH for an Independent Graph-Based Slip Road (1L or 2L, Direct or 270° Cloverleaf Loop,
 * Flat or Multi-Level Elevated -2..+2):
 * Computes C1-continuous Cubic Bezier / 2-Segment Loop Spline centerline, continuous S-curve 3D elevation &
 * render-layer profiles, per-lane centerlines, outer/inner curbs, gradual diverge/merge tapers (including
 * smart 1<->2 lane fan-out/zipper-merge tapers), and exact 3D trajectories.
 * NEVER modifies host segments — adding Slip Road #2, #3, #4... leaves all existing ones 100% intact!
 */
export function computeIndependentSlipGeometry(roadGraph, slip) {
  const a = slip.startAnchor && slip.startAnchor.tx !== undefined
    ? slip.startAnchor
    : evaluateSlipAnchor(roadGraph, slip.startAnchor);
  const b = slip.endAnchor && slip.endAnchor.tx !== undefined
    ? slip.endAnchor
    : evaluateSlipAnchor(roadGraph, slip.endAnchor);
  if (!a || !b) return null;

  const lanes = Math.max(1, Math.min(2, Math.round(slip.lanes || 1)));
  const rampStyle = slip.rampStyle === 'loop' ? 'loop' : 'direct';
  const startElev = a.elevation;
  const endElev = b.elevation;
  const startExact = a.exactElevation ?? startElev;
  const endExact = b.exactElevation ?? endElev;
  const deltaElev = endElev - startElev;
  const startRenderLayer = a.hostRenderLayer ?? startElev;
  const endRenderLayer = b.hostRenderLayer ?? endElev;
  const deltaLayer = endRenderLayer - startRenderLayer;
  const isElevatedRamp = Math.abs(endExact - startExact) > 0.05 || startRenderLayer !== endRenderLayer;

  const dirA = { x: a.tx, y: a.ty };
  const dirB = { x: b.tx, y: b.ty };
  const leftA = { x: a.lx, y: a.ly };
  const leftB = { x: b.lx, y: b.ly };

  // Dynamic half-width for 1-lane (1.75m) or 2-lane (3.50m) slip road; inner curb stays 0.00m flush with host curb!
  const slipHalfC = (lanes * LANE_WIDTH) * 0.5;
  const pRamp0 = { x: a.curbX + leftA.x * slipHalfC, y: a.curbY + leftA.y * slipHalfC };
  const pRamp3 = { x: b.curbX + leftB.x * slipHalfC, y: b.curbY + leftB.y * slipHalfC };

  const rDx = pRamp3.x - pRamp0.x;
  const rDy = pRamp3.y - pRamp0.y;
  const rChord = Math.max(4, Math.hypot(rDx, rDy));

  const rampPts = [];
  const outerCurbPts = [];
  const innerCurbPts = [];
  const cumLen = [0];
  let totalLen = 0;

  let pRamp1;
  let pRamp2;

  const pushSample = (p, tan) => {
    const lN = { x: tan.y, y: -tan.x };
    if (rampPts.length > 0) {
      const prev = rampPts[rampPts.length - 1];
      totalLen += dist(prev.x, prev.y, p.x, p.y);
      cumLen.push(totalLen);
    }
    rampPts.push({
      x: p.x,
      y: p.y,
      tx: tan.x,
      ty: tan.y,
      lx: lN.x,
      ly: lN.y,
      elev: startExact,
      layerZ: startRenderLayer,
      z: startExact * ELEV_LEVEL_METERS,
    });
    outerCurbPts.push({ x: p.x + lN.x * slipHalfC, y: p.y + lN.y * slipHalfC, elev: startExact, layerZ: startRenderLayer });
    innerCurbPts.push({ x: p.x - lN.x * slipHalfC, y: p.y - lN.y * slipHalfC, elev: startExact, layerZ: startRenderLayer });
  };

  if (rampStyle === 'loop') {
    // Iconic Semanggi 270° Cloverleaf Loop Spline (2 C1-continuous Cubic Bezier arcs looping outward to the left!)
    const loopR = clamp(slip.loopRadius || Math.max(rChord * 0.85, 28), 22, 52);
    const midX = (pRamp0.x + pRamp3.x) * 0.5;
    const midY = (pRamp0.y + pRamp3.y) * 0.5;
    // Outward petal vector pointing into the loop quadrant
    let ox = dirA.x - dirB.x + (leftA.x + leftB.x) * 0.65;
    let oy = dirA.y - dirB.y + (leftA.y + leftB.y) * 0.65;
    const oLen = Math.hypot(ox, oy);
    if (oLen < 0.08) {
      ox = leftA.x;
      oy = leftA.y;
    } else {
      ox /= oLen;
      oy /= oLen;
    }
    const pApex = { x: midX + ox * loopR, y: midY + oy * loopR };
    // Tangential direction at apex: CCW (left-turning) perpendicular to outward petal vector (ox, oy)
    const tApex = { x: oy, y: -ox };
    const hOut = loopR * 0.78;
    const hApex = loopR * 0.66;
    const c1 = { x: pRamp0.x + dirA.x * hOut, y: pRamp0.y + dirA.y * hOut };
    const c2 = { x: pApex.x - tApex.x * hApex, y: pApex.y - tApex.y * hApex };
    const c3 = { x: pApex.x + tApex.x * hApex, y: pApex.y + tApex.y * hApex };
    const c4 = { x: pRamp3.x - dirB.x * hOut, y: pRamp3.y - dirB.y * hOut };
    pRamp1 = c1;
    pRamp2 = c4;

    const halfSteps = 24;
    for (let i = 0; i <= halfSteps; i++) {
      const t = i / halfSteps;
      pushSample(cubicPoint(pRamp0, c1, c2, pApex, t), cubicTangent(pRamp0, c1, c2, pApex, t));
    }
    for (let i = 1; i <= halfSteps; i++) {
      const t = i / halfSteps;
      pushSample(cubicPoint(pApex, c3, c4, pRamp3, t), cubicTangent(pApex, c3, c4, pRamp3, t));
    }
  } else {
    // Direct / On-Ramp / Off-Ramp / Sweeping Directional Connector (C1-tangential Cubic Bezier)
    let h0 = clamp(rChord * (isElevatedRamp ? 0.39 : 0.36), isElevatedRamp ? 6 : 4, isElevatedRamp ? 46 : 30);
    let h1 = h0;
    const denom = dirA.x * (-dirB.y) - dirA.y * (-dirB.x);
    if (Math.abs(denom) > 0.12) {
      const t = (rDx * (-dirB.y) - rDy * (-dirB.x)) / denom;
      const u = (rDx * (-dirA.y) - rDy * (-dirA.x)) / denom;
      if (t > 2 && u > 2 && t < rChord * 1.65 && u < rChord * 1.65) {
        h0 = clamp(t * 0.58, 3.5, rChord * 0.62);
        h1 = clamp(u * 0.58, 3.5, rChord * 0.62);
      }
    }
    pRamp1 = { x: pRamp0.x + dirA.x * h0, y: pRamp0.y + dirA.y * h0 };
    pRamp2 = { x: pRamp3.x - dirB.x * h1, y: pRamp3.y - dirB.y * h1 };

    const rampSteps = isElevatedRamp ? 40 : 32;
    for (let i = 0; i <= rampSteps; i++) {
      const t = i / rampSteps;
      pushSample(cubicPoint(pRamp0, pRamp1, pRamp2, pRamp3, t), cubicTangent(pRamp0, pRamp1, pRamp2, pRamp3, t));
    }
  }

  // Assign smooth C1 Hermite S-curve elevation & render-layer profile (zero vertical slope at both ends!)
  const rampLength = Math.max(1, totalLen);
  const nPts = rampPts.length;
  let minRadius = Infinity;
  for (let i = 0; i < nPts; i++) {
    const u = cumLen[i] / rampLength;
    const smoothU = u * u * (3 - 2 * u);
    const ptElev = startExact + (endExact - startExact) * smoothU;
    const ptLayerZ = startRenderLayer + deltaLayer * smoothU;
    rampPts[i].u = u;
    rampPts[i].elev = ptElev;
    rampPts[i].layerZ = ptLayerZ;
    rampPts[i].z = ptElev * ELEV_LEVEL_METERS;
    outerCurbPts[i].elev = ptElev;
    outerCurbPts[i].layerZ = ptLayerZ;
    innerCurbPts[i].elev = ptElev;
    innerCurbPts[i].layerZ = ptLayerZ;

    if (i > 0 && i < nPts - 1) {
      const aPrev = Math.atan2(rampPts[i - 1].ty, rampPts[i - 1].tx);
      const aNext = Math.atan2(rampPts[i + 1].ty, rampPts[i + 1].tx);
      const dTheta = Math.abs(angleDiff(aPrev, aNext));
      const ds = Math.max(0.1, cumLen[i + 1] - cumLen[i - 1]);
      if (dTheta > 0.002) {
        const r = ds / dTheta;
        if (r < minRadius) minRadius = r;
      }
    }
  }
  const riseMeters = Math.abs(deltaElev) * ELEV_LEVEL_METERS;
  const gradePct = (riseMeters / rampLength) * 100;

  // Build per-lane centerline polylines (1 lane -> [rampPts]; 2 lanes -> [outerLeftLanePts, innerRightLanePts])
  const laneCenterPts = [];
  if (lanes === 1) {
    laneCenterPts.push(rampPts);
  } else {
    const l0 = [];
    const l1 = [];
    const halfLW = LANE_WIDTH * 0.5;
    for (let i = 0; i < nPts; i++) {
      const p = rampPts[i];
      l0.push({ ...p, x: p.x + p.lx * halfLW, y: p.y + p.ly * halfLW });
      l1.push({ ...p, x: p.x - p.lx * halfLW, y: p.y - p.ly * halfLW });
    }
    laneCenterPts.push(l0, l1);
  }

  // Dynamic gradual taper length (longer & gentler for 2-lane ramps or elevated highway connectors!)
  const availA = (a.dir === 1 ? a.t : 1 - a.t) * a.segLen;
  const availB = (b.dir === 1 ? 1 - b.t : b.t) * b.segLen;
  const baseTaper = lanes === 2 ? 17.5 : 13;
  const taperLenA = clamp(Math.min(baseTaper, Math.max(12, rChord * 0.28), availA * 0.72), 6.0, baseTaper);
  const taperLenB = clamp(Math.min(baseTaper, Math.max(12, rChord * 0.28), availB * 0.72), 6.0, baseTaper);

  // Diverge Taper (on Road A outer curb at startElev)
  const divergeEdgeStart = {
    x: a.curbX - dirA.x * taperLenA,
    y: a.curbY - dirA.y * taperLenA,
  };
  const divergeEdgeEnd = { x: a.curbX, y: a.curbY };
  const divergeOuterEnd = {
    x: pRamp0.x + leftA.x * slipHalfC,
    y: pRamp0.y + leftA.y * slipHalfC,
  };
  const divergeOuterPts = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    const pt = cubicPoint(
      divergeEdgeStart,
      { x: divergeEdgeStart.x + dirA.x * (taperLenA * 0.48), y: divergeEdgeStart.y + dirA.y * (taperLenA * 0.48) },
      { x: divergeOuterEnd.x - dirA.x * (taperLenA * 0.48), y: divergeOuterEnd.y - dirA.y * (taperLenA * 0.48) },
      divergeOuterEnd,
      t
    );
    divergeOuterPts.push({ ...pt, elev: startExact, layerZ: startRenderLayer });
  }

  // Merge Taper (on Road B outer curb at endElev)
  const mergeEdgeStart = { x: b.curbX, y: b.curbY };
  const mergeEdgeEnd = {
    x: b.curbX + dirB.x * taperLenB,
    y: b.curbY + dirB.y * taperLenB,
  };
  const mergeOuterStart = {
    x: pRamp3.x + leftB.x * slipHalfC,
    y: pRamp3.y + leftB.y * slipHalfC,
  };
  const mergeOuterPts = [];
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    const pt = cubicPoint(
      mergeOuterStart,
      { x: mergeOuterStart.x + dirB.x * (taperLenB * 0.48), y: mergeOuterStart.y + dirB.y * (taperLenB * 0.48) },
      { x: mergeEdgeEnd.x - dirB.x * (taperLenB * 0.48), y: mergeEdgeEnd.y - dirB.y * (taperLenB * 0.48) },
      mergeEdgeEnd,
      t
    );
    mergeOuterPts.push({ ...pt, elev: endExact, layerZ: endRenderLayer });
  }

  // Exact per-lane diverge & merge C1-continuous vehicle trajectories (supports 1L, 2L, and 1<->2 lane transitions!)
  const pLaneA = { x: a.x - dirA.x * taperLenA, y: a.y - dirA.y * taperLenA };
  const pLaneB = { x: b.x + dirB.x * taperLenB, y: b.y + dirB.y * taperLenB };

  const buildTransitionPath = (pStart, dirS, pEnd, dirE, tLen) => {
    const pts = [];
    for (let i = 0; i <= 12; i++) {
      const t = i / 12;
      pts.push(
        cubicPoint(
          pStart,
          { x: pStart.x + dirS.x * (tLen * 0.48), y: pStart.y + dirS.y * (tLen * 0.48) },
          { x: pEnd.x - dirE.x * (tLen * 0.48), y: pEnd.y - dirE.y * (tLen * 0.48) },
          pEnd,
          t
        )
      );
    }
    return pts;
  };

  const divergePaths = laneCenterPts.map((lPts, idx) => {
    // Lane 0 diverges from outermost host lane (pLaneA); Lane 1 diverges smoothly from 2nd lane (or expands from pLaneA if 1-lane host)
    const hostSameDir = a.seg ? computeRoadGeometrySpec(a.seg).laneOffsets.filter((l) => l.dir === a.dir).length : 1;
    const inwardShift = idx === 1 && hostSameDir >= 2 ? -LANE_WIDTH : 0;
    const pStart = { x: pLaneA.x + leftA.x * inwardShift, y: pLaneA.y + leftA.y * inwardShift };
    return {
      laneIdx: idx,
      hostLanePos: idx === 1 && hostSameDir >= 2 ? 1 : 0,
      pHost: pStart,
      pts: buildTransitionPath(pStart, dirA, lPts[0], dirA, taperLenA),
    };
  });

  const mergePaths = laneCenterPts.map((lPts, idx) => {
    const hostSameDir = b.seg ? computeRoadGeometrySpec(b.seg).laneOffsets.filter((l) => l.dir === b.dir).length : 1;
    const inwardShift = idx === 1 && hostSameDir >= 2 ? -LANE_WIDTH : 0;
    const pEnd = { x: pLaneB.x + leftB.x * inwardShift, y: pLaneB.y + leftB.y * inwardShift };
    return {
      laneIdx: idx,
      hostLanePos: idx === 1 && hostSameDir >= 2 ? 1 : 0,
      pHost: pEnd,
      pts: buildTransitionPath(lPts[lPts.length - 1], dirB, pEnd, dirB, taperLenB),
    };
  });

  const divergePathPts = divergePaths[0].pts;
  const mergePathPts = mergePaths[0].pts;
  const fullOuterCurb = [...divergeOuterPts, ...outerCurbPts.slice(1), ...mergeOuterPts.slice(1)];

  return {
    startEval: a,
    endEval: b,
    lanes,
    rampStyle,
    startElev,
    endElev,
    startExact,
    endExact,
    deltaElev,
    startRenderLayer,
    endRenderLayer,
    minLayer: Math.min(startRenderLayer, endRenderLayer),
    maxLayer: Math.max(startRenderLayer, endRenderLayer),
    minElev: Math.min(startElev, endElev),
    maxElev: Math.max(startElev, endElev),
    isElevatedRamp,
    rampLength,
    gradePct,
    minRadius,
    dirA,
    dirB,
    leftA,
    leftB,
    asphaltColor: a.asphalt || b.asphalt || '#464d52',
    slipHalfC,
    taperLenA,
    taperLenB,
    pRamp0,
    pRamp1,
    pRamp2,
    pRamp3,
    pLaneA,
    pLaneB,
    rampPts,
    laneCenterPts,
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
    divergePaths,
    mergePaths,
    elevation: startElev,
  };
}

/**
 * Find the nearest independent Slip Road to a world point (for Selection / Deletion without touching host roads!).
 */
export function findNearestSlipRoad(roadGraph, wx, wy, maxDist = 10) {
  if (!roadGraph.slipRoads || roadGraph.slipRoads.size === 0) return null;
  let best = null;
  let bestD = maxDist;
  for (const slip of roadGraph.slipRoads.values()) {
    const sg = computeIndependentSlipGeometry(roadGraph, slip);
    if (!sg) continue;
    for (let i = 0; i < sg.rampPts.length; i++) {
      const d = dist(wx, wy, sg.rampPts[i].x, sg.rampPts[i].y);
      if (d < bestD) {
        bestD = d;
        best = { slip, dist: d, geom: sg };
      }
    }
  }
  return best;
}

// ==================== Modular Multi-Level Interchange Blueprints (Semanggi / Parclo / Trumpet / Stack 3L) ====================

export const INTERCHANGE_PRESETS = {
  cloverleaf: {
    id: 'cloverleaf',
    name: 'Simpang Susun Semanggi',
    short: 'Semanggi',
    radius: 155,
    desc: 'Cloverleaf penuh: 0 & +1 dengan 4 Loop 270° + 4 Direct Ramp',
  },
  parclo: {
    id: 'parclo',
    name: 'Partial Cloverleaf (Parclo)',
    short: 'Parclo',
    radius: 145,
    desc: 'Kompak: 0 & +1 dengan 2 Loop 270° diagonal + 2 Direct Ramp',
  },
  trumpet: {
    id: 'trumpet',
    name: 'Trumpet Interchange',
    short: 'Trumpet',
    radius: 155,
    desc: 'Simpang T bertingkat tanpa lampu lalin: 1 Loop + 3 Direct Ramp',
  },
  stack: {
    id: 'stack',
    name: 'Directional Stack 3-Level',
    short: 'Stack 3L',
    radius: 170,
    desc: 'Interchange 3 tingkat (0 / +1 / +2) dengan ramp cepat 2 lajur',
  },
};

/**
 * Compute world-space preview blueprint (main axes & ramp definitions) for an Interchange Preset
 * centered at (cx, cy) rotated by rotRad. Strictly validates that all outer points lie inside terrain boundary.
 */
export function computeInterchangeBlueprint(presetKey, cx, cy, rotRad = 0, terrain = null) {
  const meta = INTERCHANGE_PRESETS[presetKey];
  if (!meta) return null;

  const cos = Math.cos(rotRad);
  const sin = Math.sin(rotRad);
  const toWorld = (lx, ly) => ({
    x: cx + lx * cos - ly * sin,
    y: cy + lx * sin + ly * cos,
  });

  const R = meta.radius;
  const axes = [];
  const rampSpecs = [];

  if (presetKey === 'cloverleaf' || presetKey === 'parclo') {
    // Axis 0: East-West Ground Highway (elev 0), Axis 1: North-South Flyover Highway (elev +1)
    axes.push(
      { key: 'ew', p0: toWorld(-R, 0), p1: toWorld(R, 0), elev: 0, type: 'highway', lanes: 4 },
      { key: 'ns', p0: toWorld(0, -R), p1: toWorld(0, R), elev: 1, type: 'highway', lanes: 4 }
    );
    // 4 Outer Direct Ramps (left-turning bypasses in Indonesia LHT: E->N, W->S, S->E, N->W)
    const directAll = [
      { from: 'ew', fDir: 1, fT: 0.24, to: 'ns', tDir: -1, tT: 0.24, style: 'direct', lanes: 1 },
      { from: 'ew', fDir: -1, fT: 0.76, to: 'ns', tDir: 1, tT: 0.76, style: 'direct', lanes: 1 },
      { from: 'ns', fDir: 1, fT: 0.24, to: 'ew', tDir: 1, tT: 0.76, style: 'direct', lanes: 1 },
      { from: 'ns', fDir: -1, fT: 0.76, to: 'ew', tDir: -1, tT: 0.24, style: 'direct', lanes: 1 },
    ];
    // 4 Inner 270° Cloverleaf Loop Ramps (right-turning grade-separated loops in Indonesia LHT!)
    const loopAll = [
      { from: 'ew', fDir: 1, fT: 0.62, to: 'ns', tDir: 1, tT: 0.62, style: 'loop', loopRadius: 34, lanes: 1 },
      { from: 'ew', fDir: -1, fT: 0.38, to: 'ns', tDir: -1, tT: 0.38, style: 'loop', loopRadius: 34, lanes: 1 },
      { from: 'ns', fDir: 1, fT: 0.62, to: 'ew', tDir: -1, tT: 0.38, style: 'loop', loopRadius: 34, lanes: 1 },
      { from: 'ns', fDir: -1, fT: 0.38, to: 'ew', tDir: 1, tT: 0.62, style: 'loop', loopRadius: 34, lanes: 1 },
    ];
    if (presetKey === 'cloverleaf') {
      rampSpecs.push(...directAll, ...loopAll);
    } else {
      // Partial Cloverleaf: 2 diagonal direct ramps + 2 diagonal loop ramps
      rampSpecs.push(directAll[0], directAll[1], loopAll[0], loopAll[1]);
    }
  } else if (presetKey === 'trumpet') {
    // Axis 0: Continuous East-West Highway (elev 0), Axis 1: Terminating North Flyover Highway (elev +1)
    axes.push(
      { key: 'ew', p0: toWorld(-R, 0), p1: toWorld(R, 0), elev: 0, type: 'highway', lanes: 4 },
      { key: 'n', p0: toWorld(0, -R), p1: toWorld(0, -24), elev: 1, type: 'highway', lanes: 4 }
    );
    rampSpecs.push(
      { from: 'ew', fDir: 1, fT: 0.22, to: 'n', tDir: -1, tT: 0.42, style: 'direct', lanes: 1 },
      { from: 'n', fDir: 1, fT: 0.52, to: 'ew', tDir: 1, tT: 0.78, style: 'direct', lanes: 1 },
      { from: 'n', fDir: 1, fT: 0.30, to: 'ew', tDir: -1, tT: 0.22, style: 'direct', lanes: 1 },
      { from: 'ew', fDir: -1, fT: 0.66, to: 'n', tDir: -1, tT: 0.68, style: 'loop', loopRadius: 34, lanes: 1 }
    );
  } else if (presetKey === 'stack') {
    // 3-Level Directional Stack: Ground (0) + Flyover (+1) + High-speed 2-lane Directional Connectors (+2 bridge span)
    axes.push(
      { key: 'ew', p0: toWorld(-R, 0), p1: toWorld(R, 0), elev: 0, type: 'highway', lanes: 6 },
      { key: 'ns', p0: toWorld(0, -R), p1: toWorld(0, R), elev: 1, type: 'highway', lanes: 6 },
      { key: 'upper', p0: toWorld(-R * 0.55, -R * 0.55), p1: toWorld(R * 0.55, R * 0.55), elev: 2, type: 'highway', lanes: 4 }
    );
    rampSpecs.push(
      { from: 'ew', fDir: 1, fT: 0.20, to: 'ns', tDir: -1, tT: 0.20, style: 'direct', lanes: 2 },
      { from: 'ew', fDir: -1, fT: 0.80, to: 'ns', tDir: 1, tT: 0.80, style: 'direct', lanes: 2 },
      { from: 'ns', fDir: 1, fT: 0.20, to: 'ew', tDir: 1, tT: 0.80, style: 'direct', lanes: 2 },
      { from: 'ns', fDir: -1, fT: 0.80, to: 'ew', tDir: -1, tT: 0.20, style: 'direct', lanes: 2 },
      { from: 'ns', fDir: 1, fT: 0.32, to: 'upper', tDir: 1, tT: 0.72, style: 'direct', lanes: 1 },
      { from: 'upper', fDir: 1, fT: 0.78, to: 'ew', tDir: 1, tT: 0.82, style: 'direct', lanes: 1 }
    );
  }

  // Validate region boundary containment
  let valid = true;
  let reason = null;
  if (terrain) {
    const checkPts = [toWorld(0, 0), ...axes.flatMap((ax) => [ax.p0, ax.p1])];
    for (const pt of checkPts) {
      if (!isPointInBoundary(pt.x, pt.y, terrain)) {
        valid = false;
        reason = 'Interchange keluar dari batas wilayah peta';
        break;
      }
    }
  }

  return { presetKey, meta, cx, cy, rotRad, radius: R, axes, rampSpecs, valid, reason };
}

/**
 * Stamp a Modular Multi-Level Interchange into roadGraph as 100% independent road segments & slip roads!
 * Every single highway axis and ramp can be individually selected, modified, widened, or deleted afterwards.
 */
export function buildInterchangePreset(roadGraph, presetKey, cx, cy, rotRad = 0, options = {}, terrain = null) {
  const bp = computeInterchangeBlueprint(presetKey, cx, cy, rotRad, terrain);
  if (!bp || !bp.valid) return { ok: false, reason: bp?.reason || 'Interchange tidak valid' };

  roadGraph.pushHistory();
  const createdSegs = new Map();
  const createdSlips = [];

  for (const ax of bp.axes) {
    const n0 = roadGraph.addNode(ax.p0.x, ax.p0.y, ax.elev);
    const n1 = roadGraph.addNode(ax.p1.x, ax.p1.y, ax.elev);
    const seg = roadGraph.addSegment(n0.id, n1.id, {
      type: ax.type,
      lanes: ax.lanes,
      oneWay: false,
      elevation: ax.elev,
      median: ax.lanes >= 4,
      sidewalk: false,
      barrier: ax.elev !== 0,
    });
    if (seg) createdSegs.set(ax.key, seg);
  }

  const pickOuterLeftLane = (seg, dir) => {
    const spec = computeRoadGeometrySpec(seg);
    const sameDir = spec.laneOffsets.filter((l) => l.dir === dir);
    sameDir.sort((a, b) => (dir >= 0 ? a.index - b.index : b.index - a.index));
    return sameDir[0] || spec.laneOffsets[0];
  };

  for (const r of bp.rampSpecs) {
    const fromSeg = createdSegs.get(r.from);
    const toSeg = createdSegs.get(r.to);
    if (!fromSeg || !toSeg) continue;
    const fLane = pickOuterLeftLane(fromSeg, r.fDir);
    const tLane = pickOuterLeftLane(toSeg, r.tDir);
    if (!fLane || !tLane) continue;

    const startAnc = evaluateSlipAnchor(roadGraph, {
      segId: fromSeg.id,
      t: r.fT,
      laneIndex: fLane.index,
      dir: fLane.dir,
    });
    const endAnc = evaluateSlipAnchor(roadGraph, {
      segId: toSeg.id,
      t: r.tT,
      laneIndex: tLane.index,
      dir: tLane.dir,
    });
    if (!startAnc || !endAnc) continue;

    const slipLanes = options.lanes ? Math.max(r.lanes || 1, options.lanes) : (r.lanes || 1);
    const slip = roadGraph.addSlipRoad(
      startAnc,
      endAnc,
      {
        type: 'ramp',
        lanes: Math.min(2, slipLanes),
        rampStyle: r.style || 'direct',
        loopRadius: r.loopRadius || null,
        startElev: startAnc.elevation,
        endElev: endAnc.elevation,
        elevation: Math.max(startAnc.elevation, endAnc.elevation),
      },
      false
    );
    if (slip) createdSlips.push(slip);
  }

  return {
    ok: true,
    name: bp.meta.name,
    segments: Array.from(createdSegs.values()),
    slips: createdSlips,
  };
}
