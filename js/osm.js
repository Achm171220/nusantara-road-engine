// OpenStreetMap terrain loader (STRICTLY NO ROADS/HIGHWAYS!)
// Supports Nominatim search, multi-mirror Overpass API (ways + multipolygon relations),
// Chaikin curve smoothing, optional real elevation grid (DEM), and realistic Indonesian fallback.

import { createRNG, pointInPolygon } from './geometry.js';

const METERS_PER_DEG_LAT = 111320;
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];

export function latLonToLocal(lat, lon, centerLat, centerLon) {
  const cosLat = Math.cos((centerLat * Math.PI) / 180);
  return {
    x: (lon - centerLon) * METERS_PER_DEG_LAT * cosLat,
    y: -(lat - centerLat) * METERS_PER_DEG_LAT, // north is -y on canvas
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
  // Strip duplicate closing vertex if present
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
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=6&countrycodes=id&q=${encodeURIComponent(trimmed)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const data = await res.json();
    return data.map((item) => ({
      name: item.display_name.split(',').slice(0, 2).join(', '),
      fullName: item.display_name,
      lat: parseFloat(item.lat),
      lon: parseFloat(item.lon),
    }));
  } catch {
    return [];
  }
}

/**
 * Fetch real elevation grid (DEM) via Open-Meteo Elevation API (free, CORS-enabled).
 * Returns { gridSize, values, min, max } or null if offline.
 */
async function fetchElevationGrid(region, size) {
  const gridSize = 7; // 49 points in one fast request
  const half = size * 0.5;
  const cosLat = Math.cos((region.lat * Math.PI) / 180);
  const lats = [];
  const lons = [];

  for (let r = 0; r < gridSize; r++) {
    const ny = (r / (gridSize - 1)) * 2 - 1; // -1 (north) to +1 (south)
    const lat = region.lat - (ny * half) / METERS_PER_DEG_LAT;
    for (let c = 0; c < gridSize; c++) {
      const nx = (c / (gridSize - 1)) * 2 - 1;
      const lon = region.lon + (nx * half) / (METERS_PER_DEG_LAT * cosLat);
      lats.push(lat.toFixed(5));
      lons.push(lon.toFixed(5));
    }
  }

  try {
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats.join(',')}&longitude=${lons.join(',')}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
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
    return { gridSize, values: data.elevation, min, max };
  } catch {
    return null;
  }
}

/**
 * Load terrain-only geographic data for a chosen region.
 * Queries ONLY natural/waterway/landuse/leisure features (ways + multipolygon relations) from OSM.
 * NEVER queries or includes highway/railway/road features!
 */
export async function loadRegionTerrain(region, onStatus) {
  const size = region.size || 2400;
  const half = size * 0.5;
  const cosLat = Math.cos((region.lat * Math.PI) / 180);
  const dLat = half / METERS_PER_DEG_LAT;
  const dLon = half / (METERS_PER_DEG_LAT * cosLat);

  const south = region.lat - dLat;
  const north = region.lat + dLat;
  const west = region.lon - dLon;
  const east = region.lon + dLon;

  if (onStatus) onStatus('Memuat peta bentang alam OpenStreetMap (tanpa jalan)...');

  // STRICT Overpass query: ways + relations for water, rivers, riverbanks, forests, farmlands, parks, beaches, coastlines.
  // ZERO highway, railway, aeroway, or transport paths!
  const overpassQuery = `
    [out:json][timeout:12];
    (
      way["natural"~"water|wood|scrub|grassland|wetland|beach|sand|coastline|heath"](${south},${west},${north},${east});
      relation["natural"~"water|wood|wetland"](${south},${west},${north},${east});
      way["waterway"~"river|riverbank|stream|canal|drain"](${south},${west},${north},${east});
      relation["waterway"="riverbank"](${south},${west},${north},${east});
      way["landuse"~"forest|farmland|paddy|meadow|grass|orchard|village_green|reservoir|basin|recreation_ground|aquaculture|pond|residential"](${south},${west},${north},${east});
      relation["landuse"~"forest|farmland|orchard|meadow|reservoir|grass|village_green|residential"](${south},${west},${north},${east});
      way["leisure"~"park|garden|nature_reserve|golf_course"](${south},${west},${north},${east});
    );
    out geom;
  `;

  // Kick off real DEM elevation lookup in parallel (non-blocking)
  const demPromise = fetchElevationGrid(region, size);

  for (let i = 0; i < OVERPASS_ENDPOINTS.length; i++) {
    const endpoint = OVERPASS_ENDPOINTS[i];
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7500);
      const res = await fetch(endpoint, {
        method: 'POST',
        body: 'data=' + encodeURIComponent(overpassQuery),
        signal: controller.signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      clearTimeout(timer);

      if (res.ok) {
        const data = await res.json();
        const parsed = parseOverpassTerrain(data, region, size);
        const featureCount =
          parsed.waterPolygons.length +
          parsed.rivers.length +
          parsed.forests.length +
          parsed.farmlands.length +
          parsed.parks.length +
          parsed.villageZones.length;

        if (featureCount > 0) {
          if (onStatus) onStatus('Menghaluskan kontur & topografi OpenStreetMap...');
          const dem = await demPromise;
          parsed.dem = dem;
          populateElevationAndTrees(parsed, region);
          return parsed;
        }
      }
    } catch {
      // Try next Overpass mirror
    }
  }

  if (onStatus) onStatus('Menggunakan rekonstruksi topografi lokal wilayah Nusantara...');
  const dem = await demPromise;
  const fallback = generateIndonesianTerrain(region, size);
  fallback.dem = dem;
  return fallback;
}

/**
 * Stitch outer member ways of an OSM multipolygon relation into closed rings.
 */
function stitchRelationRings(members, centerLat, centerLon) {
  const rawWays = [];
  for (const m of members || []) {
    if (m.type !== 'way' || !m.geometry || m.geometry.length < 2) continue;
    if (m.role && m.role !== 'outer' && m.role !== '') continue;
    rawWays.push(m.geometry.map((g) => latLonToLocal(g.lat, g.lon, centerLat, centerLon)));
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
        if (Math.hypot(tail.x - wStart.x, tail.y - wStart.y) < 5) {
          chain = chain.concat(w.slice(1));
          used[j] = true;
          extended = true;
          break;
        }
        if (Math.hypot(tail.x - wEnd.x, tail.y - wEnd.y) < 5) {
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
  const smoothed = smoothPolygon(pts, 1);
  if (smoothed.length < 3) return;

  if (
    tags.natural === 'water' ||
    tags.natural === 'wetland' ||
    tags.waterway === 'riverbank' ||
    tags.landuse === 'reservoir' ||
    tags.landuse === 'basin' ||
    tags.landuse === 'pond' ||
    tags.landuse === 'aquaculture'
  ) {
    terrain.waterPolygons.push(smoothed);
  } else if (tags.natural === 'wood' || tags.landuse === 'forest' || tags.natural === 'scrub') {
    terrain.forests.push(smoothed);
  } else if (tags.landuse === 'farmland' || tags.landuse === 'paddy' || tags.landuse === 'orchard' || tags.landuse === 'meadow') {
    terrain.farmlands.push(smoothed);
  } else if (
    tags.leisure === 'park' ||
    tags.leisure === 'garden' ||
    tags.leisure === 'nature_reserve' ||
    tags.leisure === 'golf_course' ||
    tags.landuse === 'grass' ||
    tags.landuse === 'village_green' ||
    tags.landuse === 'recreation_ground' ||
    tags.natural === 'grassland' ||
    tags.natural === 'heath'
  ) {
    terrain.parks.push(smoothed);
  } else if (tags.natural === 'beach' || tags.natural === 'sand') {
    terrain.beaches.push(smoothed);
  } else if (tags.landuse === 'residential') {
    terrain.villageZones.push(smoothed);
  }
}

function parseOverpassTerrain(osmData, region, size) {
  const terrain = {
    source: 'OpenStreetMap (OSM)',
    regionName: region.name,
    lat: region.lat,
    lon: region.lon,
    size,
    half: size * 0.5,
    waterPolygons: [],
    rivers: [],
    forests: [],
    farmlands: [],
    parks: [],
    beaches: [],
    villageZones: [],
    hills: [],
    trees: [],
    dem: null,
  };

  for (const el of osmData.elements || []) {
    const tags = el.tags || {};
    // Extra safety guard: NEVER include any road, highway, path, railway, or route
    if (tags.highway || tags.railway || tags.aeroway || tags.route) continue;

    if (el.type === 'relation' && el.members) {
      const rings = stitchRelationRings(el.members, region.lat, region.lon);
      for (const ring of rings) {
        classifyPolygon(terrain, tags, ring);
      }
      continue;
    }

    if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) continue;
    const pts = el.geometry.map((g) => latLonToLocal(g.lat, g.lon, region.lat, region.lon));
    const isClosed =
      pts.length >= 4 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 18;

    if (tags.waterway && ['river', 'stream', 'canal', 'drain'].includes(tags.waterway)) {
      const width = tags.waterway === 'river' ? 24 : tags.waterway === 'canal' ? 13 : 7;
      terrain.rivers.push({ points: smoothPolyline(pts, 1), width });
    } else if (isClosed) {
      classifyPolygon(terrain, tags, pts);
    }
  }

  return terrain;
}

/**
 * Generates realistic, road-free Indonesian geographic terrain matching the chosen region's
 * coordinates and biome with Chaikin-smoothed organic rivers, rice paddies, forests, coasts & hills.
 */
export function generateIndonesianTerrain(region, size = 2400) {
  const half = size * 0.5;
  const seed = Math.abs(Math.floor(region.lat * 10000 + region.lon * 1000));
  const rng = createRNG(seed || 12345);
  const biome = region.biome || inferBiome(region);

  const terrain = {
    source: 'Topografi Nusantara (Mode Cepat)',
    regionName: region.name,
    lat: region.lat,
    lon: region.lon,
    size,
    half,
    waterPolygons: [],
    rivers: [],
    forests: [],
    farmlands: [],
    parks: [],
    beaches: [],
    villageZones: [],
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

  function makeRiver(startX, startY, endX, endY, width, amp = 175) {
    const pts = [];
    const steps = 20;
    const dx = endX - startX;
    const dy = endY - startY;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const freq = 1.5 + rng() * 1.3;
    const phase = rng() * Math.PI * 2;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const wave = Math.sin(t * Math.PI * 2 * freq + phase) * amp * Math.sin(t * Math.PI);
      const wave2 = Math.cos(t * Math.PI * 4.2 + phase) * amp * 0.22;
      pts.push({
        x: startX + dx * t + nx * (wave + wave2),
        y: startY + dy * t + ny * (wave + wave2),
      });
    }
    terrain.rivers.push({ points: smoothPolyline(pts, 2), width });
  }

  // Coastal / Lake features based on region biome
  if (biome === 'lake_coast' || biome === 'coastal_islands') {
    const lakePts = makeOrganicPoly(-half * 0.55, -half * 0.1, half * 0.65, half * 0.72, 16, 0.2);
    terrain.waterPolygons.push(lakePts);
    terrain.beaches.push(makeOrganicPoly(-half * 0.55, -half * 0.1, half * 0.69, half * 0.76, 16, 0.2));
    makeRiver(half * 0.9, -half * 1.05, -half * 0.1, -half * 0.15, 26, 115);
  } else if (biome === 'delta_coast' || biome === 'coastal_plain' || biome === 'coastal_hills') {
    const coastEdge = [];
    for (let i = 12; i >= 0; i--) {
      const x = -half * 1.15 + (i / 12) * size * 1.15;
      const y = -half * 0.62 + Math.sin(i * 0.65 + rng()) * 105;
      coastEdge.push({ x, y });
    }
    const smoothCoast = smoothPolyline(coastEdge, 2);
    const coastPoly = [
      { x: -half * 1.15, y: -half * 1.15 },
      { x: half * 1.15, y: -half * 1.15 },
      { x: half * 1.15, y: smoothCoast[0].y },
      ...smoothCoast,
      { x: -half * 1.15, y: smoothCoast[smoothCoast.length - 1].y },
    ];
    terrain.waterPolygons.push(coastPoly);
    const beachBack = smoothCoast.map((p) => ({ x: p.x, y: p.y + 36 }));
    terrain.beaches.push([...smoothCoast, ...beachBack.reverse()]);
    makeRiver(-half * 0.3, half * 1.1, 0, -half * 0.58, 38, 140);
    makeRiver(half * 0.55, half * 1.05, half * 0.35, -half * 0.5, 18, 85);
  } else {
    makeRiver(-half * 1.05, -half * 0.35, half * 1.05, half * 0.42, 30, 195);
    if (rng() > 0.25 && terrain.rivers.length > 0) {
      const mainPts = terrain.rivers[0].points;
      const confluence = mainPts[Math.floor(mainPts.length * 0.45)];
      makeRiver(half * 0.18, -half * 1.05, confluence.x, confluence.y, 16, 90);
    }
    const lx = (rng() - 0.5) * size * 0.55;
    const ly = (rng() - 0.5) * size * 0.55;
    terrain.waterPolygons.push(makeOrganicPoly(lx, ly, 110 + rng() * 85, 85 + rng() * 70, 14, 0.24));
    // Secondary natural situ / embung for authentic Indonesian landscape
    const s2x = (rng() > 0.5 ? 1 : -1) * (size * 0.22 + rng() * size * 0.14);
    const s2y = (rng() > 0.5 ? 1 : -1) * (size * 0.2 + rng() * size * 0.14);
    terrain.waterPolygons.push(makeOrganicPoly(s2x, s2y, 65 + rng() * 55, 52 + rng() * 45, 12, 0.26));
  }

  // Rice paddies / Farmlands (persawahan)
  const farmCount = biome === 'highland_rice' || biome === 'volcanic_plain' ? 14 : 9;
  for (let i = 0; i < farmCount; i++) {
    const cx = (rng() - 0.5) * size * 0.88;
    const cy = (rng() - 0.5) * size * 0.88;
    const rx = 110 + rng() * 165;
    const ry = 85 + rng() * 130;
    terrain.farmlands.push(makeOrganicPoly(cx, cy, rx, ry, 8, 0.18));
  }

  // Orchards / Kebun & Perkebunan Rakyat
  terrain.orchards = [];
  for (let i = 0; i < 6; i++) {
    const cx = (rng() - 0.5) * size * 0.84;
    const cy = (rng() - 0.5) * size * 0.84;
    terrain.orchards.push(makeOrganicPoly(cx, cy, 85 + rng() * 110, 70 + rng() * 90, 9, 0.2));
  }

  // Forests / Tropical vegetation (hutan tropis)
  const forestCount = biome === 'canyon_hills' || biome === 'highland_rice' ? 12 : 8;
  for (let i = 0; i < forestCount; i++) {
    const cx = (rng() - 0.5) * size * 0.92;
    const cy = (rng() - 0.5) * size * 0.92;
    const rx = 95 + rng() * 150;
    const ry = 80 + rng() * 125;
    terrain.forests.push(makeOrganicPoly(cx, cy, rx, ry, 10, 0.26));
  }

  // Parks / Green clearings (taman & padang hijau)
  for (let i = 0; i < 7; i++) {
    const cx = (rng() - 0.5) * size * 0.78;
    const cy = (rng() - 0.5) * size * 0.78;
    terrain.parks.push(makeOrganicPoly(cx, cy, 75 + rng() * 105, 65 + rng() * 85, 10, 0.2));
  }

  populateElevationAndTrees(terrain, region);
  return terrain;
}

function inferBiome(region) {
  const n = (region.name || '').toLowerCase();
  if (n.includes('toba') || n.includes('danau')) return 'lake_coast';
  if (n.includes('bali') || n.includes('ubud')) return 'highland_rice';
  if (n.includes('bandung') || n.includes('bogor')) return 'basin_river';
  if (n.includes('surabaya') || n.includes('semarang') || n.includes('makassar') || n.includes('bajo')) return 'coastal_hills';
  return 'volcanic_plain';
}

function populateElevationAndTrees(terrain, region) {
  const seed = Math.abs(Math.floor(region.lat * 10000 + region.lon * 1000)) + 77;
  const rng = createRNG(seed);
  const { size } = terrain;
  if (!terrain.orchards) terrain.orchards = [];

  // Smooth organic multi-tier hill ridge contours (wavy polygons instead of plain ellipses!)
  terrain.hills = [];
  const hasRealDemRelief = terrain.dem && terrain.dem.max - terrain.dem.min > 12;
  if (!hasRealDemRelief) {
    const hillCount = 6 + Math.floor(rng() * 3);
    for (let i = 0; i < hillCount; i++) {
      const cx = (rng() - 0.5) * size * 0.86;
      const cy = (rng() - 0.5) * size * 0.86;
      if (isPointInWater(cx, cy, terrain)) continue;
      const rx = 155 + rng() * 230;
      const ry = 125 + rng() * 195;
      const levels = 3 + Math.floor(rng() * 2);
      const angle = rng() * Math.PI;
      const lobes = 10;
      const lobeScales = [];
      for (let k = 0; k < lobes; k++) lobeScales.push(0.84 + rng() * 0.32);

      const rings = [];
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      for (let lvl = 0; lvl < levels; lvl++) {
        const frac = 1 - lvl / (levels + 0.35);
        const pts = [];
        for (let k = 0; k < lobes; k++) {
          const a = (k / lobes) * Math.PI * 2;
          const lx = Math.cos(a) * rx * frac * lobeScales[k];
          const ly = Math.sin(a) * ry * frac * lobeScales[k];
          pts.push({
            x: cx + lx * cosA - ly * sinA,
            y: cy + lx * sinA + ly * cosA,
          });
        }
        rings.push(smoothPolygon(pts, 1));
      }
      terrain.hills.push({ cx, cy, rx, ry, levels, angle, rings });
    }
  }

  // Generate 6 distinct Indonesian tropical tree species
  // (kelapa/palm, pisang/banana, beringin/banyan, trembesi, cemara bukit/pine, rumpun bambu/bamboo)
  terrain.trees = [];
  const targetTrees = Math.min(540, Math.floor(size * 0.21));
  let attempts = 0;
  while (terrain.trees.length < targetTrees && attempts < targetTrees * 4) {
    attempts++;
    const x = (rng() - 0.5) * size * 0.96;
    const y = (rng() - 0.5) * size * 0.96;
    if (isPointInWater(x, y, terrain)) continue;

    const inForest = terrain.forests.some((poly) => pointInPolygon(x, y, poly));
    const inOrchard = terrain.orchards.some((poly) => pointInPolygon(x, y, poly));
    const inFarm = terrain.farmlands.some((poly) => pointInPolygon(x, y, poly));
    const inVillage = (terrain.villageZones || []).some((poly) => pointInPolygon(x, y, poly));
    const onHill = terrain.hills.some((h) => h.rings && h.rings[0] && pointInPolygon(x, y, h.rings[0]));

    if (inFarm && rng() > 0.06) continue;
    if (inVillage && rng() > 0.16) continue;
    if (!inForest && !inOrchard && !onHill && rng() > 0.34) continue;

    const r = rng();
    let kind;
    if (onHill && r < 0.45) {
      kind = 'pine'; // Cemara / Pinus Bukit
    } else if (inOrchard && r < 0.55) {
      kind = r < 0.3 ? 'palm' : 'banana';
    } else if (r < 0.2) {
      kind = 'palm'; // Kelapa
    } else if (r < 0.33) {
      kind = 'banana'; // Pisang
    } else if (r < 0.54) {
      kind = 'banyan'; // Beringin Rindang
    } else if (r < 0.78) {
      kind = 'trembesi'; // Trembesi / Mahoni
    } else if (r < 0.89) {
      kind = 'pine'; // Cemara
    } else {
      kind = 'bamboo'; // Rumpun Bambu & Semak
    }

    const radius =
      kind === 'banyan'
        ? 9.5 + rng() * 6.5
        : kind === 'trembesi'
          ? 7.5 + rng() * 5.5
          : kind === 'bamboo'
            ? 4.5 + rng() * 3.5
            : kind === 'pine'
              ? 6.5 + rng() * 4.5
              : 7.5 + rng() * 5;

    terrain.trees.push({
      x,
      y,
      kind,
      radius,
      rot: rng() * Math.PI * 2,
      shade: 0.86 + rng() * 0.26,
    });
  }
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
