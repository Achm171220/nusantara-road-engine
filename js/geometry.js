// Vector math, Bezier evaluation, arc-length LUT sampling, splitting, and spatial hash grid

export function dist(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

export function distSq(ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  return dx * dx + dy * dy;
}

export function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

export function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export function angleDiff(a, b) {
  return normalizeAngle(b - a);
}

// Quadratic Bezier point at t
export function quadPoint(p0, p1, p2, t) {
  const u = 1 - t;
  return {
    x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
    y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
  };
}

// Quadratic Bezier tangent at t
export function quadTangent(p0, p1, p2, t) {
  const u = 1 - t;
  const dx = 2 * u * (p1.x - p0.x) + 2 * t * (p2.x - p1.x);
  const dy = 2 * u * (p1.y - p0.y) + 2 * t * (p2.y - p1.y);
  const len = Math.hypot(dx, dy) || 1;
  return { x: dx / len, y: dy / len };
}

// Quadratic Bezier normal (left-hand perpendicular in y-down canvas coords, flipped right for RHD/LHD convention)
export function quadNormal(p0, p1, p2, t) {
  const tan = quadTangent(p0, p1, p2, t);
  return { x: -tan.y, y: tan.x };
}

// Split quadratic Bezier at parameter t (De Casteljau)
export function splitQuad(p0, p1, p2, t) {
  const q0 = { x: lerp(p0.x, p1.x, t), y: lerp(p0.y, p1.y, t) };
  const q1 = { x: lerp(p1.x, p2.x, t), y: lerp(p1.y, p2.y, t) };
  const mid = { x: lerp(q0.x, q1.x, t), y: lerp(q0.y, q1.y, t) };
  return [
    { p0: { ...p0 }, p1: q0, p2: mid },
    { p0: mid, p1: q1, p2: { ...p2 } },
  ];
}

// Cubic Bezier point at t (used for smooth intersection connectors)
export function cubicPoint(p0, p1, p2, p3, t) {
  const u = 1 - t;
  const u2 = u * u;
  const t2 = t * t;
  return {
    x: u2 * u * p0.x + 3 * u2 * t * p1.x + 3 * u * t2 * p2.x + t2 * t * p3.x,
    y: u2 * u * p0.y + 3 * u2 * t * p1.y + 3 * u * t2 * p2.y + t2 * t * p3.y,
  };
}

export function cubicTangent(p0, p1, p2, p3, t) {
  const u = 1 - t;
  const dx =
    3 * u * u * (p1.x - p0.x) +
    6 * u * t * (p2.x - p1.x) +
    3 * t * t * (p3.x - p2.x);
  const dy =
    3 * u * u * (p1.y - p0.y) +
    6 * u * t * (p2.y - p1.y) +
    3 * t * t * (p3.y - p2.y);
  const len = Math.hypot(dx, dy) || 1;
  return { x: dx / len, y: dy / len };
}

/**
 * Build an arc-length lookup table (LUT) for a polyline or sampled curve.
 * Enables constant-speed vehicle movement along curves without jitter.
 */
export function buildCurveLUT(points) {
  const cumLen = [0];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += dist(points[i - 1].x, points[i - 1].y, points[i].x, points[i].y);
    cumLen.push(total);
  }
  const tangents = [];
  for (let i = 0; i < points.length; i++) {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(points.length - 1, i + 1)];
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const len = Math.hypot(dx, dy) || 1;
    tangents.push({ x: dx / len, y: dy / len });
  }
  return { points, cumLen, tangents, length: total };
}

/**
 * Sample position, tangent, normal, heading, and curvature estimate at arc-length s.
 */
export function sampleLUT(lut, s) {
  const { points, cumLen, tangents, length } = lut;
  if (points.length === 0) return { x: 0, y: 0, tx: 1, ty: 0, nx: 0, ny: 1, angle: 0, curvature: 0 };
  if (length <= 0.0001 || points.length === 1) {
    const t = tangents[0] || { x: 1, y: 0 };
    return { x: points[0].x, y: points[0].y, tx: t.x, ty: t.y, nx: -t.y, ny: t.x, angle: Math.atan2(t.y, t.x), curvature: 0 };
  }

  const cs = clamp(s, 0, length);
  // Binary search segment
  let lo = 0;
  let hi = cumLen.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cumLen[mid] <= cs) lo = mid;
    else hi = mid;
  }

  const segLen = cumLen[hi] - cumLen[lo];
  const f = segLen > 1e-6 ? (cs - cumLen[lo]) / segLen : 0;

  const p0 = points[lo];
  const p1 = points[hi];
  const t0 = tangents[lo];
  const t1 = tangents[hi];

  const txRaw = lerp(t0.x, t1.x, f);
  const tyRaw = lerp(t0.y, t1.y, f);
  const tLen = Math.hypot(txRaw, tyRaw) || 1;
  const tx = txRaw / tLen;
  const ty = tyRaw / tLen;

  // Approximate local curvature (radians per meter)
  const dAngle = Math.abs(angleDiff(Math.atan2(t0.y, t0.x), Math.atan2(t1.y, t1.x)));
  const curvature = segLen > 0.2 ? dAngle / segLen : 0;

  return {
    x: lerp(p0.x, p1.x, f),
    y: lerp(p0.y, p1.y, f),
    tx,
    ty,
    nx: -ty,
    ny: tx,
    angle: Math.atan2(ty, tx),
    curvature,
  };
}

/**
 * Sample a quadratic Bezier offset curve (constant perpendicular offset from center).
 */
export function sampleQuadOffsetPoints(p0, p1, p2, offset, steps = 28) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const p = quadPoint(p0, p1, p2, t);
    const n = quadNormal(p0, p1, p2, t);
    pts.push({ x: p.x + n.x * offset, y: p.y + n.y * offset });
  }
  return pts;
}

/**
 * Find closest point on a quadratic Bezier to world point (px, py).
 */
export function closestPointOnQuad(p0, p1, p2, px, py, samples = 36) {
  let bestT = 0;
  let bestD2 = Infinity;
  let bestPt = p0;

  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const p = quadPoint(p0, p1, p2, t);
    const d2 = distSq(p.x, p.y, px, py);
    if (d2 < bestD2) {
      bestD2 = d2;
      bestT = t;
      bestPt = p;
    }
  }

  // Refine with small window
  let step = 1 / samples;
  for (let iter = 0; iter < 4; iter++) {
    step *= 0.5;
    for (const dir of [-1, 1]) {
      const t = clamp(bestT + dir * step, 0, 1);
      const p = quadPoint(p0, p1, p2, t);
      const d2 = distSq(p.x, p.y, px, py);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestT = t;
        bestPt = p;
      }
    }
  }

  return { t: bestT, point: bestPt, dist: Math.sqrt(bestD2) };
}

/**
 * Compute approximate quadratic Bezier length.
 */
export function quadLength(p0, p1, p2, steps = 24) {
  let len = 0;
  let prev = p0;
  for (let i = 1; i <= steps; i++) {
    const p = quadPoint(p0, p1, p2, i / steps);
    len += dist(prev.x, prev.y, p.x, p.y);
    prev = p;
  }
  return len;
}

/**
 * Compute adaptive sampling step count for smooth curves regardless of length or bend.
 */
export function adaptiveQuadSteps(p0, p1, p2, minSteps = 20, maxSteps = 72) {
  const len = quadLength(p0, p1, p2, 16);
  const chord = dist(p0.x, p0.y, p2.x, p2.y);
  const bend = Math.max(0, len - chord);
  return Math.round(clamp(len / 5 + bend * 0.9, minSteps, maxSteps));
}

/**
 * Exact 2D line segment intersection between (a0->a1) and (b0->b1).
 * Returns { t, u, x, y } if segments intersect strictly within [0, 1], else null.
 */
export function segmentIntersect(a0, a1, b0, b1) {
  const rx = a1.x - a0.x;
  const ry = a1.y - a0.y;
  const sx = b1.x - b0.x;
  const sy = b1.y - b0.y;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-8) return null;

  const qpx = b0.x - a0.x;
  const qpy = b0.y - a0.y;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * ry - qpy * rx) / denom;

  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return { t, u, x: a0.x + t * rx, y: a0.y + t * ry };
  }
  return null;
}

/**
 * Find all intersection points between two quadratic Bezier curves A and B.
 * Returns deduplicated intersections sorted by tA: [{ tA, tB, x, y }, ...].
 */
export function findQuadIntersections(a0, a1, a2, b0, b1, b2, samples = 28) {
  const ptsA = [];
  const ptsB = [];
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    ptsA.push({ t, ...quadPoint(a0, a1, a2, t) });
    ptsB.push({ t, ...quadPoint(b0, b1, b2, t) });
  }

  const hits = [];
  for (let i = 0; i < samples; i++) {
    const pa0 = ptsA[i];
    const pa1 = ptsA[i + 1];
    const aMinX = Math.min(pa0.x, pa1.x);
    const aMaxX = Math.max(pa0.x, pa1.x);
    const aMinY = Math.min(pa0.y, pa1.y);
    const aMaxY = Math.max(pa0.y, pa1.y);

    for (let j = 0; j < samples; j++) {
      const pb0 = ptsB[j];
      const pb1 = ptsB[j + 1];
      if (
        aMaxX < Math.min(pb0.x, pb1.x) - 0.1 ||
        aMinX > Math.max(pb0.x, pb1.x) + 0.1 ||
        aMaxY < Math.min(pb0.y, pb1.y) - 0.1 ||
        aMinY > Math.max(pb0.y, pb1.y) + 0.1
      ) {
        continue;
      }
      const hit = segmentIntersect(pa0, pa1, pb0, pb1);
      if (!hit) continue;
      const tA = lerp(pa0.t, pa1.t, hit.t);
      const tB = lerp(pb0.t, pb1.t, hit.u);
      // Exclude exact endpoints (shared junction nodes are handled separately)
      if (tA < 0.025 || tA > 0.975 || tB < 0.025 || tB > 0.975) continue;

      const dup = hits.some((h) => dist(h.x, h.y, hit.x, hit.y) < 3.5);
      if (!dup) hits.push({ tA, tB, x: hit.x, y: hit.y });
    }
  }

  hits.sort((a, b) => a.tA - b.tA);
  return hits;
}

/**
 * Point-in-polygon check (ray casting) for terrain classification & tree placement.
 */
export function pointInPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Simple Spatial Hash Grid for O(1) neighbor queries (vehicles & nodes).
 */
export class SpatialHashGrid {
  constructor(cellSize = 24) {
    this.cellSize = cellSize;
    this.cells = new Map();
  }

  clear() {
    this.cells.clear();
  }

  _key(cx, cy) {
    return (cx + 10000) * 20000 + (cy + 10000);
  }

  insert(item, x, y) {
    const cx = Math.floor(x / this.cellSize);
    const cy = Math.floor(y / this.cellSize);
    const k = this._key(cx, cy);
    let bucket = this.cells.get(k);
    if (!bucket) {
      bucket = [];
      this.cells.set(k, bucket);
    }
    bucket.push(item);
  }

  queryRadius(x, y, radius) {
    const cs = this.cellSize;
    const minX = Math.floor((x - radius) / cs);
    const maxX = Math.floor((x + radius) / cs);
    const minY = Math.floor((y - radius) / cs);
    const maxY = Math.floor((y + radius) / cs);
    const out = [];
    for (let cx = minX; cx <= maxX; cx++) {
      for (let cy = minY; cy <= maxY; cy++) {
        const bucket = this.cells.get(this._key(cx, cy));
        if (bucket) {
          for (let i = 0; i < bucket.length; i++) out.push(bucket[i]);
        }
      }
    }
    return out;
  }
}

/**
 * Deterministic seeded PRNG (Mulberry32) so procedural region fallbacks remain consistent.
 */
export function createRNG(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
