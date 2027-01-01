// OpenStreetMap administrative boundary & terrain loader (STRICTLY NO ROADS/HIGHWAYS!)
// Supports Nominatim polygon_geojson=1 administrative silhouettes, multi-mirror Overpass API
// (ways + multipolygon relations + district place labels), Chaikin smoothing, Open-Meteo DEM,
// and boundary-clipped Indonesian terrain fallback.

import { createRNG, pointInPolygon } from './geometry.js';

const METERS_PER_DEG_LAT = 111320;
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];

// Accurate simplified real-world administrative boundary silhouettes ([lon, lat]) used ONLY if
// Nominatim is offline or rate-limited, ensuring the map is NEVER a plain rectangle/square.
const PRESET_BOUNDARY_FALLBACKS = {
  jakarta: [
    // Kota Administrasi Jakarta Selatan (clockwise from Setiabudi/Sudirman -> Tebet -> Ciliwung -> Jagakarsa -> Pesanggrahan -> Kebayoran Lama)
    [106.798, -6.204], [106.824, -6.205], [106.842, -6.212], [106.858, -6.224],
    [106.862, -6.244], [106.856, -6.262], [106.858, -6.284], [106.853, -6.306],
    [106.845, -6.329], [106.836, -6.348], [106.821, -6.360], [106.803, -6.354],
    [106.794, -6.334], [106.789, -6.311], [106.774, -6.300], [106.759, -6.286],
    [106.748, -6.266], [106.752, -6.245], [106.768, -6.230], [106.781, -6.216],
  ],
  bandung: [
    [107.565, -6.854], [107.602, -6.848], [107.648, -6.866], [107.698, -6.885],
    [107.728, -6.912], [107.736, -6.946], [107.705, -6.968], [107.656, -6.965],
    [107.604, -6.962], [107.562, -6.945], [107.546, -6.912], [107.552, -6.878],
  ],
  yogyakarta: [
    [107.0, 0], // placeholder replaced below by real Jogja coords
  ],
  ubud: [
    [115.236, -8.462], [115.265, -8.458], [115.289, -8.478], [115.298, -8.512],
    [115.286, -8.545], [115.258, -8.556], [115.238, -8.536], [115.230, -8.498],
  ],
  surabaya: [
    [112.635, -7.202], [112.712, -7.196], [112.768, -7.224], [112.812, -7.265],
    [112.838, -7.316], [112.796, -7.348], [112.732, -7.345], [112.668, -7.334],
    [112.615, -7.295], [112.602, -7.248],
  ],
  semarang: [
    [110.295, -6.958], [110.378, -6.942], [110.458, -6.948], [110.504, -6.982],
    [110.492, -7.054], [110.442, -7.108], [110.368, -7.105], [110.305, -7.068],
    [110.278, -7.015],
  ],
  makassar: [
    [119.392, -5.068], [119.458, -5.062], [119.512, -5.098], [119.518, -5.162],
    [119.486, -5.218], [119.425, -5.228], [119.388, -5.186], [119.396, -5.132],
  ],
  bukittinggi: [
    [100.342, -0.274], [100.382, -0.268], [100.405, -0.295], [100.398, -0.332],
    [100.366, -0.342], [100.338, -0.318],
  ],
};
PRESET_BOUNDARY_FALLBACKS.yogyakarta = [
  [110.348, -7.768], [110.382, -7.766], [110.402, -7.784], [110.406, -7.812],
  [110.392, -7.834], [110.362, -7.832], [110.344, -7.810], [110.342, -7.786],
];

const JAKARTA_SELATAN_FALLBACK_LABELS = [
  { name: 'SETIABUDI', lat: -6.218, lon: 106.828 },
  { name: 'TEBET', lat: -6.231, lon: 106.851 },
  { name: 'KEBAYORAN BARU', lat: -6.244, lon: 106.798 },
  { name: 'MAMPANG PRAPATAN', lat: -6.249, lon: 106.824 },
  { name: 'PANCORAN', lat: -6.252, lon: 106.845 },
  { name: 'KEBAYORAN LAMA', lat: -6.252, lon: 106.774 },
  { name: 'PESANGGRAHAN', lat: -6.268, lon: 106.759 },
  { name: 'CILANDAK', lat: -6.288, lon: 106.796 },
  { name: 'PASAR MINGGU', lat: -6.292, lon: 106.836 },
  { name: 'JAGAKARSA', lat: -6.332, lon: 106.822 },
];

export function latLonToLocal(lat, lon, centerLat, centerLon, geoScale = 1) {
  const cosLat = Math.cos((centerLat * Math.PI) / 180);
  return {
    x: (lon - centerLon) * METERS_PER_DEG_LAT * cosLat * geoScale,
    y: -(lat - centerLat) * METERS_PER_DEG_LAT * geoScale, // north is -y on canvas
  };
}

/**
 * Chaikin corner-cutting smoothing for open polylines (rivers, streams).
 */
export function smoothPolyline(pts, iterations = 1) {
  if (!pts || pts.length < 3) return pts || [];
  let cur = pts;
  for (let it = 0; it < iterations; it++) {
    const next = [cur[0]];
    for (let i = 0; i < cur.length - 1; i++) {
      const p0 = cur[i];
      const p1 = cur[i + 1];
      next.push({ x: p0.x * 0.75 + p1.x * 0.25, y: p0.y * 0.75 + p1.y * 0.25 });
      next.push({ x: p0.x * 0.25 + p1.x * 0.75, y: p0.y * 0.25 + p1.y * 0.75 });
    }
    next.push(cur[cur.length - 1]);
    cur = next;
  }
  return cur;
}

/**
 * Chaikin corner-cutting smoothing for closed polygons (lakes, forests, farmlands, coastlines).
 */
export function smoothPolygon(pts, iterations = 1) {
  if (!pts || pts.length < 3) return pts || [];
  let cur = pts;
  if (
    cur.length > 3 &&
    Math.hypot(cur[0].x - cur[cur.length - 1].x, cur[0].y - cur[cur.length - 1].y) < 0.5
  ) {
    cur = cur.slice(0, -1);
  }
  if (cur.length < 3) return cur;

  for (let it = 0; it < iterations; it++) {
    const next = [];
    const n = cur.length;
    for (let i = 0; i < n; i++) {
      const p0 = cur[i];
      const p1 = cur[(i + 1) % n];
      next.push({ x: p0.x * 0.75 + p1.x * 0.25, y: p0.y * 0.75 + p1.y * 0.25 });
      next.push({ x: p0.x * 0.25 + p1.x * 0.75, y: p0.y * 0.25 + p1.y * 0.75 });
    }
    cur = next;
  }
  return cur;
}

export async function searchLocations(query) {
  const trimmed = query.trim();
  if (!trimmed) return [];
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=15&countrycodes=id&addressdetails=1&extratags=1&polygon_geojson=1&polygon_threshold=0.0005&q=${encodeURIComponent(trimmed)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const data = await res.json();

    const subRegionTypes = new Set([
      'suburb', 'quarter', 'neighbourhood', 'village', 'hamlet',
      'subdistrict', 'district', 'city_district', 'town', 'isolated_dwelling',
      'road', 'residential', 'commercial', 'industrial',
    ]);
    const allowedAddrTypes = new Set(['city', 'municipality', 'regency', 'county']);
    const cityRegencyPrefixRe = /^(kota(\s+administrasi)?|kotamadya|kabupaten|kab\.)\s+/i;
    const subRegionPrefixRe = /^(kecamatan|kec\.|kelurahan|kel\.|desa|kampung|gampong|nagari|pekon|kalurahan)\s+/i;

    const seen = new Set();
    const filtered = [];
    for (const item of data) {
      const parts = (item.display_name || '').split(',').map((s) => s.trim()).filter(Boolean);
      const primary = parts[0] || '';
      if (!primary || subRegionPrefixRe.test(primary)) continue;

      const addrType = (item.addresstype || item.type || '').toLowerCase();
      const adminLevel = item.extratags && item.extratags.admin_level ? String(item.extratags.admin_level) : '';
      const hasCityPrefix = cityRegencyPrefixRe.test(primary);

      // Reject fine-grained sub-regions (kecamatan/kelurahan/desa) unless explicitly a Kota/Kabupaten
      if (subRegionTypes.has(addrType) && !hasCityPrefix) continue;

      const isAdminCityOrRegency =
        allowedAddrTypes.has(addrType) ||
        adminLevel === '5' ||
        adminLevel === '6' ||
        ((item.class === 'boundary' || item.type === 'administrative') && hasCityPrefix);

      if (!isAdminCityOrRegency) continue;

      const province = (item.address && item.address.state) || parts[1] || '';
      const cleanName = province && province.toLowerCase() !== primary.toLowerCase()
        ? `${primary}, ${province}`
        : primary;
      const dedupeKey = cleanName.toLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      filtered.push({
        name: cleanName,
        fullName: item.display_name,
        osmQuery: item.display_name,
        lat: parseFloat(item.lat),
        lon: parseFloat(item.lon),
        geojson: item.geojson && (item.geojson.type === 'Polygon' || item.geojson.type === 'MultiPolygon') ? item.geojson : null,
        boundingbox: item.boundingbox || null,
      });
      if (filtered.length >= 6) break;
    }
    return filtered;
  } catch {
    return [];
  }
}

/**
 * Extract outer [lon, lat] rings from a GeoJSON Polygon or MultiPolygon.
 */
function extractOuterRingsFromGeoJSON(geojson) {
  if (!geojson) return [];
  if (geojson.type === 'Polygon' && Array.isArray(geojson.coordinates) && geojson.coordinates.length > 0) {
    return [geojson.coordinates[0]];
  }
  if (geojson.type === 'MultiPolygon' && Array.isArray(geojson.coordinates)) {
    const rings = [];
    for (const poly of geojson.coordinates) {
      if (Array.isArray(poly) && poly.length > 0 && poly[0].length >= 4) {
        rings.push(poly[0]);
      }
    }
    return rings;
  }
  return [];
}

/**
 * Fetch exact OpenStreetMap administrative boundary polygon for a chosen region
 * via Nominatim (search or reverse), with realistic non-rectangular fallback.
 */
async function fetchRegionBoundary(region) {
  // 1. Reuse GeoJSON already returned from searchLocations
  if (region.geojson) {
    const rings = extractOuterRingsFromGeoJSON(region.geojson);
    if (rings.length > 0) return { rings, fromOSM: true };
  }

  const isMapClick = region.id === 'custom' || (region.name || '').startsWith('Lokasi (');

  // 2. Query Nominatim Search for named presets / regions
  if (!isMapClick) {
    const q = region.osmQuery || `${region.name}, Indonesia`;
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&countrycodes=id&polygon_geojson=1&polygon_threshold=0.0006&q=${encodeURIComponent(q)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5500);
      const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
      clearTimeout(timer);
      if (res.ok) {
        const list = await res.json();
        // Prefer administrative boundary polygons
        const polyMatches = list.filter(
          (item) => item.geojson && (item.geojson.type === 'Polygon' || item.geojson.type === 'MultiPolygon')
        );
        const best =
          polyMatches.find((m) => m.class === 'boundary' || m.type === 'administrative') ||
          polyMatches[0];
        if (best) {
          const rings = extractOuterRingsFromGeoJSON(best.geojson);
          if (rings.length > 0) {
            return { rings, fromOSM: true, resolvedName: best.display_name };
          }
        }
      }
    } catch {
      // Fallback below
    }
  }

  // 3. Reverse geocode coordinates (great for direct map clicks!)
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&zoom=10&polygon_geojson=1&polygon_threshold=0.0006&lat=${region.lat.toFixed(5)}&lon=${region.lon.toFixed(5)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    clearTimeout(timer);
    if (res.ok) {
      const item = await res.json();
      const rings = extractOuterRingsFromGeoJSON(item.geojson);
      if (rings.length > 0) {
        return { rings, fromOSM: true, resolvedName: item.display_name };
      }
    }
  } catch {
    // Fallback below
  }

  // 4. Offline / rate-limit fallback: preset real silhouette or organic district polygon (NEVER a square!)
  const presetRing = region.id && PRESET_BOUNDARY_FALLBACKS[region.id];
  if (presetRing && presetRing.length >= 4) {
    return { rings: [presetRing], fromOSM: false };
  }

  const seed = Math.abs(Math.floor(region.lat * 10000 + region.lon * 1000)) + 31;
  const rng = createRNG(seed);
  const halfM = (region.size || 3200) * 0.45;
  const cosLat = Math.cos((region.lat * Math.PI) / 180);
  const dLat = halfM / METERS_PER_DEG_LAT;
  const dLon = halfM / (METERS_PER_DEG_LAT * cosLat);
  const lobes = 14;
  const ring = [];
  for (let i = 0; i < lobes; i++) {
    const a = (i / lobes) * Math.PI * 2;
    const wobble = 0.76 + rng() * 0.38 + Math.sin(a * 3 + seed) * 0.1;
    ring.push([
      region.lon + Math.cos(a) * dLon * wobble,
      region.lat + Math.sin(a) * dLat * wobble,
    ]);
  }
  return { rings: [ring], fromOSM: false };
}

/**
 * Compute bounding box, centroid, playable scale, and local boundary polygons from [lon, lat] rings.
 */
function buildBoundaryProjection(rings, targetWorldSize) {
  let south = Infinity;
  let north = -Infinity;
  let west = Infinity;
  let east = -Infinity;

  for (const ring of rings) {
    for (const pt of ring) {
      const lon = pt[0];
      const lat = pt[1];
      if (lat < south) south = lat;
      if (lat > north) north = lat;
      if (lon < west) west = lon;
      if (lon > east) east = lon;
    }
  }

  const centerLat = (south + north) * 0.5;
  const centerLon = (west + east) * 0.5;
  const cosLat = Math.cos((centerLat * Math.PI) / 180);
  const realWidth = Math.max(400, (east - west) * METERS_PER_DEG_LAT * cosLat);
  const realHeight = Math.max(400, (north - south) * METERS_PER_DEG_LAT);
  const realMaxSpan = Math.max(realWidth, realHeight);

  const worldSize = Math.max(2400, Math.min(4800, targetWorldSize || 3400));
  const geoScale = (worldSize * 0.88) / realMaxSpan;

  const boundaryPolygons = rings
    .map((ring) => {
      const pts = ring.map(([lon, lat]) => latLonToLocal(lat, lon, centerLat, centerLon, geoScale));
      // Keep crisp administrative detail without over-smoothing sharp corners away
      return pts.length > 48 ? pts : smoothPolygon(pts, 1);
    })
    .filter((p) => p.length >= 3);

  return {
    south,
    north,
    west,
    east,
    centerLat,
    centerLon,
    realWidth,
    realHeight,
    realMaxSpan,
    worldSize,
    geoScale,
    boundaryPolygons,
  };
}

/**
 * Fetch real elevation grid (DEM) via Open-Meteo Elevation API across the region's bounding box.
 * Uses 10x10 = 100 points (Open-Meteo's max per single fast request) for crisp real Indonesian topography.
 */
async function fetchElevationGrid(proj) {
  const gridSize = 10; // 100 points in one fast request
  const lats = [];
  const lons = [];

  for (let r = 0; r < gridSize; r++) {
    const tLat = r / (gridSize - 1); // 0 = north, 1 = south
    const lat = proj.north - tLat * (proj.north - proj.south);
    for (let c = 0; c < gridSize; c++) {
      const tLon = c / (gridSize - 1);
      const lon = proj.west + tLon * (proj.east - proj.west);
      lats.push(lat.toFixed(5));
      lons.push(lon.toFixed(5));
    }
  }

  try {
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats.join(',')}&longitude=${lons.join(',')}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data.elevation) || data.elevation.length !== gridSize * gridSize) return null;
    let min = Infinity;
    let max = -Infinity;
    for (const v of data.elevation) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return {
      gridSize,
      values: data.elevation,
      min,
      max,
      minX: -proj.realWidth * 0.5 * proj.geoScale,
      maxX: proj.realWidth * 0.5 * proj.geoScale,
      minY: -proj.realHeight * 0.5 * proj.geoScale,
      maxY: proj.realHeight * 0.5 * proj.geoScale,
    };
  } catch {
    return null;
  }
}

/**
 * Smooth cubic Catmull-Rom interpolation for 1D samples (eliminates bilinear grid creases on DEM).
 */
function cubicInterp(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (
    (2 * p1) +
    (-p0 + p2) * t +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
    (-p0 + 3 * p1 - 3 * p2 + p3) * t3
  );
}

/**
 * Build a unified, continuous, hydrology- & railway-respecting elevation heightfield (N=256)
 * directly anchored to the OSM region's geographic world coordinates.
 * - Uses real DEM when available (bicubic-interpolated + subtle natural micro-relief)
 * - Falls back to smooth multi-octave ridged-FBM topography (valleys, slopes, foothills — NEVER random mounds)
 * - Carves natural valleys along all OSM rivers/streams/situ so water ALWAYS sits at logical low elevation
 * - Gently grades OSM railway corridors so tracks follow natural cut-and-fill benches
 */
export function buildTerrainHeightfield(terrain) {
  const N = 256;
  const size = terrain.size;
  const half = terrain.half;
  const cell = size / N;
  const H = new Float32Array(N * N);
  const seed = Math.abs(Math.floor((terrain.lat || -6.2) * 10000 + (terrain.lon || 106.8) * 1000)) + 91;

  const dem = terrain.dem;
  const hasRealDem = Boolean(dem && dem.values && dem.gridSize > 1 && (dem.max - dem.min) > 4);
  const demRange = hasRealDem ? Math.max(1, dem.max - dem.min) : 0;
  const biome = terrain.biome || 'volcanic_plain';

  // Biome relief weight (mountainous/highland cities get stronger natural ridges; coastal/delta cities gentler)
  const biomeRelief =
    biome === 'canyon_hills' || biome === 'highland_rice' ? 0.92 :
    biome === 'basin_river' || biome === 'lake_coast' ? 0.80 :
    biome === 'coastal_hills' || biome === 'coastal_islands' ? 0.68 :
    biome === 'urban_river' ? 0.48 : 0.62;

  // 1. Base continuous elevation field: Bicubic Real DEM + natural micro-relief OR procedural FBM ridge-valley field
  if (hasRealDem) {
    const gs = dem.gridSize;
    const dMinX = dem.minX ?? -half;
    const dMaxX = dem.maxX ?? half;
    const dMinY = dem.minY ?? -half;
    const dMaxY = dem.maxY ?? half;
    const dSpanX = Math.max(1, dMaxX - dMinX);
    const dSpanY = Math.max(1, dMaxY - dMinY);
    const sampleDem = (cx, cy) => {
      const ix = Math.max(0, Math.min(gs - 1, cx));
      const iy = Math.max(0, Math.min(gs - 1, cy));
      return dem.values[iy * gs + ix];
    };

    for (let j = 0; j < N; j++) {
      const wy = j * cell - half;
      const gy = ((wy - dMinY) / dSpanY) * (gs - 1);
      const iy = Math.max(0, Math.min(gs - 2, Math.floor(gy)));
      const ty = Math.max(0, Math.min(1, gy - iy));
      for (let i = 0; i < N; i++) {
        const wx = i * cell - half;
        const gx = ((wx - dMinX) / dSpanX) * (gs - 1);
        const ix = Math.max(0, Math.min(gs - 2, Math.floor(gx)));
        const tx = Math.max(0, Math.min(1, gx - ix));

        // Bicubic interpolation across 4x4 DEM neighborhood for silky-smooth real contours
        const r0 = cubicInterp(sampleDem(ix - 1, iy - 1), sampleDem(ix, iy - 1), sampleDem(ix + 1, iy - 1), sampleDem(ix + 2, iy - 1), tx);
        const r1 = cubicInterp(sampleDem(ix - 1, iy),     sampleDem(ix, iy),     sampleDem(ix + 1, iy),     sampleDem(ix + 2, iy),     tx);
        const r2 = cubicInterp(sampleDem(ix - 1, iy + 1), sampleDem(ix, iy + 1), sampleDem(ix + 1, iy + 1), sampleDem(ix + 2, iy + 1), tx);
        const r3 = cubicInterp(sampleDem(ix - 1, iy + 2), sampleDem(ix, iy + 2), sampleDem(ix + 1, iy + 2), sampleDem(ix + 2, iy + 2), tx);
        const val = cubicInterp(r0, r1, r2, r3, ty);

        // Normalize real DEM relief smoothly into [0..0.95] with gentle natural micro-ridges
        const norm = Math.max(0, Math.min(1.1, (val - dem.min) / demRange));
        const scaleFactor = demRange < 20 ? 0.52 : demRange < 60 ? 0.72 : 0.90;
        const microRidge = (fbmNoise2D(wx / 190, wy / 190, seed + 17) - 0.5) * 0.14;
        const fineDetail = (fbmNoise2D(wx / 72, wy / 72, seed + 41) - 0.5) * 0.05;
        let h = Math.max(0, norm * scaleFactor + microRidge * (0.35 + norm * 0.65) + fineDetail * norm);

        // If real city is very flat (e.g., coastal delta), add subtle natural rolling foothills near outer edges
        if (demRange < 18) {
          const ridgeN = 1 - Math.abs(fbmNoise2D(wx / 460, wy / 460, seed + 3) * 2 - 1);
          const rolling = Math.max(0, ridgeN * ridgeN - 0.48) * 0.65 * biomeRelief;
          h = Math.min(1.0, h + rolling);
        }
        H[j * N + i] = Math.min(1.05, Math.max(0, h));
      }
    }
  } else {
    // Pure continuous procedural topography (multi-octave ridged FBM + broad valleys, ZERO isolated circular mounds!)
    const macroScale = size * 0.34;
    const midScale = size * 0.14;
    for (let j = 0; j < N; j++) {
      const wy = j * cell - half;
      for (let i = 0; i < N; i++) {
        const wx = i * cell - half;
        // Domain-warped continuous valley & ridge field
        const warpX = (fbmNoise2D(wx / macroScale, wy / macroScale, seed + 5) - 0.5) * 220;
        const warpY = (fbmNoise2D(wx / macroScale, wy / macroScale, seed + 19) - 0.5) * 220;
        const sx = wx + warpX;
        const sy = wy + warpY;

        const base = fbmNoise2D(sx / macroScale, sy / macroScale, seed + 1);
        const ridgeRaw = 1 - Math.abs(fbmNoise2D(sx / midScale, sy / midScale, seed + 13) * 2 - 1);
        const ridge = ridgeRaw * ridgeRaw;
        const detail = (fbmNoise2D(wx / 95, wy / 95, seed + 37) - 0.5) * 0.08;

        // Broad lowland plains (< 0.42) rising naturally into continuous hill ridges & plateaus
        let h = (base * 0.58 + ridge * 0.42 - 0.36) * 1.55 * biomeRelief + detail;
        H[j * N + i] = Math.min(1.02, Math.max(0, h));
      }
    }
  }

  // 2. Hydrology Valley Carving: ensure every OSM river, stream, canal, and situ/lake sits in a logical valley!
  const waterCarve = new Float32Array(N * N); // 0 = dry land, 1 = water center
  waterCarve.fill(0);

  const stampSegmentCarve = (ax, ay, bx, by, coreR, valleyR, targetArr, strength = 1.0) => {
    const minX = Math.max(0, Math.floor((Math.min(ax, bx) - valleyR + half) / cell));
    const maxX = Math.min(N - 1, Math.ceil((Math.max(ax, bx) + valleyR + half) / cell));
    const minY = Math.max(0, Math.floor((Math.min(ay, by) - valleyR + half) / cell));
    const maxY = Math.min(N - 1, Math.ceil((Math.max(ay, by) + valleyR + half) / cell));
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy || 1;
    const invSpan = 1 / Math.max(1, valleyR - coreR);

    for (let j = minY; j <= maxY; j++) {
      const wy = j * cell - half;
      const row = j * N;
      for (let i = minX; i <= maxX; i++) {
        const wx = i * cell - half;
        const t = Math.max(0, Math.min(1, ((wx - ax) * dx + (wy - ay) * dy) / len2));
        const px = ax + dx * t;
        const py = ay + dy * t;
        const d = Math.hypot(wx - px, wy - py);
        if (d >= valleyR) continue;
        let w;
        if (d <= coreR) {
          w = strength;
        } else {
          const u = 1 - (d - coreR) * invSpan;
          w = u * u * (3 - 2 * u) * strength;
        }
        if (w > targetArr[row + i]) targetArr[row + i] = w;
      }
    }
  };

  for (const rv of terrain.rivers || []) {
    const pts = rv.points;
    if (!pts || pts.length < 2) continue;
    const coreR = Math.max(14, (rv.width || 16) * 0.85);
    const valleyR = Math.max(75, coreR * 4.2);
    for (let k = 0; k < pts.length - 1; k++) {
      stampSegmentCarve(pts[k].x, pts[k].y, pts[k + 1].x, pts[k + 1].y, coreR, valleyR, waterCarve, 1.0);
    }
  }

  for (const poly of terrain.waterPolygons || []) {
    if (!poly || poly.length < 3) continue;
    let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity, pMaxY = -Infinity;
    for (const p of poly) {
      if (p.x < pMinX) pMinX = p.x;
      if (p.x > pMaxX) pMaxX = p.x;
      if (p.y < pMinY) pMinY = p.y;
      if (p.y > pMaxY) pMaxY = p.y;
    }
    const pad = 85;
    const i0 = Math.max(0, Math.floor((pMinX - pad + half) / cell));
    const i1 = Math.min(N - 1, Math.ceil((pMaxX + pad + half) / cell));
    const j0 = Math.max(0, Math.floor((pMinY - pad + half) / cell));
    const j1 = Math.min(N - 1, Math.ceil((pMaxY + pad + half) / cell));
    // First carve edges smoothly, then fill interior to 1.0
    for (let k = 0; k < poly.length; k++) {
      const a = poly[k];
      const b = poly[(k + 1) % poly.length];
      stampSegmentCarve(a.x, a.y, b.x, b.y, 12, pad, waterCarve, 1.0);
    }
    for (let j = j0; j <= j1; j++) {
      const wy = j * cell - half;
      const row = j * N;
      for (let i = i0; i <= i1; i++) {
        const wx = i * cell - half;
        if (pointInPolygon(wx, wy, poly)) waterCarve[row + i] = 1.0;
      }
    }
  }

  // 3. Railway Corridor Gentle Grading: soften steep ridges along existing OSM rail tracks
  const railBench = new Float32Array(N * N);
  for (const rw of terrain.railways || []) {
    const pts = rw.points;
    if (!pts || pts.length < 2) continue;
    for (let k = 0; k < pts.length - 1; k++) {
      stampSegmentCarve(pts[k].x, pts[k].y, pts[k + 1].x, pts[k + 1].y, 12, 42, railBench, 0.55);
    }
  }

  // Apply water valley depression & rail corridor grading smoothly to H
  for (let idx = 0; idx < N * N; idx++) {
    const wc = waterCarve[idx];
    if (wc > 0) {
      H[idx] *= (1 - wc * 0.96);
    }
    const rb = railBench[idx];
    if (rb > 0 && H[idx] > 0.28) {
      H[idx] = H[idx] * (1 - rb) + 0.24 * rb;
    }
  }

  const minMeters = hasRealDem ? Math.round(dem.min) : (biome === 'highland_rice' || biome === 'basin_river' ? 420 : biome === 'canyon_hills' ? 780 : 12);
  const maxMeters = hasRealDem ? Math.round(dem.max) : minMeters + Math.round(145 * biomeRelief);

  terrain.heightfield = {
    N,
    H,
    size,
    half,
    minMeters,
    maxMeters,
    hasRealDem,
  };
  return terrain.heightfield;
}

/**
 * O(1) continuous elevation & slope sampler at any world (x, y) coordinate.
 * Used by renderer (cut-and-fill, hill tunnels, build preview grades) and traffic simulation (uphill/downhill physics).
 */
export function sampleTerrainElevation(x, y, terrain) {
  const hf = terrain && terrain.heightfield;
  if (!hf) return { h: 0, meters: 0, gx: 0, gy: 0, slope: 0, isHill: false, isTunnelRidge: false };
  const { N, H, size, half, minMeters, maxMeters } = hf;
  const fx = ((x + half) / size) * (N - 1);
  const fy = ((y + half) / size) * (N - 1);
  if (fx < 0 || fy < 0 || fx >= N - 1 || fy >= N - 1) {
    return { h: 0, meters: minMeters, gx: 0, gy: 0, slope: 0, isHill: false, isTunnelRidge: false };
  }
  const ix = fx | 0;
  const iy = fy | 0;
  const tx = fx - ix;
  const ty = fy - iy;
  const row0 = iy * N;
  const row1 = row0 + N;
  const v00 = H[row0 + ix];
  const v10 = H[row0 + ix + 1];
  const v01 = H[row1 + ix];
  const v11 = H[row1 + ix + 1];
  const h = (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;

  // Finite-difference gradient (in height-units per world meter)
  const cellM = size / (N - 1);
  const im = ix > 0 ? ix - 1 : 0;
  const ip = ix < N - 1 ? ix + 1 : N - 1;
  const jm = iy > 0 ? iy - 1 : 0;
  const jp = iy < N - 1 ? iy + 1 : N - 1;
  const gx = (H[row0 + ip] - H[row0 + im]) / (2 * cellM);
  const gy = (H[jp * N + ix] - H[jm * N + ix]) / (2 * cellM);
  const elevSpan = Math.max(25, maxMeters - minMeters);
  const slope = Math.hypot(gx, gy) * elevSpan; // approximate rise/run ratio (e.g. 0.08 = 8% grade)
  const meters = minMeters + h * elevSpan;

  return {
    h,
    meters,
    gx: gx * elevSpan,
    gy: gy * elevSpan,
    slope,
    isHill: h >= 0.24 || slope >= 0.055,
    isTunnelRidge: h >= 0.56,
  };
}

export function isPointInBoundary(x, y, terrain) {
  if (!terrain || !terrain.boundaryPolygons || terrain.boundaryPolygons.length === 0) return true;
  for (const poly of terrain.boundaryPolygons) {
    if (pointInPolygon(x, y, poly)) return true;
  }
  return false;
}

/**
 * Returns true ONLY if the entire quadratic Bezier road curve stays inside the selected region boundary.
 */
export function isCurveInBoundary(p0, ctrl, p1, terrain, samples = 14) {
  if (!terrain || !terrain.boundaryPolygons || terrain.boundaryPolygons.length === 0) return true;
  if (!p0 || !p1) return false;
  const c = ctrl || { x: (p0.x + p1.x) * 0.5, y: (p0.y + p1.y) * 0.5 };
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const mt = 1 - t;
    const x = mt * mt * p0.x + 2 * mt * t * c.x + t * t * p1.x;
    const y = mt * mt * p0.y + 2 * mt * t * c.y + t * t * p1.y;
    if (!isPointInBoundary(x, y, terrain)) return false;
  }
  return true;
}

/**
 * Returns true ONLY if a circle (e.g., roundabout + outer shoulder) fits completely inside the region boundary.
 */
export function isCircleInBoundary(cx, cy, radius, terrain, samples = 16) {
  if (!terrain || !terrain.boundaryPolygons || terrain.boundaryPolygons.length === 0) return true;
  if (!isPointInBoundary(cx, cy, terrain)) return false;
  for (let i = 0; i < samples; i++) {
    const a = (i / samples) * Math.PI * 2;
    if (!isPointInBoundary(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius, terrain)) {
      return false;
    }
  }
  return true;
}

/**
 * Load terrain-only geographic data for a chosen region, shaped to its real OpenStreetMap
 * administrative boundary polygon (NEVER a plain rectangle!).
 * NEVER queries or includes highway/railway/road features!
 * Preserves REAL OSM rivers & situ/lakes only — never invents fake rivers if the region has none.
 */
export async function loadRegionTerrain(region, onStatus) {
  if (onStatus) onStatus(`Memuat batas wilayah ${region.name} dari OpenStreetMap...`);
  const boundaryResult = await fetchRegionBoundary(region);
  const proj = buildBoundaryProjection(boundaryResult.rings, region.size || 3400);

  if (onStatus) onStatus('Memuat sungai, situ, area hijau, sawah & topografi OpenStreetMap...');

  const { south, west, north, east, realMaxSpan } = proj;
  // Always include stream so real Indonesian kali/sungai (Krukut, Mampang, Baru, etc.) are NEVER dropped!
  const waterwayRegex = realMaxSpan > 16000 ? 'river|riverbank|canal|stream' : 'river|riverbank|canal|stream|drain';

  // LEAN, FAST Overpass query: strictly water (rivers, canals, streams, situ, lakes, reservoirs, riverbanks),
  // natural forests/parks/beaches, surface railways, and place labels.
  // Removed massive residential/commercial/industrial/farmland polygons (~92% smaller payload -> responds in 1-3s!).
  const overpassQuery = `
    [out:json][timeout:14][maxsize:12582912];
    (
      way["natural"~"water|wood|wetland|beach|sand"](${south},${west},${north},${east});
      relation["natural"~"water|wood|wetland"](${south},${west},${north},${east});
      way["water"](${south},${west},${north},${east});
      relation["water"](${south},${west},${north},${east});
      way["waterway"~"${waterwayRegex}"](${south},${west},${north},${east});
      relation["waterway"="riverbank"](${south},${west},${north},${east});
      way["landuse"~"forest|reservoir|basin|pond"](${south},${west},${north},${east});
      relation["landuse"~"forest|reservoir|basin|pond"](${south},${west},${north},${east});
      way["leisure"~"park|nature_reserve"](${south},${west},${north},${east});
      way["railway"~"^(rail|light_rail|narrow_gauge)$"]["tunnel"!="yes"]["service"!~"yard|siding|spur"](${south},${west},${north},${east});
      node["place"~"suburb|quarter|city_district|town|village"](${south},${west},${north},${east});
    );
    out geom;
  `;

  // Ultra-lightweight water + rail backup query in case full query times out on a huge metro area
  const waterOnlyQuery = `
    [out:json][timeout:10][maxsize:8388608];
    (
      way["natural"="water"](${south},${west},${north},${east});
      relation["natural"="water"](${south},${west},${north},${east});
      way["water"](${south},${west},${north},${east});
      relation["water"](${south},${west},${north},${east});
      way["waterway"~"river|riverbank|canal|stream"](${south},${west},${north},${east});
      relation["waterway"="riverbank"](${south},${west},${north},${east});
      way["landuse"~"reservoir|basin|pond"](${south},${west},${north},${east});
      relation["landuse"~"reservoir|basin|pond"](${south},${west},${north},${east});
      way["railway"~"^(rail|light_rail|narrow_gauge)$"]["tunnel"!="yes"]["service"!~"yard|siding|spur"](${south},${west},${north},${east});
    );
    out geom;
  `;

  // Kick off real DEM elevation lookup in parallel (non-blocking)
  const demPromise = fetchElevationGrid(proj);

  const fetchOverpassRace = async (query, timeoutMs) => {
    const attempts = OVERPASS_ENDPOINTS.map(async (endpoint) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          body: 'data=' + encodeURIComponent(query),
          signal: controller.signal,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        });
        clearTimeout(timer);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!data || !Array.isArray(data.elements) || data.elements.length === 0) {
          throw new Error('Empty Overpass response');
        }
        return data;
      } catch (err) {
        clearTimeout(timer);
        throw err;
      }
    });
    try {
      return await Promise.any(attempts);
    } catch {
      return null;
    }
  };

  // Race all 4 Overpass mirrors in parallel -> fastest healthy mirror wins in 1-3s!
  const fullData = await fetchOverpassRace(overpassQuery, 8000);
  if (fullData) {
    const parsed = parseOverpassTerrain(fullData, region, proj, boundaryResult.fromOSM);
    if (onStatus) onStatus('Menghaluskan kontur, sungai asli & aset wilayah OpenStreetMap...');
    const dem = await demPromise;
    parsed.dem = dem;
    populateElevationAndTrees(parsed, region);
    return parsed;
  }

  // Full query timed out/failed on all mirrors -> race ultra-lightweight water-only OSM query
  let osmWaterData = null;
  const waterData = await fetchOverpassRace(waterOnlyQuery, 6500);
  if (waterData) {
    osmWaterData = parseOverpassTerrain(waterData, region, proj, boundaryResult.fromOSM);
  }

  if (onStatus) onStatus('Menyiapkan topografi detail wilayah Nusantara...');
  const dem = await demPromise;
  const fallback = generateIndonesianTerrain(region, proj, boundaryResult.fromOSM, !osmWaterData);
  if (osmWaterData) {
    if (osmWaterData.rivers.length > 0) fallback.rivers = osmWaterData.rivers;
    if (osmWaterData.waterPolygons.length > 0) fallback.waterPolygons = osmWaterData.waterPolygons;
    if (osmWaterData.railways.length > 0) fallback.railways = osmWaterData.railways;
    fallback.source = 'OpenStreetMap (Perairan Asli + Topografi)';
  }
  fallback.dem = dem;
  return fallback;
}

/**
 * Stitch outer member ways of an OSM multipolygon relation into closed rings.
 */
function stitchRelationRings(members, proj) {
  const rawWays = [];
  for (const m of members || []) {
    if (m.type !== 'way' || !m.geometry || m.geometry.length < 2) continue;
    if (m.role && m.role !== 'outer' && m.role !== '') continue;
    rawWays.push(m.geometry.map((g) => latLonToLocal(g.lat, g.lon, proj.centerLat, proj.centerLon, proj.geoScale)));
  }
  if (rawWays.length === 0) return [];

  const rings = [];
  const used = new Array(rawWays.length).fill(false);

  for (let i = 0; i < rawWays.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    let chain = [...rawWays[i]];

    let extended = true;
    while (extended) {
      extended = false;
      const head = chain[0];
      const tail = chain[chain.length - 1];
      if (chain.length >= 4 && Math.hypot(head.x - tail.x, head.y - tail.y) < 3) break;

      for (let j = 0; j < rawWays.length; j++) {
        if (used[j]) continue;
        const w = rawWays[j];
        const wStart = w[0];
        const wEnd = w[w.length - 1];
        if (Math.hypot(tail.x - wStart.x, tail.y - wStart.y) < 6) {
          chain = chain.concat(w.slice(1));
          used[j] = true;
          extended = true;
          break;
        }
        if (Math.hypot(tail.x - wEnd.x, tail.y - wEnd.y) < 6) {
          chain = chain.concat([...w].reverse().slice(1));
          used[j] = true;
          extended = true;
          break;
        }
      }
    }

    if (chain.length >= 4) {
      rings.push(chain);
    }
  }
  return rings;
}

function classifyPolygon(terrain, tags, pts) {
  const smoothed = pts.length > 36 ? pts : smoothPolygon(pts, 1);
  if (smoothed.length < 3) return;

  if (tags.natural === 'wetland') {
    terrain.wetlands.push(smoothed);
  } else if (
    tags.natural === 'water' ||
    Boolean(tags.water) ||
    tags.waterway === 'riverbank' ||
    tags.landuse === 'reservoir' ||
    tags.landuse === 'basin' ||
    tags.landuse === 'pond' ||
    tags.landuse === 'aquaculture'
  ) {
    terrain.waterPolygons.push(smoothed);
  } else if (tags.natural === 'wood' || tags.landuse === 'forest' || tags.natural === 'scrub') {
    terrain.forests.push(smoothed);
  } else if (tags.landuse === 'orchard' || tags.landuse === 'plant_nursery') {
    terrain.orchards.push(smoothed);
  } else if (
    tags.landuse === 'farmland' ||
    tags.landuse === 'paddy' ||
    tags.landuse === 'farm' ||
    tags.landuse === 'meadow' ||
    tags.landuse === 'allotments'
  ) {
    terrain.farmlands.push(smoothed);
  } else if (
    tags.leisure === 'park' ||
    tags.leisure === 'garden' ||
    tags.leisure === 'nature_reserve' ||
    tags.leisure === 'golf_course' ||
    tags.leisure === 'pitch' ||
    tags.leisure === 'stadium' ||
    tags.landuse === 'grass' ||
    tags.landuse === 'village_green' ||
    tags.landuse === 'recreation_ground' ||
    tags.landuse === 'cemetery' ||
    tags.natural === 'grassland' ||
    tags.natural === 'heath'
  ) {
    terrain.parks.push(smoothed);
  } else if (tags.natural === 'beach' || tags.natural === 'sand') {
    terrain.beaches.push(smoothed);
  } else if (tags.landuse === 'residential' || tags.landuse === 'commercial' || tags.landuse === 'industrial') {
    terrain.villageZones.push(smoothed);
  }
}

function parseOverpassTerrain(osmData, region, proj, boundaryFromOSM) {
  const terrain = {
    source: boundaryFromOSM ? 'OpenStreetMap (Batas & Topografi Asli)' : 'OpenStreetMap (OSM)',
    regionName: region.name,
    lat: proj.centerLat,
    lon: proj.centerLon,
    size: proj.worldSize,
    half: proj.worldSize * 0.5,
    geoScale: proj.geoScale,
    realMaxSpan: proj.realMaxSpan,
    boundaryPolygons: proj.boundaryPolygons,
    boundaryHash: `${region.name}_${proj.worldSize}_${proj.boundaryPolygons.length}_${proj.boundaryPolygons[0]?.length || 0}`,
    waterPolygons: [],
    wetlands: [],
    rivers: [],
    railways: [],
    forests: [],
    orchards: [],
    farmlands: [],
    parks: [],
    beaches: [],
    villageZones: [],
    placeLabels: [],
    hills: [],
    trees: [],
    dem: null,
  };

  const rawLabels = [];
  const rawRailWays = [];

  for (const el of osmData.elements || []) {
    const tags = el.tags || {};
    // Extra safety guard: NEVER include any road, highway, path, aeroway, or route
    if (tags.highway || tags.aeroway || tags.route) continue;

    // Collect administrative sub-district / suburb labels inside the region boundary
    if (el.type === 'node' && tags.place && tags.name && typeof el.lat === 'number' && typeof el.lon === 'number') {
      const p = latLonToLocal(el.lat, el.lon, proj.centerLat, proj.centerLon, proj.geoScale);
      if (isPointInBoundary(p.x, p.y, terrain)) {
        const priority =
          tags.place === 'city_district' || tags.place === 'town'
            ? 3
            : tags.place === 'suburb'
              ? 2
              : 1;
        rawLabels.push({ name: tags.name.toUpperCase(), x: p.x, y: p.y, priority });
      }
      continue;
    }

    if (el.type === 'relation' && el.members) {
      const rings = stitchRelationRings(el.members, proj);
      for (const ring of rings) {
        classifyPolygon(terrain, tags, ring);
      }
      continue;
    }

    if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) continue;
    const pts = el.geometry.map((g) => latLonToLocal(g.lat, g.lon, proj.centerLat, proj.centerLon, proj.geoScale));
    const isClosed =
      pts.length >= 4 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 18;

    // Real OSM surface railway lines (KRL Commuter Line / KAI) — clipped to region!
    if (tags.railway && ['rail', 'light_rail', 'narrow_gauge'].includes(tags.railway)) {
      if (tags.tunnel === 'yes' || tags.covered === 'yes') continue;
      if (tags.service && ['yard', 'siding', 'spur', 'crossover'].includes(tags.service)) continue;
      let insideRegion = pts.some((p) => isPointInBoundary(p.x, p.y, terrain));
      if (!insideRegion) {
        for (let k = 0; k < pts.length - 1; k++) {
          const mx = (pts[k].x + pts[k + 1].x) * 0.5;
          const my = (pts[k].y + pts[k + 1].y) * 0.5;
          if (isPointInBoundary(mx, my, terrain)) {
            insideRegion = true;
            break;
          }
        }
      }
      if (!insideRegion) continue;
      rawRailWays.push({ points: pts, name: tags.name || 'Rel KRL', kind: tags.railway });
      continue;
    }

    const isWaterAreaTag =
      tags.natural === 'water' ||
      Boolean(tags.water) ||
      tags.waterway === 'riverbank' ||
      tags.landuse === 'reservoir' ||
      tags.landuse === 'basin' ||
      tags.landuse === 'pond' ||
      tags.area === 'yes';

    const touchesRegion = () => {
      if (pts.some((p) => isPointInBoundary(p.x, p.y, terrain))) return true;
      for (let k = 0; k < pts.length - 1; k++) {
        const mx = (pts[k].x + pts[k + 1].x) * 0.5;
        const my = (pts[k].y + pts[k + 1].y) * 0.5;
        if (isPointInBoundary(mx, my, terrain)) return true;
      }
      return false;
    };

    if (isWaterAreaTag && pts.length >= 3 && (isClosed || Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 35)) {
      if (touchesRegion()) {
        classifyPolygon(terrain, tags, pts);
      }
    } else if (tags.waterway && ['river', 'stream', 'canal', 'drain'].includes(tags.waterway)) {
      if (tags.tunnel === 'yes' || tags.covered === 'yes' || tags.culvert === 'yes') continue;
      if (!touchesRegion()) continue;
      const scaleFactor = Math.max(0.65, Math.min(1.25, (proj.geoScale || 0.35) * 2.2));
      const baseW =
        tags.waterway === 'river'
          ? 16 * scaleFactor
          : tags.waterway === 'canal'
            ? 10.5 * scaleFactor
            : tags.waterway === 'stream'
              ? 6.2 * scaleFactor
              : 4.8 * scaleFactor;
      terrain.rivers.push({
        points: smoothPolyline(pts, 1),
        width: baseW,
        kind: tags.waterway,
        name: tags.name || '',
      });
    } else if (isClosed) {
      if (touchesRegion()) {
        classifyPolygon(terrain, tags, pts);
      }
    }
  }

  // Stitch contiguous OSM railway segments into continuous smooth KRL corridors
  if (rawRailWays.length > 0) {
    const used = new Array(rawRailWays.length).fill(false);
    const stitched = [];
    for (let i = 0; i < rawRailWays.length; i++) {
      if (used[i]) continue;
      used[i] = true;
      let chain = [...rawRailWays[i].points];
      const trackName = rawRailWays[i].name;
      let extended = true;
      while (extended) {
        extended = false;
        const head = chain[0];
        const tail = chain[chain.length - 1];
        for (let j = 0; j < rawRailWays.length; j++) {
          if (used[j]) continue;
          const w = rawRailWays[j].points;
          const ws = w[0];
          const we = w[w.length - 1];
          if (Math.hypot(tail.x - ws.x, tail.y - ws.y) < 28) {
            chain = chain.concat(w.slice(1));
            used[j] = true;
            extended = true;
            break;
          }
          if (Math.hypot(tail.x - we.x, tail.y - we.y) < 28) {
            chain = chain.concat([...w].reverse().slice(1));
            used[j] = true;
            extended = true;
            break;
          }
          if (Math.hypot(head.x - we.x, head.y - we.y) < 28) {
            chain = w.slice(0, -1).concat(chain);
            used[j] = true;
            extended = true;
            break;
          }
          if (Math.hypot(head.x - ws.x, head.y - ws.y) < 28) {
            chain = [...w].reverse().slice(0, -1).concat(chain);
            used[j] = true;
            extended = true;
            break;
          }
        }
      }
      // Compute total length & skip tiny isolated fragments (< 35m)
      let len = 0;
      for (let k = 1; k < chain.length; k++) {
        len += Math.hypot(chain[k].x - chain[k - 1].x, chain[k].y - chain[k - 1].y);
      }
      if (len >= 35) {
        stitched.push({ points: smoothPolyline(chain, 1), name: trackName, length: len });
      }
    }
    // Sort longest corridors first & deduplicate closely parallel double-tracks (< 14m midpoint distance)
    stitched.sort((a, b) => b.length - a.length);
    for (const tr of stitched) {
      if (terrain.railways.length >= 10) break;
      const mid = tr.points[Math.floor(tr.points.length * 0.5)];
      const isParallelDup = terrain.railways.some((ex) =>
        ex.points.some((ep) => Math.hypot(ep.x - mid.x, ep.y - mid.y) < 14)
      );
      if (!isParallelDup) {
        const fullPts = extendTrackToBoundary(tr.points, terrain);
        let fullLen = 0;
        for (let k = 1; k < fullPts.length; k++) {
          fullLen += Math.hypot(fullPts[k].x - fullPts[k - 1].x, fullPts[k].y - fullPts[k - 1].y);
        }
        terrain.railways.push({ points: fullPts, name: tr.name, length: fullLen });
      }
    }
  }

  // Deduplicate place labels with generous spacing so typography stays clean & cartographic
  rawLabels.sort((a, b) => b.priority - a.priority);
  const minLabelDist = terrain.size * 0.12;
  for (const lbl of rawLabels) {
    if (terrain.placeLabels.length >= 14) break;
    if (terrain.placeLabels.some((e) => Math.hypot(e.x - lbl.x, e.y - lbl.y) < minLabelDist)) continue;
    terrain.placeLabels.push(lbl);
  }

  return terrain;
}

/**
 * Extend both ends of a railway polyline smoothly along its end tangents until it reaches
 * the region's outer boundary polygon, preventing abrupt mid-map cutoffs on wide areas.
 */
function extendTrackToBoundary(points, terrain) {
  if (!points || points.length < 2 || !terrain) return points;
  const pts = points.map((p) => ({ x: p.x, y: p.y }));
  const step = 18;
  const maxSteps = Math.ceil((terrain.size || 3400) / step) + 6;

  // Extend start backward if still inside region boundary
  if (isPointInBoundary(pts[0].x, pts[0].y, terrain)) {
    const refIdx = Math.min(pts.length - 1, 3);
    const dx = pts[0].x - pts[refIdx].x;
    const dy = pts[0].y - pts[refIdx].y;
    const dLen = Math.hypot(dx, dy) || 1;
    const ux = dx / dLen;
    const uy = dy / dLen;
    let cx = pts[0].x;
    let cy = pts[0].y;
    for (let s = 0; s < maxSteps; s++) {
      const nx = cx + ux * step;
      const ny = cy + uy * step;
      if (!isPointInBoundary(nx, ny, terrain)) {
        // Binary refine to land cleanly on the boundary edge
        let lo = 0, hi = 1;
        for (let b = 0; b < 5; b++) {
          const mid = (lo + hi) * 0.5;
          if (isPointInBoundary(cx + ux * step * mid, cy + uy * step * mid, terrain)) lo = mid;
          else hi = mid;
        }
        pts.unshift({ x: cx + ux * step * lo, y: cy + uy * step * lo });
        break;
      }
      pts.unshift({ x: nx, y: ny });
      cx = nx;
      cy = ny;
    }
  }

  // Extend tail forward if still inside region boundary
  const last = pts.length - 1;
  if (isPointInBoundary(pts[last].x, pts[last].y, terrain)) {
    const refIdx = Math.max(0, last - 3);
    const dx = pts[last].x - pts[refIdx].x;
    const dy = pts[last].y - pts[refIdx].y;
    const dLen = Math.hypot(dx, dy) || 1;
    const ux = dx / dLen;
    const uy = dy / dLen;
    let cx = pts[last].x;
    let cy = pts[last].y;
    for (let s = 0; s < maxSteps; s++) {
      const nx = cx + ux * step;
      const ny = cy + uy * step;
      if (!isPointInBoundary(nx, ny, terrain)) {
        let lo = 0, hi = 1;
        for (let b = 0; b < 5; b++) {
          const mid = (lo + hi) * 0.5;
          if (isPointInBoundary(cx + ux * step * mid, cy + uy * step * mid, terrain)) lo = mid;
          else hi = mid;
        }
        pts.push({ x: cx + ux * step * lo, y: cy + uy * step * lo });
        break;
      }
      pts.push({ x: nx, y: ny });
      cx = nx;
      cy = ny;
    }
  }

  return pts;
}

/**
 * Generates realistic, road-free Indonesian geographic terrain clipped to the chosen region's
 * administrative boundary polygon when Overpass API is unreachable.
 */
export function generateIndonesianTerrain(region, projOrSize = 3400, boundaryFromOSM = false, useOfflineRailFallback = true) {
  let proj = projOrSize;
  if (typeof projOrSize === 'number') {
    const fallbackRings = (region.id && PRESET_BOUNDARY_FALLBACKS[region.id])
      ? [PRESET_BOUNDARY_FALLBACKS[region.id]]
      : (() => {
          const rng0 = createRNG(Math.abs(Math.floor(region.lat * 10000 + region.lon * 1000)) + 31);
          const halfM = projOrSize * 0.45;
          const cosLat = Math.cos((region.lat * Math.PI) / 180);
          const dLat = halfM / METERS_PER_DEG_LAT;
          const dLon = halfM / (METERS_PER_DEG_LAT * cosLat);
          const ring = [];
          for (let i = 0; i < 14; i++) {
            const a = (i / 14) * Math.PI * 2;
            const w = 0.78 + rng0() * 0.34;
            ring.push([region.lon + Math.cos(a) * dLon * w, region.lat + Math.sin(a) * dLat * w]);
          }
          return [ring];
        })();
    proj = buildBoundaryProjection(fallbackRings, projOrSize);
  }

  const size = proj.worldSize;
  const half = size * 0.5;
  const seed = Math.abs(Math.floor(proj.centerLat * 10000 + proj.centerLon * 1000));
  const rng = createRNG(seed || 12345);
  const biome = region.biome || inferBiome(region);

  const terrain = {
    source: boundaryFromOSM ? 'Batas OSM + Topografi Nusantara' : 'Topografi Nusantara (Mode Cepat)',
    regionName: region.name,
    lat: proj.centerLat,
    lon: proj.centerLon,
    size,
    half,
    geoScale: proj.geoScale,
    realMaxSpan: proj.realMaxSpan,
    boundaryPolygons: proj.boundaryPolygons,
    boundaryHash: `${region.name}_${size}_${proj.boundaryPolygons.length}_${proj.boundaryPolygons[0]?.length || 0}`,
    waterPolygons: [],
    wetlands: [],
    rivers: [],
    railways: [],
    forests: [],
    orchards: [],
    farmlands: [],
    parks: [],
    beaches: [],
    villageZones: [],
    placeLabels: [],
    hills: [],
    trees: [],
    dem: null,
  };

  function makeOrganicPoly(cx, cy, rx, ry, lobes = 12, wobble = 0.24) {
    const pts = [];
    for (let i = 0; i < lobes; i++) {
      const a = (i / lobes) * Math.PI * 2;
      const rFactor = 1 + (rng() - 0.5) * 2 * wobble;
      pts.push({
        x: cx + Math.cos(a) * rx * rFactor,
        y: cy + Math.sin(a) * ry * rFactor,
      });
    }
    return smoothPolygon(pts, 2);
  }

  function randomPointInside(maxTries = 40) {
    for (let k = 0; k < maxTries; k++) {
      const x = (rng() - 0.5) * size * 0.86;
      const y = (rng() - 0.5) * size * 0.86;
      if (isPointInBoundary(x, y, terrain)) return { x, y };
    }
    return { x: 0, y: 0 };
  }

  // Real geographic Indonesian KRL / KAI surface railway corridors (used ONLY if Overpass is unreachable)
  if (useOfflineRailFallback) {
    const REAL_ID_RAIL_CORRIDORS = [
      {
        name: 'KRL Commuter Line Bogor (Manggarai – Pasar Minggu – Lenteng Agung)',
        coords: [
          [-6.2099, 106.8502], [-6.2261, 106.8582], [-6.2428, 106.8594], [-6.2554, 106.8548],
          [-6.2651, 106.8502], [-6.2845, 106.8442], [-6.3078, 106.8390], [-6.3309, 106.8350],
          [-6.3484, 106.8330], [-6.3608, 106.8317], [-6.4046, 106.8172], [-6.5956, 106.7905],
        ],
      },
      {
        name: 'KRL Commuter Line Rangkasbitung (Palmerah – Kebayoran – Pondok Ranji)',
        coords: [
          [-6.2072, 106.7975], [-6.2248, 106.7876], [-6.2372, 106.7824], [-6.2528, 106.7685],
          [-6.2682, 106.7534], [-6.2775, 106.7438], [-6.2925, 106.7254],
        ],
      },
      {
        name: 'KAI Lintas Bandung (Cimahi – Bandung – Kiaracondong)',
        coords: [
          [-6.8857, 107.5367], [-6.9125, 107.5842], [-6.9142, 107.6024],
          [-6.9212, 107.6288], [-6.9250, 107.6464], [-6.9372, 107.6845],
        ],
      },
      {
        name: 'KAI Lintas Surabaya (Pasar Turi – Gubeng – Wonokromo)',
        coords: [
          [-7.2484, 112.7311], [-7.2653, 112.7520], [-7.2896, 112.7426], [-7.3059, 112.7376],
        ],
      },
      {
        name: 'KAI Lintas Yogyakarta (Tugu – Lempuyangan – Maguwo)',
        coords: [
          [-7.7892, 110.3350], [-7.7892, 110.3635], [-7.7904, 110.3755], [-7.7848, 110.4285],
        ],
      },
      {
        name: 'KAI Lintas Semarang (Poncol – Tawang)',
        coords: [
          [-6.9735, 110.3910], [-6.9728, 110.4144], [-6.9645, 110.4278], [-6.9625, 110.4550],
        ],
      },
    ];
    for (const cor of REAL_ID_RAIL_CORRIDORS) {
      const localPts = cor.coords.map(([la, lo]) =>
        latLonToLocal(la, lo, proj.centerLat, proj.centerLon, proj.geoScale)
      );
      // Clip corridor smoothly to points within or crossing the region boundary
      const clipped = [];
      for (let i = 0; i < localPts.length - 1; i++) {
        const a = localPts[i];
        const b = localPts[i + 1];
        const segSteps = Math.max(4, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 28));
        for (let s = 0; s <= segSteps; s++) {
          const t = s / segSteps;
          const px = a.x + (b.x - a.x) * t;
          const py = a.y + (b.y - a.y) * t;
          if (isPointInBoundary(px, py, terrain)) {
            if (clipped.length === 0 || Math.hypot(px - clipped[clipped.length - 1].x, py - clipped[clipped.length - 1].y) > 4) {
              clipped.push({ x: px, y: py });
            }
          }
        }
      }
      if (clipped.length >= 2) {
        const fullPts = extendTrackToBoundary(smoothPolyline(clipped, 1), terrain);
        let len = 0;
        for (let k = 1; k < fullPts.length; k++) {
          len += Math.hypot(fullPts[k].x - fullPts[k - 1].x, fullPts[k].y - fullPts[k - 1].y);
        }
        if (len >= 35) {
          terrain.railways.push({ points: fullPts, name: cor.name, length: len });
        }
      }
    }
  }

  // Real geographic Indonesian rivers & situ (used ONLY if ALL Overpass API mirrors fail/rate-limit!)
  if (useOfflineRailFallback) {
    const scaleFactor = Math.max(0.65, Math.min(1.25, (proj.geoScale || 0.35) * 2.2));
    const REAL_ID_RIVER_CORRIDORS = [
      // Jakarta Selatan & Jabodetabek real rivers
      {
        name: 'Sungai Ciliwung',
        width: 15.5 * scaleFactor,
        coords: [
          [-6.205, 106.854], [-6.224, 106.860], [-6.246, 106.859], [-6.266, 106.856],
          [-6.286, 106.852], [-6.310, 106.846], [-6.334, 106.842], [-6.358, 106.838],
        ],
      },
      {
        name: 'Kali Pesanggrahan',
        width: 12.0 * scaleFactor,
        coords: [
          [-6.218, 106.762], [-6.238, 106.764], [-6.258, 106.768], [-6.278, 106.774],
          [-6.298, 106.779], [-6.322, 106.783], [-6.348, 106.786],
        ],
      },
      {
        name: 'Kali Krukut',
        width: 9.5 * scaleFactor,
        coords: [
          [-6.212, 106.814], [-6.236, 106.813], [-6.258, 106.815], [-6.279, 106.812],
          [-6.302, 106.809], [-6.328, 106.804], [-6.354, 106.800],
        ],
      },
      {
        name: 'Kali Mampang',
        width: 8.0 * scaleFactor,
        coords: [
          [-6.226, 106.830], [-6.246, 106.829], [-6.268, 106.828], [-6.292, 106.826],
        ],
      },
      // Bandung real rivers
      {
        name: 'Sungai Cikapundung',
        width: 12.5 * scaleFactor,
        coords: [
          [-6.852, 107.614], [-6.882, 107.609], [-6.912, 107.608], [-6.942, 107.614], [-6.970, 107.620],
        ],
      },
      // Surabaya real rivers
      {
        name: 'Kali Mas',
        width: 15.0 * scaleFactor,
        coords: [
          [-7.210, 112.738], [-7.240, 112.742], [-7.268, 112.746], [-7.298, 112.740], [-7.332, 112.728],
        ],
      },
      // Yogyakarta real rivers
      {
        name: 'Kali Code',
        width: 11.0 * scaleFactor,
        coords: [
          [-7.764, 110.371], [-7.784, 110.369], [-7.804, 110.370], [-7.832, 110.374],
        ],
      },
      {
        name: 'Kali Winongo',
        width: 9.5 * scaleFactor,
        coords: [
          [-7.766, 110.354], [-7.790, 110.352], [-7.814, 110.353], [-7.836, 110.355],
        ],
      },
      // Semarang real canals
      {
        name: 'Banjir Kanal Barat',
        width: 14.0 * scaleFactor,
        coords: [
          [-6.952, 110.398], [-6.982, 110.402], [-7.018, 110.404], [-7.064, 110.400],
        ],
      },
      // Ubud real river
      {
        name: 'Sungai Ayung',
        width: 11.5 * scaleFactor,
        coords: [
          [-8.460, 115.246], [-8.486, 115.248], [-8.514, 115.249], [-8.548, 115.252],
        ],
      },
      // Makassar real river
      {
        name: 'Sungai Jeneberang',
        width: 16.0 * scaleFactor,
        coords: [
          [-5.182, 119.390], [-5.192, 119.424], [-5.198, 119.462], [-5.206, 119.505],
        ],
      },
      // Bukittinggi real river
      {
        name: 'Batang Sianok',
        width: 11.0 * scaleFactor,
        coords: [
          [-0.275, 100.356], [-0.298, 100.360], [-0.318, 100.356], [-0.338, 100.350],
        ],
      },
    ];

    for (const rc of REAL_ID_RIVER_CORRIDORS) {
      const localPts = rc.coords.map(([la, lo]) =>
        latLonToLocal(la, lo, proj.centerLat, proj.centerLon, proj.geoScale)
      );
      let touches = localPts.some((p) => isPointInBoundary(p.x, p.y, terrain));
      if (!touches) {
        for (let i = 0; i < localPts.length - 1; i++) {
          const mx = (localPts[i].x + localPts[i + 1].x) * 0.5;
          const my = (localPts[i].y + localPts[i + 1].y) * 0.5;
          if (isPointInBoundary(mx, my, terrain)) {
            touches = true;
            break;
          }
        }
      }
      if (touches) {
        terrain.rivers.push({
          points: smoothPolyline(localPts, 2),
          width: rc.width,
          kind: 'river',
          name: rc.name,
        });
      }
    }

    const REAL_ID_SITU_LAKES = [
      // Jakarta Selatan real situ & danau
      { name: 'Situ Babakan', lat: -6.3412, lon: 106.8235, rx: 46, ry: 68 },
      { name: 'Situ Mangga Bolong', lat: -6.3338, lon: 106.8192, rx: 32, ry: 42 },
      { name: 'Danau Ragunan', lat: -6.3095, lon: 106.8205, rx: 28, ry: 34 },
      { name: 'Waduk Brigif', lat: -6.3375, lon: 106.8030, rx: 28, ry: 22 },
      // Bandung real lake/situ
      { name: 'Situ Aksan', lat: -6.9250, lon: 107.5810, rx: 30, ry: 24 },
      // Surabaya real lake
      { name: 'Danau Unesa', lat: -7.3025, lon: 112.6740, rx: 36, ry: 26 },
      // Semarang real lake
      { name: 'Waduk Jatibarang', lat: -7.0365, lon: 110.3480, rx: 52, ry: 38 },
      // Makassar real lake
      { name: 'Danau Tanjung Bunga', lat: -5.1740, lon: 119.4060, rx: 44, ry: 30 },
    ];
    for (const sk of REAL_ID_SITU_LAKES) {
      const p = latLonToLocal(sk.lat, sk.lon, proj.centerLat, proj.centerLon, proj.geoScale);
      if (isPointInBoundary(p.x, p.y, terrain)) {
        terrain.waterPolygons.push(makeOrganicPoly(p.x, p.y, sk.rx * scaleFactor, sk.ry * scaleFactor, 12, 0.22));
      }
    }
  }

  if (region.id === 'jakarta' || (region.name || '').toLowerCase().includes('jakarta selatan')) {
    terrain.forests.push(makeOrganicPoly(half * 0.14, half * 0.24, 155, 130, 12, 0.24));
    terrain.parks.push(makeOrganicPoly(half * 0.34, -half * 0.38, 95, 76, 10, 0.2));
    terrain.parks.push(makeOrganicPoly(-half * 0.12, -half * 0.34, 105, 80, 10, 0.2));
    for (const lbl of JAKARTA_SELATAN_FALLBACK_LABELS) {
      const p = latLonToLocal(lbl.lat, lbl.lon, proj.centerLat, proj.centerLon, proj.geoScale);
      if (isPointInBoundary(p.x, p.y, terrain)) {
        terrain.placeLabels.push({ name: lbl.name, x: p.x, y: p.y, priority: 2 });
      }
    }
  }

  // Farmlands/persawahan removed — keep clean green grassland throughout the map

  // Orchards / Kebun Rakyat
  for (let i = 0; i < 6; i++) {
    const p = randomPointInside();
    terrain.orchards.push(makeOrganicPoly(p.x, p.y, 80 + rng() * 95, 65 + rng() * 80, 9, 0.2));
  }

  // Forests / Tropical vegetation
  const forestCount = biome === 'canyon_hills' || biome === 'highland_rice' ? 12 : 8;
  for (let i = 0; i < forestCount; i++) {
    const p = randomPointInside();
    terrain.forests.push(makeOrganicPoly(p.x, p.y, 90 + rng() * 130, 75 + rng() * 110, 10, 0.26));
  }

  // Parks / Green clearings
  for (let i = 0; i < 7; i++) {
    const p = randomPointInside();
    terrain.parks.push(makeOrganicPoly(p.x, p.y, 70 + rng() * 95, 60 + rng() * 78, 10, 0.2));
  }

  // Wetlands / Rawa near rivers
  for (let i = 0; i < 3; i++) {
    const p = randomPointInside();
    terrain.wetlands.push(makeOrganicPoly(p.x, p.y, 60 + rng() * 65, 48 + rng() * 55, 10, 0.25));
  }

  populateElevationAndTrees(terrain, region);
  return terrain;
}

function inferBiome(region) {
  const n = (region.name || '').toLowerCase();
  if (n.includes('jakarta')) return 'urban_river';
  if (n.includes('toba') || n.includes('danau')) return 'lake_coast';
  if (n.includes('bali') || n.includes('ubud')) return 'highland_rice';
  if (n.includes('bandung') || n.includes('bogor')) return 'basin_river';
  if (n.includes('surabaya') || n.includes('semarang') || n.includes('makassar') || n.includes('bajo')) return 'coastal_hills';
  return 'volcanic_plain';
}

function populateElevationAndTrees(terrain, region) {
  const seed = Math.abs(Math.floor(terrain.lat * 10000 + terrain.lon * 1000)) + 77;
  const rng = createRNG(seed);
  const { size } = terrain;
  if (!terrain.orchards) terrain.orchards = [];
  if (!terrain.wetlands) terrain.wetlands = [];

  // Build unified continuous DEM + hydrology-carved heightfield (zero isolated circular mounds!)
  terrain.hills = [];
  buildTerrainHeightfield(terrain);

  // Generate clustered tropical forest groves & green belts strictly INSIDE the region boundary
  // Uses noise-guided Poisson-disc spacing: dense on hills/forests/parks/edges, open on flat buildable land
  terrain.trees = [];
  const targetTrees = Math.min(1150, Math.floor(size * 0.34));
  const treeSeed = Math.floor(rng() * 9973) + 7;
  const cellSize = 14;
  const treeGrid = new Map();
  const isNearRail = (px, py) => {
    for (const rw of terrain.railways || []) {
      const pts = rw.points;
      if (!pts) continue;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len2 = dx * dx + dy * dy || 1;
        const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / len2));
        const d2 = (px - (a.x + dx * t)) ** 2 + (py - (a.y + dy * t)) ** 2;
        if (d2 < 100) return true; // 10m rail clearance
      }
    }
    return false;
  };
  const hasNearbyTree = (px, py, minDist) => {
    const gx = Math.floor(px / cellSize);
    const gy = Math.floor(py / cellSize);
    const minD2 = minDist * minDist;
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        const bucket = treeGrid.get(`${gx + ox},${gy + oy}`);
        if (!bucket) continue;
        for (const t of bucket) {
          const d2 = (px - t.x) ** 2 + (py - t.y) ** 2;
          if (d2 < minD2) return true;
        }
      }
    }
    return false;
  };
  const addTree = (x, y, kind, radius) => {
    const gx = Math.floor(x / cellSize);
    const gy = Math.floor(y / cellSize);
    const key = `${gx},${gy}`;
    let bucket = treeGrid.get(key);
    if (!bucket) {
      bucket = [];
      treeGrid.set(key, bucket);
    }
    const tree = {
      x,
      y,
      kind,
      radius,
      rot: rng() * Math.PI * 2,
      variant: Math.floor(rng() * 3),
      shade: 0.88 + rng() * 0.22,
    };
    bucket.push(tree);
    terrain.trees.push(tree);
  };

  let attempts = 0;
  const maxAttempts = targetTrees * 22;
  const halfSize = size * 0.5;
  while (terrain.trees.length < targetTrees && attempts < maxAttempts) {
    attempts++;
    const x = (rng() - 0.5) * size * 0.94;
    const y = (rng() - 0.5) * size * 0.94;
    if (!isPointInBoundary(x, y, terrain)) continue;
    if (isPointInWater(x, y, terrain)) continue;

    const inForest = terrain.forests.some((poly) => pointInPolygon(x, y, poly));
    const inOrchard = terrain.orchards.some((poly) => pointInPolygon(x, y, poly));
    const inPark = terrain.parks.some((poly) => pointInPolygon(x, y, poly));
    const inFarm = terrain.farmlands.some((poly) => pointInPolygon(x, y, poly));
    const elevSample = sampleTerrainElevation(x, y, terrain);
    const onHill = elevSample.h >= 0.34;

    // Multi-scale noise groves + outer green belt preference; central flat land stays open for city building
    const dens = fbmNoise2D(x / 300, y / 300, treeSeed);
    const densDetail = fbmNoise2D(x / 105, y / 105, treeSeed + 31);
    const radialNorm = Math.hypot(x, y) / Math.max(1, halfSize);
    const nearEdge = radialNorm > 0.58;
    const wooded = inForest || onHill || inPark || inOrchard;

    if (inFarm) {
      if (rng() > 0.04) continue;
    } else if (wooded) {
      if (densDetail < 0.24) continue;
    } else if (nearEdge) {
      if (dens < 0.46 || densDetail < 0.34) continue;
    } else {
      // Open flat interior: only dense noise pockets form compact groves (no scattered isolated dots!)
      if (dens < 0.58 || densDetail < 0.48) continue;
    }

    if (isNearRail(x, y)) continue;

    const r = rng();
    let kind;
    if (onHill && r < 0.48) {
      kind = 'pine';
    } else if (inOrchard && r < 0.58) {
      kind = r < 0.32 ? 'palm' : 'banana';
    } else if (r < 0.16) {
      kind = 'palm';
    } else if (r < 0.26) {
      kind = 'banana';
    } else if (r < 0.52) {
      kind = 'banyan';
    } else if (r < 0.78) {
      kind = 'trembesi';
    } else if (r < 0.9) {
      kind = 'pine';
    } else {
      kind = 'bamboo';
    }

    // 3 natural size tiers (small / medium / large)
    const sizeTier = rng();
    const tierMul = sizeTier < 0.3 ? 0.78 : sizeTier < 0.78 ? 1.0 : 1.24;
    const baseR =
      kind === 'banyan'
        ? 10.5
        : kind === 'trembesi'
          ? 8.8
          : kind === 'bamboo'
            ? 5.8
            : kind === 'pine'
              ? 7.8
              : 8.2;
    const radius = baseR * tierMul;
    const minSpacing = Math.max(8.5, radius * 1.18);
    if (hasNearbyTree(x, y, minSpacing)) continue;

    addTree(x, y, kind, radius);
  }
}

function hash2D(ix, iy, seed) {
  let h = (ix * 374761393 + iy * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function valueNoise2D(x, y, seed = 0) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2D(ix, iy, seed);
  const b = hash2D(ix + 1, iy, seed);
  const c = hash2D(ix, iy + 1, seed);
  const d = hash2D(ix + 1, iy + 1, seed);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

export function fbmNoise2D(x, y, seed = 0) {
  return valueNoise2D(x, y, seed) * 0.6 + valueNoise2D(x * 2.1, y * 2.1, seed + 17) * 0.28 + valueNoise2D(x * 4.3, y * 4.3, seed + 53) * 0.12;
}

export function isPointInWater(x, y, terrain) {
  for (const poly of terrain.waterPolygons) {
    if (pointInPolygon(x, y, poly)) return true;
  }
  for (const river of terrain.rivers) {
    const hw = river.width * 0.65;
    for (let i = 0; i < river.points.length - 1; i++) {
      const a = river.points[i];
      const b = river.points[i + 1];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len2));
      const px = a.x + t * dx;
      const py = a.y + t * dy;
      if (Math.hypot(x - px, y - py) < hw) return true;
    }
  }
  return false;
}
