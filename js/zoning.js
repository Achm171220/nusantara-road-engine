// NUSANTARA ROAD ENGINE — Phase 5: TheoTown-Style 2D Zoning & City Growth Engine
// Supports 4 zones: Residential (Penduduk), Commercial (Komersil), Industrial (Industri), Park (Taman)
// Features:
// - 16x16m world-aligned 2D parcels clipped strictly to region boundary, non-water, non-road terrain
// - Automatic road-access detection & building orientation facing the nearest road
// - Organic Level 0 -> 1 -> 2 -> 3 building growth driven by RCI demand, parks, and traffic flow
// - Live Population, Jobs, RCI Demand, and per-segment traffic activity weights
// - Full JSON persistence for LocalStorage save/load & .json export/import

import { isPointInBoundary, isPointInWater } from './osm.js';
import { computeRoadGeometrySpec } from './roadGraph.js';
import { dist, quadTangent, clamp } from './geometry.js';

export const ZONE_CELL_SIZE = 16; // 16m x 16m parcel grid (matches 2D scale of houses/ruko/parks)

export const ZONE_TYPES = {
  residential: {
    id: 'residential',
    code: 'R',
    name: 'Penduduk',
    fill: 'rgba(34, 197, 94, 0.30)',
    stroke: '#22c55e',
    popByLevel: [0, 8, 22, 54],
    jobsByLevel: [0, 0, 0, 0],
  },
  commercial: {
    id: 'commercial',
    code: 'C',
    name: 'Komersil',
    fill: 'rgba(59, 130, 246, 0.30)',
    stroke: '#3b82f6',
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 6, 16, 40],
  },
  industrial: {
    id: 'industrial',
    code: 'I',
    name: 'Industri',
    fill: 'rgba(234, 179, 8, 0.32)',
    stroke: '#eab308',
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 8, 20, 44],
  },
  park: {
    id: 'park',
    code: 'T',
    name: 'Taman',
    fill: 'rgba(20, 184, 166, 0.28)',
    stroke: '#14b8a6',
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 1, 2, 4],
  },
};

export function worldToCell(wx, wy) {
  return {
    gx: Math.floor(wx / ZONE_CELL_SIZE),
    gy: Math.floor(wy / ZONE_CELL_SIZE),
  };
}

export function cellToWorldCenter(gx, gy) {
  return {
    x: (gx + 0.5) * ZONE_CELL_SIZE,
    y: (gy + 0.5) * ZONE_CELL_SIZE,
  };
}

function cellHash(gx, gy) {
  let h = (gx * 374761393 + gy * 668265263) ^ 0x5bf03635;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export class ZoneManager {
  constructor() {
    this.cells = new Map(); // "gx,gy" -> ZoneCell
    this.version = 1;
    this._growthTimer = 0;
    this.stats = {
      population: 0,
      jobs: 0,
      parks: 0,
      totalCells: 0,
      demand: { R: 0.65, C: 0.45, I: 0.50 }, // [-1 .. +1]
    };
    this.segActivity = new Map(); // segId -> { R, C, I, total }
    this.recentPops = []; // [{ x, y, color, age, duration }] for satisfying growth pop animations
  }

  clear() {
    this.cells.clear();
    this.segActivity.clear();
    this.recentPops = [];
    this.version++;
    this._recomputeStats();
  }

  /**
   * Check whether a world parcel cell (gx, gy) is valid for zoning:
   * - Strictly inside the selected region boundary (all 4 corners + center)
   * - Never on water/rivers/situ
   * - Never overlapping any ground road asphalt/sidewalk
   */
  isCellValid(gx, gy, roadGraph, terrain) {
    const { x, y } = cellToWorldCenter(gx, gy);
    const half = ZONE_CELL_SIZE * 0.46;

    if (terrain) {
      if (
        !isPointInBoundary(x, y, terrain) ||
        !isPointInBoundary(x - half, y - half, terrain) ||
        !isPointInBoundary(x + half, y - half, terrain) ||
        !isPointInBoundary(x + half, y + half, terrain) ||
        !isPointInBoundary(x - half, y + half, terrain)
      ) {
        return false;
      }
      if (isPointInWater(x, y, terrain)) return false;
    }

    if (roadGraph && roadGraph.segments.size > 0) {
      const hit = roadGraph.findNearestSegment(x, y, ZONE_CELL_SIZE * 0.85, 0);
      if (hit) {
        const spec = computeRoadGeometrySpec(hit.seg);
        if (hit.dist < spec.totalW * 0.5 + ZONE_CELL_SIZE * 0.44) {
          return false;
        }
      }
    }

    return true;
  }

  /**
   * Paint or erase a rectangular area of 2D zone cells (TheoTown drag-box style!).
   * Returns { changed, placed, erased, rejected }.
   */
  paintRect(x0, y0, x1, y1, zoneType, roadGraph, terrain) {
    const minGx = Math.floor(Math.min(x0, x1) / ZONE_CELL_SIZE);
    const maxGx = Math.floor(Math.max(x0, x1) / ZONE_CELL_SIZE);
    const minGy = Math.floor(Math.min(y0, y1) / ZONE_CELL_SIZE);
    const maxGy = Math.floor(Math.max(y0, y1) / ZONE_CELL_SIZE);

    // Safety cap so huge drags stay instant at 60 FPS
    const spanX = Math.min(24, maxGx - minGx + 1);
    const spanY = Math.min(24, maxGy - minGy + 1);

    let placed = 0;
    let erased = 0;
    let rejected = 0;

    for (let dx = 0; dx < spanX; dx++) {
      for (let dy = 0; dy < spanY; dy++) {
        const gx = minGx + dx;
        const gy = minGy + dy;
        const key = `${gx},${gy}`;

        if (zoneType === 'erase') {
          if (this.cells.delete(key)) erased++;
          continue;
        }

        if (!ZONE_TYPES[zoneType]) continue;
        if (!this.isCellValid(gx, gy, roadGraph, terrain)) {
          rejected++;
          continue;
        }

        const existing = this.cells.get(key);
        if (existing && existing.type === zoneType) continue;

        const { x, y } = cellToWorldCenter(gx, gy);
        const seed = cellHash(gx, gy);
        const cell = {
          key,
          gx,
          gy,
          x,
          y,
          type: zoneType,
          level: zoneType === 'park' ? 1 : 0, // Parks bloom immediately into Lv 1 lush park!
          progress: zoneType === 'park' ? 0.35 : 0.15,
          angle: 0,
          variant: Math.floor(seed * 4),
          seed,
          roadSegId: null,
          hasRoadAccess: zoneType === 'park',
          parkBonus: 0,
        };
        this.cells.set(key, cell);
        placed++;
      }
    }

    if (placed > 0 || erased > 0) {
      this.syncWithRoads(roadGraph, terrain);
      this.version++;
    }
    return { changed: placed + erased, placed, erased, rejected };
  }

  /**
   * Re-evaluate road access, building orientation, park adjacency bonus, and remove cells
   * overwritten by newly constructed roads.
   */
  syncWithRoads(roadGraph, terrain = null) {
    this.segActivity.clear();
    const parkCells = [];

    // 1. Remove any zone cell overlapped by a newly built ground road
    for (const [key, cell] of Array.from(this.cells.entries())) {
      if (roadGraph && roadGraph.segments.size > 0) {
        const hit = roadGraph.findNearestSegment(cell.x, cell.y, ZONE_CELL_SIZE * 0.85, 0);
        if (hit) {
          const spec = computeRoadGeometrySpec(hit.seg);
          if (hit.dist < spec.totalW * 0.5 + ZONE_CELL_SIZE * 0.40) {
            this.cells.delete(key);
            continue;
          }
        }
      }
      if (terrain && !isPointInBoundary(cell.x, cell.y, terrain)) {
        this.cells.delete(key);
        continue;
      }
      if (cell.type === 'park') parkCells.push(cell);
    }

    // 2. Link each cell to its nearest ground road within 42m & compute facing angle
    for (const cell of this.cells.values()) {
      let bestSeg = null;
      let bestT = 0.5;
      if (roadGraph && roadGraph.segments.size > 0) {
        const hit = roadGraph.findNearestSegment(cell.x, cell.y, 44, 0);
        if (hit && !hit.seg.isRoundabout && !hit.seg.isSlipRoad && hit.seg.type !== 'toll') {
          const spec = computeRoadGeometrySpec(hit.seg);
          if (hit.dist <= spec.totalW * 0.5 + 36) {
            bestSeg = hit.seg;
            bestT = hit.t;
          }
        }
      }

      if (bestSeg) {
        cell.roadSegId = bestSeg.id;
        cell.hasRoadAccess = true;
        const n0 = roadGraph.nodes.get(bestSeg.n0);
        const n1 = roadGraph.nodes.get(bestSeg.n1);
        if (n0 && n1) {
          const tan = quadTangent(n0, bestSeg.ctrl, n1, bestT);
          cell.angle = Math.atan2(tan.y, tan.x);
        }
        // Record per-segment zone activity for OD traffic weighting
        let act = this.segActivity.get(bestSeg.id);
        if (!act) {
          act = { R: 0, C: 0, I: 0, total: 0 };
          this.segActivity.set(bestSeg.id, act);
        }
        const weight = Math.max(1, cell.level + 1);
        if (cell.type === 'residential') act.R += weight;
        else if (cell.type === 'commercial') act.C += weight;
        else if (cell.type === 'industrial') act.I += weight;
        act.total += weight;
      } else {
        cell.roadSegId = null;
        cell.hasRoadAccess = cell.type === 'park';
      }

      // Compute park land-value bonus within 64m (3-4 cells radius)
      let pBonus = 0;
      for (let i = 0; i < parkCells.length; i++) {
        const pk = parkCells[i];
        if (pk === cell) continue;
        const d = dist(cell.x, cell.y, pk.x, pk.y);
        if (d < 68) {
          pBonus += (1 - d / 68) * (0.5 + pk.level * 0.25);
        }
      }
      cell.parkBonus = Math.min(1.5, pBonus);
    }

    this._recomputeStats();
  }

  /**
   * Step organic building growth & pop animations (called from main sim loop).
   */
  update(dt, roadGraph, sim) {
    // Advance growth pop effects
    for (let i = this.recentPops.length - 1; i >= 0; i--) {
      this.recentPops[i].age += dt;
      if (this.recentPops[i].age >= this.recentPops[i].duration) {
        this.recentPops.splice(i, 1);
      }
    }

    if (this.cells.size === 0) return;

    this._growthTimer += dt;
    if (this._growthTimer < 0.85) return;
    const stepDt = this._growthTimer;
    this._growthTimer = 0;

    const demand = this.stats.demand;
    const congMap = sim && sim.congestionBySeg ? sim.congestionBySeg : null;
    let grewAny = false;

    for (const cell of this.cells.values()) {
      if (cell.level >= 3) continue;
      if (!cell.hasRoadAccess) continue;

      const zType = cell.type;
      let rate = 0;
      if (zType === 'park') {
        // Parks upgrade gracefully when adjacent to developed city blocks
        rate = 0.045 + (this.stats.population > 40 ? 0.05 : 0.015) + cell.parkBonus * 0.04;
      } else {
        const dKey = zType === 'residential' ? 'R' : zType === 'commercial' ? 'C' : 'I';
        const dVal = demand[dKey] ?? 0.3;
        if (dVal <= -0.35 && cell.level >= 1) continue;

        const seg = cell.roadSegId ? roadGraph.segments.get(cell.roadSegId) : null;
        const roadTierBonus = seg
          ? seg.type === 'avenue' || seg.type === 'arterial'
            ? 1.35
            : seg.type === 'collector'
              ? 1.15
              : 0.92
          : 0.8;
        const cong = congMap && cell.roadSegId ? congMap.get(cell.roadSegId) || 0 : 0;
        const flowFactor = cong > 0.72 ? 0.35 : cong > 0.45 ? 0.75 : 1.15;

        // Level 3 requires good park/road environment (for R & C) or strong industry road access
        const levelPenalty = cell.level === 0 ? 1.45 : cell.level === 1 ? 0.72 : 0.36;
        const parkBoost = zType === 'industrial' ? 1.0 : 1.0 + cell.parkBonus * 0.65;
        if (cell.level === 2 && zType !== 'industrial' && cell.parkBonus < 0.15 && roadTierBonus < 1.15) {
          continue; // Needs a park or Collector/Arteri road to evolve to Lv 3!
        }

        rate = Math.max(0.015, (0.075 + Math.max(0, dVal) * 0.11) * roadTierBonus * flowFactor * parkBoost * levelPenalty);
      }

      cell.progress += rate * stepDt * (0.75 + cell.seed * 0.5);
      if (cell.progress >= 1.0) {
        cell.level = Math.min(3, cell.level + 1);
        cell.progress = 0;
        grewAny = true;
        this.recentPops.push({
          x: cell.x,
          y: cell.y,
          color: ZONE_TYPES[cell.type].stroke,
          age: 0,
          duration: 0.75,
        });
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
    let parks = 0;
    let cJobs = 0;
    let iJobs = 0;
    let rCells = 0;
    let cCells = 0;
    let iCells = 0;

    for (const cell of this.cells.values()) {
      const spec = ZONE_TYPES[cell.type];
      if (!spec) continue;
      const lvl = clamp(cell.level || 0, 0, 3);
      pop += spec.popByLevel[lvl];
      const j = spec.jobsByLevel[lvl];
      jobs += j;
      if (cell.type === 'residential') rCells++;
      else if (cell.type === 'commercial') {
        cCells++;
        cJobs += j;
      } else if (cell.type === 'industrial') {
        iCells++;
        iJobs += j;
      } else if (cell.type === 'park') {
        parks++;
      }
    }

    // Balanced TheoTown-style RCI demand calculation [-1 .. +1]
    const baseR = pop < 30 ? 0.78 : clamp((jobs * 1.25 - pop + 24 + parks * 10) / Math.max(40, pop + 30), -0.8, 0.95);
    const baseC = pop < 12 ? 0.35 : clamp((pop * 0.48 - cJobs + 12 + iJobs * 0.25) / Math.max(30, pop * 0.6 + 20), -0.8, 0.95);
    const baseI = pop < 12 ? 0.55 : clamp((pop * 0.42 + cJobs * 0.45 - iJobs + 14) / Math.max(30, pop * 0.5 + 20), -0.8, 0.95);

    this.stats.population = pop;
    this.stats.jobs = jobs;
    this.stats.parks = parks;
    this.stats.totalCells = this.cells.size;
    this.stats.rCells = rCells;
    this.stats.cCells = cCells;
    this.stats.iCells = iCells;
    this.stats.demand = {
      R: Number(baseR.toFixed(2)),
      C: Number(baseC.toFixed(2)),
      I: Number(baseI.toFixed(2)),
    };
  }

  toJSON() {
    return Array.from(this.cells.values()).map((c) => ({
      gx: c.gx,
      gy: c.gy,
      type: c.type,
      level: c.level,
      progress: Number((c.progress || 0).toFixed(3)),
    }));
  }

  fromJSON(arr, roadGraph = null, terrain = null) {
    this.cells.clear();
    this.recentPops = [];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (!item || !ZONE_TYPES[item.type]) continue;
        const gx = Math.round(item.gx);
        const gy = Math.round(item.gy);
        const key = `${gx},${gy}`;
        const { x, y } = cellToWorldCenter(gx, gy);
        const seed = cellHash(gx, gy);
        this.cells.set(key, {
          key,
          gx,
          gy,
          x,
          y,
          type: item.type,
          level: clamp(Math.round(item.level || 0), 0, 3),
          progress: clamp(Number(item.progress || 0), 0, 0.99),
          angle: 0,
          variant: Math.floor(seed * 4),
          seed,
          roadSegId: null,
          hasRoadAccess: item.type === 'park',
          parkBonus: 0,
        });
      }
    }
    this.syncWithRoads(roadGraph, terrain);
    this.version++;
  }
}
