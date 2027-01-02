// NUSANTARA ROAD ENGINE — Flexible 2D Urban Zoning & Custom Park Builder Engine
// Supports:
// 1. Flexible Rect & Freeform Polygon Zones (Residential, Commercial, Industrial, Park)
// 2. Density Tiers: Low (Rendah), Medium (Sedang), High (Tinggi)
// 3. Custom Park Builder: tree, bush, flower, bench, lamp, path, pond, gazebo (add/move/delete/auto-fill)
// 4. Editable Objects: select, move whole zone, drag vertices to resize/reshape, change density/type, delete
// 5. Smart Placement: clipped strictly to zone polygon & region boundary, zero water/road/building overlap,
//    never interferes with elevated flyovers (+1/+2) or underpasses (-1/-2)

import { isPointInBoundary, isCurveInBoundary, isPointInWater } from './osm.js';
import { computeRoadGeometrySpec } from './roadGraph.js';
import { dist, quadPoint, quadTangent, quadNormal, closestPointOnQuad, clamp, pointInPolygon } from './geometry.js';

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
  parking_lot: {
    id: 'parking_lot',
    code: 'P',
    name: 'Lahan Parkir',
    fill: 'rgba(2, 132, 199, 0.22)',
    stroke: '#0284c7',
    ground: '#3b424b',
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 2, 5, 10],
  },
  hospital: {
    id: 'hospital',
    code: 'RS',
    name: 'Rumah Sakit',
    fill: 'rgba(239, 68, 68, 0.18)',
    stroke: '#ef4444',
    ground: '#e8efec',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 32, 32, 32],
  },
  police: {
    id: 'police',
    code: 'POL',
    name: 'Kantor Polisi',
    fill: 'rgba(37, 99, 235, 0.18)',
    stroke: '#2563eb',
    ground: '#dde4ec',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 22, 22, 22],
  },
  fire: {
    id: 'fire',
    code: 'DMK',
    name: 'Kantor Damkar',
    fill: 'rgba(234, 88, 12, 0.18)',
    stroke: '#ea580c',
    ground: '#e6dfd9',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 20, 20, 20],
  },
  school: {
    id: 'school',
    code: 'SKL',
    name: 'Sekolah',
    fill: 'rgba(234, 179, 8, 0.18)',
    stroke: '#eab308',
    ground: '#e5e8d8',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 18, 18, 18],
  },
  worship: {
    id: 'worship',
    code: 'IBD',
    name: 'Masjid',
    fill: 'rgba(5, 150, 105, 0.18)',
    stroke: '#059669',
    ground: '#dcead9',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 6, 6, 6],
  },
  pln: {
    id: 'pln',
    code: 'PLN',
    name: 'Gardu Induk PLN',
    fill: 'rgba(250, 204, 21, 0.18)',
    stroke: '#ca8a04',
    ground: '#e6e4d6',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 16, 16, 16],
  },
  pdam: {
    id: 'pdam',
    code: 'PDM',
    name: 'Instalasi PDAM',
    fill: 'rgba(14, 165, 233, 0.18)',
    stroke: '#0284c7',
    ground: '#dbe8ef',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 14, 14, 14],
  },
  sports_small: {
    id: 'sports_small',
    code: 'OLK',
    name: 'Lapangan Olahraga Kecil',
    fill: 'rgba(16, 185, 129, 0.18)',
    stroke: '#10b981',
    ground: '#d8eadc',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 4, 4, 4],
  },
  sports_large: {
    id: 'sports_large',
    code: 'OLB',
    name: 'Lapangan Olahraga Besar',
    fill: 'rgba(22, 163, 74, 0.20)',
    stroke: '#15803d',
    ground: '#d4e8d4',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 12, 12, 12],
  },
  cityhall: {
    id: 'cityhall',
    code: 'BKT',
    name: 'Kantor Walikota (Balai Kota)',
    fill: 'rgba(180, 83, 9, 0.20)',
    stroke: '#b45309',
    ground: '#e5e2d9',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 45, 45, 45],
  },
  spbu_pertamina: {
    id: 'spbu_pertamina',
    code: 'PTM',
    name: 'SPBU Pertamina',
    fill: 'rgba(220, 38, 38, 0.18)',
    stroke: '#dc2626',
    ground: '#d9dde0',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 12, 12, 12],
  },
  spbu_shell: {
    id: 'spbu_shell',
    code: 'SHL',
    name: 'SPBU Shell',
    fill: 'rgba(234, 179, 8, 0.20)',
    stroke: '#eab308',
    ground: '#dce0e2',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 12, 12, 12],
  },
  spbu_vivo: {
    id: 'spbu_vivo',
    code: 'VVO',
    name: 'SPBU Vivo',
    fill: 'rgba(2, 132, 199, 0.18)',
    stroke: '#0284c7',
    ground: '#dbe0e5',
    isService: true,
    popByLevel: [0, 0, 0, 0],
    jobsByLevel: [0, 12, 12, 12],
  },
};

export const SERVICE_TYPES = {
  hospital: {
    id: 'hospital',
    name: 'Rumah Sakit (RSUD)',
    shortName: 'RS',
    radius: 420,
    required: true,
    color: '#ef4444',
    auraFill: 'rgba(239, 68, 68, 0.14)',
    auraEdge: 'rgba(239, 68, 68, 0.52)',
    badgeIcon: '+',
  },
  police: {
    id: 'police',
    name: 'Kantor Polisi (Polsek)',
    shortName: 'Polisi',
    radius: 390,
    required: true,
    color: '#2563eb',
    auraFill: 'rgba(37, 99, 235, 0.14)',
    auraEdge: 'rgba(37, 99, 235, 0.52)',
    badgeIcon: '★',
  },
  fire: {
    id: 'fire',
    name: 'Kantor Damkar',
    shortName: 'Damkar',
    radius: 400,
    required: true,
    color: '#ea580c',
    auraFill: 'rgba(234, 88, 12, 0.14)',
    auraEdge: 'rgba(234, 88, 12, 0.52)',
    badgeIcon: '▲',
  },
  school: {
    id: 'school',
    name: 'Sekolah Nusantara',
    shortName: 'Sekolah',
    radius: 370,
    required: true,
    color: '#d97706',
    auraFill: 'rgba(234, 179, 8, 0.14)',
    auraEdge: 'rgba(217, 119, 6, 0.52)',
    badgeIcon: 'S',
  },
  worship: {
    id: 'worship',
    name: 'Masjid Nusantara',
    shortName: 'Masjid',
    radius: 340,
    required: false,
    color: '#059669',
    auraFill: 'rgba(5, 150, 105, 0.14)',
    auraEdge: 'rgba(5, 150, 105, 0.50)',
    badgeIcon: '☪',
  },
  sports_small: {
    id: 'sports_small',
    name: 'Lapangan Olahraga Kecil',
    shortName: 'Lap. Kecil',
    radius: 340,
    required: false,
    color: '#10b981',
    auraFill: 'rgba(16, 185, 129, 0.14)',
    auraEdge: 'rgba(16, 185, 129, 0.52)',
    badgeIcon: '⚽',
  },
  sports_large: {
    id: 'sports_large',
    name: 'Lapangan Olahraga Besar',
    shortName: 'Stadion Mini',
    radius: 560,
    required: false,
    color: '#15803d',
    auraFill: 'rgba(22, 163, 74, 0.14)',
    auraEdge: 'rgba(21, 128, 61, 0.54)',
    badgeIcon: '🏟',
  },
  pln: {
    id: 'pln',
    name: 'Gardu Induk PLN (Listrik)',
    shortName: 'PLN',
    radius: 0,
    mapWide: true,
    required: true,
    color: '#ca8a04',
    auraFill: 'rgba(250, 204, 21, 0.12)',
    auraEdge: 'rgba(202, 138, 4, 0.62)',
    badgeIcon: '⚡',
  },
  pdam: {
    id: 'pdam',
    name: 'Instalasi PDAM (Pengairan)',
    shortName: 'PDAM',
    radius: 0,
    mapWide: true,
    required: true,
    color: '#0284c7',
    auraFill: 'rgba(14, 165, 233, 0.12)',
    auraEdge: 'rgba(2, 132, 199, 0.62)',
    badgeIcon: '💧',
  },
  cityhall: {
    id: 'cityhall',
    name: 'Kantor Walikota (Balai Kota)',
    shortName: 'Balai Kota',
    radius: 0,
    mapWide: true,
    required: false,
    color: '#b45309',
    auraFill: 'rgba(217, 119, 6, 0.12)',
    auraEdge: 'rgba(180, 83, 9, 0.62)',
    badgeIcon: '🏛',
  },
  spbu_pertamina: {
    id: 'spbu_pertamina',
    name: 'SPBU Pertamina',
    shortName: 'Pertamina',
    radius: 260,
    required: false,
    color: '#dc2626',
    auraFill: 'rgba(220, 38, 38, 0.12)',
    auraEdge: 'rgba(220, 38, 38, 0.52)',
    badgeIcon: '⛽',
  },
  spbu_shell: {
    id: 'spbu_shell',
    name: 'SPBU Shell',
    shortName: 'Shell',
    radius: 260,
    required: false,
    color: '#eab308',
    auraFill: 'rgba(234, 179, 8, 0.14)',
    auraEdge: 'rgba(202, 138, 4, 0.56)',
    badgeIcon: '⛽',
  },
  spbu_vivo: {
    id: 'spbu_vivo',
    name: 'SPBU Vivo',
    shortName: 'Vivo',
    radius: 260,
    required: false,
    color: '#0284c7',
    auraFill: 'rgba(2, 132, 199, 0.12)',
    auraEdge: 'rgba(2, 132, 199, 0.54)',
    badgeIcon: '⛽',
  },
};

export const REQUIRED_SERVICE_KEYS = ['hospital', 'police', 'fire', 'school', 'pln', 'pdam'];

export function isServiceType(type) {
  return Boolean(SERVICE_TYPES[type]);
}

export const DENSITY_LEVELS = {
  low: { id: 'low', name: 'Kecil', level: 1, maxLevel: 1, spacing: 18, pad: 4.5 },
  medium: { id: 'medium', name: 'Sedang', level: 2, maxLevel: 2, spacing: 16, pad: 3.5 },
  high: { id: 'high', name: 'Besar', level: 3, maxLevel: 3, spacing: 15, pad: 2.8 },
};

// 9 Distinct Road-Connected 2D Building Types + 5 Indonesian City Services (TheoTown-style!)
export const BUILDING_SPECS = {
  residential: {
    low: {
      level: 1, levelKey: 'low', sizeLabel: 'Kecil', name: 'Rumah Pedesaan',
      width: 16, depth: 14, drivewayW: 3.6, pop: 12, jobs: 0, trafficWeight: 1,
    },
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Sedang', name: 'Rumah Klaster Modern',
      width: 26, depth: 22, drivewayW: 5.0, pop: 36, jobs: 0, trafficWeight: 3,
    },
    high: {
      level: 3, levelKey: 'high', sizeLabel: 'Besar', name: 'Rumah Elit & Villa',
      width: 38, depth: 30, drivewayW: 6.4, pop: 68, jobs: 2, trafficWeight: 5,
    },
  },
  commercial: {
    low: {
      level: 1, levelKey: 'low', sizeLabel: 'Kecil', name: 'Alfamart / Indomaret',
      width: 18, depth: 16, drivewayW: 4.4, pop: 0, jobs: 14, trafficWeight: 3,
    },
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Sedang', name: 'Supermarket & Ruko',
      width: 30, depth: 24, drivewayW: 6.0, pop: 0, jobs: 44, trafficWeight: 6,
    },
    high: {
      level: 3, levelKey: 'high', sizeLabel: 'Besar', name: 'Hypermart & Mall',
      width: 46, depth: 36, drivewayW: 8.0, pop: 0, jobs: 125, trafficWeight: 12,
    },
  },
  industrial: {
    low: {
      level: 1, levelKey: 'low', sizeLabel: 'Kecil', name: 'Industri Kecil / UMKM',
      width: 18, depth: 16, drivewayW: 4.6, pop: 0, jobs: 14, trafficWeight: 3,
    },
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Sedang', name: 'Pabrik Menengah',
      width: 32, depth: 26, drivewayW: 6.6, pop: 0, jobs: 52, trafficWeight: 7,
    },
    high: {
      level: 3, levelKey: 'high', sizeLabel: 'Besar', name: 'Kawasan Industri Besar',
      width: 50, depth: 38, drivewayW: 8.4, pop: 0, jobs: 148, trafficWeight: 14,
    },
  },
  hospital: {
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Layanan', name: 'Rumah Sakit (RSUD)',
      width: 32, depth: 26, drivewayW: 6.4, pop: 0, jobs: 32, trafficWeight: 4, serviceRadius: 210,
    },
  },
  police: {
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Layanan', name: 'Kantor Polisi (Polsek)',
      width: 26, depth: 22, drivewayW: 5.6, pop: 0, jobs: 22, trafficWeight: 3, serviceRadius: 195,
    },
  },
  fire: {
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Layanan', name: 'Kantor Damkar',
      width: 28, depth: 22, drivewayW: 6.2, pop: 0, jobs: 20, trafficWeight: 3, serviceRadius: 200,
    },
  },
  school: {
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Layanan', name: 'Sekolah Nusantara',
      width: 34, depth: 24, drivewayW: 6.0, pop: 0, jobs: 18, trafficWeight: 4, serviceRadius: 185,
    },
  },
  worship: {
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Layanan', name: 'Masjid Nusantara',
      width: 24, depth: 22, drivewayW: 5.2, pop: 0, jobs: 6, trafficWeight: 2, serviceRadius: 170,
    },
  },
  pln: {
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Utilitas', name: 'Gardu Induk PLN (Listrik)',
      width: 30, depth: 24, drivewayW: 5.8, pop: 0, jobs: 16, trafficWeight: 2, serviceRadius: 0, mapWide: true,
    },
  },
  pdam: {
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Utilitas', name: 'Instalasi PDAM (Pengairan)',
      width: 30, depth: 24, drivewayW: 5.8, pop: 0, jobs: 14, trafficWeight: 2, serviceRadius: 0, mapWide: true,
    },
  },
  sports_small: {
    medium: {
      level: 1, levelKey: 'medium', sizeLabel: 'Kecil', name: 'Lapangan Olahraga Kecil',
      width: 24, depth: 18, drivewayW: 4.5, pop: 0, jobs: 4, trafficWeight: 2, serviceRadius: 340,
    },
  },
  sports_large: {
    medium: {
      level: 3, levelKey: 'medium', sizeLabel: 'Besar', name: 'Lapangan Olahraga Besar',
      width: 46, depth: 32, drivewayW: 6.0, pop: 0, jobs: 12, trafficWeight: 4, serviceRadius: 560,
    },
  },
  cityhall: {
    medium: {
      level: 3, levelKey: 'medium', sizeLabel: 'Pusat Kota', name: 'Kantor Walikota (Balai Kota)',
      width: 52, depth: 36, drivewayW: 7.4, pop: 0, jobs: 45, trafficWeight: 6, serviceRadius: 0, mapWide: true,
    },
  },
  spbu_pertamina: {
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'SPBU', name: 'SPBU Pertamina',
      width: 34, depth: 24, drivewayW: 6.2, pop: 0, jobs: 12, trafficWeight: 6, serviceRadius: 260,
    },
  },
  spbu_shell: {
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'SPBU', name: 'SPBU Shell',
      width: 34, depth: 24, drivewayW: 6.2, pop: 0, jobs: 12, trafficWeight: 6, serviceRadius: 260,
    },
  },
  spbu_vivo: {
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'SPBU', name: 'SPBU Vivo',
      width: 34, depth: 24, drivewayW: 6.2, pop: 0, jobs: 12, trafficWeight: 6, serviceRadius: 260,
    },
  },
  park: {
    low: {
      level: 1, levelKey: 'low', sizeLabel: 'Kecil', name: 'Taman Lingkungan',
      width: 18, depth: 16, drivewayW: 4.0, pop: 0, jobs: 2, trafficWeight: 1, parkRadius: 85,
    },
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Sedang', name: 'Taman Kota',
      width: 28, depth: 24, drivewayW: 5.4, pop: 0, jobs: 5, trafficWeight: 2, parkRadius: 118,
    },
    high: {
      level: 3, levelKey: 'high', sizeLabel: 'Besar', name: 'Alun-Alun Nusantara',
      width: 42, depth: 34, drivewayW: 6.8, pop: 0, jobs: 10, trafficWeight: 4, parkRadius: 155,
    },
  },
  parking_lot: {
    low: {
      level: 1, levelKey: 'low', sizeLabel: 'Kecil', name: 'Parkiran Mini',
      width: 24, depth: 18, drivewayW: 5.2, pop: 0, jobs: 2, trafficWeight: 4,
    },
    medium: {
      level: 2, levelKey: 'medium', sizeLabel: 'Sedang', name: 'Parkiran Umum',
      width: 38, depth: 26, drivewayW: 6.2, pop: 0, jobs: 5, trafficWeight: 6,
    },
    high: {
      level: 3, levelKey: 'high', sizeLabel: 'Besar', name: 'Parkiran Raya',
      width: 54, depth: 36, drivewayW: 7.4, pop: 0, jobs: 10, trafficWeight: 9,
    },
  },
};

export function getBuildingSpec(type, levelKey = 'medium') {
  const cat = BUILDING_SPECS[type];
  if (!cat) return null;
  return cat[levelKey] || cat.medium;
}

/**
 * Compute world-space vehicle access spec (entry gate, parking/loading slots, exit point, capacity)
 * for road-connected residential, commercial, industrial, cityhall, parking_lot, and SPBU (1-way drive-through) buildings.
 * Local -Y faces the road; +Y points into the lot.
 */
export function getLotAccessSpec(zone) {
  if (!zone || zone.kind !== 'building' || !zone.hasRoadAccess || !zone.center || !zone.roadSegId) return null;
  const type = zone.type;
  const isSpbu = type === 'spbu_pertamina' || type === 'spbu_shell' || type === 'spbu_vivo';
  if (type !== 'residential' && type !== 'commercial' && type !== 'industrial' && type !== 'cityhall' && type !== 'parking_lot' && !isSpbu) return null;

  const w = zone.width || 18;
  const d = zone.depth || 16;
  const hw = w * 0.5;
  const hd = d * 0.5;
  const lvl = zone.level || (zone.density === 'low' ? 1 : zone.density === 'high' ? 3 : 2);
  const cx = zone.center.x;
  const cy = zone.center.y;
  const ang = zone.angle || 0;
  const ca = Math.cos(ang);
  const sa = Math.sin(ang);
  const toWorld = (lx, ly) => ({
    x: cx + lx * ca - ly * sa,
    y: cy + lx * sa + ly * ca,
  });

  const parkAngleIn = ang + Math.PI * 0.5;  // strictly perpendicular facing into lot (+Y local)
  const parkAngleOut = ang - Math.PI * 0.5; // strictly perpendicular facing out to road (-Y local)

  if (type === 'parking_lot') {
    // Smart auto-generated perpendicular parking bays adapting precisely to lot width & depth!
    const localSlots = [];
    const bayW = 3.5;
    const marginX = 2.6;
    const usableW = Math.max(8, w - marginX * 2);
    const cols = Math.max(3, Math.floor(usableW / bayW));
    const actualPitch = usableW / cols;
    const startX = -usableW * 0.5 + actualPitch * 0.5;

    // Row positions (back row always present; medium adds front-side bays; high adds center double island!)
    const rowYs = lvl <= 1
      ? [hd - 4.0]
      : lvl === 2
        ? [-hd + 5.2, hd - 4.2]
        : [-hd + 5.2, 0.0, hd - 4.2];

    for (let rIdx = 0; rIdx < rowYs.length; rIdx++) {
      const ry = rowYs[rIdx];
      for (let c = 0; c < cols; c++) {
        const rx = startX + c * actualPitch;
        // Keep central entrance/exit gate corridor open on front row
        if (rIdx === 0 && lvl >= 2 && Math.abs(rx) < 5.6) continue;
        // Keep center aisle turning clearance on ends of middle island
        if (lvl >= 3 && rIdx === 1 && (c === 0 || c === cols - 1)) continue;
        localSlots.push({ x: rx, y: ry });
      }
    }
    return {
      zone,
      type: 'commercial', // vehicles smoothly enter, park perpendicularly in open bays, dwell, and exit cleanly!
      allowHeavy: false,
      disappearOnEnter: false,
      capacity: localSlots.length,
      parkAngleIn,
      parkAngleOut,
      entryPt: toWorld(-2.8, -hd + 0.8),
      exitPt: toWorld(2.8, -hd + 0.8),
      parkSlots: localSlots.map((p) => toWorld(p.x, p.y)),
    };
  }

  if (isSpbu) {
    // Authentic Indonesian 1-Way Drive-Through SPBU:
    // Vehicles enter smoothly from upstream gate (+X local), pull forward parallel to the road (-X local = ang + Math.PI)
    // alongside fuel dispenser islands under the canopy, refuel, and exit smoothly forward through downstream gate (-X local)!
    const driveAngle = ang + Math.PI;
    const localSlots = [
      { x: 4.0, y: -hd + 4.9 },
      { x: -3.5, y: -hd + 4.9 },
      { x: 4.0, y: -hd + 9.6 },
      { x: -3.5, y: -hd + 9.6 },
    ];
    return {
      zone,
      type: 'spbu',
      oneWayDriveThrough: true,
      allowHeavy: true,
      disappearOnEnter: false,
      capacity: localSlots.length,
      parkAngleIn: driveAngle,
      parkAngleOut: driveAngle,
      entryPt: toWorld(hw - 3.6, -hd + 0.8),
      exitPt: toWorld(-hw + 3.6, -hd + 0.8),
      parkSlots: localSlots.map((p) => toWorld(p.x, p.y)),
    };
  }

  if (type === 'cityhall') {
    // Wide official parking apron flanking the grand entrance driveway (10 perpendicular bays)
    const localSlots = [
      { x: -20.5, y: -hd + 3.4 },
      { x: -16.5, y: -hd + 3.4 },
      { x: -12.5, y: -hd + 3.4 },
      { x: -8.5, y: -hd + 3.4 },
      { x: 8.5, y: -hd + 3.4 },
      { x: 12.5, y: -hd + 3.4 },
      { x: 16.5, y: -hd + 3.4 },
      { x: 20.5, y: -hd + 3.4 },
      { x: -16.5, y: -hd + 9.4 },
      { x: 16.5, y: -hd + 9.4 },
    ];
    return {
      zone,
      type: 'commercial', // vehicles park, dwell, and smoothly drive back out onto the road
      allowHeavy: false,
      disappearOnEnter: false,
      capacity: localSlots.length,
      parkAngleIn,
      parkAngleOut,
      entryPt: toWorld(-4.0, -hd + 0.8),
      exitPt: toWorld(4.0, -hd + 0.8),
      parkSlots: localSlots.map((p) => toWorld(p.x, p.y)),
    };
  }

  if (type === 'residential') {
    const localSlots =
      lvl <= 1
        ? [{ x: 0, y: -hd + 3.2 }]
        : lvl === 2
          ? [
              { x: -8.2, y: -hd + 3.4 },
              { x: 4.2, y: -hd + 3.4 },
            ]
          : [
              { x: -3.2, y: -hd + 4.4 },
              { x: 0, y: -hd + 2.8 },
              { x: 3.2, y: -hd + 4.4 },
            ];
    return {
      zone,
      type,
      allowHeavy: false,
      disappearOnEnter: true,
      capacity: localSlots.length,
      parkAngleIn,
      parkAngleOut,
      entryPt: toWorld(0, -hd + 0.6),
      exitPt: toWorld(0, -hd + 0.6),
      parkSlots: localSlots.map((p) => toWorld(p.x, p.y)),
    };
  }

  if (type === 'commercial') {
    const localSlots =
      lvl <= 1
        ? [
            { x: -4.5, y: -hd + 3.0 },
            { x: 0, y: -hd + 3.0 },
            { x: 4.5, y: -hd + 3.0 },
          ]
        : lvl === 2
          ? [
              { x: -9.5, y: -hd + 3.8 },
              { x: -4.8, y: -hd + 3.8 },
              { x: 0, y: -hd + 3.8 },
              { x: 4.8, y: -hd + 3.8 },
              { x: 9.5, y: -hd + 3.8 },
            ]
          : [
              { x: -16.5, y: -hd + 3.2 },
              { x: -12.0, y: -hd + 3.2 },
              { x: -8.0, y: -hd + 3.2 },
              { x: 8.0, y: -hd + 3.2 },
              { x: 12.0, y: -hd + 3.2 },
              { x: 16.5, y: -hd + 3.2 },
              { x: -14.0, y: -hd + 8.0 },
              { x: 14.0, y: -hd + 8.0 },
            ];
    return {
      zone,
      type,
      allowHeavy: true,
      disappearOnEnter: false,
      capacity: localSlots.length,
      parkAngleIn,
      parkAngleOut,
      entryPt: toWorld(lvl >= 3 ? -hw * 0.45 : -hw * 0.25, -hd + 0.8),
      exitPt: toWorld(lvl >= 3 ? hw * 0.45 : hw * 0.25, -hd + 0.8),
      parkSlots: localSlots.map((p) => toWorld(p.x, p.y)),
    };
  }

  // industrial
  const localSlots =
    lvl <= 1
      ? [
          { x: -3.2, y: -hd + 2.8 },
          { x: 2.2, y: -hd + 2.8 },
        ]
      : lvl === 2
        ? [
            { x: -10.0, y: -hd + 3.6 },
            { x: -4.2, y: -hd + 3.6 },
            { x: 1.6, y: -hd + 3.6 },
            { x: 7.4, y: -hd + 3.6 },
          ]
        : [
            { x: -17.0, y: -hd + 4.0 },
            { x: -10.5, y: -hd + 4.0 },
            { x: -3.0, y: -hd + 4.0 },
            { x: 4.5, y: -hd + 4.0 },
            { x: 11.5, y: -hd + 4.0 },
            { x: 18.0, y: -hd + 4.0 },
          ];
  return {
    zone,
    type,
    allowHeavy: true,
    disappearOnEnter: false,
    capacity: localSlots.length,
    parkAngleIn,
    parkAngleOut,
    entryPt: toWorld(-hw * 0.35, -hd + 0.8),
    exitPt: toWorld(hw * 0.35, -hd + 0.8),
    parkSlots: localSlots.map((p) => toWorld(p.x, p.y)),
  };
}

// TheoTown / SimCity-style Environmental Rules:
// - Industrial emits pollution proportional to size (must be kept away from Residential!)
// - Parks radiate green air-cleansing & land-value boost (reduces pollution & boosts happiness!)
export const POLLUTION_BY_LEVEL = {
  low: { radius: 62, intensity: 42 },
  medium: { radius: 96, intensity: 72 },
  high: { radius: 138, intensity: 100 },
};

export function getZoneAuraSpec(zone) {
  if (!zone) return null;
  if (isServiceType(zone.type)) {
    const srv = SERVICE_TYPES[zone.type];
    return {
      kind: 'service',
      serviceType: zone.type,
      radius: srv.radius,
      mapWide: Boolean(srv.mapWide),
      stroke: srv.auraEdge,
      fill: srv.auraFill,
      color: srv.color,
    };
  }
  if (zone.type === 'industrial') {
    const p = POLLUTION_BY_LEVEL[zone.density] || POLLUTION_BY_LEVEL.medium;
    return { kind: 'pollution', radius: p.radius, intensity: p.intensity };
  }
  if (zone.type === 'park') {
    if (zone.kind === 'building') {
      const lvl = zone.level || (zone.density === 'low' ? 1 : zone.density === 'high' ? 3 : 2);
      const radius = lvl === 1 ? 85 : lvl === 3 ? 155 : 118;
      const cleansing = lvl === 1 ? 38 : lvl === 3 ? 78 : 56;
      const appeal = lvl === 1 ? 22 : lvl === 3 ? 44 : 32;
      return { kind: 'park', radius, cleansing, appeal };
    }
    const propCount = zone.props ? zone.props.length : 0;
    const areaFactor = Math.sqrt(Math.max(100, zone.areaSqM || 400)) * 0.72;
    const radius = clamp(66 + areaFactor + propCount * 3.8, 66, 150);
    const cleansing = clamp(34 + propCount * 4.2, 34, 76);
    const appeal = clamp(18 + propCount * 2.4, 18, 42);
    return { kind: 'park', radius, cleansing, appeal };
  }
  return null;
}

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

export function makeOrientedRectPolygon(cx, cy, w, d, angle) {
  const hw = w * 0.5;
  const hd = d * 0.5;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const pts = [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ];
  return pts.map(([lx, ly]) => ({
    x: cx + lx * cos - ly * sin,
    y: cy + lx * sin + ly * cos,
  }));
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

export const FREE_NATURE_TYPES = {
  tree_shade: { id: 'tree_shade', name: 'Pohon Rindang', radius: 4.4, appeal: 6 },
  tree_pine: { id: 'tree_pine', name: 'Pohon Cemara', radius: 3.6, appeal: 5 },
  tree_palm: { id: 'tree_palm', name: 'Pohon Palem', radius: 4.0, appeal: 6 },
  flower: { id: 'flower', name: 'Taman Bunga', radius: 2.8, appeal: 5 },
  bush: { id: 'bush', name: 'Semak Hijau', radius: 2.3, appeal: 3 },
  rock: { id: 'rock', name: 'Batu Taman', radius: 2.4, appeal: 2 },
  bench: { id: 'bench', name: 'Bangku Taman', radius: 2.2, appeal: 3 },
  lamp: { id: 'lamp', name: 'Lampu Taman', radius: 1.8, appeal: 3 },
};

export const LANDMARK_TYPES = {
  tugu_jogja: { id: 'tugu_jogja', name: 'Tugu Jogja', sizeLabel: 'Kecil', radius: 7.5, appeal: 16, roundaboutOk: true },
  jam_gadang: { id: 'jam_gadang', name: 'Jam Gadang', sizeLabel: 'Kecil', radius: 9.0, appeal: 18, roundaboutOk: true },
  tugu_pahlawan: { id: 'tugu_pahlawan', name: 'Tugu Pahlawan', sizeLabel: 'Sedang', radius: 10.5, appeal: 20, roundaboutOk: true },
  pancoran: { id: 'pancoran', name: 'Patung Dirgantara (Pancoran)', sizeLabel: 'Sedang', radius: 11.5, appeal: 22, roundaboutOk: true },
  bundaran_hi: { id: 'bundaran_hi', name: 'Patung Selamat Datang (HI)', sizeLabel: 'Sedang', radius: 13.0, appeal: 26, roundaboutOk: true },
  gwk: { id: 'gwk', name: 'Patung Garuda (GWK)', sizeLabel: 'Besar', radius: 16.5, appeal: 30, roundaboutOk: true },
  monas: { id: 'monas', name: 'Monumen Nasional (Monas)', sizeLabel: 'Besar', radius: 19.5, appeal: 36, roundaboutOk: true },
};

export const ROAD_DECOR_TYPES = {
  traffic_light: { id: 'traffic_light', name: 'Lampu Lalu Lintas (APILL)', short: 'Lampu Lalin', layer: 'over', snapMode: 'nodeOrRoad' },
  zebra_cross: { id: 'zebra_cross', name: 'Zebra Cross', short: 'Zebra Cross', layer: 'marking', snapMode: 'road' },
  left_turn_direct: { id: 'left_turn_direct', name: 'Belok Kiri Langsung', short: 'Kiri Langsung', layer: 'marking', snapMode: 'road' },
  straight_t: { id: 'straight_t', name: 'Lurus Tetap Lurus (T-Interchange)', short: 'Lurus T', layer: 'marking', snapMode: 'road' },
  jpo: { id: 'jpo', name: 'JPO (Jembatan Penyeberangan)', short: 'JPO', layer: 'over', snapMode: 'road' },
  zoss: { id: 'zoss', name: 'ZOSS (Zona Selamat Sekolah)', short: 'ZOSS', layer: 'marking', snapMode: 'road' },
  no_stop: { id: 'no_stop', name: 'Dilarang Stop (S-Coret)', short: 'Dilarang Stop', layer: 'marking', snapMode: 'roadSide' },
  yellow_box: { id: 'yellow_box', name: 'Yellow Box Junction', short: 'Yellow Box', layer: 'marking', snapMode: 'nodeOrRoad' },
  speed_bump: { id: 'speed_bump', name: 'Polisi Tidur (Speed Bump)', short: 'Polisi Tidur', layer: 'marking', snapMode: 'road' },
  rhk_motor: { id: 'rhk_motor', name: 'RHK Motor (Ruang Henti Khusus)', short: 'RHK Motor', layer: 'marking', snapMode: 'road' },
  street_lamp: { id: 'street_lamp', name: 'Lampu Jalan (PJU)', short: 'Lampu PJU', layer: 'over', snapMode: 'roadSide' },
  cctv_etle: { id: 'cctv_etle', name: 'Kamera ETLE (Tilang Elektronik)', short: 'Kamera ETLE', layer: 'over', snapMode: 'road' },
};

export const TERRAIN_BRUSH_TYPES = {
  grass: { id: 'grass', name: 'Lahan Rumput Hijau', short: 'Rumput', color: '#9ab47a', accent: '#83a063' },
  concrete: { id: 'concrete', name: 'Beton / Plasa Kota', short: 'Beton', color: '#b8bfc4', accent: '#949ea6' },
  sand: { id: 'sand', name: 'Pasir / Pantai', short: 'Pasir', color: '#dfd0a5', accent: '#cbb884' },
  water: { id: 'water', name: 'Air / Kolam / Danau', short: 'Air', color: '#4598b8', accent: '#2f7da0' },
  red_soil: { id: 'red_soil', name: 'Tanah Merah (Laterit)', short: 'Tanah Merah', color: '#b66848', accent: '#964e32' },
  yellow_soil: { id: 'yellow_soil', name: 'Tanah Kuning (Urugan)', short: 'Tanah Kuning', color: '#c8a65a', accent: '#ad8a42' },
  gravel: { id: 'gravel', name: 'Kerikil / Batu Split', short: 'Kerikil', color: '#8f9391', accent: '#727674' },
  mud: { id: 'mud', name: 'Lumpur / Tanah Basah', short: 'Lumpur', color: '#786248', accent: '#5d4a35' },
  paving_yard: { id: 'paving_yard', name: 'Conblock / Pelataran', short: 'Conblock', color: '#a8a298', accent: '#868077' },
};

export class ZoneManager {
  constructor() {
    this.zones = new Map(); // zoneId -> Zone
    this.busStops = new Map(); // stopId -> Sudirman Roadside Bus Stop
    this.streetProps = new Map(); // propId -> Indonesian Street Facility (ojol | pakogah | tollgate | polantas)
    this.freeProps = []; // Free-placed RTH nature decorations (trees, flowers, bushes, rocks, benches, lamps)
    this.landmarks = []; // Iconic Indonesian landmarks (free-placed OR snapped cleanly inside roundabout islands!)
    this.roadDecors = []; // Player-placed modular Road Decorations (traffic_light, zebra_cross, left_turn_direct, straight_t, jpo, zoss, no_stop, yellow_box, speed_bump, rhk_motor, street_lamp, cctv_etle)
    this.terrainPatches = []; // Player-painted Medan terrain surfaces ({ id, kind, x, y, r })
    this.terrainPaintVersion = 1;
    this.citizens = []; // Active animated 2D pedestrians spawned from Residential buildings & Pedestrian walkways
    this._nextId = 1;
    this.version = 1;
    this._growthTimer = 0;
    this.stats = {
      population: 0,
      jobs: 0,
      parks: 0,
      busStops: 0,
      streetProps: 0,
      totalZones: 0,
      rZones: 0,
      cZones: 0,
      iZones: 0,
      iCells: 0, // alias for TrafficSimulation truck mix compatibility
      happiness: 100,
      avgPollution: 0,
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
    this.busStops.clear();
    this.streetProps.clear();
    this.freeProps = [];
    this.landmarks = [];
    this.roadDecors = [];
    this.terrainPatches = [];
    this.terrainPaintVersion++;
    this.citizens = [];
    this.segActivity.clear();
    this.recentPops = [];
    this.version++;
    this._recomputeStats();
  }

  paintTerrainPatch(kind, wx, wy, radius = 28, terrain = null, shape = 'brush') {
    if (!TERRAIN_BRUSH_TYPES[kind]) return { ok: false, reason: 'Jenis medan tidak dikenal' };
    if (terrain && !isPointInBoundary(wx, wy, terrain)) {
      return { ok: false, reason: 'Di luar batas wilayah peta' };
    }
    const r = clamp(radius, 10, 95);
    const cleanShape = shape === 'rect' ? 'rect' : shape === 'circle' ? 'circle' : 'brush';
    // Avoid stacking identical patches right on top of each other during drag-painting
    if (cleanShape === 'brush') {
      const minDist = Math.max(4, r * 0.28);
      for (let i = this.terrainPatches.length - 1; i >= Math.max(0, this.terrainPatches.length - 16); i--) {
        const p = this.terrainPatches[i];
        if (p.kind === kind && (p.shape || 'brush') === 'brush' && Math.abs(p.r - r) < 4 && Math.hypot(p.x - wx, p.y - wy) < minDist) {
          return { ok: false, skipped: true };
        }
      }
    }
    const patch = {
      id: this._id('tpt'),
      kind,
      shape: cleanShape,
      x: Number(wx.toFixed(1)),
      y: Number(wy.toFixed(1)),
      r: Number(r.toFixed(1)),
    };
    this.terrainPatches.push(patch);
    // Keep memory bounded while supporting large painted estates
    if (this.terrainPatches.length > 1800) {
      this.terrainPatches.shift();
    }
    this.terrainPaintVersion++;
    this.version++;
    return { ok: true, patch };
  }

  eraseTerrainPatch(wx, wy, radius = 28) {
    const r = clamp(radius, 10, 95);
    let removed = 0;
    for (let i = this.terrainPatches.length - 1; i >= 0; i--) {
      const p = this.terrainPatches[i];
      if (Math.hypot(p.x - wx, p.y - wy) <= r + p.r * 0.55) {
        this.terrainPatches.splice(i, 1);
        removed++;
      }
    }
    if (removed > 0) {
      this.terrainPaintVersion++;
      this.version++;
      return { ok: true, removed };
    }
    return { ok: false, removed: 0 };
  }

  computeRoadDecorPlacement(kind, wx, wy, roadGraph) {
    const spec = ROAD_DECOR_TYPES[kind];
    if (!spec || !roadGraph) return { ok: false, reason: 'Dekorasi jalan tidak dikenal' };

    // 1. Node-priority snapping for traffic_light & yellow_box
    if (spec.snapMode === 'nodeOrRoad') {
      const node = roadGraph.findNearestNode ? roadGraph.findNearestNode(wx, wy, 18) : null;
      if (node && roadGraph.getNodeDegree(node.id) >= 3) {
        const segs = roadGraph.getNodeSegments(node.id);
        let maxW = 8;
        let angle = 0;
        for (const s of segs) {
          const rs = computeRoadGeometrySpec(s);
          if (rs.pavedW > maxW) maxW = rs.pavedW;
          const n0 = roadGraph.nodes.get(s.n0);
          const n1 = roadGraph.nodes.get(s.n1);
          if (n0 && n1) {
            const tan = quadTangent(n0, s.ctrl, n1, s.n0 === node.id ? 0 : 1);
            angle = Math.atan2(tan.y, tan.x);
          }
        }
        return {
          ok: true,
          kind,
          x: node.x,
          y: node.y,
          angle,
          pavedW: maxW,
          totalW: maxW + 3.2,
          nodeId: node.id,
          segId: null,
          side: 1,
          atJunction: true,
        };
      }
    }

    // 2. Snap cleanly onto nearest road segment
    const hit = roadGraph.findNearestSegment ? roadGraph.findNearestSegment(wx, wy, 24) : null;
    if (!hit || !hit.seg) {
      return { ok: false, reason: 'Arahkan kursor ke ruas jalan atau persimpangan' };
    }
    const seg = hit.seg;
    if (seg.type === 'pedestrian') {
      return { ok: false, reason: 'Dekorasi ini untuk jalan kendaraan (bukan pedestrian)' };
    }
    const n0 = roadGraph.nodes.get(seg.n0);
    const n1 = roadGraph.nodes.get(seg.n1);
    if (!n0 || !n1) return { ok: false, reason: 'Ruas jalan tidak valid' };
    const t = clamp(hit.t ?? 0.5, 0.05, 0.95);
    const pt = quadPoint(n0, seg.ctrl, n1, t);
    const tan = quadTangent(n0, seg.ctrl, n1, t);
    const nrm = quadNormal(n0, seg.ctrl, n1, t);
    const rSpec = computeRoadGeometrySpec(seg);
    const sideDot = (wx - pt.x) * nrm.x + (wy - pt.y) * nrm.y;
    const side = sideDot >= 0 ? 1 : -1;
    const angle = Math.atan2(tan.y, tan.x);

    let px = pt.x;
    let py = pt.y;
    if (spec.snapMode === 'roadSide') {
      const off = rSpec.pavedW * 0.5 + 1.05;
      px = pt.x + nrm.x * side * off;
      py = pt.y + nrm.y * side * off;
    }

    return {
      ok: true,
      kind,
      x: px,
      y: py,
      angle,
      pavedW: rSpec.pavedW,
      totalW: rSpec.totalW,
      segId: seg.id,
      t,
      nodeId: null,
      side,
      atJunction: false,
    };
  }

  addRoadDecor(kind, wx, wy, roadGraph) {
    const snap = this.computeRoadDecorPlacement(kind, wx, wy, roadGraph);
    if (!snap.ok) return snap;

    // Special interactive upgrade: placing traffic_light or yellow_box on a junction ALSO activates the live junction signal/YBJ!
    if (snap.atJunction && snap.nodeId && roadGraph) {
      const node = roadGraph.nodes.get(snap.nodeId);
      if (node) {
        if (kind === 'traffic_light') {
          node.signalMode = 'auto';
          node._userConfiguredSignals = true;
          roadGraph.version++;
          return { ok: true, kind, atJunction: true, activatedJunction: true, decor: snap };
        }
        if (kind === 'yellow_box') {
          node.showYellowBox = true;
          node._userConfiguredMarkings = true;
          roadGraph.version++;
          return { ok: true, kind, atJunction: true, activatedJunction: true, decor: snap };
        }
      }
    }

    // Prevent exact duplicate stacking at the same spot
    for (let i = 0; i < this.roadDecors.length; i++) {
      const d = this.roadDecors[i];
      if (d.kind === kind && Math.hypot(d.x - snap.x, d.y - snap.y) < 3.5) {
        return { ok: false, reason: 'Dekorasi serupa sudah terpasang di titik ini' };
      }
    }

    const decor = {
      id: this._id('rdec'),
      kind,
      x: Number(snap.x.toFixed(2)),
      y: Number(snap.y.toFixed(2)),
      angle: Number(snap.angle.toFixed(4)),
      pavedW: Number((snap.pavedW || 8).toFixed(2)),
      totalW: Number((snap.totalW || 11).toFixed(2)),
      segId: snap.segId || null,
      t: snap.t ?? 0.5,
      side: snap.side || 1,
    };
    this.roadDecors.push(decor);
    this.version++;
    return { ok: true, kind, decor, atJunction: false };
  }

  removeRoadDecorAt(wx, wy, hitRadius = 11) {
    let bestIdx = -1;
    let bestD = Infinity;
    for (let i = 0; i < this.roadDecors.length; i++) {
      const d = this.roadDecors[i];
      const dd = Math.hypot(d.x - wx, d.y - wy);
      const r = Math.max(hitRadius, (d.pavedW || 8) * 0.65);
      if (dd <= r && dd < bestD) {
        bestD = dd;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      const [removed] = this.roadDecors.splice(bestIdx, 1);
      this.version++;
      return removed;
    }
    return null;
  }

  computeLandmarkPlacement(kind, wx, wy, roadGraph = null, terrain = null) {
    const spec = LANDMARK_TYPES[kind];
    if (!spec) return { ok: false, reason: 'Landmark tidak dikenal' };
    // Priority 1: Magnetic snap dead-center into any nearby Roundabout island!
    if (roadGraph && Array.isArray(roadGraph.roundabouts) && roadGraph.roundabouts.length > 0) {
      let bestRb = null;
      let bestD = Infinity;
      for (const rb of roadGraph.roundabouts) {
        const d = dist(wx, wy, rb.cx, rb.cy);
        const snapThresh = Math.max(16, (rb.radius || 18) + 12);
        if (d <= snapThresh && d < bestD) {
          bestD = d;
          bestRb = rb;
        }
      }
      if (bestRb) {
        const innerR = Math.max(5.2, (bestRb.innerRadius || bestRb.radius * 0.62 || 10) - 0.8);
        const fitR = Math.max(4.8, Math.min(spec.radius, innerR));
        return {
          ok: true,
          kind,
          x: Number(bestRb.cx.toFixed(2)),
          y: Number(bestRb.cy.toFixed(2)),
          radius: Number(fitR.toFixed(2)),
          roundaboutId: bestRb.id,
          inRoundabout: true,
          spec,
        };
      }
    }
    if (terrain && !isPointInBoundary(wx, wy, terrain)) {
      return { ok: false, reason: 'Harus berada di dalam batas wilayah peta' };
    }
    if (terrain && isPointInWater(wx, wy, terrain)) {
      return { ok: false, reason: 'Tidak dapat dibangun di atas perairan' };
    }
    for (let i = 0; i < this.landmarks.length; i++) {
      const lm = this.landmarks[i];
      if (!lm.roundaboutId && dist(wx, wy, lm.x, lm.y) < (lm.radius + spec.radius) * 0.72) {
        return { ok: false, reason: 'Terlalu dekat dengan landmark lain' };
      }
    }
    return {
      ok: true,
      kind,
      x: Number(wx.toFixed(2)),
      y: Number(wy.toFixed(2)),
      radius: spec.radius,
      roundaboutId: null,
      inRoundabout: false,
      spec,
    };
  }

  addLandmark(kind, wx, wy, roadGraph = null, terrain = null) {
    const snap = this.computeLandmarkPlacement(kind, wx, wy, roadGraph, terrain);
    if (!snap.ok) return snap;
    // If placing inside a roundabout that already has a landmark, replace the old centerpiece cleanly
    if (snap.roundaboutId) {
      this.landmarks = this.landmarks.filter((lm) => lm.roundaboutId !== snap.roundaboutId);
    }
    const landmark = {
      id: this._id('lmk'),
      kind: snap.kind,
      x: snap.x,
      y: snap.y,
      radius: snap.radius,
      roundaboutId: snap.roundaboutId || null,
      inRoundabout: Boolean(snap.inRoundabout),
      angle: 0,
    };
    this.landmarks.push(landmark);
    this.recentPops.push({ x: landmark.x, y: landmark.y, t: 0, color: '#f59e0b' });
    this.version++;
    this._recomputeStats();
    return { ok: true, landmark, inRoundabout: landmark.inRoundabout };
  }

  removeLandmarkAt(wx, wy, maxRadius = 14) {
    let bestIdx = -1;
    let bestD = Infinity;
    for (let i = 0; i < this.landmarks.length; i++) {
      const lm = this.landmarks[i];
      const d = dist(wx, wy, lm.x, lm.y);
      const hitR = Math.max(maxRadius, (lm.radius || 8) * 0.95);
      if (d <= hitR && d < bestD) {
        bestD = d;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      const [removed] = this.landmarks.splice(bestIdx, 1);
      this.version++;
      this._recomputeStats();
      return removed;
    }
    return null;
  }

  addFreeProp(kind, wx, wy, terrain = null) {
    const spec = FREE_NATURE_TYPES[kind];
    if (!spec) return null;
    if (terrain && !isPointInBoundary(wx, wy, terrain)) return null;
    if (terrain && isPointInWater(wx, wy, terrain)) return null;
    const minSep = Math.max(2.2, spec.radius * 0.72);
    for (let i = 0; i < this.freeProps.length; i++) {
      const fp = this.freeProps[i];
      if (dist(wx, wy, fp.x, fp.y) < minSep) return null;
    }
    const flowerColors = ['#ec4899', '#f59e0b', '#a855f7', '#ef4444', '#38bdf8', '#fb7185'];
    const prop = {
      id: this._id('nat'),
      kind,
      x: Number(wx.toFixed(2)),
      y: Number(wy.toFixed(2)),
      r: Number((spec.radius * (0.86 + Math.random() * 0.28)).toFixed(2)),
      angle: Number((Math.random() * Math.PI * 2).toFixed(2)),
      variant: Math.floor(Math.random() * 4),
      color: flowerColors[Math.floor(Math.random() * flowerColors.length)],
    };
    this.freeProps.push(prop);
    this.version++;
    return prop;
  }

  removeFreePropAt(wx, wy, maxRadius = 10) {
    let bestIdx = -1;
    let bestD = maxRadius;
    for (let i = 0; i < this.freeProps.length; i++) {
      const fp = this.freeProps[i];
      const d = dist(wx, wy, fp.x, fp.y);
      if (d < bestD) {
        bestD = d;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      const [removed] = this.freeProps.splice(bestIdx, 1);
      this.version++;
      return removed;
    }
    return null;
  }

  // ==================== Sudirman / TransJabodetabek Roadside Bus Stops ====================

  /**
   * Snap a Sudirman-style roadside Bus Stop to the outermost left kerbside lane of any ground road.
   * Produces exact red "BUS STOP" asphalt bay geometry + sidewalk glass shelter position!
   */
  computeBusStopPlacement(wx, wy, roadGraph, terrain) {
    if (!roadGraph || roadGraph.segments.size === 0) {
      return { ok: false, reason: 'Bangun jalan terlebih dahulu' };
    }
    const hit = roadGraph.findNearestSegment(wx, wy, 44, 0);
    if (!hit || hit.seg.isSlipRoad || hit.seg.isRoundabout) {
      return { ok: false, reason: 'Arahkan ke tepi jalan permukaan (Elevasi 0)' };
    }
    const elev = roadGraph.getSegmentElevationAt
      ? roadGraph.getSegmentElevationAt(hit.seg, hit.t)
      : (hit.seg.elevation || 0);
    if (Math.abs(elev) >= 0.45) {
      return { ok: false, reason: 'Halte hanya dapat dipasang di jalan permukaan (Elevasi 0)' };
    }

    const n0 = roadGraph.nodes.get(hit.seg.n0);
    const n1 = roadGraph.nodes.get(hit.seg.n1);
    if (!n0 || !n1) return { ok: false, reason: 'Ruas jalan tidak valid' };
    const segLen = dist(n0.x, n0.y, n1.x, n1.y);
    if (segLen < 24) return { ok: false, reason: 'Ruas jalan terlalu pendek untuk Halte Bus' };

    const t = clamp(hit.t, 0.14, 0.86);
    const roadPt = quadPoint(n0, hit.seg.ctrl, n1, t);
    const tan = quadTangent(n0, hit.seg.ctrl, n1, t);
    const norm = quadNormal(n0, hit.seg.ctrl, n1, t);
    const spec = computeRoadGeometrySpec(hit.seg);

    // Choose the side of the road the player is hovering over
    const sideDot = (wx - roadPt.x) * norm.x + (wy - roadPt.y) * norm.y;
    const sideSign = sideDot >= 0 ? 1 : -1;

    // Pick the kerbside lane on that side of the road
    const kerbLane = sideSign < 0 ? spec.laneOffsets[0] : spec.laneOffsets[spec.laneOffsets.length - 1];
    const dir = kerbLane.dir;
    const laneOffset = kerbLane.offset;

    const bayCenter = {
      x: roadPt.x + norm.x * laneOffset,
      y: roadPt.y + norm.y * laneOffset,
    };
    const shelterDist = spec.pavedW * 0.5 + 3.0;
    const shelterPos = {
      x: roadPt.x + norm.x * (sideSign * shelterDist),
      y: roadPt.y + norm.y * (sideSign * shelterDist),
    };
    const bayAngle = Math.atan2(tan.y * dir, tan.x * dir);

    if (terrain) {
      if (!isPointInBoundary(shelterPos.x, shelterPos.y, terrain)) {
        return { ok: false, reason: 'Halte keluar batas wilayah peta' };
      }
      if (isPointInWater(shelterPos.x, shelterPos.y, terrain)) {
        return { ok: false, reason: 'Tidak bisa memasang Halte di atas air' };
      }
    }

    // Prevent crowding two bus stops on top of each other on the same side
    for (const existing of this.busStops.values()) {
      if (dist(existing.shelterPos.x, existing.shelterPos.y, shelterPos.x, shelterPos.y) < 22) {
        return { ok: false, reason: 'Terlalu dekat dengan Halte lain' };
      }
    }

    return {
      ok: true,
      reason: null,
      segId: hit.seg.id,
      t,
      dir,
      sideSign,
      laneIndex: kerbLane.index,
      laneOffset,
      roadPt,
      bayCenter,
      shelterPos,
      bayAngle,
      roadHalfP: spec.pavedW * 0.5,
      roadHalfT: spec.totalW * 0.5,
    };
  }

  addBusStop(wx, wy, roadGraph, terrain) {
    const snap = this.computeBusStopPlacement(wx, wy, roadGraph, terrain);
    if (!snap.ok) return { ok: false, reason: snap.reason };

    const stop = {
      id: this._id('halte'),
      segId: snap.segId,
      t: snap.t,
      dir: snap.dir,
      sideSign: snap.sideSign,
      laneIndex: snap.laneIndex,
      laneOffset: snap.laneOffset,
      roadPt: snap.roadPt,
      bayCenter: snap.bayCenter,
      shelterPos: snap.shelterPos,
      bayAngle: snap.bayAngle,
      roadHalfP: snap.roadHalfP,
      roadHalfT: snap.roadHalfT,
      waitingCount: 3 + Math.floor(Math.random() * 3),
      seed: hash2D(snap.shelterPos.x, snap.shelterPos.y, this._nextId),
    };
    this.busStops.set(stop.id, stop);
    this.recentPops.push({
      x: stop.shelterPos.x,
      y: stop.shelterPos.y,
      color: '#dc2626',
      age: 0,
      duration: 0.72,
    });
    this._recomputeStats();
    this.version++;
    return { ok: true, stop };
  }

  findBusStopAt(wx, wy, maxDist = 14) {
    let best = null;
    let bestD = maxDist;
    for (const bs of this.busStops.values()) {
      const d = Math.min(dist(wx, wy, bs.shelterPos.x, bs.shelterPos.y), dist(wx, wy, bs.bayCenter.x, bs.bayCenter.y));
      if (d < bestD) {
        bestD = d;
        best = bs;
      }
    }
    return best;
  }

  deleteBusStop(stopId) {
    if (!this.busStops.has(stopId)) return false;
    this.busStops.delete(stopId);
    this._recomputeStats();
    this.version++;
    return true;
  }

  // ==================== Indonesian Street Facilities (Pangkalan Ojol, Pak Ogah, Gerbang Tol GTO, Pos Polantas) ====================

  computeStreetPropPlacement(propType, wx, wy, roadGraph, terrain) {
    if (!roadGraph || roadGraph.segments.size === 0) {
      return { ok: false, reason: 'Bangun jalan terlebih dahulu' };
    }

    // 1. PAK OGAH — Snaps to unsignalized ground-level intersections (deg >= 3, no traffic light)
    if (propType === 'pakogah') {
      let bestNode = null;
      let bestD = 36;
      for (const node of roadGraph.nodes.values()) {
        if (Math.abs(node.elevation || 0) >= 0.45) continue;
        const segs = roadGraph.getNodeSegments ? roadGraph.getNodeSegments(node.id) : [];
        const groundSegs = segs.filter((s) => !s.isSlipRoad && !s.isRoundabout);
        if (groundSegs.length < 3) continue;
        const d = dist(wx, wy, node.x, node.y);
        if (d < bestD) {
          bestD = d;
          bestNode = node;
        }
      }
      if (!bestNode) {
        return { ok: false, reason: 'Arahkan ke pertigaan / perempatan tanpa lampu lalin' };
      }
      const isUnsig =
        bestNode.signalMode === 'priority' ||
        (roadGraph.isResidentialUnsignalizedNode && roadGraph.isResidentialUnsignalizedNode(bestNode));
      if (!isUnsig) {
        return { ok: false, reason: 'Simpang ini memiliki Lampu Lalin — nonaktifkan Lampu Lalin di Properti Simpang dulu' };
      }
      for (const p of this.streetProps.values()) {
        if (p.type === 'pakogah' && p.nodeId === bestNode.id) {
          return { ok: false, reason: 'Pak Ogah sudah bertugas di simpang ini' };
        }
      }
      // Position Pak Ogah safely at the intersection corner (offset slightly toward cursor)
      const ang = Math.atan2(wy - bestNode.y, wx - bestNode.x);
      const pos = { x: bestNode.x + Math.cos(ang) * 7.5, y: bestNode.y + Math.sin(ang) * 7.5 };
      if (terrain && !isPointInBoundary(pos.x, pos.y, terrain)) {
        return { ok: false, reason: 'Di luar batas wilayah peta' };
      }
      return {
        ok: true,
        type: 'pakogah',
        nodeId: bestNode.id,
        x: pos.x,
        y: pos.y,
        nodeX: bestNode.x,
        nodeY: bestNode.y,
        angle: ang,
      };
    }

    // 2. GERBANG TOL OTOMATIS (GTO / e-Toll) — Spans across any ground-level Jalan Tol (highway)
    if (propType === 'tollgate') {
      const hit = roadGraph.findNearestSegment(wx, wy, 42, 0);
      if (!hit || hit.seg.isSlipRoad || hit.seg.isRoundabout) {
        return { ok: false, reason: 'Arahkan ke ruas Jalan Tol (Elevasi 0)' };
      }
      if (hit.seg.type !== 'toll' && hit.seg.type !== 'highway') {
        return { ok: false, reason: 'Gerbang Tol GTO hanya dapat dipasang di Jalan Tol' };
      }
      const elev = roadGraph.getSegmentElevationAt
        ? roadGraph.getSegmentElevationAt(hit.seg, hit.t)
        : (hit.seg.elevation || 0);
      if (Math.abs(elev) >= 0.45) {
        return { ok: false, reason: 'Gerbang Tol hanya pada Jalan Tol permukaan (Elevasi 0)' };
      }
      const n0 = roadGraph.nodes.get(hit.seg.n0);
      const n1 = roadGraph.nodes.get(hit.seg.n1);
      if (!n0 || !n1) return { ok: false, reason: 'Ruas tol tidak valid' };
      const segLen = dist(n0.x, n0.y, n1.x, n1.y);
      if (segLen < 38) return { ok: false, reason: 'Ruas Jalan Tol terlalu pendek untuk GTO (min 38m)' };

      const t = clamp(hit.t, 0.2, 0.8);
      const centerPt = quadPoint(n0, hit.seg.ctrl, n1, t);
      const tan = quadTangent(n0, hit.seg.ctrl, n1, t);
      const spec = computeRoadGeometrySpec(hit.seg);
      if (terrain && (!isPointInBoundary(centerPt.x, centerPt.y, terrain) || isPointInWater(centerPt.x, centerPt.y, terrain))) {
        return { ok: false, reason: 'Lokasi GTO tidak valid (air / luar batas)' };
      }
      for (const p of this.streetProps.values()) {
        if (p.type === 'tollgate' && dist(p.x, p.y, centerPt.x, centerPt.y) < 36) {
          return { ok: false, reason: 'Terlalu dekat dengan Gerbang Tol lain' };
        }
      }
      return {
        ok: true,
        type: 'tollgate',
        segId: hit.seg.id,
        t,
        x: centerPt.x,
        y: centerPt.y,
        angle: Math.atan2(tan.y, tan.x),
        roadHalfC: spec.carriagewayW * 0.5,
        roadHalfP: spec.pavedW * 0.5,
        lanes: spec.lanes,
        laneOffsets: spec.laneOffsets.map((l) => ({ index: l.index, dir: l.dir, offset: l.offset })),
      };
    }

    // 3. PANGKALAN OJOL & POS POLANTAS — Roadside kerb placement on any ground-level road
    if (propType === 'ojol' || propType === 'polantas') {
      const hit = roadGraph.findNearestSegment(wx, wy, 44, 0);
      if (!hit || hit.seg.isSlipRoad || hit.seg.isRoundabout) {
        return { ok: false, reason: 'Arahkan ke tepi jalan permukaan (Elevasi 0)' };
      }
      const elev = roadGraph.getSegmentElevationAt
        ? roadGraph.getSegmentElevationAt(hit.seg, hit.t)
        : (hit.seg.elevation || 0);
      if (Math.abs(elev) >= 0.45) {
        return { ok: false, reason: 'Hanya dapat dipasang di jalan permukaan (Elevasi 0)' };
      }
      const n0 = roadGraph.nodes.get(hit.seg.n0);
      const n1 = roadGraph.nodes.get(hit.seg.n1);
      if (!n0 || !n1) return { ok: false, reason: 'Ruas jalan tidak valid' };
      const segLen = dist(n0.x, n0.y, n1.x, n1.y);
      if (segLen < 20) return { ok: false, reason: 'Ruas jalan terlalu pendek' };

      const t = clamp(hit.t, 0.14, 0.86);
      const roadPt = quadPoint(n0, hit.seg.ctrl, n1, t);
      const tan = quadTangent(n0, hit.seg.ctrl, n1, t);
      const norm = quadNormal(n0, hit.seg.ctrl, n1, t);
      const spec = computeRoadGeometrySpec(hit.seg);

      const sideDot = (wx - roadPt.x) * norm.x + (wy - roadPt.y) * norm.y;
      const sideSign = sideDot >= 0 ? 1 : -1;
      const kerbLane = sideSign < 0 ? spec.laneOffsets[0] : spec.laneOffsets[spec.laneOffsets.length - 1];
      const dir = kerbLane.dir;
      const laneOffset = kerbLane.offset;

      const bayCenter = {
        x: roadPt.x + norm.x * laneOffset,
        y: roadPt.y + norm.y * laneOffset,
      };
      const shelterDist = spec.pavedW * 0.5 + (propType === 'polantas' ? 4.2 : 2.9);
      const shelterPos = {
        x: roadPt.x + norm.x * (sideSign * shelterDist),
        y: roadPt.y + norm.y * (sideSign * shelterDist),
      };
      const bayAngle = Math.atan2(tan.y * dir, tan.x * dir);

      if (terrain) {
        if (!isPointInBoundary(shelterPos.x, shelterPos.y, terrain)) {
          return { ok: false, reason: 'Keluar dari batas wilayah peta' };
        }
        if (isPointInWater(shelterPos.x, shelterPos.y, terrain)) {
          return { ok: false, reason: 'Tidak bisa memasang di atas air' };
        }
      }
      for (const p of this.streetProps.values()) {
        if (dist(p.x, p.y, shelterPos.x, shelterPos.y) < 18) {
          return { ok: false, reason: 'Terlalu dekat dengan fasilitas jalan lain' };
        }
      }
      for (const bs of this.busStops.values()) {
        if (dist(bs.shelterPos.x, bs.shelterPos.y, shelterPos.x, shelterPos.y) < 18) {
          return { ok: false, reason: 'Terlalu dekat dengan Halte Bus' };
        }
      }

      return {
        ok: true,
        type: propType,
        segId: hit.seg.id,
        t,
        dir,
        sideSign,
        laneIndex: kerbLane.index,
        laneOffset,
        roadPt,
        bayCenter,
        shelterPos,
        x: shelterPos.x,
        y: shelterPos.y,
        bayAngle,
        angle: bayAngle,
        patrolRadius: propType === 'polantas' ? 75 : 0,
      };
    }

    return { ok: false, reason: 'Tipe fasilitas tidak dikenal' };
  }

  addStreetProp(propType, wx, wy, roadGraph, terrain) {
    const snap = this.computeStreetPropPlacement(propType, wx, wy, roadGraph, terrain);
    if (!snap.ok) return { ok: false, reason: snap.reason };

    const prop = {
      ...snap,
      id: this._id(propType),
      seed: hash2D(snap.x, snap.y, this._nextId),
      waitingCount: propType === 'ojol' ? 2 + Math.floor(Math.random() * 3) : 0,
      gateTimers: propType === 'tollgate' ? {} : undefined, // laneIndex -> open countdown (s)
    };
    delete prop.ok;
    delete prop.reason;

    this.streetProps.set(prop.id, prop);
    const popColors = { ojol: '#16a34a', pakogah: '#f97316', tollgate: '#1d4ed8', polantas: '#2563eb' };
    this.recentPops.push({
      x: prop.x,
      y: prop.y,
      color: popColors[propType] || '#10b981',
      age: 0,
      duration: 0.72,
    });
    this._recomputeStats();
    this.version++;
    return { ok: true, prop };
  }

  findStreetPropAt(wx, wy, maxDist = 14) {
    let best = null;
    let bestD = maxDist;
    for (const p of this.streetProps.values()) {
      let d = dist(wx, wy, p.x, p.y);
      if (p.bayCenter) d = Math.min(d, dist(wx, wy, p.bayCenter.x, p.bayCenter.y));
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
    return best;
  }

  deleteStreetProp(propId) {
    if (!this.streetProps.has(propId)) return false;
    this.streetProps.delete(propId);
    this._recomputeStats();
    this.version++;
    return true;
  }

  isCoveredByPolantas(wx, wy) {
    for (const p of this.streetProps.values()) {
      if (p.type !== 'polantas') continue;
      if (dist(wx, wy, p.x, p.y) <= (p.patrolRadius || 75)) return true;
    }
    return false;
  }

  // ==================== Animated 2D Citizens / Pedestrians (Driven by Residential Zones) ====================

  _isPointInsideAnyBuilding(wx, wy) {
    for (const z of this.zones.values()) {
      if (z.type === 'park') continue;
      if (z.kind === 'building') {
        if (!z.bounds || !z.polygon) continue;
        if (wx < z.bounds.minX || wx > z.bounds.maxX || wy < z.bounds.minY || wy > z.bounds.maxY) continue;
        if (pointInPolygon(wx, wy, z.polygon)) return true;
      } else if (z.buildings && z.buildings.length > 0) {
        if (z.bounds && (wx < z.bounds.minX - 4 || wx > z.bounds.maxX + 4 || wy < z.bounds.minY - 4 || wy > z.bounds.maxY + 4)) {
          continue;
        }
        for (let i = 0; i < z.buildings.length; i++) {
          const b = z.buildings[i];
          const hw = (b.w || 8) * 0.52;
          const hd = (b.d || 8) * 0.52;
          if (Math.abs(wx - b.x) <= hw && Math.abs(wy - b.y) <= hd) return true;
        }
      }
    }
    return false;
  }

  _syncCitizens(roadGraph) {
    const SHIRTS = ['#2563eb', '#dc2626', '#16a34a', '#d97706', '#7c3aed', '#0d9488', '#ec4899', '#f1f5f9', '#0284c7'];
    const validHomeIds = new Set();
    const homes = [];
    for (const z of this.zones.values()) {
      if (z.type === 'residential' && z.hasRoadAccess !== false) {
        validHomeIds.add(z.id);
        homes.push(z);
      }
    }
    // Remove citizens whose home or pedestrian walkway was deleted
    this.citizens = this.citizens.filter(
      (c) =>
        (c.mode === 'sidewalk' && validHomeIds.has(c.homeId)) ||
        (c.mode === 'pedestrian' && roadGraph && roadGraph.segments.has(c.segId))
    );

    const maxTotal = 160;
    const countByHome = new Map();
    const countByPedSeg = new Map();
    for (const c of this.citizens) {
      if (c.mode === 'pedestrian') {
        countByPedSeg.set(c.segId, (countByPedSeg.get(c.segId) || 0) + 1);
      } else {
        countByHome.set(c.homeId, (countByHome.get(c.homeId) || 0) + 1);
      }
    }

    // Spawn pedestrians walking freely along every Pedestrian road segment!
    if (roadGraph && roadGraph.segments) {
      for (const seg of roadGraph.segments.values()) {
        if (this.citizens.length >= maxTotal) break;
        if (seg.type !== 'pedestrian') continue;
        const n0 = roadGraph.nodes.get(seg.n0);
        const n1 = roadGraph.nodes.get(seg.n1);
        if (!n0 || !n1) continue;
        const segLen = Math.max(12, dist(n0.x, n0.y, n1.x, n1.y));
        const desiredPed = Math.max(3, Math.min(10, Math.round(segLen / 16)));
        const curPed = countByPedSeg.get(seg.id) || 0;
        for (let i = curPed; i < desiredPed && this.citizens.length < maxTotal; i++) {
          const baseT = 0.08 + Math.random() * 0.84;
          const rp = quadPoint(n0, seg.ctrl, n1, baseT);
          const nm = quadNormal(n0, seg.ctrl, n1, baseT);
          const swOffset = (Math.random() - 0.5) * 2.1;
          const sx = rp.x + nm.x * swOffset;
          const sy = rp.y + nm.y * swOffset;
          const speed = 1.2 + Math.random() * 0.7;
          this.citizens.push({
            homeId: null,
            mode: 'pedestrian',
            segId: seg.id,
            t: baseT,
            dir: Math.random() < 0.5 ? 1 : -1,
            swOffset,
            speed,
            tRate: speed / segLen,
            x: sx,
            y: sy,
            angle: 0,
            phase: Math.random() * Math.PI * 2,
            shirt: SHIRTS[Math.floor(Math.random() * SHIRTS.length)],
            hidden: false,
          });
        }
      }
    }

    for (const home of homes) {
      if (this.citizens.length >= maxTotal) break;
      const lvl = home.level || (home.density === 'high' ? 3 : home.density === 'low' ? 1 : 2);
      const desired = lvl === 3 ? 11 : lvl === 2 ? 6 : 3;
      const cur = countByHome.get(home.id) || 0;
      const seg = roadGraph && home.roadSegId ? roadGraph.segments.get(home.roadSegId) : null;
      const n0 = seg ? roadGraph.nodes.get(seg.n0) : null;
      const n1 = seg ? roadGraph.nodes.get(seg.n1) : null;
      const rSpec = seg ? computeRoadGeometrySpec(seg) : null;
      if (!seg || !n0 || !n1 || !rSpec) continue;

      const cx = home.center ? home.center.x : home.bounds.cx;
      const cy = home.center ? home.center.y : home.bounds.cy;
      const segLen = Math.max(12, dist(n0.x, n0.y, n1.x, n1.y));
      // Keep citizens strictly on the paved sidewalk strip between asphalt edge and building facade!
      const sidewalkBand = Math.max(0.75, Math.min(1.25, (rSpec.totalW - rSpec.carriagewayW) * 0.25 + 0.55));

      for (let i = cur; i < desired && this.citizens.length < maxTotal; i++) {
        const baseT = clamp((home.roadT || 0.5) + (Math.random() - 0.5) * 0.42, 0.08, 0.92);
        const rp = quadPoint(n0, seg.ctrl, n1, baseT);
        const nm = quadNormal(n0, seg.ctrl, n1, baseT);
        const sideSign = (cx - rp.x) * nm.x + (cy - rp.y) * nm.y >= 0 ? 1 : -1;
        const swOffset = sideSign * (rSpec.carriagewayW * 0.5 + sidewalkBand + (Math.random() - 0.5) * 0.35);
        const sx = rp.x + nm.x * swOffset;
        const sy = rp.y + nm.y * swOffset;
        const speed = 1.25 + Math.random() * 0.65;
        this.citizens.push({
          homeId: home.id,
          mode: 'sidewalk',
          segId: seg.id,
          t: baseT,
          dir: Math.random() < 0.5 ? 1 : -1,
          swOffset,
          speed,
          tRate: speed / segLen,
          x: sx,
          y: sy,
          angle: 0,
          phase: Math.random() * Math.PI * 2,
          shirt: SHIRTS[Math.floor(Math.random() * SHIRTS.length)],
          hidden: this._isPointInsideAnyBuilding(sx, sy),
        });
      }
    }
  }

  _updateCitizens(dt, roadGraph) {
    if (this.citizens.length === 0) return;
    for (let i = 0; i < this.citizens.length; i++) {
      const c = this.citizens[i];
      c.phase += dt * 7.5;
      if ((c.mode === 'sidewalk' || c.mode === 'pedestrian') && roadGraph) {
        const seg = roadGraph.segments.get(c.segId);
        const n0 = seg ? roadGraph.nodes.get(seg.n0) : null;
        const n1 = seg ? roadGraph.nodes.get(seg.n1) : null;
        if (!seg || !n0 || !n1) {
          c.hidden = true;
          continue;
        }
        c.t += c.dir * c.tRate * dt;
        if (c.t > 0.92) {
          c.t = 0.92;
          c.dir = -1;
        } else if (c.t < 0.08) {
          c.t = 0.08;
          c.dir = 1;
        }
        const rp = quadPoint(n0, seg.ctrl, n1, c.t);
        const tan = quadTangent(n0, seg.ctrl, n1, c.t);
        const nm = quadNormal(n0, seg.ctrl, n1, c.t);
        const nx = rp.x + nm.x * c.swOffset;
        const ny = rp.y + nm.y * c.swOffset;
        // Never allow any citizen to step onto a Residential, Commercial, or Industrial building rooftop!
        if (this._isPointInsideAnyBuilding(nx, ny)) {
          c.dir *= -1;
          c.hidden = true;
        } else {
          c.x = nx;
          c.y = ny;
          c.angle = Math.atan2(tan.y * c.dir, tan.x * c.dir);
          c.hidden = false;
        }
      } else {
        c.hidden = true;
      }
    }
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
   * Gridless Precision Road-Snap Placement with Smart Symmetry & Row Alignment Guides:
   * - Smooth sub-centimeter sliding along any ground road (no coarse stepping or rigid world-grid lock!)
   * - Flexible setback distance from road edge (magnetically snaps to neat default 1.4m or neighbor setback)
   * - Smart magnetic precision guides:
   *   1) SEJAJAR RAPI: neat uniform yard gap (1.8m) next to adjacent building on the same road side
   *   2) SIMETRIS SEBERANG: exact mirror alignment opposite a building across the street
   *   3) LURUS BLOK: clean cross-block alignment with parallel-street buildings
   */
  computeRoadSnapPlacement(wx, wy, type, levelKey = 'medium', roadGraph, terrain, ignoreZoneId = null) {
    const bSpec = getBuildingSpec(type, levelKey);
    if (!bSpec) return { ok: false, reason: 'Tipe bangunan tidak dikenal' };

    const makeFallbackGhost = (reason) => {
      const poly = makeOrientedRectPolygon(wx, wy, bSpec.width, bSpec.depth, 0);
      return {
        ok: false,
        reason,
        spec: bSpec,
        type,
        levelKey: bSpec.levelKey,
        level: bSpec.level,
        center: { x: wx, y: wy },
        angle: 0,
        width: bSpec.width,
        depth: bSpec.depth,
        polygon: poly,
        bounds: polygonBounds(poly),
        roadSegId: null,
        roadT: 0.5,
        setback: 1.4,
        driveway: null,
        guides: [],
        alignLabel: null,
      };
    };

    if (!roadGraph || roadGraph.segments.size === 0) {
      return makeFallbackGhost('Bangun jalan terlebih dahulu');
    }

    // 1. Find nearest eligible ground road segment (skip slip roads & roundabouts cleanly so they never steal focus)
    let bestSeg = null;
    let bestRes = null;
    let bestD = 82;
    for (const seg of roadGraph.segments.values()) {
      if (seg.isSlipRoad || seg.isRoundabout) continue;
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const res = closestPointOnQuad(n0, seg.ctrl, n1, wx, wy, 36);
      const segElev = roadGraph.getSegmentElevationAt
        ? roadGraph.getSegmentElevationAt(seg, res.t)
        : (seg.elevation || 0);
      if (Math.abs(segElev) >= 0.45) continue;
      if (res.dist < bestD) {
        bestD = res.dist;
        bestSeg = seg;
        bestRes = res;
      }
    }

    if (!bestSeg || !bestRes) {
      return makeFallbackGhost('Harus terhubung di tepi jalan');
    }

    const n0 = roadGraph.nodes.get(bestSeg.n0);
    const n1 = roadGraph.nodes.get(bestSeg.n1);
    if (!n0 || !n1) return makeFallbackGhost('Jalan tidak valid');

    // 2. High-precision local refinement along Bezier curve -> 100% smooth sub-centimeter gridless sliding!
    let tLo = Math.max(0.01, bestRes.t - 0.04);
    let tHi = Math.min(0.99, bestRes.t + 0.04);
    for (let iter = 0; iter < 14; iter++) {
      const m1 = tLo + (tHi - tLo) / 3;
      const m2 = tHi - (tHi - tLo) / 3;
      const p1 = quadPoint(n0, bestSeg.ctrl, n1, m1);
      const p2 = quadPoint(n0, bestSeg.ctrl, n1, m2);
      const d1 = (p1.x - wx) ** 2 + (p1.y - wy) ** 2;
      const d2 = (p2.x - wx) ** 2 + (p2.y - wy) ** 2;
      if (d1 < d2) tHi = m2;
      else tLo = m1;
    }
    let roadT = (tLo + tHi) * 0.5;
    let roadPt = quadPoint(n0, bestSeg.ctrl, n1, roadT);
    let tan = quadTangent(n0, bestSeg.ctrl, n1, roadT);

    // Side of the road (+1 or -1 relative to left-hand normal (-tan.y, tan.x))
    let baseN = { x: -tan.y, y: tan.x };
    const toPtrX = wx - roadPt.x;
    const toPtrY = wy - roadPt.y;
    const sideSign = toPtrX * baseN.x + toPtrY * baseN.y >= 0 ? 1 : -1;
    let outN = { x: baseN.x * sideSign, y: baseN.y * sideSign };

    const roadSpec = computeRoadGeometrySpec(bestSeg);
    const defaultSetback = 1.4;
    const perpDist = Math.abs(toPtrX * outN.x + toPtrY * outN.y);
    const rawSetback = clamp(perpDist - roadSpec.totalW * 0.5 - bSpec.depth * 0.5, 0.8, 16.0);
    // Gentle snap to clean 1.4m roadside frontage if cursor is near the road edge, else allow flexible setback!
    let setback = Math.abs(rawSetback - defaultSetback) < 3.4 ? defaultSetback : Number(rawSetback.toFixed(1));

    // Helper: project a world point onto this road segment with high precision
    const projectOntoRoad = (px, py) => {
      const r0 = closestPointOnQuad(n0, bestSeg.ctrl, n1, px, py, 36);
      let lo = Math.max(0.01, r0.t - 0.04);
      let hi = Math.min(0.99, r0.t + 0.04);
      for (let it = 0; it < 14; it++) {
        const a = lo + (hi - lo) / 3;
        const b = hi - (hi - lo) / 3;
        const pa = quadPoint(n0, bestSeg.ctrl, n1, a);
        const pb = quadPoint(n0, bestSeg.ctrl, n1, b);
        if ((pa.x - px) ** 2 + (pa.y - py) ** 2 < (pb.x - px) ** 2 + (pb.y - py) ** 2) hi = b;
        else lo = a;
      }
      const rt = (lo + hi) * 0.5;
      return { t: rt, pt: quadPoint(n0, bestSeg.ctrl, n1, rt) };
    };

    // 3. Smart Precision & Symmetry Guides (Row Spacing, Opposite Mirror, Cross-Block Alignment)
    const guides = [];
    let alignLabel = null;
    let snappedAlongRoad = false;
    let bestRowDelta = 5.6;
    let bestRowTarget = null;
    let bestMirrorDelta = 5.2;
    let bestMirrorTarget = null;
    let bestAxisDelta = 3.8;
    let bestAxisTarget = null;

    const curRight = { x: outN.y, y: -outN.x };
    for (const other of this.zones.values()) {
      if (other.id === ignoreZoneId || other.kind !== 'building' || !other.center) continue;
      const dRough = dist(roadPt.x, roadPt.y, other.center.x, other.center.y);
      if (dRough > 110) continue;

      if (other.roadSegId === bestSeg.id) {
        const oT = other.roadT != null ? other.roadT : projectOntoRoad(other.center.x, other.center.y).t;
        const oRoadPt = quadPoint(n0, bestSeg.ctrl, n1, oT);
        const oTan = quadTangent(n0, bestSeg.ctrl, n1, oT);
        const oBaseN = { x: -oTan.y, y: oTan.x };
        const oSide = (other.center.x - oRoadPt.x) * oBaseN.x + (other.center.y - oRoadPt.y) * oBaseN.y >= 0 ? 1 : -1;

        if (oSide === sideSign) {
          // A. Same-side neat residential row spacing (1.8m tidy gap between lots)
          const idealGap = (other.width || 20) * 0.5 + bSpec.width * 0.5 + 1.8;
          for (const dir of [-1, 1]) {
            const candX = oRoadPt.x + oTan.x * dir * idealGap;
            const candY = oRoadPt.y + oTan.y * dir * idealGap;
            const delta = dist(roadPt.x, roadPt.y, candX, candY);
            if (delta < bestRowDelta) {
              bestRowDelta = delta;
              bestRowTarget = { other, candX, candY, oSetback: other.setback ?? defaultSetback };
            }
          }
        } else {
          // B. Opposite-side exact mirror symmetry across the street
          const delta = dist(roadPt.x, roadPt.y, oRoadPt.x, oRoadPt.y);
          if (delta < bestMirrorDelta) {
            bestMirrorDelta = delta;
            bestMirrorTarget = { other, oT, oRoadPt, oSetback: other.setback ?? defaultSetback };
          }
        }
      } else if (dRough <= 95) {
        // C. Parallel-street cross-block alignment (lines up housing rows cleanly across parallel roads!)
        const oRightX = Math.cos(other.angle || 0);
        const oRightY = Math.sin(other.angle || 0);
        if (Math.abs(curRight.x * oRightX + curRight.y * oRightY) > 0.96) {
          const toOtherX = other.center.x - roadPt.x;
          const toOtherY = other.center.y - roadPt.y;
          const alongDelta = toOtherX * tan.x + toOtherY * tan.y;
          if (Math.abs(alongDelta) < bestAxisDelta) {
            bestAxisDelta = Math.abs(alongDelta);
            bestAxisTarget = {
              other,
              candX: roadPt.x + tan.x * alongDelta,
              candY: roadPt.y + tan.y * alongDelta,
            };
          }
        }
      }
    }

    if (bestRowTarget) {
      const proj = projectOntoRoad(bestRowTarget.candX, bestRowTarget.candY);
      roadT = proj.t;
      roadPt = proj.pt;
      if (Math.abs(rawSetback - bestRowTarget.oSetback) < 4.5) {
        setback = bestRowTarget.oSetback;
      }
      snappedAlongRoad = true;
      alignLabel = 'SEJAJAR RAPI ✓';
      guides.push({ kind: 'row', from: bestRowTarget.other.center, other: bestRowTarget.other });
    }

    if (bestMirrorTarget) {
      if (!snappedAlongRoad || dist(roadPt.x, roadPt.y, bestMirrorTarget.oRoadPt.x, bestMirrorTarget.oRoadPt.y) < 2.2) {
        roadT = bestMirrorTarget.oT;
        roadPt = bestMirrorTarget.oRoadPt;
        if (Math.abs(rawSetback - bestMirrorTarget.oSetback) < 4.5) {
          setback = bestMirrorTarget.oSetback;
        }
        snappedAlongRoad = true;
        alignLabel = guides.length > 0 ? 'SEJAJAR & SIMETRIS ✓' : 'SIMETRIS SEBERANG ✓';
        guides.push({ kind: 'mirror', from: bestMirrorTarget.other.center, roadPt });
      }
    }

    if (!snappedAlongRoad && bestAxisTarget) {
      const proj = projectOntoRoad(bestAxisTarget.candX, bestAxisTarget.candY);
      roadT = proj.t;
      roadPt = proj.pt;
      snappedAlongRoad = true;
      alignLabel = 'LURUS BLOK ✓';
      guides.push({ kind: 'axis', from: bestAxisTarget.other.center });
    }

    // Recompute exact tangent & outward normal at final refined/aligned roadT
    tan = quadTangent(n0, bestSeg.ctrl, n1, roadT);
    baseN = { x: -tan.y, y: tan.x };
    outN = { x: baseN.x * sideSign, y: baseN.y * sideSign };

    const frontDist = roadSpec.totalW * 0.5 + setback;
    const centerDist = frontDist + bSpec.depth * 0.5;
    const cx = roadPt.x + outN.x * centerDist;
    const cy = roadPt.y + outN.y * centerDist;

    // Attach final lot center to guide entries
    for (const g of guides) {
      g.to = { x: cx, y: cy };
    }

    const rightDir = { x: outN.y, y: -outN.x };
    const angle = Math.atan2(rightDir.y, rightDir.x);
    const poly = makeOrientedRectPolygon(cx, cy, bSpec.width, bSpec.depth, angle);
    const bounds = polygonBounds(poly);

    // Physical driveway bridging road asphalt edge to the front of the building lot (adapts to flexible setback!)
    const roadEdgePt = {
      x: roadPt.x + outN.x * Math.max(1.0, roadSpec.pavedW * 0.5 - 0.5),
      y: roadPt.y + outN.y * Math.max(1.0, roadSpec.pavedW * 0.5 - 0.5),
    };
    const lotFrontPt = {
      x: roadPt.x + outN.x * (frontDist + 0.8),
      y: roadPt.y + outN.y * (frontDist + 0.8),
    };
    const driveway = {
      roadEdgePt,
      lotFrontPt,
      width: bSpec.drivewayW,
      angle: Math.atan2(outN.y, outN.x),
    };

    const result = {
      ok: true,
      reason: null,
      spec: bSpec,
      type,
      levelKey: bSpec.levelKey,
      level: bSpec.level,
      center: { x: cx, y: cy },
      angle,
      width: bSpec.width,
      depth: bSpec.depth,
      polygon: poly,
      bounds,
      roadSegId: bestSeg.id,
      roadT,
      setback,
      driveway,
      guides,
      alignLabel,
    };

    // Sample center + 4 corners + 4 edge midpoints for boundary, water, and ground-road clearance
    const samples = [{ x: cx, y: cy }];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      samples.push(a);
      samples.push({ x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 });
    }

    for (const sp of samples) {
      if (terrain) {
        if (!isPointInBoundary(sp.x, sp.y, terrain)) {
          return { ...result, ok: false, reason: 'Keluar batas wilayah peta' };
        }
        if (isPointInWater(sp.x, sp.y, terrain)) {
          return { ...result, ok: false, reason: 'Tidak bisa di atas sungai / perairan' };
        }
      }
      if (!this.isPointClearOfRoadsAndWater(sp.x, sp.y, 0.25, roadGraph, null)) {
        return { ...result, ok: false, reason: 'Menabrak badan jalan lain' };
      }
    }

    // Prevent overlap with any existing building or park
    for (const other of this.zones.values()) {
      if (other.id === ignoreZoneId) continue;
      if (
        bounds.maxX < other.bounds.minX ||
        bounds.minX > other.bounds.maxX ||
        bounds.maxY < other.bounds.minY ||
        bounds.minY > other.bounds.maxY
      ) {
        continue;
      }
      for (const sp of samples) {
        if (pointInPolygon(sp.x, sp.y, other.polygon)) {
          return { ...result, ok: false, reason: 'Tumpang tindih dengan bangunan / taman lain' };
        }
      }
      for (const op of other.polygon) {
        if (pointInPolygon(op.x, op.y, poly)) {
          return { ...result, ok: false, reason: 'Tumpang tindih dengan bangunan / taman lain' };
        }
      }
      if (pointInPolygon(other.bounds.cx, other.bounds.cy, poly)) {
        return { ...result, ok: false, reason: 'Tumpang tindih dengan bangunan / taman lain' };
      }
    }

    // TheoTown / SimCity Environmental Advisory Check
    const env = this.evaluateEnvironmentAt(cx, cy, ignoreZoneId);
    let envWarning = null;
    if (type === 'residential' && env.pollution >= 18) {
      envWarning = `Polusi Industri ${Math.round(env.pollution)}% — jauhkan dari pabrik atau tambah Taman!`;
    } else if (type === 'industrial') {
      const myPol = POLLUTION_BY_LEVEL[bSpec.levelKey] || POLLUTION_BY_LEVEL.medium;
      let hitRes = 0;
      for (const other of this.zones.values()) {
        if (other.id === ignoreZoneId || other.type !== 'residential') continue;
        const ox = other.center ? other.center.x : other.bounds.cx;
        const oy = other.center ? other.center.y : other.bounds.cy;
        if (dist(cx, cy, ox, oy) < myPol.radius) hitRes++;
      }
      if (hitRes > 0) {
        envWarning = `Polusi akan mengenai ${hitRes} area Penduduk di sekitar!`;
      }
    }

    return { ...result, env, envWarning };
  }

  /**
   * Place a concrete 3-Level Road-Connected Building (Penduduk / Komersil / Industri / Layanan).
   */
  addBuilding(wx, wy, type, levelKey = 'medium', roadGraph, terrain) {
    const snap = this.computeRoadSnapPlacement(wx, wy, type, levelKey, roadGraph, terrain);
    if (!snap.ok) return { ok: false, reason: snap.reason };

    const seed = hash2D(snap.center.x, snap.center.y, this._nextId);
    const zone = {
      id: this._id('bldlot'),
      kind: 'building',
      type,
      shape: 'building',
      density: snap.levelKey,
      level: snap.level,
      buildingName: snap.spec.name,
      width: snap.width,
      depth: snap.depth,
      center: snap.center,
      angle: snap.angle,
      polygon: snap.polygon,
      bounds: snap.bounds,
      areaSqM: snap.width * snap.depth,
      roadSegId: snap.roadSegId,
      roadT: snap.roadT,
      setback: snap.setback ?? 1.4,
      hasRoadAccess: true,
      driveway: snap.driveway,
      parkBonus: 0,
      variant: Math.floor(seed * 4),
      buildings: [],
      props: [],
      seed,
    };

    this.zones.set(zone.id, zone);
    this.recentPops.push({
      x: snap.center.x,
      y: snap.center.y,
      color: ZONE_TYPES[type].stroke,
      age: 0,
      duration: 0.72,
    });
    this.syncWithRoads(roadGraph, terrain);
    this.version++;
    return { ok: true, zone, envWarning: snap.envWarning || null };
  }

  /**
   * Create a new Flexible Zone (Rectangle or Freeform Polygon — used for Custom Park Builder).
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
    if (!z || z.kind === 'building') return -1;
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
    if (!z || z.kind === 'building' || vertexIdx < 0 || vertexIdx >= z.polygon.length) return false;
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
   * Move an entire zone or road-snapped building by (dx, dy).
   */
  moveZone(zoneId, dx, dy, roadGraph, terrain) {
    const z = this.zones.get(zoneId);
    if (!z) return false;

    // Road-connected Building Lot: re-snap cleanly along the nearest road!
    if (z.kind === 'building') {
      const targetX = (z.center ? z.center.x : z.bounds.cx) + dx;
      const targetY = (z.center ? z.center.y : z.bounds.cy) + dy;
      const snap = this.computeRoadSnapPlacement(targetX, targetY, z.type, z.density, roadGraph, terrain, z.id);
      if (!snap.ok) return false;
      z.center = snap.center;
      z.angle = snap.angle;
      z.width = snap.width;
      z.depth = snap.depth;
      z.polygon = snap.polygon;
      z.bounds = snap.bounds;
      z.areaSqM = snap.width * snap.depth;
      z.roadSegId = snap.roadSegId;
      z.roadT = snap.roadT;
      z.hasRoadAccess = true;
      z.driveway = snap.driveway;
      this.syncWithRoads(roadGraph, terrain);
      this.version++;
      return true;
    }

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
   * Modify building category/size-level (Kecil/Sedang/Besar) or park properties live!
   */
  updateZoneProps(zoneId, patch, roadGraph, terrain) {
    const z = this.zones.get(zoneId);
    if (!z) return false;
    const prevType = z.type;
    const nextType = patch.type && ZONE_TYPES[patch.type] ? patch.type : z.type;
    const nextDensity = patch.density && DENSITY_LEVELS[patch.density] ? patch.density : z.density;

    // Road-connected 3-Level Building: resize footprint & redesign live on the same road!
    if (z.kind === 'building' && nextType !== 'park') {
      const anchorX = z.center ? z.center.x : z.bounds.cx;
      const anchorY = z.center ? z.center.y : z.bounds.cy;
      const snap = this.computeRoadSnapPlacement(anchorX, anchorY, nextType, nextDensity, roadGraph, terrain, z.id);
      if (!snap.ok) return false;
      z.type = nextType;
      z.density = snap.levelKey;
      z.level = snap.level;
      z.buildingName = snap.spec.name;
      z.center = snap.center;
      z.angle = snap.angle;
      z.width = snap.width;
      z.depth = snap.depth;
      z.polygon = snap.polygon;
      z.bounds = snap.bounds;
      z.areaSqM = snap.width * snap.depth;
      z.roadSegId = snap.roadSegId;
      z.roadT = snap.roadT;
      z.hasRoadAccess = true;
      z.driveway = snap.driveway;
      this.recentPops.push({
        x: snap.center.x,
        y: snap.center.y,
        color: ZONE_TYPES[nextType].stroke,
        age: 0,
        duration: 0.72,
      });
      this.syncWithRoads(roadGraph, terrain);
      this.version++;
      return true;
    }

    z.type = nextType;
    z.density = nextDensity;
    if (z.type === 'park') {
      z.kind = 'park';
      z.shape = 'polygon';
      z.driveway = null;
      z.buildings = [];
      if (prevType !== 'park' && z.props.length === 0) {
        this.autoPopulatePark(z.id, roadGraph, terrain);
      }
    } else {
      z.props = [];
      this._refreshZoneRoadAccess(z, roadGraph);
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
      if (zone.kind === 'building') {
        // Verify building's road connection (if road was deleted/moved, try re-snapping or mark disconnected)
        let stillValid = false;
        if (roadGraph && zone.roadSegId && roadGraph.segments.has(zone.roadSegId)) {
          const hit = roadGraph.findNearestSegment(zone.center.x, zone.center.y, zone.depth * 0.5 + 18, 0);
          if (hit && hit.seg.id === zone.roadSegId) {
            stillValid = true;
          }
        }
        if (!stillValid && roadGraph) {
          const reSnap = this.computeRoadSnapPlacement(
            zone.center.x,
            zone.center.y,
            zone.type,
            zone.density,
            roadGraph,
            terrain,
            zone.id
          );
          if (reSnap.ok && dist(reSnap.center.x, reSnap.center.y, zone.center.x, zone.center.y) < 18) {
            zone.roadSegId = reSnap.roadSegId;
            zone.roadT = reSnap.roadT;
            zone.driveway = reSnap.driveway;
            stillValid = true;
          } else {
            zone.roadSegId = null;
          }
        }
        zone.hasRoadAccess = stillValid;
        if (zone.hasRoadAccess && zone.roadSegId) {
          const bSpec = getBuildingSpec(zone.type, zone.density);
          let act = this.segActivity.get(zone.roadSegId);
          if (!act) {
            act = { R: 0, C: 0, I: 0, total: 0 };
            this.segActivity.set(zone.roadSegId, act);
          }
          const weight = bSpec ? bSpec.trafficWeight : 3;
          if (zone.type === 'residential') act.R += weight;
          else if (zone.type === 'commercial') act.C += weight;
          else if (zone.type === 'industrial') act.I += weight;
          act.total += weight;
        }
        continue;
      }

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
    // Re-anchor roadside Bus Stops if their road segment was split by a new intersection or upgraded;
    // only delete a Bus Stop if its road was actually removed!
    if (roadGraph) {
      for (const [bsId, bs] of this.busStops.entries()) {
        if (!this._reanchorBusStop(bs, roadGraph)) {
          this.busStops.delete(bsId);
        }
      }
      for (const [spId, sp] of this.streetProps.entries()) {
        if (!this._reanchorStreetProp(sp, roadGraph)) {
          this.streetProps.delete(spId);
        }
      }
    }
    this._syncCitizens(roadGraph);
    this._recomputeParkBonuses();
    this._recomputeStats();
  }

  _reanchorStreetProp(prop, roadGraph) {
    if (!roadGraph) return false;
    if (prop.type === 'pakogah') {
      const node = roadGraph.nodes.get(prop.nodeId);
      if (!node) return false;
      const segs = roadGraph.getNodeSegments ? roadGraph.getNodeSegments(node.id) : [];
      const isUnsig =
        node.signalMode === 'priority' ||
        (roadGraph.isResidentialUnsignalizedNode && roadGraph.isResidentialUnsignalizedNode(node));
      if (segs.length < 3 || !isUnsig) return false;
      prop.nodeX = node.x;
      prop.nodeY = node.y;
      return true;
    }
    // Segment-hosted props (ojol, polantas, tollgate)
    let seg = roadGraph.segments.get(prop.segId);
    let chosenT = prop.t || 0.5;
    if (!seg) {
      const refX = prop.roadPt ? prop.roadPt.x : prop.x;
      const refY = prop.roadPt ? prop.roadPt.y : prop.y;
      const hit = roadGraph.findNearestSegment(refX, refY, 16, 0);
      if (!hit || hit.seg.isSlipRoad || hit.seg.isRoundabout) return false;
      if (prop.type === 'tollgate' && hit.seg.type !== 'toll' && hit.seg.type !== 'highway') return false;
      seg = hit.seg;
      chosenT = clamp(hit.t, 0.14, 0.86);
    }
    const n0 = roadGraph.nodes.get(seg.n0);
    const n1 = roadGraph.nodes.get(seg.n1);
    if (!n0 || !n1) return false;
    const roadPt = quadPoint(n0, seg.ctrl, n1, chosenT);
    const tan = quadTangent(n0, seg.ctrl, n1, chosenT);
    const norm = quadNormal(n0, seg.ctrl, n1, chosenT);
    const spec = computeRoadGeometrySpec(seg);
    prop.segId = seg.id;
    prop.t = chosenT;

    if (prop.type === 'tollgate') {
      prop.x = roadPt.x;
      prop.y = roadPt.y;
      prop.angle = Math.atan2(tan.y, tan.x);
      prop.roadHalfC = spec.carriagewayW * 0.5;
      prop.roadHalfP = spec.pavedW * 0.5;
      prop.lanes = spec.lanes;
      prop.laneOffsets = spec.laneOffsets.map((l) => ({ index: l.index, dir: l.dir, offset: l.offset }));
      return true;
    }

    const sideDot = (prop.x - roadPt.x) * norm.x + (prop.y - roadPt.y) * norm.y;
    const sideSign = sideDot >= 0 ? 1 : -1;
    const kerbLane = sideSign < 0 ? spec.laneOffsets[0] : spec.laneOffsets[spec.laneOffsets.length - 1];
    prop.dir = kerbLane.dir;
    prop.sideSign = sideSign;
    prop.laneIndex = kerbLane.index;
    prop.laneOffset = kerbLane.offset;
    prop.roadPt = roadPt;
    prop.bayCenter = { x: roadPt.x + norm.x * kerbLane.offset, y: roadPt.y + norm.y * kerbLane.offset };
    const shelterDist = spec.pavedW * 0.5 + (prop.type === 'polantas' ? 4.2 : 2.9);
    prop.shelterPos = { x: roadPt.x + norm.x * (sideSign * shelterDist), y: roadPt.y + norm.y * (sideSign * shelterDist) };
    prop.x = prop.shelterPos.x;
    prop.y = prop.shelterPos.y;
    prop.bayAngle = Math.atan2(tan.y * kerbLane.dir, tan.x * kerbLane.dir);
    prop.angle = prop.bayAngle;
    return true;
  }

  /**
   * Keep a Bus Stop anchored cleanly when its host road is split by a new intersection or upgraded.
   * Prefers segments aligned with the Bus Stop's original heading so it never jumps onto a crossing arm.
   * Returns false only if no ground road remains near the Bus Stop (road deleted).
   */
  _reanchorBusStop(bs, roadGraph) {
    if (!roadGraph || roadGraph.segments.size === 0) return false;

    const existingSeg = roadGraph.segments.get(bs.segId);
    const refX = bs.roadPt ? bs.roadPt.x : bs.bayCenter.x;
    const refY = bs.roadPt ? bs.roadPt.y : bs.bayCenter.y;
    const origDirX = Math.cos(bs.bayAngle || 0);
    const origDirY = Math.sin(bs.bayAngle || 0);

    let chosenSeg = null;
    let chosenT = bs.t || 0.5;

    if (existingSeg && !existingSeg.isSlipRoad && !existingSeg.isRoundabout) {
      const elev = roadGraph.getSegmentElevationAt
        ? roadGraph.getSegmentElevationAt(existingSeg, chosenT)
        : (existingSeg.elevation || 0);
      if (Math.abs(elev) < 0.45) {
        chosenSeg = existingSeg;
      }
    }

    if (!chosenSeg) {
      // Search all ground segments near the bus stop's road point; prefer same-axis split segments!
      let bestScore = Infinity;
      const samples = 18;
      for (const seg of roadGraph.segments.values()) {
        if (seg.isSlipRoad || seg.isRoundabout) continue;
        const n0 = roadGraph.nodes.get(seg.n0);
        const n1 = roadGraph.nodes.get(seg.n1);
        if (!n0 || !n1) continue;
        // Quick bounding reject
        const minX = Math.min(n0.x, n1.x, seg.ctrl.x) - 22;
        const maxX = Math.max(n0.x, n1.x, seg.ctrl.x) + 22;
        const minY = Math.min(n0.y, n1.y, seg.ctrl.y) - 22;
        const maxY = Math.max(n0.y, n1.y, seg.ctrl.y) + 22;
        if (refX < minX || refX > maxX || refY < minY || refY > maxY) continue;

        let localBestD = Infinity;
        let localBestT = 0.5;
        for (let i = 0; i <= samples; i++) {
          const t = i / samples;
          const pt = quadPoint(n0, seg.ctrl, n1, t);
          const d = dist(refX, refY, pt.x, pt.y);
          if (d < localBestD) {
            localBestD = d;
            localBestT = t;
          }
        }
        if (localBestD > 18) continue;

        const elev = roadGraph.getSegmentElevationAt
          ? roadGraph.getSegmentElevationAt(seg, localBestT)
          : (seg.elevation || 0);
        if (Math.abs(elev) >= 0.45) continue;

        const tan = quadTangent(n0, seg.ctrl, n1, localBestT);
        const align = Math.abs(tan.x * origDirX + tan.y * origDirY);
        // Strongly prefer the split continuation of the same road over a perpendicular crossing arm
        if (align < 0.55 && localBestD > 6) continue;
        const score = localBestD + (1 - align) * 14;
        if (score < bestScore) {
          bestScore = score;
          chosenSeg = seg;
          chosenT = localBestT;
        }
      }
    }

    if (!chosenSeg) return false;

    const n0 = roadGraph.nodes.get(chosenSeg.n0);
    const n1 = roadGraph.nodes.get(chosenSeg.n1);
    if (!n0 || !n1) return false;

    const segLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
    const deg0 = roadGraph.getNodeSegments ? roadGraph.getNodeSegments(n0.id).length : 1;
    const deg1 = roadGraph.getNodeSegments ? roadGraph.getNodeSegments(n1.id).length : 1;
    // Keep the bus stop comfortably outside any newly formed intersection box
    const minT = deg0 >= 3 ? Math.min(0.45, 11.5 / segLen) : 0.08;
    const maxT = deg1 >= 3 ? Math.max(0.55, 1 - 11.5 / segLen) : 0.92;
    const t = clamp(chosenT, Math.min(minT, 0.48), Math.max(maxT, 0.52));

    const roadPt = quadPoint(n0, chosenSeg.ctrl, n1, t);
    const tan = quadTangent(n0, chosenSeg.ctrl, n1, t);
    const norm = quadNormal(n0, chosenSeg.ctrl, n1, t);
    const spec = computeRoadGeometrySpec(chosenSeg);

    // Preserve the side of the road where the shelter was originally placed
    const sideDot = (bs.shelterPos.x - roadPt.x) * norm.x + (bs.shelterPos.y - roadPt.y) * norm.y;
    const sideSign = sideDot >= 0 ? 1 : -1;
    const kerbLane = sideSign < 0 ? spec.laneOffsets[0] : spec.laneOffsets[spec.laneOffsets.length - 1];
    const dir = kerbLane.dir;
    const laneOffset = kerbLane.offset;

    bs.segId = chosenSeg.id;
    bs.t = t;
    bs.dir = dir;
    bs.sideSign = sideSign;
    bs.laneIndex = kerbLane.index;
    bs.laneOffset = laneOffset;
    bs.roadPt = roadPt;
    bs.bayCenter = {
      x: roadPt.x + norm.x * laneOffset,
      y: roadPt.y + norm.y * laneOffset,
    };
    const shelterDist = spec.pavedW * 0.5 + 3.0;
    bs.shelterPos = {
      x: roadPt.x + norm.x * (sideSign * shelterDist),
      y: roadPt.y + norm.y * (sideSign * shelterDist),
    };
    bs.bayAngle = Math.atan2(tan.y * dir, tan.x * dir);
    bs.roadHalfP = spec.pavedW * 0.5;
    bs.roadHalfT = spec.totalW * 0.5;
    return true;
  }

  /**
   * Evaluate TheoTown / SimCity-style environmental factors at world point (wx, wy):
   * - Industrial pollution (scales with Lv 1/2/3 radius & intensity)
   * - Park greenbelt cleansing (reduces pollution & boosts land value / happiness)
   * - Nearby Residential & Commercial synergy
   */
  evaluateEnvironmentAt(wx, wy, ignoreZoneId = null) {
    let rawPollution = 0;
    let parkCleansing = 0;
    let parkAppeal = 0;
    let nearbyRes = 0;
    let nearbyComm = 0;

    for (const z of this.zones.values()) {
      if (z.id === ignoreZoneId) continue;
      const zx = z.center ? z.center.x : z.bounds.cx;
      const zy = z.center ? z.center.y : z.bounds.cy;
      const d = dist(wx, wy, zx, zy);

      if (z.type === 'industrial' && z.hasRoadAccess !== false) {
        const aura = getZoneAuraSpec(z);
        if (aura && d < aura.radius) {
          const falloff = 1 - d / aura.radius;
          rawPollution += aura.intensity * falloff * (0.45 + 0.55 * falloff);
        }
      } else if (z.type === 'park') {
        const aura = getZoneAuraSpec(z);
        if (aura && d < aura.radius) {
          const falloff = 1 - d / aura.radius;
          parkCleansing += aura.cleansing * falloff;
          parkAppeal += aura.appeal * falloff;
        }
      } else if (z.type === 'residential' && d < 120) {
        nearbyRes += (1 - d / 120) * (z.level || 1);
      } else if (z.type === 'commercial' && d < 120) {
        nearbyComm += (1 - d / 120) * (z.level || 1);
      }
    }

    const pollution = clamp(rawPollution - parkCleansing * 0.85, 0, 100);
    return {
      rawPollution: Math.min(100, rawPollution),
      parkCleansing: Math.min(85, parkCleansing),
      pollution,
      parkAppeal: Math.min(45, parkAppeal),
      nearbyRes,
      nearbyComm,
    };
  }

  _recomputeParkBonuses(congMap = null) {
    // 1. Collect all road-connected City Service buildings for O(S) coverage checks
    const services = [];
    for (const z of this.zones.values()) {
      if (isServiceType(z.type)) {
        const srv = SERVICE_TYPES[z.type];
        const sx = z.center ? z.center.x : z.bounds.cx;
        const sy = z.center ? z.center.y : z.bounds.cy;
        services.push({
          zone: z,
          type: z.type,
          x: sx,
          y: sy,
          radius: srv.radius,
          mapWide: Boolean(srv.mapWide),
          active: z.hasRoadAccess !== false,
        });
        z.servedCount = 0;
      }
    }

    let protestingCount = 0;

    for (const z of this.zones.values()) {
      if (z.type === 'park') {
        z.parkBonus = 0;
        z.pollution = 0;
        z.trafficNoise = 0;
        z.happiness = 100;
        z.protesting = false;
        z.missingServices = [];
        z.statusIssues = ['Menyerap Polusi & +Nilai Lahan'];
        continue;
      }
      if (isServiceType(z.type)) {
        const srv = SERVICE_TYPES[z.type];
        z.parkBonus = 0;
        z.pollution = 0;
        z.trafficNoise = 0;
        z.protesting = false;
        z.missingServices = [];
        if (!z.hasRoadAccess) {
          z.happiness = 20;
          z.statusIssues = ['Putus dari Jalan — Tidak Beroperasi!'];
        } else {
          z.happiness = 100;
          z.statusIssues = [srv.mapWide ? 'Jangkauan Seluruh Peta' : `Jangkauan ${srv.radius}m`];
        }
        continue;
      }

      const zx = z.center ? z.center.x : z.bounds.cx;
      const zy = z.center ? z.center.y : z.bounds.cy;
      const env = this.evaluateEnvironmentAt(zx, zy, z.id);
      const cong = congMap && z.roadSegId ? congMap.get(z.roadSegId) || 0 : 0;
      const trafficNoise = cong > 0.62 ? Math.round((cong - 0.62) * 75) : 0;

      z.pollution = Math.round(env.pollution);
      z.parkBonus = Number(clamp(env.parkAppeal / 25, 0, 1.8).toFixed(2));
      z.trafficNoise = trafficNoise;
      z.protesting = false;
      z.missingServices = [];

      let happy = 80;
      const issues = [];

      if (!z.hasRoadAccess) {
        happy = 18;
        issues.push('Putus dari Jalan');
      } else if (z.type === 'residential') {
        // TheoTown City Service Coverage Check (RS, Polisi, Damkar, Sekolah, PLN, PDAM = wajib; Masjid = bonus!)
        const cov = { hospital: false, police: false, fire: false, school: false, worship: false, sports_small: false, sports_large: false, pln: false, pdam: false };
        for (let si = 0; si < services.length; si++) {
          const s = services[si];
          if (!s.active) continue;
          if (s.mapWide || dist(zx, zy, s.x, s.y) <= s.radius) {
            cov[s.type] = true;
            s.zone.servedCount = (s.zone.servedCount || 0) + 1;
          }
        }
        z.serviceCoverage = cov;
        const missing = REQUIRED_SERVICE_KEYS.filter((k) => !cov[k]);
        z.missingServices = missing;
        if (missing.length > 0) {
          z.protesting = true;
          protestingCount++;
          happy -= missing.length * 11;
          const missNames = missing.map((k) => SERVICE_TYPES[k].shortName).join(', ');
          issues.push(`Protes Warga! Butuh: ${missNames}`);
        } else {
          happy += 12;
          issues.push('Layanan Lengkap ✓');
        }
        if (cov.worship) {
          happy += 8;
          issues.push('Masjid ✓');
        }
        if (cov.sports_small) {
          happy += 14;
          issues.push('Lap. Olahraga ✓');
        }
        if (cov.sports_large) {
          happy += 24;
          issues.push('Stadion Mini ✓');
        }

        // Residential HATES Industrial pollution & heavy traffic noise, LOVES Parks & nearby Commercial!
        if (env.pollution >= 12) {
          const pen = Math.min(62, env.pollution * 0.78);
          happy -= pen;
          issues.push(`Polusi Industri (${Math.round(env.pollution)}%)`);
        }
        if (trafficNoise >= 10) {
          happy -= Math.min(18, trafficNoise * 0.55);
          issues.push('Bising / Macet');
        }
        if (env.parkAppeal >= 6) {
          happy += Math.min(20, env.parkAppeal * 0.6);
          issues.push('Bonus Taman ✓');
        }
        if (env.nearbyComm >= 0.4) {
          happy += Math.min(10, env.nearbyComm * 5);
          issues.push('Dekat Komersil ✓');
        }
      } else if (z.type === 'commercial') {
        // Commercial LOVES nearby Residential customers & Parks, only mildly bothered by severe pollution
        if (env.nearbyRes >= 0.35) {
          happy += Math.min(18, env.nearbyRes * 7);
          issues.push('Ramai Pembeli ✓');
        } else {
          happy -= 10;
          issues.push('Butuh Penduduk di sekitar');
        }
        if (env.parkAppeal >= 6) {
          happy += Math.min(14, env.parkAppeal * 0.45);
          issues.push('Bonus Taman ✓');
        }
        if (env.pollution >= 45) {
          happy -= Math.min(22, (env.pollution - 40) * 0.45);
          issues.push(`Polusi Tinggi (${Math.round(env.pollution)}%)`);
        }
      } else if (z.type === 'industrial') {
        // Industrial thrives with clear roads & nearby commercial logistics; immune to pollution
        happy = 84;
        if (trafficNoise >= 18) {
          happy -= 14;
          issues.push('Akses Logistik Macet');
        }
        const aura = getZoneAuraSpec(z);
        if (aura) issues.push(`Radius Polusi ${aura.radius}m`);
      }

      z.happiness = Math.round(clamp(happy, 15, 100));
      z.statusIssues = issues;
    }

    // Update served residential count label on every active service building
    for (let si = 0; si < services.length; si++) {
      const s = services[si];
      if (s.active) {
        s.zone.statusIssues = [`Jangkauan ${s.radius}m`, `Melayani ${s.zone.servedCount || 0} Pemukiman ✓`];
      }
    }
    this.stats.protestingCount = protestingCount;
  }

  /**
   * Step pop-ring animations, real-time traffic noise/pollution environment, & legacy zone evolution.
   */
  update(dt, roadGraph, sim) {
    for (let i = this.recentPops.length - 1; i >= 0; i--) {
      this.recentPops[i].age += dt;
      if (this.recentPops[i].age >= this.recentPops[i].duration) {
        this.recentPops.splice(i, 1);
      }
    }
    this._updateCitizens(dt, roadGraph);
    if (this.zones.size === 0) return;

    this._growthTimer += dt;
    if (this._growthTimer < 1.1) return;
    const stepDt = this._growthTimer;
    this._growthTimer = 0;

    const demand = this.stats.demand;
    const congMap = sim && sim.congestionBySeg ? sim.congestionBySeg : null;
    this._recomputeParkBonuses(congMap);
    let grewAny = false;

    for (const z of this.zones.values()) {
      if (z.type === 'park' || z.kind === 'building' || !z.hasRoadAccess) continue;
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

    this._recomputeStats();
    if (grewAny) this.version++;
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
    let happySum = 0;
    let happyCount = 0;
    let polSum = 0;
    let polCount = 0;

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

      const h = z.happiness ?? 80;
      happySum += h;
      happyCount++;
      if (z.type === 'residential') {
        polSum += z.pollution || 0;
        polCount++;
      }

      if (z.kind === 'building') {
        if (!z.hasRoadAccess) continue;
        const bSpec = getBuildingSpec(z.type, z.density);
        if (bSpec) {
          // Happiness & environment directly affect effective Population & Commercial output (TheoTown/SimCity rule!)
          const effFactor = z.type === 'industrial' ? 1.0 : 0.38 + 0.72 * (h / 100);
          const effPop = Math.round(bSpec.pop * effFactor);
          const effJobs = Math.round(bSpec.jobs * effFactor);
          pop += effPop;
          jobs += effJobs;
          if (z.type === 'commercial') cJobs += effJobs;
          else if (z.type === 'industrial') {
            iJobs += effJobs;
            iBuildingCount += bSpec.level;
          }
        }
        continue;
      }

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
    this.stats.happiness = happyCount > 0 ? Math.round(happySum / happyCount) : 100;
    this.stats.avgPollution = polCount > 0 ? Math.round(polSum / polCount) : 0;
    this.stats.busStops = this.busStops.size;
    this.stats.streetProps = this.streetProps.size;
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
      busStops: Array.from(this.busStops.values()).map((bs) => ({ ...bs })),
      streetProps: Array.from(this.streetProps.values()).map((sp) => ({ ...sp, gateTimers: undefined })),
      freeProps: Array.isArray(this.freeProps) ? this.freeProps.map((fp) => ({ ...fp })) : [],
      landmarks: Array.isArray(this.landmarks) ? this.landmarks.map((lm) => ({ ...lm })) : [],
      roadDecors: Array.isArray(this.roadDecors) ? this.roadDecors.map((rd) => ({ ...rd })) : [],
      terrainPatches: Array.isArray(this.terrainPatches) ? this.terrainPatches.map((tp) => ({ ...tp })) : [],
      zones: Array.from(this.zones.values()).map((z) => ({
        id: z.id,
        kind: z.kind || (z.type === 'park' ? 'park' : 'zone'),
        type: z.type,
        shape: z.shape,
        density: z.density,
        level: z.level || 1,
        buildingName: z.buildingName || null,
        width: z.width || 0,
        depth: z.depth || 0,
        center: z.center ? { x: Number(z.center.x.toFixed(2)), y: Number(z.center.y.toFixed(2)) } : null,
        angle: Number((z.angle || 0).toFixed(3)),
        roadSegId: z.roadSegId || null,
        roadT: Number((z.roadT || 0.5).toFixed(4)),
        driveway: z.driveway || null,
        variant: z.variant || 0,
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
    this.busStops.clear();
    this.streetProps.clear();
    this.freeProps = [];
    this.landmarks = [];
    this.roadDecors = [];
    this.terrainPatches = [];
    this.terrainPaintVersion++;
    this.citizens = [];
    this.recentPops = [];
    if (!data) {
      this._recomputeStats();
      return;
    }

    // Modern poly_zones_v2 format (supports road-connected buildings, custom parks, busStops, streetProps, freeProps, landmarks, roadDecors, terrainPatches, and legacy zones)
    if (data.format === 'poly_zones_v2' && Array.isArray(data.zones)) {
      this._nextId = Math.max(this._nextId, data.nextId || 1);
      if (Array.isArray(data.freeProps)) {
        this.freeProps = data.freeProps.filter((fp) => fp && fp.kind && typeof fp.x === 'number').map((fp) => ({ ...fp }));
      }
      if (Array.isArray(data.landmarks)) {
        this.landmarks = data.landmarks.filter((lm) => lm && lm.kind && typeof lm.x === 'number').map((lm) => ({ ...lm }));
      }
      if (Array.isArray(data.roadDecors)) {
        this.roadDecors = data.roadDecors.filter((rd) => rd && rd.kind && typeof rd.x === 'number').map((rd) => ({ ...rd }));
      }
      if (Array.isArray(data.terrainPatches)) {
        this.terrainPatches = data.terrainPatches.filter((tp) => tp && tp.kind && typeof tp.x === 'number').map((tp) => ({ ...tp }));
        this.terrainPaintVersion++;
      }
      if (Array.isArray(data.busStops)) {
        for (const bs of data.busStops) {
          if (bs && bs.id && bs.segId && bs.shelterPos && bs.bayCenter) {
            this.busStops.set(bs.id, { ...bs });
          }
        }
      }
      if (Array.isArray(data.streetProps)) {
        for (const sp of data.streetProps) {
          if (sp && sp.id && sp.type) {
            this.streetProps.set(sp.id, { ...sp, gateTimers: sp.type === 'tollgate' ? {} : undefined });
          }
        }
      }
      for (const item of data.zones) {
        if (!item || !ZONE_TYPES[item.type] || !Array.isArray(item.polygon) || item.polygon.length < 3) continue;
        const poly = item.polygon.map((p) => ({ x: p.x, y: p.y }));
        const bounds = polygonBounds(poly);
        const isBuilding = item.kind === 'building';
        const bSpec = isBuilding ? getBuildingSpec(item.type, item.density) : null;
        this.zones.set(item.id, {
          id: item.id,
          kind: isBuilding ? 'building' : item.type === 'park' ? 'park' : 'zone',
          type: item.type,
          shape: isBuilding ? 'building' : item.shape === 'polygon' ? 'polygon' : 'rect',
          density: DENSITY_LEVELS[item.density] ? item.density : 'medium',
          level: item.level || (bSpec ? bSpec.level : 1),
          buildingName: item.buildingName || (bSpec ? bSpec.name : null),
          width: item.width || (bSpec ? bSpec.width : 0),
          depth: item.depth || (bSpec ? bSpec.depth : 0),
          center: item.center ? { x: item.center.x, y: item.center.y } : { x: bounds.cx, y: bounds.cy },
          angle: item.angle || 0,
          polygon: poly,
          bounds,
          areaSqM: polygonArea(poly),
          roadSegId: item.roadSegId || null,
          roadT: item.roadT || 0.5,
          hasRoadAccess: item.type === 'park' || Boolean(item.roadSegId),
          driveway: item.driveway || null,
          parkBonus: 0,
          variant: item.variant || 0,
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

  /**
   * Check whether a world point (with optional clearance pad) overlaps any existing building/zone or landmark/monument.
   * Returns { kind: 'landmark'|'zone', name, cx, cy, radius, polygon, width, depth, angle } or null.
   */
  findObstacleAtPoint(wx, wy, pad = 1.2) {
    // 1. Check Indonesian Landmarks / Monuments
    if (Array.isArray(this.landmarks)) {
      for (let i = 0; i < this.landmarks.length; i++) {
        const lm = this.landmarks[i];
        const r = (lm.radius || 8) + pad;
        const dx = wx - lm.x;
        const dy = wy - lm.y;
        if (dx * dx + dy * dy <= r * r) {
          const spec = LANDMARK_TYPES[lm.kind];
          return {
            kind: 'landmark',
            name: spec ? spec.name : 'Monumen',
            cx: lm.x,
            cy: lm.y,
            radius: lm.radius || 8,
            polygon: null,
            landmark: lm,
          };
        }
      }
    }

    // 2. Check existing Buildings / Services / Parks / Zones
    for (const z of this.zones.values()) {
      if (!z) continue;
      if (z.polygon && z.polygon.length >= 3 && pointInPolygon(wx, wy, z.polygon)) {
        const srv = SERVICE_TYPES[z.type];
        const zt = ZONE_TYPES[z.type];
        return {
          kind: 'zone',
          name: z.buildingName || (srv ? srv.name : zt ? zt.name : 'Bangunan'),
          cx: z.center ? z.center.x : z.bounds ? z.bounds.cx : wx,
          cy: z.center ? z.center.y : z.bounds ? z.bounds.cy : wy,
          width: z.width || 16,
          depth: z.depth || 16,
          angle: z.angle || 0,
          polygon: z.polygon,
          zone: z,
        };
      }
      if (z.width && z.depth && z.center) {
        const dx = wx - z.center.x;
        const dy = wy - z.center.y;
        const hw = z.width * 0.5 + pad;
        const hd = z.depth * 0.5 + pad;
        if (dx * dx + dy * dy > (hw + hd) * (hw + hd)) continue;
        const cos = Math.cos(-(z.angle || 0));
        const sin = Math.sin(-(z.angle || 0));
        const lx = dx * cos - dy * sin;
        const ly = dx * sin + dy * cos;
        if (Math.abs(lx) <= hw && Math.abs(ly) <= hd) {
          const srv = SERVICE_TYPES[z.type];
          const zt = ZONE_TYPES[z.type];
          return {
            kind: 'zone',
            name: z.buildingName || (srv ? srv.name : zt ? zt.name : 'Bangunan'),
            cx: z.center.x,
            cy: z.center.y,
            width: z.width,
            depth: z.depth,
            angle: z.angle || 0,
            polygon: z.polygon || null,
            zone: z,
          };
        }
      }
    }
    return null;
  }

  /**
   * Check whether a quadratic road curve (p0 -> ctrl -> p1) with road halfWidth overlaps any existing building or monument.
   */
  findObstacleOnRoad(p0, ctrl, p1, halfWidth = 3.5) {
    if (!p0 || !p1) return null;
    const c = ctrl || { x: (p0.x + p1.x) * 0.5, y: (p0.y + p1.y) * 0.5 };
    const approxLen = Math.hypot(c.x - p0.x, c.y - p0.y) + Math.hypot(p1.x - c.x, p1.y - c.y);
    const steps = Math.max(8, Math.ceil(approxLen / 3.5));
    // Slight inset (0.45 * halfWidth) so valid roadside buildings right next to an existing road never false-positive,
    // while any road cutting across a building or monument is strictly blocked!
    const checkPad = Math.max(1.0, halfWidth * 0.45);
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      const mt = 1 - t;
      const x = mt * mt * p0.x + 2 * mt * t * c.x + t * t * p1.x;
      const y = mt * mt * p0.y + 2 * mt * t * c.y + t * t * p1.y;
      const hit = this.findObstacleAtPoint(x, y, checkPad);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Gridless & Asymmetric Road Bypass Recommendation:
   * When a planned road (p0 -> ctrl -> p1) hits an existing building or monument, compute a smooth
   * asymmetric curved detour (quadratic Bezier control point) that follows the building's true contour!
   */
  computeRoadBypassSuggestion(p0, ctrl, p1, halfWidth = 3.5, terrain = null) {
    const obstacle = this.findObstacleOnRoad(p0, ctrl, p1, halfWidth);
    if (!obstacle) return { blocked: false, obstacle: null, hasBypass: false, bypassCtrl: null };

    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const chord = Math.hypot(dx, dy);
    if (chord < 10) return { blocked: true, obstacle, hasBypass: false, bypassCtrl: null };

    const tx = dx / chord;
    const ty = dy / chord;
    const nx = -ty;
    const ny = tx;
    const midX = (p0.x + p1.x) * 0.5;
    const midY = (p0.y + p1.y) * 0.5;

    // Project obstacle's true asymmetric footprint (all polygon corners or monument radius) onto road normal
    let maxPos = 0;
    let maxNeg = 0;
    let avgAlong = 0.5;
    if (obstacle.polygon && obstacle.polygon.length >= 3) {
      let sumAlong = 0;
      for (let i = 0; i < obstacle.polygon.length; i++) {
        const pt = obstacle.polygon[i];
        const rx = pt.x - p0.x;
        const ry = pt.y - p0.y;
        const perp = rx * nx + ry * ny;
        const along = (rx * tx + ry * ty) / chord;
        sumAlong += along;
        if (perp > maxPos) maxPos = perp;
        if (perp < maxNeg) maxNeg = perp;
      }
      avgAlong = clamp(sumAlong / obstacle.polygon.length, 0.22, 0.78);
    } else {
      const rx = obstacle.cx - p0.x;
      const ry = obstacle.cy - p0.y;
      const cPerp = rx * nx + ry * ny;
      const rad = obstacle.radius || Math.hypot(obstacle.width || 16, obstacle.depth || 16) * 0.5;
      maxPos = Math.max(0, cPerp + rad);
      maxNeg = Math.min(0, cPerp - rad);
      avgAlong = clamp((rx * tx + ry * ty) / chord, 0.22, 0.78);
    }

    // Prefer the side requiring the smaller asymmetric deflection around the building's real shape
    const padClear = Math.max(3.2, halfWidth * 0.9 + 2.4);
    const sides = Math.abs(maxPos) <= Math.abs(maxNeg)
      ? [{ side: 1, baseExt: maxPos }, { side: -1, baseExt: Math.abs(maxNeg) }]
      : [{ side: -1, baseExt: Math.abs(maxNeg) }, { side: 1, baseExt: maxPos }];

    for (const extra of [0, 5.5, 12.0, 20.0]) {
      for (const sObj of sides) {
        const apexPerp = (sObj.baseExt + padClear + extra) * sObj.side;
        // Place apex asymmetrically aligned with the building's position along p0 -> p1!
        const apexX = p0.x + tx * (chord * avgAlong) + nx * apexPerp;
        const apexY = p0.y + ty * (chord * avgAlong) + ny * apexPerp;
        // Solve quadratic Bezier control point so curve at t=0.5 passes through (apexX, apexY)
        const candCtrl = {
          x: 2 * apexX - midX,
          y: 2 * apexY - midY,
        };
        if (terrain && !isCurveInBoundary(p0, candCtrl, p1, terrain, 14)) continue;
        if (!this.findObstacleOnRoad(p0, candCtrl, p1, halfWidth)) {
          return {
            blocked: true,
            obstacle,
            hasBypass: true,
            bypassCtrl: candCtrl,
            apexPt: { x: apexX, y: apexY },
            side: sObj.side,
          };
        }
      }
    }

    return { blocked: true, obstacle, hasBypass: false, bypassCtrl: null };
  }

  /**
   * Check whether a circular footprint (e.g., Roundabout) overlaps any existing building or monument.
   */
  findObstacleInCircle(cx, cy, radius) {
    if (Array.isArray(this.landmarks)) {
      for (let i = 0; i < this.landmarks.length; i++) {
        const lm = this.landmarks[i];
        const d = Math.hypot(cx - lm.x, cy - lm.y);
        if (d < radius + (lm.radius || 8) - 1) {
          const spec = LANDMARK_TYPES[lm.kind];
          return { kind: 'landmark', name: spec ? spec.name : 'Monumen' };
        }
      }
    }
    for (const z of this.zones.values()) {
      if (!z || !z.center) continue;
      const zRad = z.width && z.depth ? Math.hypot(z.width, z.depth) * 0.42 : 10;
      if (Math.hypot(cx - z.center.x, cy - z.center.y) < radius + zRad) {
        const srv = SERVICE_TYPES[z.type];
        const zt = ZONE_TYPES[z.type];
        return { kind: 'zone', name: z.buildingName || (srv ? srv.name : zt ? zt.name : 'Bangunan') };
      }
    }
    return null;
  }
}
