// NUSANTARA ROAD ENGINE — Flexible 2D Urban Zoning & Custom Park Builder Engine
// Supports:
// 1. Flexible Rect & Freeform Polygon Zones (Residential, Commercial, Industrial, Park)
// 2. Density Tiers: Low (Rendah), Medium (Sedang), High (Tinggi)
// 3. Custom Park Builder: tree, bush, flower, bench, lamp, path, pond, gazebo (add/move/delete/auto-fill)
// 4. Editable Objects: select, move whole zone, drag vertices to resize/reshape, change density/type, delete
// 5. Smart Placement: clipped strictly to zone polygon & region boundary, zero water/road/building overlap,
//    never interferes with elevated flyovers (+1/+2) or underpasses (-1/-2)

import { isPointInBoundary, isPointInWater } from './osm.js';
import { computeRoadGeometrySpec } from './roadGraph.js';
import { dist, quadTangent, clamp, pointInPolygon } from './geometry.js';

export const ZONE_CELL_SIZE = 16; // Backward-compat grid constant for legacy saves

export const ZONE_TYPES = {
  residential: {
    id: 'residential',
    code: 'R',
    name: 'Penduduk',
    fill: 'rgba(34, 197, 94, 0.24)',
    stroke: '#22c55e',
    ground: '#b4d69c',
    popByLevel: [0, 10, 28, 68],
    jobsByLevel: [0, 0, 0, 0],
  },
  commercial: {
    id: 'commercial',
    code: 'C',
    name: 'Komersil',
    fill: 'rgba(59, 130, 246, 0.24)',
    stroke: '#3b82f6',
    ground: '#cfd7db',
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 8, 22, 52],
  },
  industrial: {
    id: 'industrial',
    code: 'I',
    name: 'Industri',
    fill: 'rgba(234, 179, 8, 0.26)',
    stroke: '#eab308',
    ground: '#c1c6c0',
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 10, 26, 56],
  },
  park: {
    id: 'park',
    code: 'T',
    name: 'Taman',
    fill: 'rgba(20, 184, 166, 0.24)',
    stroke: '#14b8a6',
    ground: '#92d488',
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 1, 2, 4],
  },
};

export const DENSITY_LEVELS = {
  low: { id: 'low', name: 'Rendah', maxLevel: 1, spacing: 18, pad: 4.5 },
  medium: { id: 'medium', name: 'Sedang', maxLevel: 2, spacing: 16, pad: 3.5 },
  high: { id: 'high', name: 'Tinggi', maxLevel: 3, spacing: 15, pad: 2.8 },
};

export const PARK_PROP_TYPES = {
  tree: { id: 'tree', name: 'Pohon', radius: 3.4, minClear: 4.8 },
  bush: { id: 'bush', name: 'Semak', radius: 2.0, minClear: 2.6 },
  flower: { id: 'flower', name: 'Bunga', radius: 2.2, minClear: 2.8 },
  bench: { id: 'bench', name: 'Bangku', radius: 1.8, minClear: 2.8 },
  lamp: { id: 'lamp', name: 'Lampu', radius: 1.5, minClear: 4.5 },
  path: { id: 'path', name: 'Setapak', radius: 2.4, minClear: 2.2 },
  pond: { id: 'pond', name: 'Kolam', radius: 5.5, minClear: 6.5 },
  gazebo: { id: 'gazebo', name: 'Pendopo', radius: 4.2, minClear: 5.5 },
};

function hash2D(x, y, salt = 0) {
  let h = (Math.round(x * 13) * 374761393 + Math.round(y * 17) * 668265263 + salt * 1442695041) ^ 0x5bf03635;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function polygonBounds(poly) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    cx += p.x;
    cy += p.y;
  }
  const n = Math.max(1, poly.length);
  return { minX, maxX, minY, maxY, cx: cx / n, cy: cy / n };
}

export function polygonArea(poly) {
  if (!poly || poly.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) * 0.5;
}

export function makeRectPolygon(x0, y0, x1, y1) {
  const minX = Math.min(x0, x1);
  const maxX = Math.max(x0, x1);
  const minY = Math.min(y0, y1);
  const maxY = Math.max(y0, y1);
  return [
    { x: minX, y: minY },
    { x: maxX, y: minY },
    { x: maxX, y: maxY },
    { x: minX, y: maxY },
  ];
}

export function distToSegment(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const len2 = abx * abx + aby * aby;
  const t = len2 > 1e-6 ? clamp(((px - ax) * abx + (py - ay) * aby) / len2, 0, 1) : 0;
  return Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
}

function minDistToPolyEdges(px, py, poly) {
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const d = distToSegment(px, py, a.x, a.y, b.x, b.y);
    if (d < best) best = d;
  }
  return best;
}

export class ZoneManager {
  constructor() {
    this.zones = new Map(); // zoneId -> Zone
    this._nextId = 1;
    this.version = 1;
    this._growthTimer = 0;
    this.stats = {
      population: 0,
      jobs: 0,
      parks: 0,
      totalZones: 0,
      rZones: 0,
      cZones: 0,
      iZones: 0,
      iCells: 0, // alias for TrafficSimulation truck mix compatibility
      demand: { R: 0.65, C: 0.45, I: 0.50 },
    };
    this.segActivity = new Map();
    this.recentPops = [];
  }

  _id(prefix) {
    return `${prefix}_${this._nextId++}`;
  }

  // Backward compatibility getter (if anything checks cells.size)
  get cells() {
    return this.zones;
  }

  clear() {
    this.zones.clear();
    this.segActivity.clear();
    this.recentPops = [];
    this.version++;
    this._recomputeStats();
  }

  /**
   * Smart point check: strictly inside region boundary, off water, and clear of ground (elevation === 0) roads.
   * Elevated flyovers (+1/+2) and underpasses (-1/-2) are NEVER blocked or damaged!
   */
  isPointClearOfRoadsAndWater(x, y, pad, roadGraph, terrain) {
    if (terrain) {
      if (!isPointInBoundary(x, y, terrain)) return false;
      if (isPointInWater(x, y, terrain)) return false;
    }
    if (roadGraph && roadGraph.segments.size > 0) {
      const hit = roadGraph.findNearestSegment(x, y, pad + 18, 0);
      if (hit) {
        const elev = roadGraph.getSegmentElevationAt ? roadGraph.getSegmentElevationAt(hit.seg, hit.t) : (hit.seg.elevation || 0);
        if (Math.abs(elev) < 0.45) {
          const spec = computeRoadGeometrySpec(hit.seg);
          if (hit.dist < spec.totalW * 0.5 + pad) return false;
        }
      }
    }
    return true;
  }

  /**
   * Validate a candidate polygon before creating/resizing a Zone.
   */
  validateZonePolygon(poly, terrain, ignoreZoneId = null) {
    if (!Array.isArray(poly) || poly.length < 3) {
      return { valid: false, reason: 'Minimal 3 titik untuk membentuk zona' };
    }
    const area = polygonArea(poly);
    if (area < 140) {
      return { valid: false, reason: 'Area zona terlalu kecil (min ~12×12m)' };
    }
    const b = polygonBounds(poly);
    if (terrain) {
      for (const p of poly) {
        if (!isPointInBoundary(p.x, p.y, terrain)) {
          return { valid: false, reason: 'Seluruh sudut zona harus berada di dalam batas wilayah' };
        }
      }
      if (!isPointInBoundary(b.cx, b.cy, terrain)) {
        return { valid: false, reason: 'Pusat zona berada di luar batas wilayah' };
      }
    }
    // Prevent accidental full overlap with another existing zone's center
    for (const other of this.zones.values()) {
      if (other.id === ignoreZoneId) continue;
      if (pointInPolygon(b.cx, b.cy, other.polygon) || pointInPolygon(other.bounds.cx, other.bounds.cy, poly)) {
        return { valid: false, reason: 'Zona tumpang tindih dengan kawasan lain' };
      }
    }
    return { valid: true, reason: null, area, bounds: b };
  }

  /**
   * Create a new Flexible Zone (Rectangle or Freeform Polygon).
   */
  addZone({ type = 'residential', shape = 'rect', polygon, density = 'medium' }, roadGraph, terrain) {
    if (!ZONE_TYPES[type]) return { ok: false, reason: 'Tipe zona tidak dikenal' };
    const cleanPoly = polygon.map((p) => ({ x: p.x, y: p.y }));
    const val = this.validateZonePolygon(cleanPoly, terrain);
    if (!val.valid) return { ok: false, reason: val.reason };

    const zone = {
      id: this._id('zone'),
      type,
      shape: shape === 'polygon' ? 'polygon' : 'rect',
      polygon: cleanPoly,
      bounds: val.bounds,
      areaSqM: val.area,
      density: DENSITY_LEVELS[density] ? density : 'medium',
      roadSegId: null,
      hasRoadAccess: type === 'park',
      angle: 0,
      parkBonus: 0,
      buildings: [],
      props: [],
      seed: hash2D(val.bounds.cx, val.bounds.cy, this._nextId),
    };

    this.zones.set(zone.id, zone);
    this._refreshZoneRoadAccess(zone, roadGraph);

    if (zone.type === 'park') {
      this.autoPopulatePark(zone.id, roadGraph, terrain);
    } else {
      this._populateZoneBuildings(zone, roadGraph, terrain, false);
    }

    this._recomputeParkBonuses();
    this._recomputeStats();
    this.version++;
    return { ok: true, zone };
  }

  /**
   * Convenience wrapper for drag-rectangle creation.
   */
  addRectZone(x0, y0, x1, y1, type, density, roadGraph, terrain) {
    const poly = makeRectPolygon(x0, y0, x1, y1);
    return this.addZone({ type, shape: 'rect', polygon: poly, density }, roadGraph, terrain);
  }

  /**
   * Delete a zone by ID.
   */
  deleteZone(zoneId) {
    if (!this.zones.has(zoneId)) return false;
    this.zones.delete(zoneId);
    this._recomputeParkBonuses();
    this._recomputeStats();
    this.version++;
    return true;
  }

  /**
   * Find topmost zone containing world point (wx, wy).
   */
  findZoneAt(wx, wy) {
    const list = Array.from(this.zones.values());
    for (let i = list.length - 1; i >= 0; i--) {
      const z = list[i];
      if (wx < z.bounds.minX || wx > z.bounds.maxX || wy < z.bounds.minY || wy > z.bounds.maxY) continue;
      if (pointInPolygon(wx, wy, z.polygon)) return z;
    }
    return null;
  }

  /**
   * Hit-test a corner vertex handle of a selected zone (for resizing/reshaping!).
   */
  findVertexHit(zoneId, wx, wy, maxDist = 8) {
    const z = this.zones.get(zoneId);
    if (!z) return -1;
    let bestIdx = -1;
    let bestD = maxDist;
    for (let i = 0; i < z.polygon.length; i++) {
      const d = dist(wx, wy, z.polygon[i].x, z.polygon[i].y);
      if (d < bestD) {
        bestD = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  /**
   * Move a single corner vertex of a zone (keeps rectangles rectangular if shape === 'rect'!).
   */
  moveZoneVertex(zoneId, vertexIdx, wx, wy, roadGraph, terrain) {
    const z = this.zones.get(zoneId);
    if (!z || vertexIdx < 0 || vertexIdx >= z.polygon.length) return false;
    if (terrain && !isPointInBoundary(wx, wy, terrain)) return false;

    const nextPoly = z.polygon.map((p) => ({ ...p }));
    if (z.shape === 'rect' && nextPoly.length === 4) {
      // Keep axis-aligned rectangle when dragging a corner handle!
      const opp = nextPoly[(vertexIdx + 2) % 4];
      const rect = makeRectPolygon(opp.x, opp.y, wx, wy);
      // Map vertices cleanly while keeping order
      for (let i = 0; i < 4; i++) nextPoly[i] = rect[i];
    } else {
      nextPoly[vertexIdx] = { x: wx, y: wy };
    }

    const val = this.validateZonePolygon(nextPoly, terrain, zoneId);
    if (!val.valid) return false;

    z.polygon = nextPoly;
    z.bounds = val.bounds;
    z.areaSqM = val.area;
    this._refreshZoneRoadAccess(z, roadGraph);

    if (z.type === 'park') {
      // Keep existing custom props that remain inside the resized park!
      z.props = z.props.filter(
        (pr) => pointInPolygon(pr.x, pr.y, z.polygon) && this.isPointClearOfRoadsAndWater(pr.x, pr.y, 1.5, roadGraph, terrain)
      );
    } else {
      this._populateZoneBuildings(z, roadGraph, terrain, true);
    }
    this._recomputeParkBonuses();
    this._recomputeStats();
    this.version++;
    return true;
  }

  /**
   * Move an entire zone (and all its custom park props or buildings) by (dx, dy).
   */
  moveZone(zoneId, dx, dy, roadGraph, terrain) {
    const z = this.zones.get(zoneId);
    if (!z) return false;
    const nextPoly = z.polygon.map((p) => ({ x: p.x + dx, y: p.y + dy }));
    const val = this.validateZonePolygon(nextPoly, terrain, zoneId);
    if (!val.valid) return false;

    z.polygon = nextPoly;
    z.bounds = val.bounds;
    z.areaSqM = val.area;
    for (const pr of z.props) {
      pr.x += dx;
      pr.y += dy;
    }
    for (const b of z.buildings) {
      b.x += dx;
      b.y += dy;
    }
    this._refreshZoneRoadAccess(z, roadGraph);
    if (z.type !== 'park') {
      // Drop any building that landed on a ground road or water after moving
      this._populateZoneBuildings(z, roadGraph, terrain, true);
    } else {
      z.props = z.props.filter((pr) => this.isPointClearOfRoadsAndWater(pr.x, pr.y, 1.5, roadGraph, terrain));
    }
    this._recomputeParkBonuses();
    this._recomputeStats();
    this.version++;
    return true;
  }

  /**
   * Modify zone category or density live without rebuilding the polygon!
   */
  updateZoneProps(zoneId, patch, roadGraph, terrain) {
    const z = this.zones.get(zoneId);
    if (!z) return false;
    const prevType = z.type;
    if (patch.type && ZONE_TYPES[patch.type]) z.type = patch.type;
    if (patch.density && DENSITY_LEVELS[patch.density]) z.density = patch.density;

    this._refreshZoneRoadAccess(z, roadGraph);
    if (z.type === 'park') {
      z.buildings = [];
      if (prevType !== 'park' && z.props.length === 0) {
        this.autoPopulatePark(z.id, roadGraph, terrain);
      }
    } else {
      z.props = [];
      this._populateZoneBuildings(z, roadGraph, terrain, prevType === z.type);
    }
    this._recomputeParkBonuses();
    this._recomputeStats();
    this.version++;
    return true;
  }

  // ==================== Custom Park Builder CRUD ====================

  addParkProp(zoneId, kind, wx, wy, roadGraph, terrain) {
    const z = this.zones.get(zoneId);
    const spec = PARK_PROP_TYPES[kind];
    if (!z || z.type !== 'park' || !spec) return { ok: false, reason: 'Pilih kawasan Taman terlebih dahulu' };
    if (!pointInPolygon(wx, wy, z.polygon)) {
      return { ok: false, reason: 'Objek taman harus diletakkan di dalam batas taman' };
    }
    if (!this.isPointClearOfRoadsAndWater(wx, wy, spec.radius + 1.0, roadGraph, terrain)) {
      return { ok: false, reason: 'Terlalu dekat dengan jalan atau perairan' };
    }
    // Smart Placement: avoid accidental stacking (paths can sit close to form continuous walkways!)
    if (kind !== 'path') {
      for (const other of z.props) {
        if (other.kind === 'path') continue;
        const oSpec = PARK_PROP_TYPES[other.kind] || { radius: 2 };
        const minD = (spec.radius + oSpec.radius) * 0.72;
        if (dist(wx, wy, other.x, other.y) < minD) {
          return { ok: false, reason: 'Objek bertumpuk dengan elemen taman lain' };
        }
      }
    }

    const seed = hash2D(wx, wy, z.props.length + 17);
    const flowerPalettes = ['#f472b6', '#fb923c', '#facc15', '#c084fc', '#f87171'];
    const prop = {
      id: this._id('prop'),
      kind,
      x: wx,
      y: wy,
      r: spec.radius * (kind === 'tree' ? 0.85 + seed * 0.35 : 1.0),
      angle: z.angle || (seed * Math.PI * 2),
      variant: Math.floor(seed * 4),
      color: flowerPalettes[Math.floor(seed * flowerPalettes.length)],
    };
    z.props.push(prop);
    this.recentPops.push({ x: wx, y: wy, color: '#14b8a6', age: 0, duration: 0.55 });
    this._recomputeParkBonuses();
    this._recomputeStats();
    this.version++;
    return { ok: true, prop };
  }

  findParkPropAt(zoneId, wx, wy, maxDist = 7) {
    const z = this.zones.get(zoneId);
    if (!z || z.type !== 'park') return null;
    let best = null;
    let bestD = maxDist;
    for (let i = z.props.length - 1; i >= 0; i--) {
      const pr = z.props[i];
      const d = dist(wx, wy, pr.x, pr.y);
      const hitR = Math.max(maxDist, (pr.r || 2.5) + 1.5);
      if (d < hitR && d < bestD + 2) {
        bestD = d;
        best = pr;
      }
    }
    return best;
  }

  moveParkProp(zoneId, propId, wx, wy, roadGraph, terrain) {
    const z = this.zones.get(zoneId);
    if (!z || z.type !== 'park') return false;
    const pr = z.props.find((p) => p.id === propId);
    if (!pr) return false;
    if (!pointInPolygon(wx, wy, z.polygon)) return false;
    if (!this.isPointClearOfRoadsAndWater(wx, wy, (pr.r || 2) + 0.8, roadGraph, terrain)) return false;
    pr.x = wx;
    pr.y = wy;
    this.version++;
    return true;
  }

  deleteParkProp(zoneId, propId) {
    const z = this.zones.get(zoneId);
    if (!z || z.type !== 'park') return false;
    const idx = z.props.findIndex((p) => p.id === propId);
    if (idx < 0) return false;
    z.props.splice(idx, 1);
    this._recomputeParkBonuses();
    this._recomputeStats();
    this.version++;
    return true;
  }

  /**
   * Auto-compose a rich, balanced Indonesian tropical park inside a Park polygon
   * (trees, shrubs, flowerbeds, benches, park lamps, stone paths, and optional pond/gazebo).
   */
  autoPopulatePark(zoneId, roadGraph, terrain) {
    const z = this.zones.get(zoneId);
    if (!z || z.type !== 'park') return 0;
    z.props = [];

    const b = z.bounds;
    const cx = b.cx;
    const cy = b.cy;
    const span = Math.min(b.maxX - b.minX, b.maxY - b.minY);
    let added = 0;

    // Central feature: Pond or Nusantara Gazebo if park is large enough
    if (span >= 28 && pointInPolygon(cx, cy, z.polygon)) {
      const centerKind = z.seed > 0.45 ? 'pond' : 'gazebo';
      if (this.addParkProp(zoneId, centerKind, cx, cy, roadGraph, terrain).ok) added++;
    }

    // Scenic stone walking path beads radiating from center
    const pathSteps = Math.min(6, Math.floor(span / 10));
    for (let s = 1; s <= pathSteps; s++) {
      const off = s * 5.2;
      for (const [dx, dy] of [[off, 0], [-off, 0], [0, off], [0, -off]]) {
        const px = cx + dx;
        const py = cy + dy;
        if (dist(px, py, cx, cy) < (span >= 28 ? 7.5 : 1)) continue;
        if (minDistToPolyEdges(px, py, z.polygon) < 2.2) continue;
        if (this.addParkProp(zoneId, 'path', px, py, roadGraph, terrain).ok) added++;
      }
    }

    // Perimeter trees, flowers, bushes, benches & warm park lamps
    const step = 11.5;
    let idx = 0;
    for (let x = b.minX + 4.5; x <= b.maxX - 4.5; x += step) {
      for (let y = b.minY + 4.5; y <= b.maxY - 4.5; y += step) {
        idx++;
        const jx = x + (hash2D(x, y, 1) - 0.5) * 4.5;
        const jy = y + (hash2D(x, y, 2) - 0.5) * 4.5;
        if (!pointInPolygon(jx, jy, z.polygon)) continue;
        if (minDistToPolyEdges(jx, jy, z.polygon) < 2.8) continue;

        const r = hash2D(x, y, 9);
        const kind =
          r < 0.36
            ? 'tree'
            : r < 0.56
              ? 'bush'
              : r < 0.74
                ? 'flower'
                : r < 0.88
                  ? 'bench'
                  : 'lamp';
        if (this.addParkProp(zoneId, kind, jx, jy, roadGraph, terrain).ok) added++;
      }
    }
    return added;
  }

  // ==================== Smart Building Packing & Road Sync ====================

  _refreshZoneRoadAccess(zone, roadGraph) {
    if (!roadGraph || roadGraph.segments.size === 0) {
      zone.roadSegId = null;
      zone.hasRoadAccess = zone.type === 'park';
      return;
    }

    // Check center AND polygon vertices for proximity to any non-toll ground road
    let bestSeg = null;
    let bestT = 0.5;
    let bestDist = Infinity;
    const probePts = [{ x: zone.bounds.cx, y: zone.bounds.cy }, ...zone.polygon];

    for (const pt of probePts) {
      const hit = roadGraph.findNearestSegment(pt.x, pt.y, 52, 0);
      if (!hit || hit.seg.isRoundabout || hit.seg.isSlipRoad || hit.seg.type === 'toll') continue;
      const spec = computeRoadGeometrySpec(hit.seg);
      const edgeDist = hit.dist - spec.totalW * 0.5;
      if (edgeDist < 42 && edgeDist < bestDist) {
        bestDist = edgeDist;
        bestSeg = hit.seg;
        bestT = hit.t;
      }
    }

    if (bestSeg) {
      zone.roadSegId = bestSeg.id;
      zone.hasRoadAccess = true;
      const n0 = roadGraph.nodes.get(bestSeg.n0);
      const n1 = roadGraph.nodes.get(bestSeg.n1);
      if (n0 && n1) {
        const tan = quadTangent(n0, bestSeg.ctrl, n1, bestT);
        zone.angle = Math.atan2(tan.y, tan.x);
      }
    } else {
      zone.roadSegId = null;
      zone.hasRoadAccess = zone.type === 'park';
    }
  }

  /**
   * Smart Placement: pack varied 2D buildings strictly inside a zone's Rect/Polygon,
   * aligned to the zone's road angle, avoiding ground roads, water, and overlap!
   */
  _populateZoneBuildings(zone, roadGraph, terrain, keepExisting = true) {
    if (zone.type === 'park') return;
    const dSpec = DENSITY_LEVELS[zone.density] || DENSITY_LEVELS.medium;
    const b = zone.bounds;
    const step = dSpec.spacing;
    const pad = dSpec.pad;

    const kept = [];
    if (keepExisting && Array.isArray(zone.buildings)) {
      for (const bld of zone.buildings) {
        const r = Math.max(bld.w, bld.d) * 0.5;
        if (
          pointInPolygon(bld.x, bld.y, zone.polygon) &&
          minDistToPolyEdges(bld.x, bld.y, zone.polygon) >= r * 0.72 &&
          this.isPointClearOfRoadsAndWater(bld.x, bld.y, r + 1.4, roadGraph, terrain)
        ) {
          bld.level = Math.min(bld.level, dSpec.maxLevel);
          kept.push(bld);
        }
      }
    }

    const maxBuildings = 48;
    const roofs = ['#c46240', '#b25236', '#cf7a4c', '#9e533d', '#8c5a44'];
    const commColors = ['#3b78b8', '#2f6da8', '#4f86c6', '#358597'];

    for (let x = b.minX + step * 0.45; x <= b.maxX - step * 0.45 && kept.length < maxBuildings; x += step) {
      for (let y = b.minY + step * 0.45; y <= b.maxY - step * 0.45 && kept.length < maxBuildings; y += step) {
        const seed = hash2D(x, y, 31);
        const jx = x + (seed - 0.5) * 2.8;
        const jy = y + (hash2D(x, y, 47) - 0.5) * 2.8;

        const baseSize = zone.density === 'high' ? 11.4 : zone.density === 'medium' ? 10.2 : 8.8;
        const bw = baseSize + (seed - 0.5) * 2.2;
        const bd = baseSize * 0.84 + (hash2D(x, y, 61) - 0.5) * 1.8;
        const rad = Math.max(bw, bd) * 0.52;

        if (!pointInPolygon(jx, jy, zone.polygon)) continue;
        if (minDistToPolyEdges(jx, jy, zone.polygon) < rad * 0.78) continue;
        if (!this.isPointClearOfRoadsAndWater(jx, jy, rad + 1.6, roadGraph, terrain)) continue;

        let overlaps = false;
        for (let k = 0; k < kept.length; k++) {
          const o = kept[k];
          const minD = rad + Math.max(o.w, o.d) * 0.52 + pad * 0.45;
          if (dist(jx, jy, o.x, o.y) < minD) {
            overlaps = true;
            break;
          }
        }
        if (overlaps) continue;

        kept.push({
          id: this._id('bld'),
          x: jx,
          y: jy,
          w: bw,
          d: bd,
          angle: zone.angle || 0,
          level: zone.hasRoadAccess ? 1 : 0, // Starts at Lv 1 if road-connected, grows to density maxLevel!
          progress: 0.15 + seed * 0.25,
          variant: Math.floor(seed * 4),
          roof: zone.type === 'commercial' ? commColors[Math.floor(seed * commColors.length)] : roofs[Math.floor(seed * roofs.length)],
          seed,
        });
      }
    }
    zone.buildings = kept;
  }

  /**
   * Re-sync all zones whenever roads are built, edited, or deleted.
   * Ground roads clear only the overlapping buildings/props while keeping the rest of the zone intact!
   */
  syncWithRoads(roadGraph, terrain = null) {
    this.segActivity.clear();
    for (const zone of this.zones.values()) {
      this._refreshZoneRoadAccess(zone, roadGraph);
      if (zone.type === 'park') {
        zone.props = zone.props.filter((pr) => this.isPointClearOfRoadsAndWater(pr.x, pr.y, (pr.r || 2) + 0.8, roadGraph, terrain));
      } else {
        this._populateZoneBuildings(zone, roadGraph, terrain, true);
      }

      if (zone.roadSegId && zone.type !== 'park') {
        let act = this.segActivity.get(zone.roadSegId);
        if (!act) {
          act = { R: 0, C: 0, I: 0, total: 0 };
          this.segActivity.set(zone.roadSegId, act);
        }
        const weight = Math.max(1, zone.buildings.length);
        if (zone.type === 'residential') act.R += weight;
        else if (zone.type === 'commercial') act.C += weight;
        else if (zone.type === 'industrial') act.I += weight;
        act.total += weight;
      }
    }
    this._recomputeParkBonuses();
    this._recomputeStats();
  }

  _recomputeParkBonuses() {
    const parks = [];
    for (const z of this.zones.values()) {
      if (z.type === 'park') parks.push(z);
    }
    for (const z of this.zones.values()) {
      if (z.type === 'park') {
        z.parkBonus = 0;
        continue;
      }
      let bonus = 0;
      for (const pk of parks) {
        const d = dist(z.bounds.cx, z.bounds.cy, pk.bounds.cx, pk.bounds.cy);
        if (d < 130) {
          bonus += (1 - d / 130) * (0.5 + Math.min(1.0, pk.props.length * 0.08));
        }
      }
      z.parkBonus = Math.min(1.8, bonus);
    }
  }

  /**
   * Step organic building evolution (Lv 0 -> 1 -> 2 -> 3) up to each zone's chosen density cap.
   */
  update(dt, roadGraph, sim) {
    for (let i = this.recentPops.length - 1; i >= 0; i--) {
      this.recentPops[i].age += dt;
      if (this.recentPops[i].age >= this.recentPops[i].duration) {
        this.recentPops.splice(i, 1);
      }
    }
    if (this.zones.size === 0) return;

    this._growthTimer += dt;
    if (this._growthTimer < 0.85) return;
    const stepDt = this._growthTimer;
    this._growthTimer = 0;

    const demand = this.stats.demand;
    const congMap = sim && sim.congestionBySeg ? sim.congestionBySeg : null;
    let grewAny = false;

    for (const z of this.zones.values()) {
      if (z.type === 'park' || !z.hasRoadAccess) continue;
      const dSpec = DENSITY_LEVELS[z.density] || DENSITY_LEVELS.medium;
      const dKey = z.type === 'residential' ? 'R' : z.type === 'commercial' ? 'C' : 'I';
      const dVal = demand[dKey] ?? 0.35;
      const cong = congMap && z.roadSegId ? congMap.get(z.roadSegId) || 0 : 0;
      const flowFactor = cong > 0.72 ? 0.38 : cong > 0.45 ? 0.78 : 1.15;
      const parkBoost = z.type === 'industrial' ? 1.0 : 1.0 + z.parkBonus * 0.55;

      for (const bld of z.buildings) {
        if (bld.level >= dSpec.maxLevel) continue;
        if (dVal <= -0.35 && bld.level >= 1) continue;
        const levelFactor = bld.level === 0 ? 1.6 : bld.level === 1 ? 0.78 : 0.45;
        const rate = Math.max(0.02, (0.08 + Math.max(0, dVal) * 0.12) * flowFactor * parkBoost * levelFactor);
        bld.progress += rate * stepDt * (0.75 + bld.seed * 0.5);
        if (bld.progress >= 1.0) {
          bld.level = Math.min(dSpec.maxLevel, bld.level + 1);
          bld.progress = 0;
          grewAny = true;
          this.recentPops.push({
            x: bld.x,
            y: bld.y,
            color: ZONE_TYPES[z.type].stroke,
            age: 0,
            duration: 0.72,
          });
        }
      }
    }

    if (grewAny) {
      this._recomputeStats();
      this.version++;
    }
  }

  _recomputeStats() {
    let pop = 0;
    let jobs = 0;
    let cJobs = 0;
    let iJobs = 0;
    let parks = 0;
    let rZones = 0;
    let cZones = 0;
    let iZones = 0;
    let iBuildingCount = 0;

    for (const z of this.zones.values()) {
      const spec = ZONE_TYPES[z.type];
      if (!spec) continue;
      if (z.type === 'park') {
        parks++;
        jobs += Math.max(1, Math.floor(z.props.length * 0.3));
        continue;
      }
      if (z.type === 'residential') rZones++;
      else if (z.type === 'commercial') cZones++;
      else if (z.type === 'industrial') iZones++;

      for (const bld of z.buildings) {
        const lvl = clamp(bld.level || 0, 0, 3);
        pop += spec.popByLevel[lvl];
        const j = spec.jobsByLevel[lvl];
        jobs += j;
        if (z.type === 'commercial') cJobs += j;
        else if (z.type === 'industrial') {
          iJobs += j;
          iBuildingCount++;
        }
      }
    }

    const baseR = pop < 30 ? 0.78 : clamp((jobs * 1.25 - pop + 24 + parks * 16) / Math.max(40, pop + 30), -0.8, 0.95);
    const baseC = pop < 12 ? 0.38 : clamp((pop * 0.48 - cJobs + 12 + iJobs * 0.25) / Math.max(30, pop * 0.6 + 20), -0.8, 0.95);
    const baseI = pop < 12 ? 0.55 : clamp((pop * 0.42 + cJobs * 0.45 - iJobs + 14) / Math.max(30, pop * 0.5 + 20), -0.8, 0.95);

    this.stats.population = pop;
    this.stats.jobs = jobs;
    this.stats.parks = parks;
    this.stats.totalZones = this.zones.size;
    this.stats.rZones = rZones;
    this.stats.cZones = cZones;
    this.stats.iZones = iZones;
    this.stats.iCells = iBuildingCount;
    this.stats.demand = {
      R: Number(baseR.toFixed(2)),
      C: Number(baseC.toFixed(2)),
      I: Number(baseI.toFixed(2)),
    };
  }

  toJSON() {
    return {
      format: 'poly_zones_v2',
      nextId: this._nextId,
      zones: Array.from(this.zones.values()).map((z) => ({
        id: z.id,
        type: z.type,
        shape: z.shape,
        density: z.density,
        polygon: z.polygon.map((p) => ({ x: Number(p.x.toFixed(2)), y: Number(p.y.toFixed(2)) })),
        buildings: z.buildings.map((b) => ({
          id: b.id,
          x: Number(b.x.toFixed(2)),
          y: Number(b.y.toFixed(2)),
          w: Number(b.w.toFixed(2)),
          d: Number(b.d.toFixed(2)),
          angle: Number((b.angle || 0).toFixed(3)),
          level: b.level,
          progress: Number((b.progress || 0).toFixed(2)),
          variant: b.variant,
          roof: b.roof,
          seed: b.seed,
        })),
        props: z.props.map((pr) => ({
          id: pr.id,
          kind: pr.kind,
          x: Number(pr.x.toFixed(2)),
          y: Number(pr.y.toFixed(2)),
          r: Number((pr.r || 2).toFixed(2)),
          angle: Number((pr.angle || 0).toFixed(3)),
          variant: pr.variant,
          color: pr.color,
        })),
      })),
    };
  }

  fromJSON(data, roadGraph = null, terrain = null) {
    this.zones.clear();
    this.recentPops = [];
    if (!data) {
      this._recomputeStats();
      return;
    }

    // Modern poly_zones_v2 format
    if (data.format === 'poly_zones_v2' && Array.isArray(data.zones)) {
      this._nextId = Math.max(this._nextId, data.nextId || 1);
      for (const item of data.zones) {
        if (!item || !ZONE_TYPES[item.type] || !Array.isArray(item.polygon) || item.polygon.length < 3) continue;
        const poly = item.polygon.map((p) => ({ x: p.x, y: p.y }));
        const bounds = polygonBounds(poly);
        this.zones.set(item.id, {
          id: item.id,
          type: item.type,
          shape: item.shape === 'polygon' ? 'polygon' : 'rect',
          density: DENSITY_LEVELS[item.density] ? item.density : 'medium',
          polygon: poly,
          bounds,
          areaSqM: polygonArea(poly),
          roadSegId: null,
          hasRoadAccess: item.type === 'park',
          angle: 0,
          parkBonus: 0,
          buildings: Array.isArray(item.buildings) ? item.buildings.map((b) => ({ ...b })) : [],
          props: Array.isArray(item.props) ? item.props.map((pr) => ({ ...pr })) : [],
          seed: hash2D(bounds.cx, bounds.cy, 7),
        });
      }
      this.syncWithRoads(roadGraph, terrain);
      this.version++;
      return;
    }

    // Legacy cell array backward compatibility
    if (Array.isArray(data)) {
      for (const item of data) {
        if (!item || !ZONE_TYPES[item.type]) continue;
        const x0 = item.gx * ZONE_CELL_SIZE;
        const y0 = item.gy * ZONE_CELL_SIZE;
        this.addRectZone(x0, y0, x0 + ZONE_CELL_SIZE, y0 + ZONE_CELL_SIZE, item.type, 'medium', roadGraph, terrain);
      }
    }
  }
}
