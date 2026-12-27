// ==================== Shared Dynamic Roundabout Geometry Engine ====================
// Single source of truth for circular & oval roundabouts (1..6 lanes, mini to mega):
// Used by RoadGraph, LaneGraph, GameRenderer (asphalt, kerbs, edges, markings), and Editor Preview.

import { LANE_WIDTH } from './constants.js';
import { clamp } from './geometry.js';

export const ROUNDABOUT_DEFAULTS = {
  radius: 26,          // Centerline semi-major radius (m); diameter = 2 * radius
  lanes: 2,            // 1..6 circulating lanes
  laneWidth: LANE_WIDTH, // 3.0..4.5 m
  aspectRatio: 1.0,    // 1.0 = perfect circle, >1.0 = oval (rx = radius * sqrt(aspect), ry = radius / sqrt(aspect))
  rotation: 0,         // Radians (orientation for oval roundabouts)
  kerbStyle: 'jakarta', // 'jakarta' | 'concrete' | 'garden' | 'mini'
  markingMode: 'jakarta', // 'jakarta' | 'standard' | 'minimal'
  showZebraCross: true,
  islandScale: 1.0,    // Fine-tune central island clearance (0.85..1.05)
};

/**
 * Normalize a roundabout config/metadata object into a complete geometric specification.
 * Guarantees valid inner island radius, carriageway width, outer rim radius, and oval semi-axes.
 */
export function computeRoundaboutSpec(rb = {}) {
  const lanes = clamp(Math.round(rb.lanes ?? ROUNDABOUT_DEFAULTS.lanes), 1, 6);
  const laneWidth = clamp(Number(rb.laneWidth ?? ROUNDABOUT_DEFAULTS.laneWidth) || LANE_WIDTH, 3.0, 4.5);
  const aspectRatio = clamp(Number(rb.aspectRatio ?? 1.0) || 1.0, 1.0, 1.85);
  const rotation = Number(rb.rotation ?? 0) || 0;
  const carriagewayW = lanes * laneWidth;
  const shoulderW = 0.75; // Consistent paved outer/inner shoulder margin
  const pavedW = carriagewayW + shoulderW * 2;

  // Minimum centerline radius guarantees a realistic, drivable central island for any lane count
  const minCenterRadius = Math.max(12, carriagewayW * 0.5 + 4.8);
  const radius = clamp(Number(rb.radius ?? ROUNDABOUT_DEFAULTS.radius) || 26, minCenterRadius, 90);

  // Preserve area/scale cleanly when stretched into an oval: rx >= ry
  const sqrtAR = Math.sqrt(aspectRatio);
  const rx = radius * sqrtAR;
  const ry = Math.max(minCenterRadius, radius / sqrtAR);

  const halfC = carriagewayW * 0.5;
  const halfP = pavedW * 0.5;

  // Inner & outer carriageway radii (offset along exact ellipse normal!)
  const innerOffset = -halfC;
  const outerOffset = halfC;
  const kerbInnerOffset = -(halfP + 0.15);
  const kerbOuterOffset = halfP + 0.15;

  // Effective island semi-axes (always >= 3.5m for clean monument/kerb)
  const islandScale = clamp(Number(rb.islandScale ?? 1.0) || 1.0, 0.82, 1.04);
  const islandRx = Math.max(3.5, (rx - halfP - 0.35) * islandScale);
  const islandRy = Math.max(3.5, (ry - halfP - 0.35) * islandScale);

  return {
    cx: rb.cx || 0,
    cy: rb.cy || 0,
    radius,
    diameter: Math.round(radius * 2),
    rx,
    ry,
    aspectRatio,
    rotation,
    cosRot: Math.cos(rotation),
    sinRot: Math.sin(rotation),
    lanes,
    laneWidth,
    carriagewayW,
    shoulderW,
    pavedW,
    halfC,
    halfP,
    innerOffset,
    outerOffset,
    kerbInnerOffset,
    kerbOuterOffset,
    islandRx,
    islandRy,
    islandRadius: Math.min(islandRx, islandRy),
    outerRadius: Math.max(rx, ry) + halfC,
    kerbStyle: rb.kerbStyle || ROUNDABOUT_DEFAULTS.kerbStyle,
    markingMode: rb.markingMode || ROUNDABOUT_DEFAULTS.markingMode,
    showZebraCross: rb.showZebraCross !== false,
    isOval: aspectRatio > 1.02,
  };
}

/**
 * Evaluate a point, unit clockwise tangent, and unit outward normal on the roundabout centerline
 * (or at any perpendicular offset `offsetMeters`, where +offset is OUTWARD and -offset is INWARD).
 * Parameter `theta` increases clockwise in Canvas y-down coordinates (0 = +x, PI/2 = +y).
 */
export function evalRoundaboutParam(spec, theta, offsetMeters = 0) {
  const ct = Math.cos(theta);
  const st = Math.sin(theta);

  // Local ellipse point
  const lx = spec.rx * ct;
  const ly = spec.ry * st;

  // Clockwise derivative in local ellipse frame
  const dtx = -spec.rx * st;
  const dty = spec.ry * ct;
  const tLen = Math.hypot(dtx, dty) || 1;
  const ltx = dtx / tLen;
  const lty = dty / tLen;

  // Outward unit normal in local ellipse frame: (ry*ct, rx*st) normalized
  const onx = spec.ry * ct;
  const ony = spec.rx * st;
  const nLen = Math.hypot(onx, ony) || 1;
  const lnx = onx / nLen;
  const lny = ony / nLen;

  // Apply offset along exact analytical outward normal
  const ox = lx + lnx * offsetMeters;
  const oy = ly + lny * offsetMeters;

  // Rotate by spec.rotation into world space
  const { cosRot, sinRot } = spec;
  const wx = spec.cx + ox * cosRot - oy * sinRot;
  const wy = spec.cy + ox * sinRot + oy * cosRot;

  const tx = ltx * cosRot - lty * sinRot;
  const ty = ltx * sinRot + lty * cosRot;
  const nx = lnx * cosRot - lny * sinRot;
  const ny = lnx * sinRot + lny * cosRot;

  return {
    x: wx,
    y: wy,
    tx,
    ty,
    nx,
    ny,
    angle: Math.atan2(ty, tx),
    outAngle: Math.atan2(ny, nx),
  };
}

/**
 * Convert a world point (wx, wy) to the corresponding ellipse parameter theta in [0, 2*PI).
 */
export function worldToRoundaboutTheta(spec, wx, wy) {
  const dx = wx - spec.cx;
  const dy = wy - spec.cy;
  // Inverse rotate into local ellipse frame
  const lx = dx * spec.cosRot + dy * spec.sinRot;
  const ly = -dx * spec.sinRot + dy * spec.cosRot;
  let theta = Math.atan2(ly / Math.max(1, spec.ry), lx / Math.max(1, spec.rx));
  if (theta < 0) theta += Math.PI * 2;
  return theta;
}

/**
 * Compute exact quadratic Bezier control point matching tangents at theta0 and theta1
 * on the roundabout centerline (exact tangent continuity for both circle & oval!).
 */
export function computeRoundaboutArcCtrl(spec, theta0, theta1) {
  const p0 = evalRoundaboutParam(spec, theta0, 0);
  const p1 = evalRoundaboutParam(spec, theta1, 0);
  // Intersect tangent line from p0 (+t0) with tangent line from p1 (-t1)
  const det = p0.tx * (-p1.ty) - p0.ty * (-p1.tx);
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  if (Math.abs(det) > 1e-4) {
    const s = (dx * (-p1.ty) - dy * (-p1.tx)) / det;
    const chord = Math.hypot(dx, dy);
    if (s > 0.1 && s < chord * 1.45) {
      return { x: p0.x + p0.tx * s, y: p0.y + p0.ty * s };
    }
  }
  return { x: (p0.x + p1.x) * 0.5, y: (p0.y + p1.y) * 0.5 };
}

/**
 * Adaptive curve tessellation step count based on roundabout perimeter and camera zoom.
 * Ensures smooth, flicker-free circular/oval curves on desktop, tablet, and mobile at 60 FPS.
 */
export function computeAdaptiveTessellation(spec, zoom = 1.0, spanRad = Math.PI * 2) {
  // Ramanujan ellipse perimeter approximation
  const a = spec.rx;
  const b = spec.ry;
  const perim = Math.PI * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b)));
  const arcLen = perim * (Math.abs(spanRad) / (Math.PI * 2));
  const screenPx = arcLen * clamp(zoom || 1, 0.25, 4.0);
  // Aim for ~10-14px per chord on screen, clamped for performance & crispness
  const minSteps = Math.max(6, Math.ceil((Math.abs(spanRad) / (Math.PI * 2)) * 36));
  const maxSteps = Math.max(16, Math.ceil((Math.abs(spanRad) / (Math.PI * 2)) * 128));
  return clamp(Math.round(screenPx / 12), minSteps, maxSteps);
}

/**
 * Sample a closed or partial offset curve along the roundabout perimeter using adaptive tessellation.
 * `offsetMeters`: + is outward from centerline, - is inward toward island.
 */
export function sampleRoundaboutOffsetArc(spec, offsetMeters, thetaStart = 0, thetaEnd = Math.PI * 2, zoom = 1.0) {
  let span = thetaEnd - thetaStart;
  if (span <= 0) span += Math.PI * 2;
  const steps = computeAdaptiveTessellation(spec, zoom, span);
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const th = thetaStart + (span * i) / steps;
    pts.push(evalRoundaboutParam(spec, th, offsetMeters));
  }
  return pts;
}

/**
 * Trace a closed parametric offset contour onto a Canvas 2D context.
 */
export function traceRoundaboutClosedContour(ctx, spec, offsetMeters, zoom = 1.0) {
  const steps = computeAdaptiveTessellation(spec, zoom, Math.PI * 2);
  ctx.beginPath();
  for (let i = 0; i <= steps; i++) {
    const th = (i / steps) * Math.PI * 2;
    const p = evalRoundaboutParam(spec, th, offsetMeters);
    if (i === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
  }
  ctx.closePath();
}

/**
 * Trace an open parametric arc from thetaStart to thetaEnd (clockwise, positive sweep) at offsetMeters.
 */
export function traceRoundaboutOpenArc(ctx, spec, offsetMeters, thetaStart, thetaEnd, zoom = 1.0) {
  let span = thetaEnd - thetaStart;
  if (span <= 0) span += Math.PI * 2;
  if (span < 0.005) return;
  const steps = computeAdaptiveTessellation(spec, zoom, span);
  ctx.beginPath();
  for (let i = 0; i <= steps; i++) {
    const th = thetaStart + (span * i) / steps;
    const p = evalRoundaboutParam(spec, th, offsetMeters);
    if (i === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
  }
}

/**
 * Compute all clean angular intervals [thetaStart, thetaEnd] around the outer perimeter
 * where the outer kerb/edge line should be drawn (trimmed seamlessly around every connected arm's flare!).
 */
export function computeRoundaboutOuterArcIntervals(spec, armMouths) {
  if (!armMouths || armMouths.length === 0) {
    return [{ start: 0, end: Math.PI * 2 }];
  }

  // Convert each mouth into an excluded angular gap [theta - halfGap, theta + halfGap]
  const gaps = [];
  for (const m of armMouths) {
    let a = m.theta;
    while (a < 0) a += Math.PI * 2;
    while (a >= Math.PI * 2) a -= Math.PI * 2;
    const halfGap = clamp(m.halfGapRad || 0.22, 0.06, Math.PI * 0.45);
    gaps.push({ center: a, start: a - halfGap, end: a + halfGap });
  }
  gaps.sort((a, b) => a.center - b.center);

  // Merge overlapping gaps (handles closely spaced asymmetric 5-arm or 6-arm junctions!)
  const merged = [];
  for (const g of gaps) {
    if (merged.length === 0) {
      merged.push({ start: g.start, end: g.end });
    } else {
      const prev = merged[merged.length - 1];
      if (g.start <= prev.end + 0.01) {
        prev.end = Math.max(prev.end, g.end);
      } else {
        merged.push({ start: g.start, end: g.end });
      }
    }
  }
  // Handle wrap-around merge between last and first gap
  if (merged.length >= 2 && merged[merged.length - 1].end - Math.PI * 2 >= merged[0].start - 0.01) {
    merged[0].start = Math.min(merged[0].start, merged[merged.length - 1].start - Math.PI * 2);
    merged.pop();
  }

  // If gaps cover the entire ring, return empty
  if (merged.length === 1 && merged[0].end - merged[0].start >= Math.PI * 2 - 0.02) {
    return [];
  }

  const intervals = [];
  for (let i = 0; i < merged.length; i++) {
    const cur = merged[i];
    const next = merged[(i + 1) % merged.length];
    let s = cur.end;
    let e = i === merged.length - 1 ? next.start + Math.PI * 2 : next.start;
    if (e - s > 0.015) {
      intervals.push({ start: s, end: e });
    }
  }
  return intervals;
}
