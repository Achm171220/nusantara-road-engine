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
 * Validate a candidate Slip Road (Flat OR Multi-Level Elevated -1 / 0 / +1) between startAnchor and endAnchor:
 * - Horizontal checks: min length, anchor spacing, flow direction alignment, turning radius, region boundary
 * - Vertical checks: elevation delta (-1 <-> 0, 0 <-> +1, -1 <-> +1), max grade (%), and 3D vertical clearance
 *   against crossed roads (allows passing OVER/UNDER with >= 0.55 level clearance, blocks same-level collisions!).
 * Returns { valid, reason, startElev, endElev, deltaElev, rampLength, gradePct, minRadius }
 */
export function validateSlipRoadCandidate(roadGraph, startAnchor, endAnchor, ignoreSlipId = null, terrain = null) {
  if (!startAnchor || !endAnchor) {
    return { valid: false, reason: 'Pilih titik awal & akhir pada lajur jalan' };
  }

  const a = startAnchor.tx !== undefined ? startAnchor : evaluateSlipAnchor(roadGraph, startAnchor);
  const b = endAnchor.tx !== undefined ? endAnchor : evaluateSlipAnchor(roadGraph, endAnchor);
  if (!a || !b) {
    return { valid: false, reason: 'Anchor tidak terhubung ke jalan valid' };
  }

  const startElev = a.elevation;
  const endElev = b.elevation;
  const deltaElev = endElev - startElev;
  const absDelta = Math.abs(deltaElev);

  if (terrain && (!isPointInBoundary(a.x, a.y, terrain) || !isPointInBoundary(b.x, b.y, terrain))) {
    return { valid: false, reason: 'Anchor harus di dalam batas wilayah', startElev, endElev, deltaElev };
  }

  if (absDelta > 2) {
    return { valid: false, reason: 'Perbedaan elevasi terlalu ekstrem (maks 2 tingkat)', startElev, endElev, deltaElev };
  }

  const chord = dist(a.rampX, a.rampY, b.rampX, b.rampY);
  if (chord < MIN_SLIP_LENGTH) {
    return { valid: false, reason: `Jarak terlalu pendek (min ${MIN_SLIP_LENGTH}m)`, startElev, endElev, deltaElev };
  }

  if (a.segId === b.segId && a.dir === b.dir && Math.abs(a.t - b.t) * a.segLen < 24) {
    return { valid: false, reason: 'Titik awal & akhir terlalu dekat di lajur yang sama', startElev, endElev, deltaElev };
  }

  // Prevent reversing backward along the exact same direction of the same segment
  if (a.segId === b.segId && a.dir === b.dir) {
    const forwardOrder = a.dir === 1 ? b.t > a.t : b.t < a.t;
    if (!forwardOrder) {
      return { valid: false, reason: 'Arah Slip Road melawan arus lajur', startElev, endElev, deltaElev };
    }
  }

  // Check heading alignment: start tangent must generally progress toward end anchor (prevent sharp 180° hairpin)
  const chordDirX = (b.rampX - a.rampX) / chord;
  const chordDirY = (b.rampY - a.rampY) / chord;
  const startAlign = a.tx * chordDirX + a.ty * chordDirY;
  const endAlign = b.tx * chordDirX + b.ty * chordDirY;
  if (startAlign < -0.35 || endAlign < -0.35) {
    return { valid: false, reason: 'Sudut terlalu tajam / melawan arah arus lajur', startElev, endElev, deltaElev };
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
          };
        }
        if (ev.segId === b.segId && ev.dir === b.dir && dist(ev.x, ev.y, b.x, b.y) < MIN_ANCHOR_SPACING) {
          return {
            valid: false,
            reason: `Titik akhir terlalu dekat dengan Slip Road lain (<${MIN_ANCHOR_SPACING}m)`,
            startElev,
            endElev,
            deltaElev,
          };
        }
      }
    }
  }

  // Compute full 3D geometry to validate ramp length, grade %, turning radius, boundary & 3D clearances
  const sg = computeIndependentSlipGeometry(roadGraph, { startAnchor: a, endAnchor: b });
  if (!sg || !sg.rampPts || sg.rampPts.length < 2) {
    return { valid: false, reason: 'Geometri Slip Road tidak valid', startElev, endElev, deltaElev };
  }

  const meta = {
    startElev,
    endElev,
    deltaElev,
    rampLength: sg.rampLength,
    gradePct: sg.gradePct,
    minRadius: sg.minRadius,
  };

  // Vertical Grade & Ramp Length Validation for Multi-Level Connections (-1 <-> 0, 0 <-> +1, -1 <-> +1)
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
  if (absDelta > 0 && sg.minRadius < MIN_RAMP_TURN_RADIUS) {
    return {
      valid: false,
      reason: `Radius tikungan ramp terlalu sempit (${sg.minRadius.toFixed(1)}m, min ${MIN_RAMP_TURN_RADIUS}m)`,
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
      const hitThreshold = oSpec.pavedW * 0.5 + 1.5;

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
 * SINGLE SOURCE OF TRUTH for an Independent Graph-Based Slip Road (Flat & Multi-Level Elevated):
 * Computes C1-continuous Cubic Bezier centerline, continuous S-curve vertical elevation profile z(u),
 * outer/inner curbs, gradual diverge/merge tapers, dashed lane-edge guides, and exact 3D trajectory.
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

  const slipHalfC = LANE_WIDTH * 0.5; // 1.75m (1 lane)
  const pRamp0 = { x: a.rampX, y: a.rampY };
  const pRamp3 = { x: b.rampX, y: b.rampY };

  const rDx = pRamp3.x - pRamp0.x;
  const rDy = pRamp3.y - pRamp0.y;
  const rChord = Math.max(4, Math.hypot(rDx, rDy));

  // Optimal C1-tangential Cubic Bezier control points (gentler sweep for multi-level elevated ramps!)
  let h0 = clamp(rChord * (isElevatedRamp ? 0.38 : 0.36), isElevatedRamp ? 6 : 4, isElevatedRamp ? 38 : 28);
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
  const pRamp1 = { x: pRamp0.x + dirA.x * h0, y: pRamp0.y + dirA.y * h0 };
  const pRamp2 = { x: pRamp3.x - dirB.x * h1, y: pRamp3.y - dirB.y * h1 };

  // Sample main curved 1-lane ramp centerline + left/right curb polylines + continuous 3D elevation profile
  const rampSteps = isElevatedRamp ? 40 : 32;
  const rampPts = [];
  const outerCurbPts = [];
  const innerCurbPts = [];
  const cumLen = [0];
  let totalLen = 0;

  for (let i = 0; i <= rampSteps; i++) {
    const t = i / rampSteps;
    const p = cubicPoint(pRamp0, pRamp1, pRamp2, pRamp3, t);
    const tan = cubicTangent(pRamp0, pRamp1, pRamp2, pRamp3, t);
    const lN = { x: tan.y, y: -tan.x };
    if (i > 0) {
      totalLen += dist(rampPts[i - 1].x, rampPts[i - 1].y, p.x, p.y);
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
  }

  // Assign smooth C1 Hermite S-curve elevation & render-layer profile (zero vertical slope at both ends!)
  const rampLength = Math.max(1, totalLen);
  let minRadius = Infinity;
  for (let i = 0; i <= rampSteps; i++) {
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

    if (i > 0 && i < rampSteps) {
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

  // Dynamic gradual taper length (adapts to available host segment length so it never overshoots nodes!)
  const availA = (a.dir === 1 ? a.t : 1 - a.t) * a.segLen;
  const availB = (b.dir === 1 ? 1 - b.t : b.t) * b.segLen;
  const taperLenA = clamp(Math.min(13, rChord * 0.25, availA * 0.72), 5.5, 13);
  const taperLenB = clamp(Math.min(13, rChord * 0.25, availB * 0.72), 5.5, 13);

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
    divergeOuterPts.push({ ...pt, elev: startElev });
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
    mergeOuterPts.push({ ...pt, elev: endElev });
  }

  // Exact leftmost-lane-to-ramp & ramp-to-leftmost-lane C1-continuous vehicle trajectories
  const pLaneA = { x: a.x - dirA.x * taperLenA, y: a.y - dirA.y * taperLenA };
  const pLaneB = { x: b.x + dirB.x * taperLenB, y: b.y + dirB.y * taperLenB };

  const divergePathPts = [];
  for (let i = 0; i <= 12; i++) {
    const t = i / 12;
    divergePathPts.push(
      cubicPoint(
        pLaneA,
        { x: pLaneA.x + dirA.x * (taperLenA * 0.48), y: pLaneA.y + dirA.y * (taperLenA * 0.48) },
        { x: pRamp0.x - dirA.x * (taperLenA * 0.48), y: pRamp0.y - dirA.y * (taperLenA * 0.48) },
        pRamp0,
        t
      )
    );
  }

  const mergePathPts = [];
  for (let i = 0; i <= 12; i++) {
    const t = i / 12;
    mergePathPts.push(
      cubicPoint(
        pRamp3,
        { x: pRamp3.x + dirB.x * (taperLenB * 0.48), y: pRamp3.y + dirB.y * (taperLenB * 0.48) },
        { x: pLaneB.x - dirB.x * (taperLenB * 0.48), y: pLaneB.y - dirB.y * (taperLenB * 0.48) },
        pLaneB,
        t
      )
    );
  }

  const fullOuterCurb = [...divergeOuterPts, ...outerCurbPts.slice(1), ...mergeOuterPts.slice(1)];

  return {
    startEval: a,
    endEval: b,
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
