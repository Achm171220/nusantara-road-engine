// High-FPS Canvas 2D Renderer for Nusantara Road Engine
// Features:
// - Single unified camera transform (ZERO parallax across all layers)
// - Offscreen cached terrain canvas (water, coast, rice paddies, forests, hills, contours)
// - Cached subtle asphalt noise pattern
// - Dynamic road layering: underpass (-1) -> ground (0) -> flyover (+1 with grounded shadow)
// - Roundabouts with lush tropical central islands
// - Detailed Indonesian vehicles with shadows, windshields, brake lights, and blinking turn signals

import { TERRAIN_COLORS, ROAD_TYPES, LANE_WIDTH } from './constants.js';
import { quadPoint, quadNormal, quadTangent, quadLength, dist, adaptiveQuadSteps, findQuadIntersections, pointInPolygon, sampleLUT } from './geometry.js';
import { computeRoadGeometrySpec, computeJunctionArmSetbacks, computeSlipRoadGeometry, computeBottleneckTransition } from './roadGraph.js';
import { computeIndependentSlipGeometry, evaluateSlipAnchor, MIN_ANCHOR_SPACING, computeInterchangeBlueprint } from './slipRoads.js';
import {
  computeRoundaboutSpec,
  evalRoundaboutParam,
  worldToRoundaboutTheta,
  traceRoundaboutClosedContour,
  traceRoundaboutOpenArc,
  computeRoundaboutOuterArcIntervals,
} from './roundaboutGeometry.js';
import { isPointInWater, isPointInBoundary, isCurveInBoundary, isCircleInBoundary, fbmNoise2D } from './osm.js';
import { ZONE_TYPES, SERVICE_TYPES, LANDMARK_TYPES, ROAD_DECOR_TYPES, TERRAIN_BRUSH_TYPES, isServiceType, DENSITY_LEVELS, makeRectPolygon, getZoneAuraSpec, POLLUTION_BY_LEVEL } from './zoning.js';

export class GameRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.terrainCache = null;
    this.terrainCacheMeta = null;
    this._terrainPaintCache = null;
    this._terrainPaintCacheKey = null;
    this._sawahParcels = [];
    this.sawahCuts = [];
    this.showContours = true;
    this.asphaltPattern = null;
    this._interactionKey = null;
    this._lastTerrainKey = null;
    this.clearedTreeSet = new Set();
    this.poofEffects = [];
    this.bridgeSpans = [];
    this.hillEmbankments = [];
    this.roadsidePlots = [];
    this._lastRenderMs = 0;
    this._initPatterns();
  }

  _initPatterns() {
    // 1. Subtle asphalt hotmix grain pattern
    const pCanvas = document.createElement('canvas');
    pCanvas.width = 64;
    pCanvas.height = 64;
    const pCtx = pCanvas.getContext('2d');
    pCtx.fillStyle = 'rgba(255,255,255,0)';
    pCtx.fillRect(0, 0, 64, 64);
    for (let i = 0; i < 240; i++) {
      const x = (i * 29) % 64;
      const y = (i * 47) % 64;
      const alpha = (i % 3 === 0 ? 0.05 : 0.03);
      pCtx.fillStyle = i % 2 === 0 ? `rgba(255,255,255,${alpha})` : `rgba(0,0,0,${alpha})`;
      pCtx.fillRect(x, y, 2, 2);
    }
    this.asphaltPattern = this.ctx.createPattern(pCanvas, 'repeat');

    // 2. Indonesian Residential Interlocking Paving Block (Conblock) pattern
    const pvCanvas = document.createElement('canvas');
    pvCanvas.width = 32;
    pvCanvas.height = 32;
    const pvCtx = pvCanvas.getContext('2d');
    pvCtx.clearRect(0, 0, 32, 32);
    const brickW = 8;
    const brickH = 4;
    for (let row = 0; row < 8; row++) {
      const xOff = (row % 2) * (brickW * 0.5);
      for (let col = -1; col < 5; col++) {
        const bx = col * brickW + xOff;
        const by = row * brickH;
        const shade = ((row * 5 + col * 3) & 3);
        pvCtx.fillStyle =
          shade === 0
            ? 'rgba(255,255,255,0.11)'
            : shade === 1
              ? 'rgba(0,0,0,0.08)'
              : shade === 2
                ? 'rgba(255,255,255,0.05)'
                : 'rgba(0,0,0,0.03)';
        pvCtx.fillRect(bx + 0.5, by + 0.5, brickW - 1, brickH - 1);
        pvCtx.strokeStyle = 'rgba(42, 48, 54, 0.28)';
        pvCtx.lineWidth = 0.6;
        pvCtx.strokeRect(bx + 0.3, by + 0.3, brickW - 0.6, brickH - 0.6);
      }
    }
    this.pavingPattern = this.ctx.createPattern(pvCanvas, 'repeat');

    // 3. Rural Indonesian Dirt / Sirtu Road organic soil & gravel pattern
    const dtCanvas = document.createElement('canvas');
    dtCanvas.width = 64;
    dtCanvas.height = 64;
    const dtCtx = dtCanvas.getContext('2d');
    dtCtx.clearRect(0, 0, 64, 64);
    for (let i = 0; i < 220; i++) {
      const x = (i * 37 + 11) % 64;
      const y = (i * 53 + 7) % 64;
      const sz = i % 5 === 0 ? 3 : 2;
      dtCtx.fillStyle =
        i % 3 === 0
          ? 'rgba(116, 84, 52, 0.16)'
          : i % 3 === 1
            ? 'rgba(218, 194, 156, 0.14)'
            : 'rgba(84, 62, 38, 0.12)';
      dtCtx.fillRect(x, y, sz, sz);
    }
    this.dirtPattern = this.ctx.createPattern(dtCanvas, 'repeat');
  }

  invalidateTerrain() {
    this.terrainCache = null;
    this._treeLayerCache = null;
    this._treeLayerKey = null;
    this._boundaryPath2D = null;
    this._boundaryPathHash = null;
  }

  _getBoundaryPath2D(terrain) {
    if (!terrain || !Array.isArray(terrain.boundaryPolygons) || terrain.boundaryPolygons.length === 0) {
      return null;
    }
    const hash = terrain.boundaryHash || `${terrain.regionName}_${terrain.size}`;
    if (this._boundaryPath2D && this._boundaryPathHash === hash) {
      return this._boundaryPath2D;
    }
    const p = new Path2D();
    for (const poly of terrain.boundaryPolygons) {
      if (!poly || poly.length < 3) continue;
      p.moveTo(poly[0].x, poly[0].y);
      for (let i = 1; i < poly.length; i++) {
        p.lineTo(poly[i].x, poly[i].y);
      }
      p.closePath();
    }
    this._boundaryPath2D = p;
    this._boundaryPathHash = hash;
    return p;
  }

  _traceBoundaryPolygons(ctx, boundaryPolygons) {
    ctx.beginPath();
    for (const poly of boundaryPolygons || []) {
      if (!poly || poly.length < 3) continue;
      ctx.moveTo(poly[0].x, poly[0].y);
      for (let i = 1; i < poly.length; i++) {
        ctx.lineTo(poly[i].x, poly[i].y);
      }
      ctx.closePath();
    }
  }

  _ensureTerrainCache(terrain) {
    if (!terrain) return;
    const cacheHash = terrain.boundaryHash || `${terrain.regionName}_${terrain.size}`;
    if (
      this.terrainCache &&
      this.terrainCacheMeta &&
      this.terrainCacheMeta.cacheHash === cacheHash &&
      this.terrainCacheMeta.showContours === this.showContours
    ) {
      return;
    }

    const res = 2048; // crisp cached terrain bitmap (transparent outside administrative boundary!)
    const off = document.createElement('canvas');
    off.width = res;
    off.height = res;
    const c = off.getContext('2d');

    const scale = res / terrain.size;
    const hasBoundary = Array.isArray(terrain.boundaryPolygons) && terrain.boundaryPolygons.length > 0;

    c.save();
    c.scale(scale, scale);
    c.translate(terrain.half, terrain.half);

    // 1. Soft elevated diorama drop-shadow beneath the real administrative region silhouette
    if (hasBoundary) {
      c.save();
      c.shadowColor = 'rgba(26, 48, 36, 0.24)';
      c.shadowBlur = 24;
      c.shadowOffsetX = 0;
      c.shadowOffsetY = 12;
      this._traceBoundaryPolygons(c, terrain.boundaryPolygons);
      c.fillStyle = TERRAIN_COLORS.grassBase;
      c.fill();
      c.restore();

      // Clip ALL terrain layers strictly to the exact OSM administrative boundary shape!
      c.save();
      this._traceBoundaryPolygons(c, terrain.boundaryPolygons);
      c.clip();
    }

    // 2-4. Classic Nusantara Agrarian Patchwork (neat rectangular rice paddies, oil palm plantations, orchards & dryland fields)
    c.fillStyle = TERRAIN_COLORS.grassBase;
    c.fillRect(-terrain.half, -terrain.half, terrain.size, terrain.size);
    this._drawNusantaraAgrarianPatchwork(c, terrain);

    // 5. Rivers, Canals & Streams (continuous smooth splines with realistic rocky/gravel banks & region-adapted palette)
    const rNameLow = (terrain.regionName || '').toLowerCase();
    const demRelief = terrain.dem ? (terrain.dem.max - terrain.dem.min) : 0;
    const isHighland =
      demRelief > 75 ||
      /bandung|bogor|malang|batu|garut|cianjur|puncak|sukabumi|bukittinggi|toraja|dieng|wonosobo|salatiga|magelang|cimahi/.test(rNameLow);
    const isCoastal =
      /utara|pesisir|pantai|bali|denpasar|badung|surabaya|semarang|makassar|manado|balikpapan|batam|padang|kupang|ambon/.test(rNameLow);

    // Region-adapted rock & shoreline palettes (highland volcanic andesite vs lowland river cobbles vs coastal warm coral/sandstone)
    const bankOuterCol = isHighland ? '#7d8a68' : isCoastal ? '#c8ba98' : TERRAIN_COLORS.riverBankOuter;
    const bankInnerCol = isHighland ? '#948d7a' : isCoastal ? '#d4c49c' : TERRAIN_COLORS.riverBank;
    const rockPalette = isHighland
      ? ['#575b58', '#6b706c', '#7d817c', '#4c514f', '#898b83']
      : isCoastal
        ? ['#a89b82', '#8f8674', '#b8ab92', '#7a7568', '#c6ba9f']
        : ['#747771', '#8a897e', '#636762', '#9b9687', '#7f8179'];
    const rockHighlight = isHighland ? 'rgba(218, 224, 214, 0.34)' : 'rgba(246, 240, 224, 0.36)';

    // Deterministic fast hash for natural shoreline rock & sediment placement
    const shoreHash = (a, b) => {
      const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453123;
      return s - Math.floor(s);
    };

    const drawShoreRock = (rx, ry, rad, ang, seed) => {
      const col = rockPalette[Math.floor(seed * rockPalette.length) % rockPalette.length];
      c.save();
      c.translate(rx, ry);
      c.rotate(ang);
      // Soft SE grounded shadow (consistent top-left light)
      c.fillStyle = 'rgba(20, 32, 26, 0.24)';
      c.beginPath();
      c.ellipse(rad * 0.22, rad * 0.26, rad * 1.05, rad * 0.72, 0, 0, Math.PI * 2);
      c.fill();
      // Faceted organic river boulder / pebble
      c.fillStyle = col;
      c.beginPath();
      c.moveTo(-rad, -rad * 0.12);
      c.lineTo(-rad * 0.55, -rad * 0.68);
      c.lineTo(rad * 0.35, -rad * 0.64);
      c.lineTo(rad * 0.96, -rad * 0.08);
      c.lineTo(rad * 0.62, rad * 0.62);
      c.lineTo(-rad * 0.45, rad * 0.58);
      c.closePath();
      c.fill();
      // Sunlit NW facet highlight
      c.fillStyle = rockHighlight;
      c.beginPath();
      c.ellipse(-rad * 0.24, -rad * 0.22, rad * 0.44, rad * 0.24, -0.35, 0, Math.PI * 2);
      c.fill();
      c.restore();
    };

    const drawRiparianTuft = (tx, ty, rad, seed) => {
      c.fillStyle = seed > 0.5 ? 'rgba(66, 108, 56, 0.72)' : 'rgba(84, 126, 66, 0.68)';
      c.beginPath();
      c.arc(tx, ty, rad, 0, Math.PI * 2);
      c.arc(tx + rad * 0.75, ty - rad * 0.25, rad * 0.72, 0, Math.PI * 2);
      c.arc(tx - rad * 0.6, ty + rad * 0.3, rad * 0.65, 0, Math.PI * 2);
      c.fill();
    };

    //    Pass A: Outer riparian transition + sandy/gravel riverbank contour on both sides
    for (const river of terrain.rivers || []) {
      if (!river.points || river.points.length < 2) continue;
      const rw = Math.max(4.5, river.width || 10);
      c.lineCap = 'round';
      c.lineJoin = 'round';
      this._traceSmoothLine(c, river.points);
      c.strokeStyle = 'rgba(72, 108, 58, 0.28)';
      c.lineWidth = rw + 11.0;
      c.stroke();
      c.strokeStyle = bankOuterCol;
      c.lineWidth = rw + 7.6;
      c.stroke();
      c.strokeStyle = bankInnerCol;
      c.lineWidth = rw + 4.4;
      c.stroke();
    }

    //    Pass B: Natural water depth gradient (shallow turquoise -> mid river blue -> deep center)
    for (const river of terrain.rivers || []) {
      if (!river.points || river.points.length < 2) continue;
      const rw = Math.max(4.5, river.width || 10);
      c.lineCap = 'round';
      c.lineJoin = 'round';
      this._traceSmoothLine(c, river.points);
      c.strokeStyle = TERRAIN_COLORS.waterEdge;
      c.lineWidth = rw + 1.5;
      c.stroke();
      c.strokeStyle = TERRAIN_COLORS.waterShallow;
      c.lineWidth = rw * 0.96;
      c.stroke();
      c.strokeStyle = TERRAIN_COLORS.water;
      c.lineWidth = rw * 0.72;
      c.stroke();
      c.strokeStyle = TERRAIN_COLORS.waterDeep;
      c.lineWidth = Math.max(2.0, rw * 0.38);
      c.stroke();
    }

    //    Pass C: Natural riverbank gravel speckles, clustered river boulders & riparian reeds along BOTH banks
    for (let ri = 0; ri < (terrain.rivers || []).length; ri++) {
      const river = terrain.rivers[ri];
      const pts = river.points;
      if (!pts || pts.length < 2) continue;
      const rw = Math.max(4.5, river.width || 10);
      let acc = 0;
      for (let k = 0; k < pts.length - 1; k++) {
        const a = pts[k];
        const b = pts[k + 1];
        const segLen = Math.hypot(b.x - a.x, b.y - a.y);
        if (segLen < 0.5) continue;
        const dx = (b.x - a.x) / segLen;
        const dy = (b.y - a.y) / segLen;
        const nx = -dy;
        const ny = dx;
        const step = 4.5;
        let d = (step - (acc % step)) % step;
        while (d < segLen) {
          const px = a.x + dx * d;
          const py = a.y + dy * d;
          const h1 = shoreHash(px * 0.13 + ri, py * 0.17);
          const h2 = shoreHash(px * 0.29, py * 0.23 + ri);
          for (const side of [-1, 1]) {
            const hs = side === -1 ? h1 : h2;
            const bankOff = rw * 0.5 + 1.2 + hs * 2.5;
            const bx = px + nx * side * bankOff;
            const by = py + ny * side * bankOff;
            if (hs > 0.58) {
              // Clustered river rocks / cobbles
              const rSize = (isHighland ? 1.55 : 1.15) + (hs - 0.58) * 3.8;
              drawShoreRock(bx, by, rSize, hs * Math.PI * 2, hs);
              if (hs > 0.78) {
                const subAng = hs * 19.3;
                drawShoreRock(
                  bx + Math.cos(subAng) * (rSize * 1.15),
                  by + Math.sin(subAng) * (rSize * 1.15),
                  rSize * 0.62,
                  subAng,
                  (hs * 1.7) % 1
                );
              }
            } else if (hs < 0.24) {
              // Riparian grass / reeds tucked along the outer edge
              drawRiparianTuft(
                px + nx * side * (rw * 0.5 + 3.0 + hs * 4.0),
                py + ny * side * (rw * 0.5 + 3.0 + hs * 4.0),
                1.2 + hs * 2.4,
                hs * 3.1
              );
            } else {
              // Subtle bank gravel / pebble grain
              c.fillStyle = hs > 0.41 ? 'rgba(92, 86, 74, 0.32)' : 'rgba(232, 222, 198, 0.36)';
              c.beginPath();
              c.arc(bx, by, 0.75 + (hs % 0.15) * 4.0, 0, Math.PI * 2);
              c.fill();
            }
          }
          d += step;
        }
        acc += segLen;
      }
    }

    // 6. Lakes, Situ, Waduk & Coastal Water polygons (rocky/sandy shoreline + stepped bathymetry + riparian tufts)
    for (let wi = 0; wi < (terrain.waterPolygons || []).length; wi++) {
      const poly = terrain.waterPolygons[wi];
      if (!poly || poly.length < 3) continue;

      // Soft outer riparian green rim + earthy/sandy shoreline collar
      this._traceSmoothPoly(c, poly);
      c.lineJoin = 'round';
      c.strokeStyle = 'rgba(72, 108, 58, 0.26)';
      c.lineWidth = 10.5;
      c.stroke();
      c.strokeStyle = bankOuterCol;
      c.lineWidth = 6.8;
      c.stroke();
      c.strokeStyle = bankInnerCol;
      c.lineWidth = 4.2;
      c.stroke();
      c.fillStyle = TERRAIN_COLORS.waterShallow;
      c.fill();

      // Stepped natural lake bathymetry clipped strictly inside the polygon
      c.save();
      c.clip();
      this._traceSmoothPoly(c, poly);
      c.fillStyle = TERRAIN_COLORS.waterDeep;
      c.fill();
      c.strokeStyle = TERRAIN_COLORS.water;
      c.lineWidth = 18;
      c.stroke();
      c.strokeStyle = TERRAIN_COLORS.waterShallow;
      c.lineWidth = 7.5;
      c.stroke();
      c.strokeStyle = TERRAIN_COLORS.waterEdge;
      c.lineWidth = 2.6;
      c.stroke();
      // Subtle shallow shoreline foam / wet rim
      c.strokeStyle = 'rgba(232, 248, 255, 0.28)';
      c.lineWidth = 1.0;
      c.stroke();
      c.restore();

      // Natural boulders, pebbles & shoreline reeds around the perimeter of every situ/danau
      for (let k = 0; k < poly.length; k++) {
        const a = poly[k];
        const b = poly[(k + 1) % poly.length];
        const segLen = Math.hypot(b.x - a.x, b.y - a.y);
        if (segLen < 1.5) continue;
        const dx = (b.x - a.x) / segLen;
        const dy = (b.y - a.y) / segLen;
        // Outward normal (pick whichever side is outside the lake polygon!)
        let nx = -dy;
        let ny = dx;
        const midX = (a.x + b.x) * 0.5;
        const midY = (a.y + b.y) * 0.5;
        if (pointInPolygon(midX + nx * 2.5, midY + ny * 2.5, poly)) {
          nx = -nx;
          ny = -ny;
        }
        const step = 6.5;
        for (let d = 1.5; d < segLen; d += step) {
          const px = a.x + dx * d;
          const py = a.y + dy * d;
          const h = shoreHash(px * 0.19 + wi, py * 0.21);
          const off = 0.9 + h * 2.4;
          const rx = px + nx * off;
          const ry = py + ny * off;
          if (h > 0.52) {
            const rad = (isHighland ? 1.7 : 1.3) + (h - 0.52) * 3.6;
            drawShoreRock(rx, ry, rad, h * Math.PI * 2, h);
            if (h > 0.76) {
              drawShoreRock(
                rx + dx * rad * 1.15 + nx * 0.6,
                ry + dy * rad * 1.15 + ny * 0.6,
                rad * 0.64,
                h * 9.7,
                (h * 1.9) % 1
              );
            }
          } else if (h < 0.26) {
            drawRiparianTuft(px + nx * (2.6 + h * 4.5), py + ny * (2.6 + h * 4.5), 1.4 + h * 2.2, h * 3.3);
          } else {
            c.fillStyle = h > 0.39 ? 'rgba(98, 92, 78, 0.32)' : 'rgba(235, 224, 198, 0.38)';
            c.beginPath();
            c.arc(rx, ry, 0.8 + (h % 0.14) * 4.5, 0, Math.PI * 2);
            c.fill();
          }
        }
      }
    }

    if (hasBoundary) {
      c.restore(); // End administrative boundary clip (border itself is drawn at Layer 7!)
    }

    c.restore();

    this.terrainCache = off;
    this.terrainCacheMeta = {
      cacheHash,
      showContours: this.showContours,
    };
  }

  /**
   * Sample normalized height [0..1+] from cached continuous heightfield at world (x, y).
   */
  _sampleHeightfield(x, y) {
    const hf = this._heightfield;
    if (!hf) return 0;
    const fx = ((x + hf.half) / hf.size) * (hf.N - 1);
    const fy = ((y + hf.half) / hf.size) * (hf.N - 1);
    if (fx < 0 || fy < 0 || fx >= hf.N - 1 || fy >= hf.N - 1) return 0;
    const ix = fx | 0;
    const iy = fy | 0;
    const tx = fx - ix;
    const ty = fy - iy;
    const row0 = iy * hf.N;
    const row1 = row0 + hf.N;
    const v00 = hf.H[row0 + ix];
    const v10 = hf.H[row0 + ix + 1];
    const v01 = hf.H[row1 + ix];
    const v11 = hf.H[row1 + ix + 1];
    return (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;
  }

  /**
   * Classic Nusantara Agrarian Patchwork (Peta Lawas / Topografi):
   * Recursive BSP subdivision into neat, non-overlapping rectangular parcels of varied sizes & muted natural colors:
   * - Sawah Padi (5 seasonal shades: flooded, young green, lush, golden harvest, harvested straw + pematang lines)
   * - Perkebunan Sawit (Oil Palm blocks with neat geometric palm-star canopy rows)
   * - Perkebunan / Kebun Rakyat (Orchards & tea/coffee hedgerows)
   * - Tegalan / Ladang (Muted meadow & tilled dryland plots)
   * Pre-rendered ONCE into terrainCache -> 60 FPS!
   */
  _drawNusantaraAgrarianPatchwork(c, terrain) {
    const size = terrain.size;
    const half = terrain.half;
    this._heightfield = null;
    this._sawahParcels = [];

    // Deterministic PRNG seeded by region coordinates
    let s = Math.abs(Math.floor((terrain.lat || -6.2) * 10000 + (terrain.lon || 106.8) * 1000)) + 1337;
    const rand = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };

    // 1. Recursive BSP subdivision into neat non-overlapping rectangular parcels of varied sizes
    const parcels = [];
    const splitRect = (x, y, w, h, depth) => {
      const minDim = Math.min(w, h);
      const maxDim = Math.max(w, h);
      // Varied parcel sizes: stop early occasionally for large sawit/plantation estates, subdivide deeper for small sawah
      if (depth >= 7 || maxDim < 88 || (depth >= 4 && maxDim < 230 && rand() < 0.24)) {
        parcels.push({ x, y, w, h, depth });
        return;
      }
      const splitVert = w > h * 1.18 ? true : h > w * 1.18 ? false : rand() < 0.5;
      const ratio = 0.34 + rand() * 0.32; // clean 34%..66% split
      if (splitVert) {
        const w1 = w * ratio;
        splitRect(x, y, w1, h, depth + 1);
        splitRect(x + w1, y, w - w1, h, depth + 1);
      } else {
        const h1 = h * ratio;
        splitRect(x, y, w, h1, depth + 1);
        splitRect(x, y + h1, w, h - h1, depth + 1);
      }
    };

    // Start with a 2x2 macro grid slightly larger than terrain so rotated/tilted regions are fully covered
    const pad = 40;
    const full = size + pad * 2;
    splitRect(-half - pad, -half - pad, full * 0.5, full * 0.5, 0);
    splitRect(-half - pad + full * 0.5, -half - pad, full * 0.5, full * 0.5, 0);
    splitRect(-half - pad, -half - pad + full * 0.5, full * 0.5, full * 0.5, 0);
    splitRect(-half - pad + full * 0.5, -half - pad + full * 0.5, full * 0.5, full * 0.5, 0);

    // Classic vintage-map muted natural palettes (high contrast for asphalt roads & vehicles!)
    const sawahColors = [
      '#a6bc80', // Sawah muda / baru tanam (hijau muda lembut)
      '#8fae67', // Sawah subur (hijau padi)
      '#9cb873', // Sawah segar (hijau zaitun cerah)
      '#c6be78', // Sawah menguning siap panen (kuning padi lawas)
      '#b5aa7c', // Sawah pasca panen / jerami hangat
    ];
    const sawitBg = ['#6d8751', '#769158', '#667f4c'];
    const kebunBg = ['#7c985e', '#86a267', '#748f58'];
    const ladangBg = ['#98b076', '#a49b74', '#8ea66d'];

    c.save();
    // Base earthen irrigation dike color (pematang sawah)
    c.fillStyle = '#8b8364';
    c.fillRect(-half, -half, size, size);

    for (let i = 0; i < parcels.length; i++) {
      const p = parcels[i];
      const gap = 1.9; // Crisp earthen pematang dike separating every rectangular parcel
      const rx = p.x + gap * 0.5;
      const ry = p.y + gap * 0.5;
      const rw = Math.max(4, p.w - gap);
      const rh = Math.max(4, p.h - gap);
      const area = rw * rh;

      // Classify parcel by size + deterministic noise for realistic clustering
      const clusterN = fbmNoise2D((rx + rw * 0.5) / 520, (ry + rh * 0.5) / 520, 17);
      const rPick = rand();
      let kind = 'sawah';
      if (area > 22000 && (clusterN > 0.54 || rPick < 0.42)) {
        kind = 'sawit'; // Larger rectangular estates -> Perkebunan Sawit
      } else if (clusterN < 0.36 && rPick < 0.55) {
        kind = 'kebun'; // Perkebunan / Kebun Rakyat
      } else if (rPick > 0.84) {
        kind = 'ladang'; // Tegalan / Ladang
      } else if (rPick > 0.68 && area > 12000) {
        kind = 'sawit';
      }

      if (kind === 'sawah') {
        const colIdx = Math.floor(rand() * sawahColors.length);
        this._sawahParcels.push({ rx, ry, rw, rh, colIdx });
        c.fillStyle = sawahColors[colIdx];
        c.fillRect(rx, ry, rw, rh);

        // Subtle inner pematang sub-plots (petak kecil dalam 1 blok sawah)
        const horiz = rw >= rh;
        const subCount = Math.max(2, Math.min(6, Math.floor((horiz ? rh : rw) / 22)));
        c.strokeStyle = 'rgba(118, 110, 78, 0.42)';
        c.lineWidth = 1.05;
        c.beginPath();
        for (let k = 1; k < subCount; k++) {
          if (horiz) {
            const yy = ry + (rh * k) / subCount;
            c.moveTo(rx + 1, yy);
            c.lineTo(rx + rw - 1, yy);
          } else {
            const xx = rx + (rw * k) / subCount;
            c.moveTo(xx, ry + 1);
            c.lineTo(xx, ry + rh - 1);
          }
        }
        c.stroke();

        // Fine paddy furrow texture lines
        c.strokeStyle = colIdx === 3 ? 'rgba(235, 226, 152, 0.22)' : 'rgba(255, 255, 255, 0.12)';
        c.lineWidth = 0.7;
        const step = 6.5;
        c.beginPath();
        if (horiz) {
          for (let yy = ry + 3.5; yy < ry + rh - 2; yy += step) {
            c.moveTo(rx + 2, yy);
            c.lineTo(rx + rw - 2, yy);
          }
        } else {
          for (let xx = rx + 3.5; xx < rx + rw - 2; xx += step) {
            c.moveTo(xx, ry + 2);
            c.lineTo(xx, ry + rh - 2);
          }
        }
        c.stroke();
      } else if (kind === 'sawit') {
        // Perkebunan Sawit: rich olive-green soil + neat staggered rows of top-down palm canopies
        c.fillStyle = sawitBg[Math.floor(rand() * sawitBg.length)];
        c.fillRect(rx, ry, rw, rh);

        const spacing = 12.5;
        c.fillStyle = '#476636';
        const rowH = spacing * 0.88;
        let rowIdx = 0;
        for (let yy = ry + 6.5; yy < ry + rh - 5; yy += rowH) {
          const xShift = (rowIdx % 2) * (spacing * 0.5);
          for (let xx = rx + 6.5 + xShift; xx < rx + rw - 5; xx += spacing) {
            // Soft shadow
            c.fillStyle = 'rgba(24, 42, 20, 0.22)';
            c.beginPath();
            c.arc(xx + 1.0, yy + 1.1, 3.6, 0, Math.PI * 2);
            c.fill();
            // Oil palm crown
            c.fillStyle = '#4a6b38';
            c.beginPath();
            c.arc(xx, yy, 3.4, 0, Math.PI * 2);
            c.fill();
            // Sunlit center frond highlight
            c.fillStyle = '#688c4f';
            c.beginPath();
            c.arc(xx - 0.7, yy - 0.7, 1.45, 0, Math.PI * 2);
            c.fill();
          }
          rowIdx++;
        }
      } else if (kind === 'kebun') {
        // Perkebunan Teh / Kopi / Kebun Rakyat: tidy parallel plantation hedgerows
        c.fillStyle = kebunBg[Math.floor(rand() * kebunBg.length)];
        c.fillRect(rx, ry, rw, rh);

        const horiz = rand() < 0.5;
        c.strokeStyle = 'rgba(66, 98, 48, 0.42)';
        c.lineWidth = 2.6;
        c.lineCap = 'round';
        c.beginPath();
        if (horiz) {
          for (let yy = ry + 5; yy < ry + rh - 4; yy += 8.2) {
            c.moveTo(rx + 3.5, yy);
            c.lineTo(rx + rw - 3.5, yy);
          }
        } else {
          for (let xx = rx + 5; xx < rx + rw - 4; xx += 8.2) {
            c.moveTo(xx, ry + 3.5);
            c.lineTo(xx, ry + rh - 3.5);
          }
        }
        c.stroke();
      } else {
        // Tegalan / Ladang kering: muted grass or tilled warm soil with subtle furrows
        c.fillStyle = ladangBg[Math.floor(rand() * ladangBg.length)];
        c.fillRect(rx, ry, rw, rh);
        c.strokeStyle = 'rgba(84, 78, 56, 0.16)';
        c.lineWidth = 0.9;
        c.beginPath();
        for (let yy = ry + 5; yy < ry + rh - 3; yy += 7.5) {
          c.moveTo(rx + 2, yy);
          c.lineTo(rx + rw - 2, yy);
        }
        c.stroke();
      }

      // Crisp subtle border bevel along parcel edge (vintage topographic map feel)
      c.strokeStyle = 'rgba(72, 68, 48, 0.24)';
      c.lineWidth = 0.85;
      c.strokeRect(rx + 0.4, ry + 0.4, rw - 0.8, rh - 0.8);
    }

    c.restore();
  }

  /**
   * TheoTown-style "Medan" Terrain Painter (Offscreen Cached -> 60 FPS!):
   * Renders player-painted terrain surfaces (Rumput, Beton, Pasir, Air, Tanah Merah, Tanah Kuning, Kerikil, Lumpur, Conblock)
   * with rich subtle material textures & soft organic feathering, rebuilt ONLY when terrainPaintVersion changes.
   */
  _drawPaintedTerrain(ctx, terrain, zoneManager, simTime = 0) {
    const patches = zoneManager && zoneManager.terrainPatches;
    if (!patches || patches.length === 0 || !terrain) return;

    const key = `${terrain.lat}_${terrain.lon}_${terrain.size}_${zoneManager.terrainPaintVersion || 0}_${patches.length}`;
    if (!this._terrainPaintCache || this._terrainPaintCacheKey !== key) {
      const res = 1024;
      const off = this._terrainPaintCache || document.createElement('canvas');
      if (off.width !== res || off.height !== res) {
        off.width = res;
        off.height = res;
      }
      const oc = off.getContext('2d');
      oc.clearRect(0, 0, res, res);
      oc.save();
      const sc = res / terrain.size;
      oc.scale(sc, sc);
      oc.translate(terrain.half, terrain.half);

      for (let i = 0; i < patches.length; i++) {
        const p = patches[i];
        const spec = TERRAIN_BRUSH_TYPES[p.kind];
        if (!spec) continue;
        const r = p.r || 28;
        const shape = p.shape || 'brush';
        const isRect = shape === 'rect';
        const isCircle = shape === 'circle';

        const traceShape = (pad = 0) => {
          const rad = Math.max(2, r + pad);
          oc.beginPath();
          if (isRect) {
            this._roundRect(oc, p.x - rad, p.y - rad, rad * 2, rad * 2, Math.min(3.5, rad * 0.08));
          } else {
            oc.arc(p.x, p.y, rad, 0, Math.PI * 2);
          }
        };

        oc.save();
        if (p.kind === 'water') {
          // Sandy/earthen pond bank outer rim -> shallow turquoise -> deep blue water
          oc.fillStyle = '#cbb98d';
          traceShape(2.4);
          oc.fill();
          oc.fillStyle = '#5eb0c7';
          traceShape(0);
          oc.fill();
          oc.fillStyle = '#3c8eb0';
          traceShape(-3.2);
          oc.fill();
        } else if (p.kind === 'concrete' || p.kind === 'paving_yard') {
          // Crisp urban concrete / conblock surface clipped cleanly to circle or rectangle
          traceShape(0);
          oc.clip();
          oc.fillStyle = spec.color;
          oc.fillRect(p.x - r, p.y - r, r * 2, r * 2);
          const gridStep = p.kind === 'concrete' ? 9.0 : 4.2;
          oc.strokeStyle = p.kind === 'concrete' ? 'rgba(71, 85, 105, 0.22)' : 'rgba(68, 64, 58, 0.24)';
          oc.lineWidth = p.kind === 'concrete' ? 0.65 : 0.45;
          const x0 = Math.floor((p.x - r) / gridStep) * gridStep;
          const y0 = Math.floor((p.y - r) / gridStep) * gridStep;
          oc.beginPath();
          for (let gx = x0; gx <= p.x + r; gx += gridStep) {
            oc.moveTo(gx, p.y - r);
            oc.lineTo(gx, p.y + r);
          }
          for (let gy = y0; gy <= p.y + r; gy += gridStep) {
            oc.moveTo(p.x - r, gy);
            oc.lineTo(p.x + r, gy);
          }
          oc.stroke();
        } else {
          // Crisp fill for rect/circle stamp, or soft-feathered edge for freehand brush
          if (isRect || isCircle) {
            oc.fillStyle = spec.color;
            traceShape(0);
            oc.fill();
            oc.clip();
          } else {
            const grad = oc.createRadialGradient(p.x, p.y, r * 0.68, p.x, p.y, r);
            grad.addColorStop(0, spec.color);
            grad.addColorStop(0.86, spec.color);
            grad.addColorStop(1, spec.color + '00');
            oc.fillStyle = grad;
            oc.beginPath();
            oc.arc(p.x, p.y, r, 0, Math.PI * 2);
            oc.fill();
          }

          // Subtle deterministic grain speckles for tactile natural feel
          oc.fillStyle = spec.accent;
          oc.globalAlpha = p.kind === 'gravel' ? 0.34 : 0.22;
          const dots = Math.min(24, Math.max(8, Math.floor(r * 0.55)));
          for (let k = 0; k < dots; k++) {
            const h1 = Math.sin(p.x * 12.9898 + p.y * 78.233 + k * 37.719) * 43758.5453;
            const h2 = Math.sin(p.x * 39.346 + p.y * 11.135 + k * 63.17) * 43758.5453;
            const rx = isRect ? ((h1 - Math.floor(h1)) * 2 - 1) * r * 0.88 : Math.cos((h1 - Math.floor(h1)) * Math.PI * 2) * Math.sqrt(h2 - Math.floor(h2)) * r * 0.78;
            const ry = isRect ? ((h2 - Math.floor(h2)) * 2 - 1) * r * 0.88 : Math.sin((h1 - Math.floor(h1)) * Math.PI * 2) * Math.sqrt(h2 - Math.floor(h2)) * r * 0.78;
            const sr = p.kind === 'gravel' ? 1.4 : 2.1;
            oc.beginPath();
            oc.arc(p.x + rx, p.y + ry, sr, 0, Math.PI * 2);
            oc.fill();
          }
        }
        oc.restore();
      }

      oc.restore();
      this._terrainPaintCache = off;
      this._terrainPaintCacheKey = key;
    }

    if (this._terrainPaintCache) {
      ctx.drawImage(this._terrainPaintCache, -terrain.half, -terrain.half, terrain.size, terrain.size);
    }

    // Gentle animated water ripples on player-painted water patches
    const bnds = this._activeBounds;
    ctx.save();
    ctx.strokeStyle = 'rgba(224, 248, 255, 0.36)';
    ctx.lineWidth = 0.75;
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      if (p.kind !== 'water') continue;
      if (bnds && (p.x + p.r < bnds.minX || p.x - p.r > bnds.maxX || p.y + p.r < bnds.minY || p.y - p.r > bnds.maxY)) continue;
      const wave = ((simTime * 0.55 + i * 0.37) % 1);
      const wr = Math.max(2, (p.r - 4) * (0.25 + wave * 0.65));
      ctx.globalAlpha = (1 - wave) * 0.5;
      ctx.beginPath();
      ctx.ellipse(p.x, p.y, wr, wr * 0.68, 0.25, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  /**
   * Automatic Sawah Re-Bordering:
   * Whenever a player builds a road across rectangular rice paddies, rebuilds crisp earthen pematang
   * dike borders precisely hugging both left & right edges of the road so the split sawah looks newly shaped!
   */
  _drawSawahRoadBorders(ctx) {
    if (!this.sawahCuts || this.sawahCuts.length === 0) return;
    const bnds = this._activeBounds;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (let i = 0; i < this.sawahCuts.length; i++) {
      const cut = this.sawahCuts[i];
      if (bnds && cut.bounds && (cut.bounds.maxX < bnds.minX || cut.bounds.minX > bnds.maxX || cut.bounds.maxY < bnds.minY || cut.bounds.minY > bnds.maxY)) {
        continue;
      }
      const { seg, n0, n1, spec, tA, tB, approxLen } = cut;
      const steps = Math.max(6, Math.ceil(((tB - tA) * approxLen) / 5.5));
      const dikeOff = spec.totalW * 0.5 + 1.45;
      const innerRimOff = spec.totalW * 0.5 + 2.65;

      for (const side of [-1, 1]) {
        // 1. Rebuilt earthen pematang dike (tanggul pematang sawah baru mengikuti kontur tepi jalan)
        ctx.beginPath();
        for (let k = 0; k <= steps; k++) {
          const t = tA + ((tB - tA) * k) / steps;
          const p = quadPoint(n0, seg.ctrl, n1, t);
          const n = quadNormal(n0, seg.ctrl, n1, t);
          const x = p.x + n.x * side * dikeOff;
          const y = p.y + n.y * side * dikeOff;
          if (k === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = '#8b8364';
        ctx.lineWidth = 2.35;
        ctx.stroke();

        // 2. Subtle sunlit grassy crown on top of the rebuilt pematang dike
        ctx.strokeStyle = 'rgba(132, 152, 92, 0.72)';
        ctx.lineWidth = 0.95;
        ctx.stroke();

        // 3. Crisp inner paddy-water bevel edge facing the cut rice field
        ctx.beginPath();
        for (let k = 0; k <= steps; k++) {
          const t = tA + ((tB - tA) * k) / steps;
          const p = quadPoint(n0, seg.ctrl, n1, t);
          const n = quadNormal(n0, seg.ctrl, n1, t);
          const x = p.x + n.x * side * innerRimOff;
          const y = p.y + n.y * side * innerRimOff;
          if (k === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = 'rgba(72, 68, 48, 0.36)';
        ctx.lineWidth = 0.85;
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  /**
   * Wide Open Natural Grassland Meadow:
   * Renders a clean, expansive, softly textured green grass field across the entire playable region
   * (no hills, no elevation mounds, no noise speckles) so railways, rivers, situ, roads & city buildings stand out crisply.
   */
  _drawOpenGrasslandMeadow(c, terrain) {
    const N = 256;
    const size = terrain.size;
    const half = terrain.half;
    const cell = size / N;
    this._heightfield = null;

    const off = document.createElement('canvas');
    off.width = N;
    off.height = N;
    const oc = off.getContext('2d');
    const img = oc.createImageData(N, N);
    const px = img.data;

    // Fresh natural muted meadow palette (#9ab47a base with gentle sunlit/shaded grass patches)
    const baseR = 154;
    const baseG = 180;
    const baseB = 122;

    for (let j = 0; j < N; j++) {
      const wy = j * cell - half;
      const row = j * N;
      for (let i = 0; i < N; i++) {
        const wx = i * cell - half;
        const macro = (fbmNoise2D(wx / 320, wy / 320, 29) - 0.5) * 0.068;
        const mid = (fbmNoise2D(wx / 115, wy / 115, 43) - 0.5) * 0.036;
        const micro = (fbmNoise2D(wx / 42, wy / 42, 71) - 0.5) * 0.018;
        const lum = 1 + macro + mid + micro;

        const idx = (row + i) * 4;
        px[idx]     = Math.max(0, Math.min(255, baseR * lum));
        px[idx + 1] = Math.max(0, Math.min(255, baseG * (lum + 0.006)));
        px[idx + 2] = Math.max(0, Math.min(255, baseB * lum));
        px[idx + 3] = 255;
      }
    }

    oc.putImageData(img, 0, 0);
    c.save();
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';
    c.drawImage(off, -half, -half, size, size);
    c.restore();
  }

  /**
   * Unified Continuous Heightfield Terrain & Hills:
   * Combines real DEM (smoothly bilinear-interpolated) + procedural hills (FBM noise-warped, zero ovals)
   * + subtle meadow micro-variation. Lit consistently from TOP-LEFT to BOTTOM-RIGHT.
   */
  _drawHeightfieldHills(c, terrain) {
    const N = 384;
    const size = terrain.size;
    const half = terrain.half;
    const cell = size / N;
    const H = new Float32Array(N * N);

    // 1. Real DEM elevation (bilinearly interpolated — zero blocky cells!)
    const dem = terrain.dem;
    if (dem && dem.values && dem.gridSize > 1 && dem.max - dem.min > 4) {
      const gs = dem.gridSize;
      const dMinX = dem.minX ?? -half;
      const dMaxX = dem.maxX ?? half;
      const dMinY = dem.minY ?? -half;
      const dMaxY = dem.maxY ?? half;
      const dSpanX = Math.max(1, dMaxX - dMinX);
      const dSpanY = Math.max(1, dMaxY - dMinY);
      const dRange = Math.max(1, dem.max - dem.min);
      for (let j = 0; j < N; j++) {
        const wy = j * cell - half;
        const gy = ((wy - dMinY) / dSpanY) * (gs - 1);
        const iy = Math.max(0, Math.min(gs - 2, gy | 0));
        const ty = Math.max(0, Math.min(1, gy - iy));
        for (let i = 0; i < N; i++) {
          const wx = i * cell - half;
          const gx = ((wx - dMinX) / dSpanX) * (gs - 1);
          const ix = Math.max(0, Math.min(gs - 2, gx | 0));
          const tx = Math.max(0, Math.min(1, gx - ix));
          const v00 = dem.values[iy * gs + ix];
          const v10 = dem.values[iy * gs + ix + 1];
          const v01 = dem.values[(iy + 1) * gs + ix];
          const v11 = dem.values[(iy + 1) * gs + ix + 1];
          const val = (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;
          const norm = Math.max(0, (val - dem.min) / dRange);
          // Smooth gentle noise modulation so DEM never looks like a flat grid
          const nMod = 0.92 + fbmNoise2D(wx / 140, wy / 140, 19) * 0.16;
          H[j * N + i] = Math.max(0, (norm - 0.12) * 0.85 * nMod);
        }
      }
    }

    // 2. Procedural noise-warped hills (natural organic ridges, ZERO stacked ovals!)
    for (const hill of terrain.hills || []) {
      const cx = hill.cx || 0;
      const cy = hill.cy || 0;
      const rx = (hill.rx || 120) * 1.15;
      const ry = (hill.ry || 120) * 1.15;
      const ang = hill.angle || 0;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const ext = Math.max(rx, ry) * 1.6;
      const i0 = Math.max(0, Math.floor((cx - ext + half) / cell));
      const i1 = Math.min(N - 1, Math.ceil((cx + ext + half) / cell));
      const j0 = Math.max(0, Math.floor((cy - ext + half) / cell));
      const j1 = Math.min(N - 1, Math.ceil((cy + ext + half) / cell));
      const peak = 0.50 + Math.min(0.45, (hill.levels || 2) * 0.14);
      for (let j = j0; j <= j1; j++) {
        const wy = j * cell - half;
        for (let i = i0; i <= i1; i++) {
          const wx = i * cell - half;
          const dx = wx - cx;
          const dy = wy - cy;
          const u = (dx * ca + dy * sa) / rx;
          const v = (-dx * sa + dy * ca) / ry;
          const warp = (fbmNoise2D(wx / 85, wy / 85, 5) - 0.5) * 0.62;
          const d = Math.sqrt(u * u + v * v) + warp;
          if (d >= 1) continue;
          const t = 1 - d;
          const k = t * t * (3 - 2 * t);
          const ridge = 0.80 + fbmNoise2D(wx / 46, wy / 46, 11) * 0.40;
          H[j * N + i] = Math.min(1.25, H[j * N + i] + k * peak * ridge);
        }
      }
    }

    this._heightfield = { N, H, size, half };

    // 3. Render continuous heightfield bitmap with top-left hillshade & natural elevation palette
    const off = document.createElement('canvas');
    off.width = N;
    off.height = N;
    const oc = off.getContext('2d');
    const img = oc.createImageData(N, N);
    const px = img.data;

    // Natural muted SimCity 4 / TheoTown elevation ramp:
    // lowland grass (#9db57d) -> mid olive (#839d64) -> high forest-olive (#6b8451) -> summit olive-earth (#7b7958)
    const cLow = [157, 181, 125];
    const cMid = [131, 157, 100];
    const cHigh = [107, 132, 81];
    const cPeak = [123, 121, 88];
    const mix = (a, b, t) => [
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
    ];
    const terraceLevels = 6;

    for (let j = 0; j < N; j++) {
      const jm = j > 0 ? j - 1 : 0;
      const jp = j < N - 1 ? j + 1 : N - 1;
      const wy = j * cell - half;
      for (let i = 0; i < N; i++) {
        const im = i > 0 ? i - 1 : 0;
        const ip = i < N - 1 ? i + 1 : N - 1;
        const wx = i * cell - half;
        const h = H[j * N + i];

        // Subtle organic grass tonal variation even on flat lowlands (no flat plastic fill!)
        const macro = (fbmNoise2D(wx / 260, wy / 260, 29) - 0.5) * 0.08;
        const micro = (fbmNoise2D(wx / 55, wy / 55, 43) - 0.5) * 0.04;

        let col;
        if (h < 0.02) {
          col = cLow;
        } else if (h < 0.34) {
          col = mix(cLow, cMid, h / 0.34);
        } else if (h < 0.72) {
          col = mix(cMid, cHigh, (h - 0.34) / 0.38);
        } else {
          col = mix(cHigh, cPeak, Math.min(1, (h - 0.72) / 0.45));
        }

        // Top-left directional hillshade: slopes facing NW (-x, -y) are sunlit, SE (+x, +y) are shaded olive
        let lum = 1 + macro + micro;
        if (h > 0.015) {
          const gx = H[j * N + ip] - H[j * N + im];
          const gy = H[jp * N + i] - H[jm * N + i];
          const shade = Math.max(-1, Math.min(1, -(gx + gy) * 10.5));
          const tf = h * terraceLevels;
          const band = tf - Math.floor(tf);
          const terrace = (band - 0.5) * 0.032 + (band < 0.07 ? -0.025 : 0);
          lum += shade * 0.145 + terrace;
        }

        const idx = (j * N + i) * 4;
        px[idx] = Math.max(0, Math.min(255, col[0] * lum));
        px[idx + 1] = Math.max(0, Math.min(255, col[1] * lum));
        px[idx + 2] = Math.max(0, Math.min(255, col[2] * lum * (lum < 1 ? 0.97 : 1.0)));
        px[idx + 3] = 255;
      }
    }

    oc.putImageData(img, 0, 0);
    c.save();
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';
    c.drawImage(off, -half, -half, size, size);
    c.restore();
  }

  _drawDemTerrain(c, terrain) {
    const { gridSize, values, min, max } = terrain.dem;
    const range = max - min;
    if (range <= 1) return;
    const minX = terrain.dem.minX ?? -terrain.half;
    const maxX = terrain.dem.maxX ?? terrain.half;
    const minY = terrain.dem.minY ?? -terrain.half;
    const maxY = terrain.dem.maxY ?? terrain.half;
    const stepX = (maxX - minX) / (gridSize - 1);
    const stepY = (maxY - minY) / (gridSize - 1);

    if (!this.showContours) return;

    // Marching-squares topographic contour lines at clean elevation intervals
    const contourStep = range > 160 ? 25 : range > 60 ? 10 : 5;
    const startLvl = Math.ceil(min / contourStep) * contourStep;
    c.strokeStyle = TERRAIN_COLORS.contourLine;
    c.lineWidth = 1.5;

    for (let lvl = startLvl; lvl < max; lvl += contourStep) {
      c.beginPath();
      for (let r = 0; r < gridSize - 1; r++) {
        const y0 = minY + r * stepY;
        const y1 = y0 + stepY;
        for (let col = 0; col < gridSize - 1; col++) {
          const x0 = minX + col * stepX;
          const x1 = x0 + stepX;
          const v00 = values[r * gridSize + col];
          const v10 = values[r * gridSize + col + 1];
          const v11 = values[(r + 1) * gridSize + col + 1];
          const v01 = values[(r + 1) * gridSize + col];

          const pts = [];
          const interp = (va, vb, ax, ay, bx, by) => {
            if ((va < lvl && vb >= lvl) || (vb < lvl && va >= lvl)) {
              const t = (lvl - va) / (vb - va + 1e-6);
              pts.push({ x: ax + (bx - ax) * t, y: ay + (by - ay) * t });
            }
          };
          interp(v00, v10, x0, y0, x1, y0);
          interp(v10, v11, x1, y0, x1, y1);
          interp(v11, v01, x1, y1, x0, y1);
          interp(v01, v00, x0, y1, x0, y0);

          if (pts.length >= 2) {
            c.moveTo(pts[0].x, pts[0].y);
            c.lineTo(pts[1].x, pts[1].y);
          }
          if (pts.length === 4) {
            c.moveTo(pts[2].x, pts[2].y);
            c.lineTo(pts[3].x, pts[3].y);
          }
        }
      }
      c.stroke();
    }
  }

  _traceSmoothPoly(ctx, poly) {
    if (!poly || poly.length < 3) return;
    const n = poly.length;
    ctx.beginPath();
    const firstMidX = (poly[n - 1].x + poly[0].x) * 0.5;
    const firstMidY = (poly[n - 1].y + poly[0].y) * 0.5;
    ctx.moveTo(firstMidX, firstMidY);
    for (let i = 0; i < n; i++) {
      const cur = poly[i];
      const next = poly[(i + 1) % n];
      ctx.quadraticCurveTo(cur.x, cur.y, (cur.x + next.x) * 0.5, (cur.y + next.y) * 0.5);
    }
    ctx.closePath();
  }

  _traceSmoothLine(ctx, pts) {
    if (!pts || pts.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    if (pts.length === 2) {
      ctx.lineTo(pts[1].x, pts[1].y);
      return;
    }
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i].x + pts[i + 1].x) * 0.5;
      const my = (pts[i].y + pts[i + 1].y) * 0.5;
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
    }
    ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
  }

  /**
   * Dynamic Cartographic Region / Kecamatan Labels:
   * Shown ONLY when zoomed out (overview) and NOT actively building roads/buildings,
   * so players have a clean, distraction-free canvas when zooming in or constructing!
   */
  _drawRegionLabels(ctx, terrain, camera, uiState) {
    if (!terrain || !terrain.placeLabels || terrain.placeLabels.length === 0) return;
    const tool = uiState ? uiState.tool : 'select';
    const isBuildingMode =
      tool === 'straight' ||
      tool === 'curve' ||
      tool === 'slip' ||
      tool === 'roundabout' ||
      tool === 'zone' ||
      tool === 'upgrade';
    if (isBuildingMode) return;
    if (camera.zoom >= 0.56) return;

    const alpha = Math.min(1, Math.max(0, (0.56 - camera.zoom) / 0.22));
    if (alpha <= 0.02) return;

    const bounds = camera.getVisibleBounds();
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    for (const lbl of terrain.placeLabels) {
      if (lbl.x < bounds.minX - 180 || lbl.x > bounds.maxX + 180 || lbl.y < bounds.minY - 80 || lbl.y > bounds.maxY + 80) {
        continue;
      }
      const fontSize = lbl.priority >= 3 ? 28 : lbl.priority === 2 ? 23 : 19;
      ctx.font = `700 ${fontSize}px "Plus Jakarta Sans", system-ui, sans-serif`;
      ctx.strokeStyle = TERRAIN_COLORS.labelHalo;
      ctx.lineWidth = 5;
      ctx.strokeText(lbl.name, lbl.x, lbl.y);
      ctx.fillStyle = TERRAIN_COLORS.labelText;
      ctx.fillText(lbl.name, lbl.x, lbl.y);
    }
    ctx.restore();
  }

  _drawGatewayLabels(ctx, terrain, camera) {
    if (!terrain || !Array.isArray(terrain.gatewayLabels) || terrain.gatewayLabels.length === 0) return;
    if (camera.zoom < 0.14) return;
    const bounds = camera.getVisibleBounds();
    ctx.save();

    // Crisp directional neighbor-city badge preserving name & direction
    const invZ = Math.max(0.55, Math.min(2.6, 1 / Math.max(0.32, camera.zoom)));
    const fontSize = Math.round(11.5 * invZ);
    ctx.font = `700 ${fontSize}px "Plus Jakarta Sans", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (const gw of terrain.gatewayLabels) {
      if (gw.x < bounds.minX - 180 || gw.x > bounds.maxX + 180 || gw.y < bounds.minY - 100 || gw.y > bounds.maxY + 100) {
        continue;
      }
      const txt = `${gw.arrow || '↗'} ${gw.name}${gw.roadLabel ? ` · ${gw.roadLabel}` : ''}`;
      const padX = 8 * invZ;
      const boxH = 20 * invZ;
      const tw = ctx.measureText(txt).width;
      const boxW = tw + padX * 2;
      const bx = gw.x - boxW * 0.5;
      const by = gw.y - boxH * 0.5;

      ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.50)';
      ctx.lineWidth = Math.max(1, 1.2 * invZ);
      ctx.beginPath();
      const r = boxH * 0.5;
      ctx.roundRect(bx, by, boxW, boxH, r);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#f8fafc';
      ctx.fillText(txt, gw.x, gw.y + 0.5 * invZ);
    }
    ctx.restore();
  }

  render(state) {
    const {
      camera,
      terrain,
      roadGraph,
      sim,
      zoneManager = null,
      uiState,
      dpr = 1,
    } = state;

    const ctx = this.ctx;
    this._timeOfDay = uiState.timeOfDay || 'day';
    this._activeCamera = camera;
    this._activeBounds = camera.getVisibleBounds();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Seamless cartographic outside-region backdrop (zero harsh rectangular canvas frame!)
    ctx.fillStyle = TERRAIN_COLORS.outsideBg;
    ctx.fillRect(0, 0, camera.viewWidth, camera.viewHeight);

    // APPLY SINGLE UNIFIED CAMERA TRANSFORM (zero parallax!)
    camera.applyTransform(ctx, dpr);

    // LAYER 2-4: Cached Terrain Base (grass) -> Heightfield Hills & Hillshade -> Rivers & Riverbanks
    const boundaryPath = terrain ? this._getBoundaryPath2D(terrain) : null;
    if (terrain) {
      this._ensureTerrainCache(terrain);
      this._syncRoadTerrainInteractions(terrain, roadGraph, zoneManager);
      if (this.terrainCache) {
        ctx.drawImage(
          this.terrainCache,
          -terrain.half,
          -terrain.half,
          terrain.size,
          terrain.size
        );
      }
    }

    // SINGLE cached Path2D clip for all in-region layers (replaces 6× per-frame polygon clips!)
    const hasRegionClip = Boolean(boundaryPath);
    this._regionClipped = hasRegionClip;
    if (hasRegionClip) {
      ctx.save();
      ctx.clip(boundaryPath);
    }

    if (terrain) {
      // Player-painted Medan terrain surfaces (Beton, Rumput, Pasir, Air, Tanah Merah/Kuning, etc.)
      if (zoneManager) {
        this._drawPaintedTerrain(ctx, terrain, zoneManager, sim ? sim.time : 0);
      }
      // Subtle animated river flow ripples & highlights
      this._drawWaterAnimations(ctx, terrain, camera, sim ? sim.time : 0);
    }

    // LAYER 5: Embankment/ballast & Railway Tracks (+ automatic river bridges & hill embankments)
    if (terrain && terrain.railways && terrain.railways.length > 0) {
      this._drawRailways(ctx, terrain, camera);
    }

    // LAYER 6: Tree Ground Shadows -> Y-Sorted Layered Tree Canopies (cached offscreen layer!)
    if (terrain) {
      this._drawTrees(ctx, terrain, camera);
    }

    // LAYER 7: Adaptive Thin Alignment Grid (road tools only; buildings/services use gridless smart guides!) & Region Border
    if (terrain) {
      const isRoadBuildTool =
        uiState.tool === 'straight' ||
        uiState.tool === 'curve' ||
        uiState.tool === 'roundabout' ||
        uiState.tool === 'slip';
      if (uiState.showGrid && isRoadBuildTool && camera.zoom >= 0.25) {
        this._drawAlignmentGrid(ctx, terrain, camera, true);
      }
    }

    // LAYER 8: Player Roads, Rebuilt Sawah Road Borders, Road Bridges, Buildings & Vehicles
    if (terrain) {
      this._drawSawahRoadBorders(ctx);
      this._drawHillEmbankments(ctx);
      this._drawBridgeShadows(ctx);
      this._drawRoadsideBuildings(ctx, camera);
      // 8a-0. Draw narrow pedestrian footpaths BENEATH parks, mosques, schools & buildings so paths never cover them
      this._drawRoadLayer(ctx, roadGraph, 0, uiState, 'only');
      if (zoneManager) {
        this._drawZones(ctx, zoneManager, camera, sim ? sim.time : 0, uiState);
        this._drawFreeNatureProps(ctx, zoneManager, camera, sim ? sim.time : 0);
      }
    }

    const showUnderground = this._isUndergroundViewActive(uiState);

    // 8a. Open Surface Entrance/Exit Underpass Ramps (visible above -0.45m even when tunnel is buried under earth!)
    if (!showUnderground) {
      this._drawOpenUnderpassRamps(ctx, roadGraph, uiState);
    }

    // 8b. Ground Road Layer (0, excluding pedestrian walkways already rendered beneath zones)
    this._drawRoadLayer(ctx, roadGraph, 0, uiState, 'skip');

    // 8c. Flush Asphalt Markings: Bus Stop, Ojol/GTO, Modular Road Decorations & Railway Crossing Planks (BELOW ground vehicles!)
    if (zoneManager) {
      this._drawBusStopMarkings(ctx, zoneManager, camera);
      this._drawStreetPropMarkings(ctx, zoneManager, camera);
      this._drawRoadDecors(ctx, zoneManager, camera, sim ? sim.time : 0, 'marking');
    }
    if (sim && sim.railCrossings && sim.railCrossings.length > 0) {
      this._drawRailCrossingMarkings(ctx, sim, camera);
    }

    // 8d. Road Bridge concrete abutments, side decks & metallic railings where roads cross rivers/situ
    if (terrain) {
      this._drawBridgeStructures(ctx, 0);
    }

    // 8e. Roundabout central tropical islands & iconic Indonesian Landmarks (Monas, HI, Pancoran, Tugu, GWK, Jam Gadang)
    this._drawRoundaboutIslands(ctx, roadGraph, camera, uiState);
    if (zoneManager && zoneManager.landmarks && zoneManager.landmarks.length > 0) {
      this._drawLandmarks(ctx, zoneManager, camera, sim ? sim.time : 0);
    }

    // 8f. Open-ramp underpass vehicles + Ground Vehicles (0) -> Concrete Tunnel Portals ABOVE them
    if (!showUnderground) {
      this._drawVehicles(ctx, sim.vehicles, -1, sim.time, true);
    }
    this._drawVehicles(ctx, sim.vehicles, 0, sim.time);
    if (!showUnderground) {
      this._drawTunnelPortals(ctx, roadGraph);
    }

    // 8g. Above-ground street elements: KRL Trains & Boom Gates, Citizens, Shelters, Street Props, Overhead Road Decorations (JPO, PJU, ETLE, APILL)
    if (sim && (sim.railCrossings?.length > 0 || sim.trains?.length > 0)) {
      this._drawRailCrossingsAndTrains(ctx, sim, camera);
    }
    if (zoneManager) {
      this._drawCitizens(ctx, zoneManager, camera);
      this._drawBusStopShelters(ctx, zoneManager, camera, sim ? sim.time : 0);
      this._drawStreetPropStructures(ctx, zoneManager, camera, sim ? sim.time : 0);
      this._drawRoadDecors(ctx, zoneManager, camera, sim ? sim.time : 0, 'over');
      this._drawIndonesianStreetAtmosphere(ctx, zoneManager, roadGraph, camera, sim ? sim.time : 0);
    }

    // 8h. Traffic lights at ground junctions
    this._drawTrafficLights(ctx, roadGraph, 0);

    // 8i. Underground X-Ray View (ONLY visible when editing, deleting, upgrading, or actively building an underpass!)
    if (showUnderground) {
      this._drawRoadLayer(ctx, roadGraph, -2, uiState);
      this._drawVehicles(ctx, sim.vehicles, -2, sim.time, false);
      this._drawRoadLayer(ctx, roadGraph, -1, uiState);
      this._drawVehicles(ctx, sim.vehicles, -1, sim.time, false);
      this._drawTunnelPortals(ctx, roadGraph);
    }

    // 7. Road layer: Flyover (+1) & Upper Stack Viaduct (+2) with grounded shadows underneath
    this._drawRoadLayer(ctx, roadGraph, 1, uiState);
    if (terrain) {
      this._drawBridgeStructures(ctx, 1);
    }
    this._drawVehicles(ctx, sim.vehicles, 1, sim.time);
    this._drawTrafficLights(ctx, roadGraph, 1);

    this._drawRoadLayer(ctx, roadGraph, 2, uiState);
    this._drawVehicles(ctx, sim.vehicles, 2, sim.time);
    this._drawTrafficLights(ctx, roadGraph, 2);

    // 7c2. Living 2D sky ambiance: gentle drifting cloud shadows & calm soaring tropical birds (clipped inside single region clip!)
    if (terrain) {
      this._drawLivingSkyAmbiance(ctx, terrain, camera, sim ? sim.time : 0);
      if (hasRegionClip) {
        const invZ = camera && camera.zoom ? 1 / camera.zoom : 1;
        ctx.save();
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(28, 44, 34, 0.06)';
        ctx.lineWidth = Math.min(26, 12 * invZ);
        ctx.stroke(boundaryPath);
        ctx.strokeStyle = 'rgba(28, 44, 34, 0.09)';
        ctx.lineWidth = Math.min(10, 4.5 * invZ);
        ctx.stroke(boundaryPath);
        ctx.restore();
      }
    }

    if (hasRegionClip) {
      ctx.restore();
    }
    this._regionClipped = false;
    if (terrain) {
      this._drawRegionBorder(ctx, terrain, camera);
    }

    // 7b. Traffic Density Heatmap & Phase 4 Live Bottleneck Alerts!
    if (uiState.showHeatmap) {
      this._drawTrafficHeatmap(ctx, roadGraph, sim);
      this._drawBottleneckAlerts(ctx, roadGraph, sim);
    }

    // 7c. Animated "poof!" puff & leaf particles + Floating SPBU fuel purchase popups (+Rp)
    this._drawPoofEffects(ctx);
    this._drawSpbuPopups(ctx, sim, camera);

    if (terrain) {
      this._drawRegionLabels(ctx, terrain, camera, uiState);
      this._drawGatewayLabels(ctx, terrain, camera);
    }

    // 7d. Smooth 2D Time-of-Day atmosphere (Pagi -> Siang -> Sore -> Malam -> Pagi, 0% parallax, 60 FPS)
    const tod = uiState.timeOfDay || 'day';
    const hour = typeof uiState.clockHour === 'number' ? ((uiState.clockHour % 24) + 24) % 24 : (tod === 'night' ? 22 : tod === 'dusk' ? 17.75 : 10);
    let tintR = 0, tintG = 0, tintB = 0, tintA = 0;
    const blend = (a, b, t) => a + (b - a) * t;
    if (uiState.autoDayNight) {
      if (hour >= 19.2 || hour < 4.8) {
        // Night
        tintR = 10; tintG = 20; tintB = 44; tintA = 0.36;
      } else if (hour >= 4.8 && hour < 6.0) {
        // Late night -> Pre-dawn warm blush
        const t = (hour - 4.8) / 1.2;
        tintR = blend(10, 255, t); tintG = blend(20, 178, t); tintB = blend(44, 118, t); tintA = blend(0.36, 0.10, t);
      } else if (hour >= 6.0 && hour < 7.6) {
        // Sunrise -> Crisp morning daylight
        const t = (hour - 6.0) / 1.6;
        tintR = 255; tintG = 192; tintB = 128; tintA = blend(0.10, 0, t);
      } else if (hour >= 16.4 && hour < 17.8) {
        // Afternoon -> Golden dusk
        const t = (hour - 16.4) / 1.4;
        tintR = 255; tintG = 148; tintB = 68; tintA = blend(0, 0.14, t);
      } else if (hour >= 17.8 && hour < 19.2) {
        // Golden dusk -> Night indigo
        const t = (hour - 17.8) / 1.4;
        tintR = blend(255, 10, t); tintG = blend(148, 20, t); tintB = blend(68, 44, t); tintA = blend(0.14, 0.36, t);
      }
    } else if (tod === 'night') {
      tintR = 10; tintG = 20; tintB = 44; tintA = 0.36;
    } else if (tod === 'dusk') {
      tintR = 255; tintG = 148; tintB = 68; tintA = 0.13;
    }
    if (tintA > 0.005) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = `rgba(${Math.round(tintR)}, ${Math.round(tintG)}, ${Math.round(tintB)}, ${tintA.toFixed(3)})`;
      ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      ctx.restore();
    }

    // 8. Node handles in Edit/Select mode
    if (uiState.tool === 'select' || uiState.tool === 'delete') {
      this._drawNodeHandles(ctx, roadGraph, uiState);
    }

    // 9. Interactive construction preview (straight, curve, roundabout, slip, zone brush)
    this._drawBuildPreview(ctx, roadGraph, uiState, camera, terrain, zoneManager);
  }

  _syncRoadTerrainInteractions(terrain, roadGraph, zoneManager = null) {
    const tKey = terrain.boundaryHash || `${terrain.regionName}_${terrain.size}`;
    let zSig = '0';
    const bBoxes = [];
    if (zoneManager && zoneManager.zones && zoneManager.zones.size > 0) {
      let sum = 0;
      for (const z of zoneManager.zones.values()) {
        const cx = z.center ? z.center.x : (z.bounds ? z.bounds.cx : 0);
        const cy = z.center ? z.center.y : (z.bounds ? z.bounds.cy : 0);
        const bw = z.width || (z.bounds ? z.bounds.maxX - z.bounds.minX : 20);
        const bd = z.depth || (z.bounds ? z.bounds.maxY - z.bounds.minY : 20);
        sum += cx * 0.13 + cy * 0.17 + bw + bd;
        const hw = bw * 0.5 + 3.2;
        const hd = bd * 0.5 + 3.2;
        const rad = Math.hypot(hw, hd);
        const ang = z.angle || 0;
        bBoxes.push({
          cx,
          cy,
          hw,
          hd,
          rad,
          cos: Math.cos(-ang),
          sin: Math.sin(-ang),
          polygon: Array.isArray(z.polygon) && z.polygon.length >= 3 ? z.polygon : null,
        });
      }
      zSig = `${zoneManager.zones.size}_${Math.round(sum)}`;
    }
    let lmCount = 0;
    if (zoneManager && Array.isArray(zoneManager.landmarks) && zoneManager.landmarks.length > 0) {
      lmCount = zoneManager.landmarks.length;
      for (const lm of zoneManager.landmarks) {
        const r = (lm.radius || 10) + 2.4;
        bBoxes.push({ cx: lm.x, cy: lm.y, hw: r, hd: r, rad: r, cos: 1, sin: 0, polygon: null });
      }
    }
    const mtCount = terrain._manualClearedTrees ? terrain._manualClearedTrees.size : 0;
    const key = `${tKey}_v${roadGraph.version}_z${zSig}_lm${lmCount}_mt${mtCount}`;
    if (this._interactionKey === key) return;

    const isSameTerrain = this._lastTerrainKey === tKey;
    const prevCleared = isSameTerrain ? this.clearedTreeSet : new Set();
    if (!isSameTerrain) {
      this.poofEffects = [];
    }
    this._lastTerrainKey = tKey;
    this._interactionKey = key;

    const segs = Array.from(roadGraph.segments.values());
    const segSamples = [];
    for (let j = 0; j < segs.length; j++) {
      const s = segs[j];
      const n0 = roadGraph.nodes.get(s.n0);
      const n1 = roadGraph.nodes.get(s.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(s);
      const approxLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
      const steps = Math.max(6, Math.min(48, Math.ceil(approxLen / 10)));
      const pts = [];
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        const p = quadPoint(n0, s.ctrl, n1, t);
        pts.push(p);
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      const clearR = spec.totalW * 0.5 + 3.0;
      segSamples.push({
        seg: s,
        n0,
        n1,
        spec,
        approxLen,
        steps,
        pts,
        clearR,
        minX: minX - clearR - 14,
        maxX: maxX + clearR + 14,
        minY: minY - clearR - 14,
        maxY: maxY + clearR + 14,
      });
    }

    // 1. Accurate tree clearance + "POOF!" particle burst on newly cleared trees
    const nextCleared = new Set();
    const manualCleared = terrain._manualClearedTrees || null;
    const trees = terrain.trees || [];
    for (let i = 0; i < trees.length; i++) {
      if (manualCleared && manualCleared.has(i)) {
        nextCleared.add(i);
        continue;
      }
      const tr = trees[i];
      let blocked = false;
      for (let j = 0; j < segSamples.length; j++) {
        const sm = segSamples[j];
        if (tr.x < sm.minX || tr.x > sm.maxX || tr.y < sm.minY || tr.y > sm.maxY) continue;
        const thresh = sm.clearR + tr.radius * 0.65;
        for (let k = 0; k < sm.pts.length; k++) {
          if (dist(tr.x, tr.y, sm.pts[k].x, sm.pts[k].y) < thresh) {
            blocked = true;
            break;
          }
        }
        if (blocked) break;
      }
      if (!blocked && roadGraph.roundabouts) {
        for (const rb of roadGraph.roundabouts) {
          if (dist(tr.x, tr.y, rb.cx, rb.cy) < rb.radius + 14) {
            blocked = true;
            break;
          }
        }
      }
      if (!blocked && terrain.railways && terrain.railways.length > 0) {
        const railClear = 6.8 + tr.radius * 0.55;
        const railClearSq = railClear * railClear;
        for (let r = 0; r < terrain.railways.length && !blocked; r++) {
          const rPts = terrain.railways[r].points;
          if (!rPts || rPts.length < 2) continue;
          for (let k = 0; k < rPts.length - 1; k++) {
            const ax = rPts[k].x, ay = rPts[k].y;
            const bx = rPts[k + 1].x, by = rPts[k + 1].y;
            const dx = bx - ax, dy = by - ay;
            const lenSq = dx * dx + dy * dy;
            const t = lenSq > 1e-4 ? Math.max(0, Math.min(1, ((tr.x - ax) * dx + (tr.y - ay) * dy) / lenSq)) : 0;
            const px = ax + dx * t;
            const py = ay + dy * t;
            if ((tr.x - px) * (tr.x - px) + (tr.y - py) * (tr.y - py) < railClearSq) {
              blocked = true;
              break;
            }
          }
        }
      }
      if (!blocked && bBoxes.length > 0) {
        const tPad = (tr.radius || 3.5) * 0.55;
        for (let b = 0; b < bBoxes.length; b++) {
          const bb = bBoxes[b];
          const dx = tr.x - bb.cx;
          const dy = tr.y - bb.cy;
          const maxR = bb.rad + tPad;
          if (dx * dx + dy * dy > maxR * maxR) continue;
          if (bb.polygon && pointInPolygon(tr.x, tr.y, bb.polygon)) {
            blocked = true;
            break;
          }
          const lx = dx * bb.cos - dy * bb.sin;
          const ly = dx * bb.sin + dy * bb.cos;
          if (Math.abs(lx) <= bb.hw + tPad && Math.abs(ly) <= bb.hd + tPad) {
            blocked = true;
            break;
          }
        }
      }
      if (blocked) {
        nextCleared.add(i);
        // Spawn tactile "poof" effect if this tree was visible before the latest road/building edit!
        if (isSameTerrain && !prevCleared.has(i) && this.poofEffects.length < 90) {
          this._spawnTreePoof(tr.x, tr.y, tr.radius, tr.kind);
        }
      }
    }
    this.clearedTreeSet = nextCleared;

    // 2. Detect river / situ bridge spans, hillside embankments & sawah re-bordering cuts along every road
    this.bridgeSpans = [];
    this.hillEmbankments = [];
    this.sawahCuts = [];
    this.roadsidePlots = [];

    const isPointInSawah = (px, py) => {
      const list = this._sawahParcels;
      if (!list || list.length === 0) return false;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (px >= s.rx && px <= s.rx + s.rw && py >= s.ry && py <= s.ry + s.rh) return true;
      }
      return false;
    };

    const isPointNearAnyRoad = (px, py, ignoreSegId, extraMargin = 4) => {
      for (let j = 0; j < segSamples.length; j++) {
        const sm = segSamples[j];
        if (sm.seg.id === ignoreSegId) continue;
        if (px < sm.minX || px > sm.maxX || py < sm.minY || py > sm.maxY) continue;
        const thresh = sm.clearR + extraMargin;
        for (let k = 0; k < sm.pts.length; k++) {
          if (dist(px, py, sm.pts[k].x, sm.pts[k].y) < thresh) return true;
        }
      }
      return false;
    };

    const isPointInList = (px, py, polys) => {
      for (let i = 0; i < (polys || []).length; i++) {
        if (pointInPolygon(px, py, polys[i])) return true;
      }
      return false;
    };

    for (let j = 0; j < segSamples.length; j++) {
      const sm = segSamples[j];
      const { seg, n0, n1, spec, approxLen, steps, pts } = sm;
      const elev = seg.elevation || 0;

      // 2a. Water-crossing bridge spans (for ground & flyover roads — checks centerline + road edges so even narrow streams get clean bridges!)
      if (elev >= 0) {
        let inWater = false;
        let spanStart = 0;
        const padT = Math.min(0.16, 4.8 / Math.max(8, approxLen));
        const edgeCheckOff = Math.max(1.8, (spec.pavedW || 6) * 0.36);
        for (let k = 0; k <= steps; k++) {
          const p = pts[k];
          let wet = isPointInWater(p.x, p.y, terrain);
          if (!wet) {
            const tVal = k / steps;
            const nrm = quadNormal(n0, seg.ctrl, n1, tVal);
            if (
              isPointInWater(p.x + nrm.x * edgeCheckOff, p.y + nrm.y * edgeCheckOff, terrain) ||
              isPointInWater(p.x - nrm.x * edgeCheckOff, p.y - nrm.y * edgeCheckOff, terrain)
            ) {
              wet = true;
            }
          }
          if (wet && !inWater) {
            inWater = true;
            spanStart = Math.max(0.015, k / steps - padT);
          } else if ((!wet || k === steps) && inWater) {
            inWater = false;
            const spanEnd = Math.min(0.985, k / steps + padT);
            if ((spanEnd - spanStart) * approxLen >= 4.2) {
              const pA = quadPoint(n0, seg.ctrl, n1, spanStart);
              const pM = quadPoint(n0, seg.ctrl, n1, (spanStart + spanEnd) * 0.5);
              const pB = quadPoint(n0, seg.ctrl, n1, spanEnd);
              const margin = (spec.totalW || 10) + 14;
              const bounds = {
                minX: Math.min(pA.x, pM.x, pB.x) - margin,
                maxX: Math.max(pA.x, pM.x, pB.x) + margin,
                minY: Math.min(pA.y, pM.y, pB.y) - margin,
                maxY: Math.max(pA.y, pM.y, pB.y) + margin,
              };
              this.bridgeSpans.push({ seg, n0, n1, spec, elev, tA: spanStart, tB: spanEnd, approxLen, bounds });
            }
          }
        }
      }

      // 2b. Hillside embankment spans (when ground road traverses a hill ridge)
      if (elev === 0 && terrain.hills && terrain.hills.length > 0 && !seg.isRoundabout) {
        let onHill = false;
        let hStart = 0;
        for (let k = 0; k <= steps; k++) {
          const p = pts[k];
          const hitHill = terrain.hills.some((h) => h.rings && h.rings[0] && pointInPolygon(p.x, p.y, h.rings[0]));
          if (hitHill && !onHill) {
            onHill = true;
            hStart = k / steps;
          } else if ((!hitHill || k === steps) && onHill) {
            onHill = false;
            const hEnd = k / steps;
            if ((hEnd - hStart) * approxLen >= 12) {
              this.hillEmbankments.push({ seg, n0, n1, spec, tA: hStart, tB: hEnd, approxLen });
            }
          }
        }
      }

      // 2c. Sawah Re-Bordering spans (when a ground road cuts across rectangular rice paddies, rebuilds pematang borders!)
      if (elev === 0 && this._sawahParcels && this._sawahParcels.length > 0 && !seg.isRoundabout) {
        let inSawah = false;
        let sStart = 0;
        for (let k = 0; k <= steps; k++) {
          const p = pts[k];
          const hitSawah = !isPointInWater(p.x, p.y, terrain) && isPointInSawah(p.x, p.y);
          if (hitSawah && !inSawah) {
            inSawah = true;
            sStart = k / steps;
          } else if ((!hitSawah || k === steps) && inSawah) {
            inSawah = false;
            const sEnd = k / steps;
            if ((sEnd - sStart) * approxLen >= 6) {
              const pA = quadPoint(n0, seg.ctrl, n1, sStart);
              const pM = quadPoint(n0, seg.ctrl, n1, (sStart + sEnd) * 0.5);
              const pB = quadPoint(n0, seg.ctrl, n1, sEnd);
              const margin = (spec.totalW || 10) + 10;
              const bounds = {
                minX: Math.min(pA.x, pM.x, pB.x) - margin,
                maxX: Math.max(pA.x, pM.x, pB.x) + margin,
                minY: Math.min(pA.y, pM.y, pB.y) - margin,
                maxY: Math.max(pA.y, pM.y, pB.y) + margin,
              };
              this.sawahCuts.push({ seg, n0, n1, spec, tA: sStart, tB: sEnd, approxLen, bounds });
            }
          }
        }
      }
    }

    // Phase 4: Generate lightweight, deterministic Nusantara roadside buildings (rumah limasan & ruko kota)
    this.roadsideBuildings = [];
    const maxBuildings = 260;
    const roofPalettes = ['#c46342', '#b5563b', '#d1784e', '#7e8c8d', '#9ba8a3', '#a85a46'];
    for (let sIdx = 0; sIdx < segSamples.length && this.roadsideBuildings.length < maxBuildings; sIdx++) {
      const ss = segSamples[sIdx];
      const seg = ss.seg;
      if (ss.elev !== 0 || seg.isRoundabout || seg.isSlipRoad || !seg.sidewalk || ss.approxLen < 42) continue;
      if (seg.type === 'highway' || seg.type === 'ramp') continue;

      const isUrban = seg.type === 'arterial' || seg.type === 'avenue' || seg.type === 'busway';
      const stepMeters = isUrban ? 24 : 28;
      const slots = Math.min(8, Math.floor((ss.approxLen - 28) / stepMeters));
      let seed = 0;
      for (let c = 0; c < seg.id.length; c++) seed = (seed * 31 + seg.id.charCodeAt(c)) | 0;

      for (let k = 0; k < slots && this.roadsideBuildings.length < maxBuildings; k++) {
        const t = (16 + (k + 0.5) * stepMeters) / ss.approxLen;
        if (t <= 0.16 || t >= 0.84) continue;
        const p = quadPoint(ss.n0, seg.ctrl, ss.n1, t);
        const n = quadNormal(ss.n0, seg.ctrl, ss.n1, t);
        const tan = quadTangent(ss.n0, seg.ctrl, ss.n1, t);
        const ang = Math.atan2(tan.y, tan.x);

        for (const side of [-1, 1]) {
          const h = Math.abs((seed + k * 73 + (side > 0 ? 19 : 5)) % 100);
          if (h > 58) continue; // Keep natural breathing room & gardens between buildings
          const bw = isUrban ? 10 + (h % 5) : 7.5 + (h % 4);
          const bd = isUrban ? 8.5 + (h % 4) : 6.5 + (h % 3);
          const off = ss.spec.totalW * 0.5 + bd * 0.5 + 3.4;
          const bx = p.x + n.x * side * off;
          const by = p.y + n.y * side * off;

          if (!isPointInBoundary(bx, by, terrain)) continue;
          if (isPointInWater(bx, by, terrain)) continue;

          // Ensure building never overlaps ANY road segment in the network!
          let overlapsRoad = false;
          for (let j = 0; j < segSamples.length; j++) {
            const o = segSamples[j];
            if (o.elev !== 0) continue;
            const pad = o.spec.totalW * 0.5 + Math.max(bw, bd) * 0.56 + 1.8;
            if (bx < o.minX - pad || bx > o.maxX + pad || by < o.minY - pad || by > o.maxY + pad) continue;
            for (let m = 0; m < o.pts.length; m++) {
              if (dist(bx, by, o.pts[m].x, o.pts[m].y) < pad) {
                overlapsRoad = true;
                break;
              }
            }
            if (overlapsRoad) break;
          }
          if (overlapsRoad) continue;

          this.roadsideBuildings.push({
            x: bx,
            y: by,
            w: bw,
            d: bd,
            angle: ang,
            isUrban,
            roof: roofPalettes[h % roofPalettes.length],
          });
        }
      }
    }
  }

  _drawRoadsideBuildings(ctx, camera) {
    if (!this.roadsideBuildings || this.roadsideBuildings.length === 0 || camera.zoom < 0.32) return;
    const bounds = camera.getVisibleBounds();
    const pad = 22;
    const isLit = this._timeOfDay === 'dusk' || this._timeOfDay === 'night';
    ctx.save();
    for (let i = 0; i < this.roadsideBuildings.length; i++) {
      const b = this.roadsideBuildings[i];
      if (b.x < bounds.minX - pad || b.x > bounds.maxX + pad || b.y < bounds.minY - pad || b.y > bounds.maxY + pad) {
        continue;
      }
      ctx.save();
      ctx.translate(b.x, b.y);
      ctx.rotate(b.angle);

      const hw = b.w * 0.5;
      const hd = b.d * 0.5;

      // Subtle pekarangan / paved courtyard border
      ctx.fillStyle = b.isUrban ? 'rgba(205, 212, 208, 0.55)' : 'rgba(136, 178, 114, 0.52)';
      ctx.fillRect(-hw - 1.0, -hd - 1.0, b.w + 2.0, b.d + 2.0);

      // Soft ground shadow
      ctx.fillStyle = 'rgba(18, 34, 24, 0.22)';
      ctx.fillRect(-hw + 1.3, -hd + 1.5, b.w, b.d);

      // Building footprint / wall base
      ctx.fillStyle = b.isUrban ? '#e7ebe6' : '#f1eee6';
      ctx.fillRect(-hw, -hd, b.w, b.d);

      if (b.isUrban) {
        // Modern 2D Ruko Nusantara: parapet roof, recessed deck, rooftop AC/toren unit & front awning
        ctx.fillStyle = '#c5cfc9';
        ctx.fillRect(-hw * 0.88, -hd * 0.88, b.w * 0.88, b.d * 0.88);
        ctx.fillStyle = '#9aa8a1';
        ctx.fillRect(-hw * 0.42, -hd * 0.42, b.w * 0.42, b.d * 0.42);
        // Rooftop AC / water tank detail
        ctx.fillStyle = '#dce4e0';
        ctx.fillRect(hw * 0.2, -hd * 0.58, b.w * 0.16, b.d * 0.24);
        ctx.fillStyle = '#3b82c4';
        ctx.beginPath();
        ctx.arc(-hw * 0.55, hd * 0.35, Math.min(1.1, b.d * 0.14), 0, Math.PI * 2);
        ctx.fill();
        // Warm storefront glow at dusk/night
        if (isLit) {
          ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(255, 224, 145, 0.65)' : 'rgba(255, 224, 145, 0.38)';
          ctx.fillRect(-hw * 0.78, -hd - 0.5, b.w * 0.78, 0.85);
        }
      } else {
        // Traditional Indonesian 2D Rumah Limasan (4-slope terracotta hipped roof with ridge lines)
        ctx.fillStyle = b.roof;
        ctx.fillRect(-hw * 0.96, -hd * 0.96, b.w * 0.96, b.d * 0.96);
        // Subtle shaded lower roof slope for crisp 2D depth
        ctx.fillStyle = 'rgba(24, 16, 12, 0.14)';
        ctx.beginPath();
        ctx.moveTo(-hw * 0.96, hd * 0.96);
        ctx.lineTo(hw * 0.96, hd * 0.96);
        ctx.lineTo(hw * 0.45, 0);
        ctx.lineTo(-hw * 0.45, 0);
        ctx.closePath();
        ctx.fill();
        // Hip & ridge lines (bubungan atap limasan)
        ctx.strokeStyle = 'rgba(255, 238, 218, 0.6)';
        ctx.lineWidth = 0.5;
        ctx.beginPath();
        ctx.moveTo(-hw * 0.45, 0);
        ctx.lineTo(hw * 0.45, 0);
        ctx.moveTo(-hw * 0.95, -hd * 0.95);
        ctx.lineTo(-hw * 0.45, 0);
        ctx.lineTo(-hw * 0.95, hd * 0.95);
        ctx.moveTo(hw * 0.95, -hd * 0.95);
        ctx.lineTo(hw * 0.45, 0);
        ctx.lineTo(hw * 0.95, hd * 0.95);
        ctx.stroke();
        // Warm porch lamp glow at dusk/night
        if (isLit && i % 2 === 0) {
          ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(255, 218, 128, 0.55)' : 'rgba(255, 218, 128, 0.30)';
          ctx.beginPath();
          ctx.arc(0, -hd - 0.6, 1.4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }
    ctx.restore();
  }

  /**
   * Semi-realistic boulder: soft shadow, faceted grey body, NW highlight, moss patch.
   */
  _drawRock(c, x, y, r, rnd) {
    c.fillStyle = 'rgba(30, 40, 30, 0.22)';
    c.beginPath();
    c.ellipse(x + r * 0.45, y + r * 0.55, r * 1.15, r * 0.8, 0.3, 0, Math.PI * 2);
    c.fill();
    const n = 7;
    const pts = [];
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2;
      const rr = r * (0.78 + rnd() * 0.4);
      pts.push([x + Math.cos(a) * rr, y + Math.sin(a) * rr * 0.82]);
    }
    c.beginPath();
    c.moveTo(pts[0][0], pts[0][1]);
    for (let k = 1; k < n; k++) c.lineTo(pts[k][0], pts[k][1]);
    c.closePath();
    const g = c.createLinearGradient(x - r, y - r, x + r, y + r);
    g.addColorStop(0, '#c9c6bb');
    g.addColorStop(0.55, '#9c9a90');
    g.addColorStop(1, '#6f6e68');
    c.fillStyle = g;
    c.fill();
    c.strokeStyle = 'rgba(60, 60, 54, 0.35)';
    c.lineWidth = 0.5;
    c.stroke();
    c.fillStyle = 'rgba(244, 242, 232, 0.5)';
    c.beginPath();
    c.ellipse(x - r * 0.3, y - r * 0.32, r * 0.38, r * 0.24, -0.5, 0, Math.PI * 2);
    c.fill();
    if (r > 2.6) {
      c.fillStyle = 'rgba(96, 140, 72, 0.45)';
      c.beginPath();
      c.ellipse(x + r * 0.25, y - r * 0.15, r * 0.34, r * 0.2, 0.4, 0, Math.PI * 2);
      c.fill();
    }
  }

  /**
   * Living 2D Map Realism: Animated waves, shoreline lapping ripples, and sun/moon water shimmer on rivers, situ & lakes.
   */
  _drawWaterAnimations(ctx, terrain, camera, simTime) {
    if (!terrain || camera.zoom < 0.28) return;
    const rivers = terrain.rivers || [];
    const waters = terrain.waterPolygons || [];
    if (rivers.length === 0 && waters.length === 0) return;

    const bounds = this._activeBounds || camera.getVisibleBounds();
    const night = this._timeOfDay === 'night';
    const dusk = this._timeOfDay === 'dusk';

    ctx.save();
    if (!this._regionClipped && terrain.boundaryPolygons && terrain.boundaryPolygons.length > 0) {
      const bp = this._getBoundaryPath2D(terrain);
      if (bp) ctx.clip(bp);
    }

    // 1. Situ, Danau & Waduk: realistic pulsing shoreline lapping waves + drifting wave crests + sun/moon shimmer
    if (waters.length > 0) {
      const waveCol = night
        ? 'rgba(182, 222, 255, 0.20)'
        : dusk
          ? 'rgba(255, 220, 178, 0.34)'
          : 'rgba(244, 252, 255, 0.38)';
      const troughCol = night
        ? 'rgba(14, 34, 62, 0.20)'
        : 'rgba(28, 92, 134, 0.16)';
      const shoreFoamCol = night
        ? 'rgba(170, 215, 250, 0.22)'
        : dusk
          ? 'rgba(255, 232, 200, 0.36)'
          : 'rgba(240, 252, 255, 0.44)';

      for (let wi = 0; wi < waters.length; wi++) {
        const poly = waters[wi];
        if (!poly || poly.length < 3) continue;

        // Cache bounding box & Path2D once per polygon for 60 FPS culling + clipping
        if (!poly._waterBounds) {
          let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
          const p2d = new Path2D();
          p2d.moveTo(poly[0].x, poly[0].y);
          for (let k = 0; k < poly.length; k++) {
            const pt = poly[k];
            if (pt.x < minX) minX = pt.x;
            if (pt.x > maxX) maxX = pt.x;
            if (pt.y < minY) minY = pt.y;
            if (pt.y > maxY) maxY = pt.y;
            if (k > 0) p2d.lineTo(pt.x, pt.y);
          }
          p2d.closePath();
          poly._waterBounds = { minX, maxX, minY, maxY };
          poly._waterPath = p2d;
        }

        const wb = poly._waterBounds;
        if (wb.maxX < bounds.minX - 10 || wb.minX > bounds.maxX + 10 || wb.maxY < bounds.minY - 10 || wb.minY > bounds.maxY + 10) {
          continue;
        }

        ctx.save();
        ctx.clip(poly._waterPath);

        // 1a. Gentle pulsing shoreline lapping waves (ombak tepi danau/situ)
        const lapPulse = 0.5 + 0.5 * Math.sin(simTime * 1.65 + wi * 1.3);
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.strokeStyle = shoreFoamCol;
        ctx.lineWidth = 1.2 + lapPulse * 1.4;
        ctx.setLineDash([7, 11]);
        ctx.lineDashOffset = -(simTime * 3.5 + wi * 5);
        ctx.stroke(poly._waterPath);

        const lapPulse2 = 0.5 + 0.5 * Math.sin(simTime * 1.65 + wi * 1.3 + Math.PI);
        ctx.strokeStyle = waveCol;
        ctx.lineWidth = 4.2 + lapPulse2 * 2.2;
        ctx.setLineDash([4, 18]);
        ctx.lineDashOffset = simTime * 2.4 + wi * 9;
        ctx.stroke(poly._waterPath);
        ctx.setLineDash([]);

        // 1b. Drifting sinusoidal wavelets & specular glints across the visible water surface
        const visMinX = Math.max(wb.minX, bounds.minX - 18);
        const visMaxX = Math.min(wb.maxX, bounds.maxX + 18);
        const visMinY = Math.max(wb.minY, bounds.minY - 18);
        const visMaxY = Math.min(wb.maxY, bounds.maxY + 18);
        const rowSpacing = camera.zoom >= 0.55 ? 11 : 16;
        const colSpacing = camera.zoom >= 0.55 ? 20 : 28;
        const startRow = Math.floor(visMinY / rowSpacing);
        const endRow = Math.ceil(visMaxY / rowSpacing);
        const startCol = Math.floor(visMinX / colSpacing);
        const endCol = Math.ceil(visMaxX / colSpacing);

        ctx.lineWidth = camera.zoom >= 0.55 ? 1.05 : 1.35;
        ctx.strokeStyle = waveCol;
        ctx.beginPath();
        for (let r = startRow; r <= endRow; r++) {
          const baseY = r * rowSpacing;
          const rowShift = ((r & 1) ? colSpacing * 0.5 : 0) + ((simTime * (4.2 + (r % 3) * 1.1)) % colSpacing);
          for (let cIdx = startCol - 1; cIdx <= endCol + 1; cIdx++) {
            const wx = cIdx * colSpacing + rowShift;
            const phase = simTime * 2.2 + r * 0.9 + cIdx * 1.4;
            const wy = baseY + Math.sin(phase) * 1.4;
            const wLen = 4.6 + 2.2 * Math.sin(phase * 0.7);
            ctx.moveTo(wx - wLen, wy);
            ctx.quadraticCurveTo(wx, wy - 1.35, wx + wLen, wy);
          }
        }
        ctx.stroke();

        // Subtle secondary wave troughs for realistic 2D depth
        if (camera.zoom >= 0.48) {
          ctx.strokeStyle = troughCol;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          for (let r = startRow; r <= endRow; r += 2) {
            const baseY = r * rowSpacing + 3.2;
            const rowShift = ((simTime * 3.1) % colSpacing);
            for (let cIdx = startCol - 1; cIdx <= endCol + 1; cIdx += 2) {
              const wx = cIdx * colSpacing + rowShift;
              const wy = baseY + Math.cos(simTime * 1.8 + r + cIdx) * 1.1;
              ctx.moveTo(wx - 4.2, wy);
              ctx.quadraticCurveTo(wx, wy + 1.1, wx + 4.2, wy);
            }
          }
          ctx.stroke();
        }

        ctx.restore();
      }
    }

    // 2. Rivers: viewport-culled flowing current ribbons, gentle surface ripples & bank foam
    if (rivers.length > 0) {
      const layers = [
        {
          dash: [10, 22],
          speed: 15,
          wf: 0.16,
          off: -0.22,
          col: night ? 'rgba(180,224,255,0.18)' : dusk ? 'rgba(255,222,184,0.38)' : 'rgba(255,255,255,0.44)',
        },
        {
          dash: [5, 13],
          speed: 23,
          wf: 0.11,
          off: 0.22,
          col: night ? 'rgba(160,210,250,0.14)' : dusk ? 'rgba(255,208,165,0.30)' : 'rgba(235,248,255,0.34)',
        },
        {
          dash: [14, 34],
          speed: 9,
          wf: 0.20,
          off: 0.0,
          col: night ? 'rgba(30,70,110,0.16)' : 'rgba(32,102,144,0.18)',
        },
      ];
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      for (let i = 0; i < rivers.length; i++) {
        const r = rivers[i];
        if (!r.points || r.points.length < 2) continue;
        if (!r._riverBounds) {
          let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
          for (let k = 0; k < r.points.length; k++) {
            const pt = r.points[k];
            if (pt.x < minX) minX = pt.x;
            if (pt.x > maxX) maxX = pt.x;
            if (pt.y < minY) minY = pt.y;
            if (pt.y > maxY) maxY = pt.y;
          }
          r._riverBounds = { minX, maxX, minY, maxY };
        }
        const rb = r._riverBounds;
        const pad = (r.width || 10) + 12;
        if (rb.maxX < bounds.minX - pad || rb.minX > bounds.maxX + pad || rb.maxY < bounds.minY - pad || rb.minY > bounds.maxY + pad) {
          continue;
        }

        const n = r.points.length;
        for (let li = 0; li < layers.length; li++) {
          const L = layers[li];
          ctx.strokeStyle = L.col;
          ctx.setLineDash(L.dash);
          ctx.lineDashOffset = -(simTime * L.speed);
          ctx.lineWidth = Math.max(0.85, Math.min(2.6, r.width * L.wf));
          ctx.beginPath();
          for (let k = 0; k < n; k++) {
            const p = r.points[k];
            const q = r.points[Math.min(n - 1, k + 1)];
            const o = r.points[Math.max(0, k - 1)];
            let dx = q.x - o.x;
            let dy = q.y - o.y;
            const len = Math.hypot(dx, dy) || 1;
            dx /= len; dy /= len;
            // Subtle sinusoidal weave so river currents look like living moving ripples
            const waveShift = (L.off + Math.sin(simTime * 2.1 + k * 0.7 + li) * 0.045) * r.width;
            const x = p.x - dy * waveShift;
            const y = p.y + dx * waveShift;
            if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
      }
      ctx.setLineDash([]);
    }

    ctx.restore();
  }

  _ensureCloudSprites() {
    if (this._cloudSprites) return this._cloudSprites;
    const makeCloudCanvas = (variant, mode) => {
      // mode: 'dayShadow' | 'duskShadow' | 'dayCloud' | 'duskCloud'
      const cw = 360;
      const ch = 220;
      const can = document.createElement('canvas');
      can.width = cw;
      can.height = ch;
      const c = can.getContext('2d');
      const cx = cw * 0.5;
      const cy = ch * 0.5;
      const isShadow = mode === 'dayShadow' || mode === 'duskShadow';
      const dusk = mode === 'duskShadow' || mode === 'duskCloud';
      for (let k = 0; k < 7; k++) {
        const ox = (k - 3) * 34 + Math.sin(variant * 5 + k * 2.3) * 14;
        const oy = Math.cos(variant * 3 + k * 1.7) * 20;
        const rr = 62 - Math.abs(k - 3) * 7 + (k % 2) * 8;
        const gx = cx + ox;
        const gy = cy + oy;
        const g = c.createRadialGradient(gx - rr * 0.2, gy - rr * 0.25, rr * 0.1, gx, gy, rr);
        if (isShadow) {
          const sh = dusk ? '42, 24, 38' : '22, 44, 34';
          g.addColorStop(0, `rgba(${sh}, 0.05)`);
          g.addColorStop(1, `rgba(${sh}, 0)`);
        } else {
          const w = dusk ? '255, 218, 200' : '255, 255, 255';
          const s = dusk ? '210, 170, 170' : '214, 226, 238';
          g.addColorStop(0, `rgba(${w}, 0.11)`);
          g.addColorStop(0.55, `rgba(${w}, 0.05)`);
          g.addColorStop(0.85, `rgba(${s}, 0.015)`);
          g.addColorStop(1, `rgba(${s}, 0)`);
        }
        c.fillStyle = g;
        c.beginPath();
        c.arc(gx, gy, rr, 0, Math.PI * 2);
        c.fill();
      }
      return can;
    };
    this._cloudSprites = {
      dayShadow: [0, 1, 2].map((v) => makeCloudCanvas(v, 'dayShadow')),
      duskShadow: [0, 1, 2].map((v) => makeCloudCanvas(v, 'duskShadow')),
      dayCloud: [0, 1, 2].map((v) => makeCloudCanvas(v, 'dayCloud')),
      duskCloud: [0, 1, 2].map((v) => makeCloudCanvas(v, 'duskCloud')),
    };
    return this._cloudSprites;
  }

  /**
   * Living 2D Sky Ambiance: Pre-rendered volumetric clouds & calm soaring tropical birds (zero per-frame gradient allocations!).
   */
  _drawLivingSkyAmbiance(ctx, terrain, camera, simTime) {
    if (!terrain || this._timeOfDay === 'night') return;
    const half = terrain.half || 1200;
    const span = half * 2.4;

    ctx.save();
    if (!this._regionClipped && terrain.boundaryPolygons && terrain.boundaryPolygons.length > 0) {
      const bp = this._getBoundaryPath2D(terrain);
      if (bp) ctx.clip(bp);
    }

    // 1. SimCity4-style volumetric clouds using pre-rendered sprites (replaces 98 createRadialGradient calls/frame!)
    const dusk = this._timeOfDay === 'dusk';
    const sprites = this._ensureCloudSprites();
    const shArr = dusk ? sprites.duskShadow : sprites.dayShadow;
    const clArr = dusk ? sprites.duskCloud : sprites.dayCloud;
    const bnds = this._activeBounds || camera.getVisibleBounds();
    const NC = 7;
    for (let pass = 0; pass < 2; pass++) {
      const arr = pass === 0 ? shArr : clArr;
      for (let i = 0; i < NC; i++) {
        const cx = (((simTime * (6 + (i % 4) * 2.1) + i * 560) % span) - half * 1.2);
        const cy = -half * 0.8 + i * (half * 0.28) + Math.sin(simTime * 0.09 + i * 1.7) * 36;
        const sc = 1 + (i % 3) * 0.35;
        const off = pass === 0 ? 46 : 0; // ground shadow offset SE
        const px = cx + off;
        const py = cy + off * 0.8;
        const drawW = 360 * sc;
        const drawH = 220 * sc;
        if (px < bnds.minX - drawW * 0.5 || px > bnds.maxX + drawW * 0.5 || py < bnds.minY - drawH * 0.5 || py > bnds.maxY + drawH * 0.5) continue;
        ctx.drawImage(arr[i % arr.length], px - drawW * 0.5, py - drawH * 0.5, drawW, drawH);
      }
    }

    // 2. Tiny calm soaring tropical birds (burung walet / bangau silhouettes gliding high)
    if (camera.zoom > 0.45) {
      ctx.strokeStyle = 'rgba(34, 48, 42, 0.42)';
      ctx.lineWidth = 0.85;
      ctx.lineCap = 'round';
      for (let b = 0; b < 5; b++) {
        const orbitR = 160 + b * 95;
        const ang = simTime * (0.09 + (b % 3) * 0.025) + b * 1.35;
        const bx = Math.cos(ang) * orbitR + Math.sin(b * 2.7) * 220;
        const by = Math.sin(ang * 0.85) * orbitR * 0.75 + Math.cos(b * 1.9) * 180;
        const flap = Math.sin(simTime * 6.5 + b * 1.8) * 1.1;
        ctx.save();
        ctx.translate(bx, by);
        ctx.rotate(ang + Math.PI * 0.5);
        ctx.beginPath();
        ctx.moveTo(-2.4, flap);
        ctx.quadraticCurveTo(-1.0, -1.2, 0, 0);
        ctx.quadraticCurveTo(1.0, -1.2, 2.4, flap);
        ctx.stroke();
        ctx.restore();
      }
    }
    ctx.restore();
  }

  /**
   * Render a Road-Connected, Road-Facing 3-Level 2D Building Lot
   * (Penduduk / Komersil / Industri × Kecil / Sedang / Besar)
   * Local -Y ALWAYS faces directly toward the connected road!
   */
  _drawBuildingLot(ctx, zone, simTime, isLit, isSelected, invScale, showDetail) {
    const w = zone.width || 24;
    const d = zone.depth || 20;
    const hw = w * 0.5;
    const hd = d * 0.5;
    const lvl = zone.level || (zone.density === 'low' ? 1 : zone.density === 'high' ? 3 : 2);
    const cx = zone.center ? zone.center.x : zone.bounds.cx;
    const cy = zone.center ? zone.center.y : zone.bounds.cy;
    const angle = zone.angle || 0;

    // 1. Oriented Building Lot (Local -Y = FRONT facing road, +Y = BACK; no external asphalt driveway apron)
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);

    // Helper: draw 4-slope Nusantara Limasan pitched hipped roof with crisp ridge & sunlit facets
    const drawLimasanRoof = (x, y, rw, rd, baseCol, lightCol, darkCol) => {
      ctx.fillStyle = 'rgba(16, 28, 18, 0.26)';
      ctx.fillRect(x + 1.0, y + 1.1, rw, rd);
      ctx.fillStyle = baseCol;
      ctx.fillRect(x, y, rw, rd);
      const ridgeInset = Math.min(rw, rd) * 0.28;
      const rx0 = x + ridgeInset;
      const rx1 = x + rw - ridgeInset;
      const ry = y + rd * 0.5;
      // Front sunlit slope (facing -Y road)
      ctx.fillStyle = lightCol;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + rw, y);
      ctx.lineTo(rx1, ry);
      ctx.lineTo(rx0, ry);
      ctx.closePath();
      ctx.fill();
      // Rear shaded slope
      ctx.fillStyle = darkCol;
      ctx.beginPath();
      ctx.moveTo(x, y + rd);
      ctx.lineTo(x + rw, y + rd);
      ctx.lineTo(rx1, ry);
      ctx.lineTo(rx0, ry);
      ctx.closePath();
      ctx.fill();
      // Crisp terracotta hip & ridge lines
      ctx.strokeStyle = 'rgba(255, 244, 232, 0.65)';
      ctx.lineWidth = 0.45;
      ctx.beginPath();
      ctx.moveTo(x, y); ctx.lineTo(rx0, ry); ctx.lineTo(x, y + rd);
      ctx.moveTo(x + rw, y); ctx.lineTo(rx1, ry); ctx.lineTo(x + rw, y + rd);
      ctx.moveTo(rx0, ry); ctx.lineTo(rx1, ry);
      ctx.stroke();
    };

    // Helper: draw layered tropical garden tree
    const drawTree = (tx, ty, r = 1.9, colA = '#358540', colB = '#56ad5b') => {
      ctx.fillStyle = 'rgba(14, 32, 16, 0.22)';
      ctx.beginPath();
      ctx.arc(tx + 0.6, ty + 0.7, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = colA;
      ctx.beginPath();
      ctx.arc(tx, ty, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = colB;
      ctx.beginPath();
      ctx.arc(tx - r * 0.25, ty - r * 0.25, r * 0.52, 0, Math.PI * 2);
      ctx.fill();
    };

    // Smart Precision Auto-Parking Lot (Parkiran Mini / Umum / Raya)
    if (zone.type === 'parking_lot') {
      // 1. Concrete curb apron + dark clean parking asphalt
      ctx.fillStyle = '#cbd5e1';
      this._roundRect(ctx, -hw, -hd, w, d, 1.4);
      ctx.fill();
      ctx.fillStyle = '#3b424b';
      this._roundRect(ctx, -hw + 1.0, -hd + 1.0, w - 2.0, d - 2.0, 0.9);
      ctx.fill();

      // Open entrance/exit throat flush with front road (-Y)
      const gateW = lvl <= 1 ? 7.6 : 9.4;
      ctx.fillStyle = '#3b424b';
      ctx.fillRect(-gateW * 0.5, -hd - 0.1, gateW, 2.2);

      // 2. Smart auto-calculated perpendicular parking bay grid (matches getLotAccessSpec 1:1!)
      const bayW = 3.5;
      const bayD = 5.4;
      const marginX = 2.6;
      const usableW = Math.max(8, w - marginX * 2);
      const cols = Math.max(3, Math.floor(usableW / bayW));
      const pitch = usableW / cols;
      const startX = -usableW * 0.5;
      const rowYs = lvl <= 1
        ? [hd - 4.0]
        : lvl === 2
          ? [-hd + 5.2, hd - 4.2]
          : [-hd + 5.2, 0.0, hd - 4.2];

      ctx.strokeStyle = 'rgba(248, 250, 252, 0.84)';
      ctx.lineWidth = 0.24;
      for (let rIdx = 0; rIdx < rowYs.length; rIdx++) {
        const ry = rowYs[rIdx];
        const yTop = ry - bayD * 0.5;
        const yBot = ry + bayD * 0.5;
        for (let c = 0; c < cols; c++) {
          const bx0 = startX + c * pitch;
          const bxMid = bx0 + pitch * 0.5;
          if (rIdx === 0 && lvl >= 2 && Math.abs(bxMid) < 5.6) continue;
          if (lvl >= 3 && rIdx === 1 && (c === 0 || c === cols - 1)) continue;

          // Accessible blue bay at first slot near gate
          if (rIdx === 0 && c === 0 && lvl >= 2) {
            ctx.fillStyle = 'rgba(37, 99, 235, 0.38)';
            ctx.fillRect(bx0 + 0.18, yTop + 0.18, pitch - 0.36, bayD - 0.36);
          }

          // Crisp white stall lines + concrete wheel stopper block
          ctx.beginPath();
          ctx.moveTo(bx0, yTop);
          ctx.lineTo(bx0, yBot);
          ctx.moveTo(bx0 + pitch, yTop);
          ctx.lineTo(bx0 + pitch, yBot);
          if (rIdx === rowYs.length - 1) {
            ctx.moveTo(bx0, yBot);
            ctx.lineTo(bx0 + pitch, yBot);
          } else if (rIdx === 0 && lvl >= 2) {
            ctx.moveTo(bx0, yTop);
            ctx.lineTo(bx0 + pitch, yTop);
          }
          ctx.stroke();

          // Concrete wheel stop bumper inside each bay
          ctx.fillStyle = '#cbd5e1';
          const stopY = rIdx === 0 && lvl >= 2 ? yTop + 0.65 : yBot - 0.85;
          ctx.fillRect(bx0 + 0.65, stopY, pitch - 1.3, 0.32);
        }
      }

      // 3. Driving aisle circulation arrows (subtle painted white direction guides)
      const aisleY = lvl <= 1 ? -hd + 5.6 : lvl === 2 ? 0.5 : -hd + 11.4;
      ctx.fillStyle = 'rgba(248, 250, 252, 0.52)';
      for (const ax of [-hw * 0.45, hw * 0.45]) {
        ctx.beginPath();
        const dir = ax < 0 ? -1 : 1;
        ctx.moveTo(ax + dir * 2.2, aisleY);
        ctx.lineTo(ax + dir * 0.6, aisleY - 0.75);
        ctx.lineTo(ax + dir * 0.6, aisleY - 0.25);
        ctx.lineTo(ax - dir * 1.8, aisleY - 0.25);
        ctx.lineTo(ax - dir * 1.8, aisleY + 0.25);
        ctx.lineTo(ax + dir * 0.6, aisleY + 0.25);
        ctx.lineTo(ax + dir * 0.6, aisleY + 0.75);
        ctx.closePath();
        ctx.fill();
      }

      // 4. Landscaped greenery end-caps with shade trees (Sedang & Besar)
      if (lvl >= 2) {
        const islandSpots = lvl >= 3
          ? [{ x: -hw + 2.4, y: 0 }, { x: hw - 2.4, y: 0 }, { x: -hw + 2.2, y: -hd + 2.2 }, { x: hw - 2.2, y: -hd + 2.2 }]
          : [{ x: -hw + 2.2, y: -hd + 2.2 }, { x: hw - 2.2, y: -hd + 2.2 }];
        for (const is of islandSpots) {
          ctx.fillStyle = '#7bb666';
          ctx.beginPath();
          ctx.arc(is.x, is.y, 1.85, 0, Math.PI * 2);
          ctx.fill();
          drawTree(is.x, is.y, 1.55);
        }
      }

      // 5. Automated Entry/Exit Ticket Booth & Red-White Boom Barriers + "P" Sign at front gate (-Y)
      ctx.fillStyle = '#e2e8f0';
      this._roundRect(ctx, -0.85, -hd + 0.5, 1.7, 3.0, 0.35);
      ctx.fill();
      ctx.fillStyle = '#0284c7';
      ctx.fillRect(-0.7, -hd + 0.7, 1.4, 1.1);
      // Entry & exit red-white barrier arms
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 0.38;
      ctx.beginPath();
      ctx.moveTo(-0.85, -hd + 1.8);
      ctx.lineTo(-gateW * 0.45, -hd + 1.8);
      ctx.moveTo(0.85, -hd + 1.8);
      ctx.lineTo(gateW * 0.45, -hd + 1.8);
      ctx.stroke();

      // Crisp blue "P" parking emblem painted at entrance throat
      ctx.fillStyle = '#0284c7';
      this._roundRect(ctx, -1.65, -hd + 4.4, 3.3, 3.1, 0.55);
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 0.25;
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = '800 2.1px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('P', 0, -hd + 6.0);

      // 6. Warm parking floodlight pools at dusk/night
      if (isLit) {
        const lampPts = lvl >= 3
          ? [{ x: -hw * 0.55, y: 0 }, { x: hw * 0.55, y: 0 }, { x: 0, y: -hd + 2.2 }]
          : [{ x: 0, y: 0 }];
        const glowR = this._timeOfDay === 'night' ? 14 : 9;
        for (const lp of lampPts) {
          const g = ctx.createRadialGradient(lp.x, lp.y, 0.5, lp.x, lp.y, glowR);
          g.addColorStop(0, this._timeOfDay === 'night' ? 'rgba(255, 232, 160, 0.46)' : 'rgba(255, 232, 160, 0.22)');
          g.addColorStop(1, 'rgba(255, 232, 160, 0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(lp.x, lp.y, glowR, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      if (isSelected) {
        ctx.strokeStyle = '#0284c7';
        ctx.lineWidth = Math.max(0.8, 1.4 * invScale);
        this._roundRect(ctx, -hw - 0.5, -hd - 0.5, w + 1.0, d + 1.0, 1.6);
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    // Base lot ground with clean perimeter wall/border
    ctx.fillStyle =
      zone.type === 'residential'
        ? lvl === 1
          ? '#9bc982'
          : lvl === 2
            ? '#a9cf92'
            : '#94c47d'
        : zone.type === 'commercial'
          ? '#cbd3d8'
          : '#b7bdb7';
    this._roundRect(ctx, -hw, -hd, w, d, 1.8);
    ctx.fill();
    ctx.strokeStyle = isSelected ? '#ffffff' : 'rgba(28, 38, 32, 0.30)';
    ctx.lineWidth = isSelected ? Math.max(1.5, 2.2 * invScale) : 0.7;
    if (isSelected) ctx.setLineDash([5 * invScale, 3.5 * invScale]);
    ctx.stroke();
    ctx.setLineDash([]);

    const dwW = zone.driveway ? zone.driveway.width : 4.8;

    if (zone.type === 'residential') {
      const palettes = [
        ['#b85738', '#cf6e4d', '#934128'],
        ['#a44c34', '#bc6349', '#813824'],
        ['#4a5c6c', '#60768a', '#374754'],
        ['#ad6c3c', '#c48352', '#89522a'],
      ];
      const pal = palettes[(zone.variant || 0) % palettes.length];

      if (lvl <= 1) {
        // LEVEL 1 — RUMAH PEDESAAN (16×14m): Rumah kampung/desa sederhana, genteng terakota, halaman rumput & jalan setapak batu
        ctx.fillStyle = '#97b474';
        this._roundRect(ctx, -hw + 0.3, -hd + 0.3, w - 0.6, d - 0.6, 1.4);
        ctx.fill();
        // Low bamboo/wood garden edge along front (-hd)
        ctx.strokeStyle = 'rgba(116, 86, 52, 0.55)';
        ctx.lineWidth = 0.55;
        ctx.beginPath();
        ctx.moveTo(-hw + 0.8, -hd + 0.5); ctx.lineTo(-1.8, -hd + 0.5);
        ctx.moveTo(1.8, -hd + 0.5); ctx.lineTo(hw - 0.8, -hd + 0.5);
        ctx.stroke();
        // Stepping-stone earthen footpath to front veranda
        ctx.fillStyle = '#cfc3a8';
        ctx.fillRect(-1.3, -hd + 0.5, 2.6, 4.6);
        // Whitewashed front veranda
        ctx.fillStyle = '#efeae0';
        ctx.fillRect(-4.2, -2.5, 8.4, 1.6);
        // Simple cozy kampung Limasan roof
        drawLimasanRoof(-5.0, -1.2, 10.0, 6.8, pal[0], pal[1], pal[2]);
        // Small backyard vegetable patch / clothesline area
        ctx.fillStyle = '#7b9956';
        ctx.fillRect(-5.0, 5.8, 4.4, 0.8);
        // Village trees (mangga / pisang)
        drawTree(-hw + 2.1, -hd + 2.8, 1.6, '#3b7d3c', '#63a854');
        drawTree(hw - 2.1, hd - 2.2, 1.8, '#367538', '#5b9e4f');
        if (isLit) {
          ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(255, 222, 134, 0.85)' : 'rgba(255, 222, 134, 0.42)';
          ctx.fillRect(-3.6, -2.8, 7.2, 0.9);
        }
      } else if (lvl === 2) {
        // LEVEL 2 — RUMAH KLASTER MODERN (26×22m): 2 rumah klaster modern minimalis bersebelahan, carport paving, taman rapi, atap modern
        ctx.fillStyle = '#9ac07f';
        this._roundRect(ctx, -hw + 0.3, -hd + 0.3, w - 0.6, d - 0.6, 1.4);
        ctx.fill();
        // Crisp modern white perimeter fence facing road (-hd)
        ctx.fillStyle = '#e7ece8';
        ctx.fillRect(-hw + 0.5, -hd + 0.35, w - 1.0, 0.75);
        // Twin symmetrical modern minimalist houses inside neat lot
        const housePositions = [
          { x: -11.4, pal: palettes[(zone.variant || 0) % palettes.length] },
          { x: 1.0, pal: palettes[((zone.variant || 0) + 2) % palettes.length] },
        ];
        for (const hp of housePositions) {
          // Paved carport & gate gap
          ctx.fillStyle = '#c9cfd0';
          ctx.fillRect(hp.x + 0.8, -hd + 0.3, 4.8, 6.2);
          // Parked compact car roof
          ctx.fillStyle = hp.x < 0 ? '#4d7ea8' : '#d65a47';
          this._roundRect(ctx, hp.x + 2.0, -hd + 1.8, 2.3, 3.4, 0.65);
          ctx.fill();
          // Modern 2-story minimalist roof with flat concrete parapet + pitched gable
          drawLimasanRoof(hp.x, -4.4, 10.4, 12.2, hp.pal[0], hp.pal[1], hp.pal[2]);
          // Solar water heater / skylight
          ctx.fillStyle = 'rgba(42, 78, 114, 0.76)';
          ctx.fillRect(hp.x + 3.2, -1.8, 4.0, 1.6);
          if (isLit) {
            ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(255, 224, 140, 0.8)' : 'rgba(255, 224, 140, 0.4)';
            ctx.fillRect(hp.x + 1.4, -4.9, 7.6, 0.9);
          }
        }
        // Central neat landscaped hedge strip & backyard garden trees
        ctx.fillStyle = '#528e48';
        ctx.fillRect(-0.5, -hd + 2.0, 1.0, d - 4.0);
        drawTree(-hw + 2.4, hd - 2.3, 1.9);
        drawTree(hw - 2.4, hd - 2.3, 1.9);
      } else {
        // LEVEL 3 — RUMAH ELIT & VILLA MEWAH (38×30m): Mansion modern megah, gerbang simetris, bundaran air mancur, garasi ganda, kolam renang pribadi!
        ctx.fillStyle = '#8eb972';
        this._roundRect(ctx, -hw + 0.3, -hd + 0.3, w - 0.6, d - 0.6, 1.6);
        ctx.fill();
        // Ornate cream stone estate wall along front (-hd) with wide gated entrance
        ctx.fillStyle = '#ece9df';
        ctx.fillRect(-hw + 0.6, -hd + 0.4, hw - 5.2, 1.0);
        ctx.fillRect(5.2, -hd + 0.4, hw - 5.2, 1.0);
        // Stone gate pillars
        ctx.fillStyle = '#d4c9b2';
        ctx.fillRect(-5.6, -hd + 0.1, 1.4, 1.6);
        ctx.fillRect(4.2, -hd + 0.1, 1.4, 1.6);

        // Symmetrical grand courtyard motor court with circular fountain facing road (-hd)
        ctx.fillStyle = '#d8d5ca';
        this._roundRect(ctx, -9.8, -hd + 0.4, 19.6, 8.6, 3.0);
        ctx.fill();
        ctx.fillStyle = '#6eb563';
        ctx.beginPath();
        ctx.arc(0, -hd + 4.8, 3.0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#38bdf8';
        ctx.beginPath();
        ctx.arc(0, -hd + 4.8, 1.8, 0, Math.PI * 2);
        ctx.fill();

        // Twin luxury car garage on front-left wing
        ctx.fillStyle = '#e4e0d4';
        ctx.fillRect(-hw + 2.0, -hd + 2.6, 6.2, 6.0);
        ctx.fillStyle = '#334155';
        ctx.fillRect(-hw + 2.8, -hd + 2.6, 2.0, 1.0);
        ctx.fillRect(-hw + 5.4, -hd + 2.6, 2.0, 1.0);

        // Main Grand Luxury Villa (U-shaped contemporary estate around backyard pool!)
        ctx.fillStyle = 'rgba(14, 24, 16, 0.30)';
        ctx.fillRect(-15.4 + 1.8, -5.2 + 2.0, 30.8, 9.6);
        ctx.fillStyle = '#f5f2ea';
        ctx.fillRect(-15.4, -5.2, 30.8, 9.6);
        drawLimasanRoof(-14.6, -4.6, 29.2, 8.6, '#485966', '#617687', '#35434f');
        // Left & right luxury wings framing backyard resort pool
        drawLimasanRoof(-15.4, 3.6, 8.2, 9.2, '#485966', '#617687', '#35434f');
        drawLimasanRoof(7.2, 3.6, 8.2, 9.2, '#485966', '#617687', '#35434f');
        // Glass atrium skylight over main hall
        ctx.fillStyle = 'rgba(162, 224, 250, 0.72)';
        ctx.fillRect(-4.6, -2.6, 9.2, 4.2);

        // Private Backyard Resort Pool Deck & Sparkling Turquoise Pool
        ctx.fillStyle = '#e6e1d4';
        this._roundRect(ctx, -6.2, 4.6, 12.4, 8.2, 1.4);
        ctx.fill();
        ctx.fillStyle = '#29b6f6';
        this._roundRect(ctx, -4.8, 5.6, 9.6, 6.2, 1.0);
        ctx.fill();
        const shimmerY = 6.2 + ((simTime * 1.8) % 4.6);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
        ctx.lineWidth = 0.55;
        ctx.beginPath();
        ctx.moveTo(-3.4, shimmerY);
        ctx.lineTo(3.4, shimmerY);
        ctx.stroke();

        // Symmetrical manicured estate palms/trees
        drawTree(-hw + 2.4, hd - 2.4, 2.0, '#2d6a36', '#569c52');
        drawTree(hw - 2.4, hd - 2.4, 2.0, '#2d6a36', '#569c52');
        drawTree(hw - 2.8, -hd + 3.8, 1.9, '#31723a', '#5da657');
        if (isLit) {
          ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(255, 226, 140, 0.85)' : 'rgba(255, 226, 140, 0.42)';
          ctx.fillRect(-13.8, -5.6, 27.6, 1.1);
        }
      }

      // Children flying colorful Indonesian kites (Layang-Layang) in residential yards during Pagi & Sore only!
      const resSeed = zone.seed || 0.3;
      if (showDetail && this._timeOfDay !== 'night' && (resSeed % 1) < 0.58) {
        const t = simTime || 0;
        const kiteCount = lvl >= 2 && (resSeed % 1) < 0.28 ? 2 : 1;
        const resColors = [
          ['#ef4444', '#ffffff'],
          ['#facc15', '#0ea5e9'],
          ['#f97316', '#fef08a'],
          ['#22c55e', '#ffffff'],
        ];
        for (let ki = 0; ki < kiteCount; ki++) {
          const px = ki === 0 ? (hw - 2.6) : (-hw + 2.8);
          const py = -hd + 2.4;
          const ph = resSeed * 12 + ki * 2.7;
          const colPair = resColors[(Math.floor(resSeed * 17) + ki) % resColors.length];
          const kx = px + (ki === 0 ? -1.4 : 1.5) + Math.sin(t * 1.9 + ph) * 1.25;
          const ky = py - 3.4 + Math.cos(t * 1.5 + ph) * 0.78;
          // Child standing in yard
          ctx.fillStyle = ki === 0 ? '#3b82f6' : '#f43f5e';
          ctx.beginPath();
          ctx.arc(px, py, 0.48, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#1e293b';
          ctx.beginPath();
          ctx.arc(px, py - 0.06, 0.26, 0, Math.PI * 2);
          ctx.fill();
          // Taut curved kite string
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)';
          ctx.lineWidth = 0.2;
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.quadraticCurveTo((px + kx) * 0.5 - 0.35, (py + ky) * 0.5 + 0.5, kx, ky);
          ctx.stroke();
          // Soft kite shadow on ground
          ctx.fillStyle = 'rgba(15, 23, 42, 0.12)';
          ctx.beginPath();
          ctx.ellipse(kx + 1.2, ky + 1.9, 0.6, 0.38, 0.3, 0, Math.PI * 2);
          ctx.fill();
          // Fluttering ribbon tail
          ctx.strokeStyle = colPair[0];
          ctx.lineWidth = 0.24;
          ctx.beginPath();
          ctx.moveTo(kx, ky + 0.7);
          ctx.quadraticCurveTo(kx + Math.sin(t * 5.0 + ph) * 0.65, ky + 1.5, kx - 0.25 + Math.cos(t * 4.5 + ph) * 0.7, ky + 2.3);
          ctx.stroke();
          // Diamond kite (Layang-layang wajik)
          ctx.save();
          ctx.translate(kx, ky);
          ctx.rotate(Math.sin(t * 2.3 + ph) * 0.28);
          ctx.fillStyle = colPair[0];
          ctx.beginPath();
          ctx.moveTo(0, -0.95);
          ctx.lineTo(0.74, 0);
          ctx.lineTo(0, 0.95);
          ctx.lineTo(-0.74, 0);
          ctx.closePath();
          ctx.fill();
          ctx.fillStyle = colPair[1];
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.lineTo(0.74, 0);
          ctx.lineTo(0, 0.95);
          ctx.lineTo(-0.74, 0);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
      }
    } else if (zone.type === 'commercial') {
      if (lvl <= 1) {
        // LEVEL 1 — MINIMARKET INDONESIA (Alfamart / Indomaret) (18×16m)
        const isAlfa = (zone.variant || 0) % 2 === 0;
        ctx.fillStyle = '#687077';
        ctx.fillRect(-hw + 0.8, -hd + 0.4, w - 1.6, 6.0); // paved customer parking
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.75)';
        ctx.lineWidth = 0.35;
        for (let px = -6.0; px <= 6.0; px += 3.0) {
          if (Math.abs(px) < 1.2) continue;
          ctx.beginPath();
          ctx.moveTo(px, -hd + 0.9);
          ctx.lineTo(px, -hd + 4.8);
          ctx.stroke();
        }
        // Main minimarket store box + shadow
        ctx.fillStyle = 'rgba(14, 22, 30, 0.28)';
        ctx.fillRect(-7.4 + 1.1, -1.6 + 1.2, 14.8, 8.6);
        ctx.fillStyle = '#f4f6f8';
        ctx.fillRect(-7.4, -1.6, 14.8, 8.6);
        // Signature Alfamart (Red-Yellow-Blue) or Indomaret (Blue-Yellow-Red) fascia canopy!
        if (isAlfa) {
          ctx.fillStyle = '#dc2626'; ctx.fillRect(-7.4, -2.0, 14.8, 1.5);
          ctx.fillStyle = '#facc15'; ctx.fillRect(-7.4, -0.5, 14.8, 0.65);
          ctx.fillStyle = '#1d4ed8'; ctx.fillRect(-7.4, 0.15, 14.8, 0.65);
        } else {
          ctx.fillStyle = '#1d4ed8'; ctx.fillRect(-7.4, -2.0, 14.8, 1.5);
          ctx.fillStyle = '#facc15'; ctx.fillRect(-7.4, -0.5, 14.8, 0.65);
          ctx.fillStyle = '#dc2626'; ctx.fillRect(-7.4, 0.15, 14.8, 0.65);
        }
        // Clear brand label on storefront roof
        ctx.fillStyle = isAlfa ? '#dc2626' : '#1d4ed8';
        ctx.font = '800 2.5px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(isAlfa ? 'ALFAMART' : 'INDOMARET', 0, 3.6);
        // Rooftop AC units
        ctx.fillStyle = '#9aa8b2';
        ctx.fillRect(-6.2, 1.8, 2.2, 2.0);
        ctx.fillRect(4.0, 1.8, 2.2, 2.0);
        // Entrance door strip
        ctx.fillStyle = '#38bdf8';
        ctx.fillRect(-1.8, -2.0, 3.6, 0.45);
        if (isLit) {
          ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(255, 244, 196, 0.9)' : 'rgba(255, 244, 196, 0.46)';
          ctx.fillRect(-7.0, -2.6, 14.0, 1.0);
        }
      } else if (lvl === 2) {
        // LEVEL 2 — SUPERMARKET & RUKO (Superindo / Naga / Pasar Modern) (30×24m)
        ctx.fillStyle = '#606870';
        ctx.fillRect(-hw + 1.0, -hd + 0.5, w - 2.0, 8.6); // wide striped car parking
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
        ctx.lineWidth = 0.36;
        for (let px = -12.0; px <= 12.0; px += 3.0) {
          if (Math.abs(px) < 1.8) continue;
          ctx.beginPath();
          ctx.moveTo(px, -hd + 1.2);
          ctx.lineTo(px, -hd + 5.8);
          ctx.stroke();
        }
        drawTree(-hw + 2.2, -hd + 2.4, 1.4);
        drawTree(hw - 2.2, -hd + 2.4, 1.4);

        // Main modern Supermarket box
        ctx.fillStyle = 'rgba(12, 20, 30, 0.30)';
        ctx.fillRect(-13.2 + 1.5, -2.8 + 1.6, 26.4, 13.4);
        ctx.fillStyle = '#eef2f5';
        ctx.fillRect(-13.2, -2.8, 26.4, 13.4);
        // Superindo / Modern market red-blue-green fascia facing road (-Y)
        const isGreenMkt = (zone.variant || 0) % 2 === 1;
        ctx.fillStyle = isGreenMkt ? '#059669' : '#1e40af';
        ctx.fillRect(-13.2, -3.2, 26.4, 2.2);
        ctx.fillStyle = isGreenMkt ? '#facc15' : '#ef4444';
        ctx.fillRect(-13.2, -1.0, 26.4, 0.8);
        // Curved glass skylight & rooftop HVAC array
        ctx.fillStyle = '#bae6fd';
        ctx.fillRect(-8.8, 1.6, 17.6, 4.6);
        ctx.fillStyle = '#64748b';
        ctx.fillRect(-11.4, 1.4, 1.8, 2.8);
        ctx.fillRect(9.6, 1.4, 1.8, 2.8);
        // Roof fascia label
        ctx.fillStyle = '#1e3a8a';
        ctx.font = '800 3.0px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(isGreenMkt ? 'SUPERINDO' : 'SUPERMARKET', 0, 8.2);
        if (isLit) {
          ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(190, 236, 255, 0.88)' : 'rgba(190, 236, 255, 0.46)';
          ctx.fillRect(-12.6, -3.9, 25.2, 1.2);
        }
      } else {
        // LEVEL 3 — HYPERMART & MALL NUSANTARA (46×36m): Besar, area parkir multi-baris, atrium kaca lengkung, plaza depan & signage HYPERMART!
        ctx.fillStyle = '#5a6269';
        ctx.fillRect(-hw + 1.0, -hd + 0.6, w - 2.0, 12.2); // grand parking deck
        // Multi-row parking bay markings
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.62)';
        ctx.lineWidth = 0.34;
        for (let row = 0; row < 2; row++) {
          const ry = -hd + 1.4 + row * 5.2;
          for (let px = -19.5; px <= 19.5; px += 3.0) {
            if (Math.abs(px) < 6.4) continue; // keep entrance plaza open!
            ctx.beginPath();
            ctx.moveTo(px, ry);
            ctx.lineTo(px, ry + 3.6);
            ctx.stroke();
          }
        }
        // Central stone drop-off plaza + small fountain facing road (-hd)
        ctx.fillStyle = '#e2e6e8';
        this._roundRect(ctx, -5.8, -hd + 1.2, 11.6, 10.6, 1.8);
        ctx.fill();
        ctx.fillStyle = '#38bdf8';
        ctx.beginPath();
        ctx.arc(0, -hd + 5.8, 2.2, 0, Math.PI * 2);
        ctx.fill();

        // Massive Hypermart & Mall Podium
        ctx.fillStyle = 'rgba(10, 18, 28, 0.34)';
        ctx.fillRect(-20.8 + 2.0, -4.8 + 2.2, 41.6, 21.0);
        ctx.fillStyle = '#f1f5f9';
        ctx.fillRect(-20.8, -4.8, 41.6, 21.0);
        // Iconic Hypermart Blue + Orange/Red roof band facing main road (-Y)
        ctx.fillStyle = '#0369a1';
        ctx.fillRect(-20.8, -5.4, 41.6, 2.8);
        ctx.fillStyle = '#f97316';
        ctx.fillRect(-20.8, -2.6, 41.6, 1.1);
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(-20.8, -1.5, 41.6, 0.7);
        // Large curved central skylight atrium & side glass wings
        const atGrad = ctx.createLinearGradient(-8, -1, 8, 12);
        atGrad.addColorStop(0, '#bae6fd');
        atGrad.addColorStop(0.5, '#38bdf8');
        atGrad.addColorStop(1, '#0284c7');
        ctx.fillStyle = atGrad;
        this._roundRect(ctx, -8.6, 1.4, 17.2, 10.8, 2.2);
        ctx.fill();
        ctx.fillStyle = 'rgba(170, 228, 255, 0.55)';
        ctx.fillRect(-18.6, 2.0, 7.6, 9.6);
        ctx.fillRect(11.0, 2.0, 7.6, 9.6);
        // Bold rooftop brand sign
        ctx.fillStyle = '#0c4a6e';
        ctx.font = '800 3.8px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('HYPERMART', 0, 14.0);
        // Entrance trees
        drawTree(-hw + 2.4, -hd + 2.4, 1.6);
        drawTree(hw - 2.4, -hd + 2.4, 1.6);
        if (isLit) {
          ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(180, 236, 255, 0.90)' : 'rgba(195, 238, 255, 0.48)';
          ctx.fillRect(-20.2, -6.2, 40.4, 1.4);
        }
      }
    } else if (zone.type === 'industrial') {
      if (lvl <= 1) {
        // LEVEL 1 — INDUSTRI KECIL / UMKM & BENGKEL (18×16m)
        ctx.fillStyle = '#9ca29c';
        ctx.fillRect(-hw + 0.8, -hd + 0.4, w - 1.6, 5.2); // concrete/gravel yard
        // Yellow-black rolling door threshold
        ctx.fillStyle = '#eab308';
        ctx.fillRect(-4.0, -2.5, 8.0, 0.8);
        // Corrugated metal workshop shed
        ctx.fillStyle = 'rgba(18, 22, 20, 0.26)';
        ctx.fillRect(-7.2 + 1.0, -1.8 + 1.1, 14.4, 8.6);
        ctx.fillStyle = '#7e8c94';
        ctx.fillRect(-7.2, -1.8, 14.4, 8.6);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
        ctx.lineWidth = 0.42;
        for (let rx = -5.6; rx <= 5.6; rx += 1.9) {
          ctx.beginPath();
          ctx.moveTo(rx, -1.8);
          ctx.lineTo(rx, 6.8);
          ctx.stroke();
        }
        ctx.fillStyle = 'rgba(215, 238, 245, 0.55)';
        ctx.fillRect(-4.8, 1.2, 9.6, 1.5);
        // Side cargo crates
        ctx.fillStyle = '#c87533';
        ctx.fillRect(4.8, -hd + 1.2, 2.8, 2.4);
      } else if (lvl === 2) {
        // LEVEL 2 — PABRIK MENENGAH (32×26m): Aula sawtooth, loading dock truk, 2 silo + pipa, cerobong asap animasi
        ctx.fillStyle = '#949b95';
        ctx.fillRect(-hw + 1.0, -hd + 0.5, w - 2.0, 7.6);
        ctx.fillStyle = '#eab308';
        for (const dx of [-10.0, -4.2, 1.6]) {
          ctx.fillRect(dx - 1.9, -5.2, 3.8, 1.0);
        }
        // Main Sawtooth Manufacturing Hall
        ctx.fillStyle = 'rgba(16, 20, 18, 0.32)';
        ctx.fillRect(-14.2 + 1.5, -4.2 + 1.6, 22.0, 15.6);
        ctx.fillStyle = '#68777f';
        ctx.fillRect(-14.2, -4.2, 22.0, 15.6);
        ctx.fillStyle = 'rgba(220, 240, 248, 0.52)';
        for (let sy = -2.6; sy <= 7.8; sy += 4.6) {
          ctx.fillRect(-12.8, sy, 19.2, 1.9);
        }
        // Twin Silver Silos + connecting pipe bridge
        ctx.strokeStyle = '#d5dce0';
        ctx.lineWidth = 1.0;
        ctx.beginPath();
        ctx.moveTo(7.8, 0.5);
        ctx.lineTo(11.6, 0.5);
        ctx.stroke();
        for (const sy of [-1.4, 5.6]) {
          ctx.fillStyle = 'rgba(16, 20, 18, 0.26)';
          ctx.beginPath();
          ctx.arc(11.6 + 0.9, sy + 1.0, 2.8, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#d4dce0';
          ctx.beginPath();
          ctx.arc(11.6, sy, 2.8, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#9aa6ad';
          ctx.lineWidth = 0.5;
          ctx.stroke();
        }
        // Smokestack + animated steam puff
        ctx.fillStyle = '#3f474b';
        ctx.beginPath();
        ctx.arc(11.6, -7.2, 1.6, 0, Math.PI * 2);
        ctx.fill();
        const puffT = (simTime * 0.62 + (zone.seed || 0) * 4) % 1;
        ctx.fillStyle = `rgba(246, 250, 248, ${(1 - puffT) * 0.45})`;
        ctx.beginPath();
        ctx.arc(11.6 + puffT * 5.2, -7.2 - puffT * 3.2, 1.3 + puffT * 2.5, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // LEVEL 3 — KAWASAN INDUSTRI BESAR (50×38m): Kompleks raksasa, 2 cerobong tinggi, panel surya, tangki silinder, terminal kontainer & Gantry Crane!
        ctx.fillStyle = '#929994';
        ctx.fillRect(-hw + 1.2, -hd + 0.6, w - 2.4, 17.0);
        // Gatehouse & weighbridge facing road
        ctx.fillStyle = '#eab308';
        ctx.fillRect(-5.0, -hd + 0.9, 10.0, 1.0);
        ctx.fillStyle = '#475569';
        ctx.fillRect(-6.2, -hd + 1.1, 2.0, 3.2);

        // Massive Assembly Plant with Solar Panel array
        ctx.fillStyle = 'rgba(14, 18, 16, 0.36)';
        ctx.fillRect(-23.0 + 2.2, -0.8 + 2.4, 46.0, 18.0);
        ctx.fillStyle = '#56656d';
        ctx.fillRect(-23.0, -0.8, 46.0, 18.0);
        ctx.fillStyle = 'rgba(220, 240, 248, 0.45)';
        for (let sy = 1.0; sy <= 13.0; sy += 4.8) {
          ctx.fillRect(-21.2, sy, 28.0, 1.9);
        }
        // Rooftop solar panel grid
        ctx.fillStyle = '#1e3a5f';
        for (let r = 0; r < 2; r++) {
          ctx.fillRect(-20.4, 2.2 + r * 5.6, 12.0, 2.2);
        }

        // Stacked ISO Shipping Containers
        const containers = [
          [-22.0, -14.0, 8.2, 3.2, '#e06932'],
          [-22.0, -10.0, 8.2, 3.2, '#2575b8'],
          [-12.8, -14.0, 8.2, 3.2, '#cc433b'],
          [-12.8, -10.0, 8.2, 3.2, '#288f7e'],
          [5.4, -14.0, 8.2, 3.2, '#288f7e'],
          [5.4, -10.0, 8.2, 3.2, '#e06932'],
          [14.6, -14.0, 8.2, 3.2, '#2575b8'],
          [14.6, -10.0, 8.2, 3.2, '#cc433b'],
        ];
        for (const [kx, ky, kw, kd, kCol] of containers) {
          ctx.fillStyle = kCol;
          ctx.fillRect(kx, ky, kw, kd);
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.32)';
          ctx.lineWidth = 0.38;
          ctx.strokeRect(kx, ky, kw, kd);
        }
        // Yellow-black Gantry Crane
        ctx.fillStyle = '#facc15';
        ctx.fillRect(-15.5, -15.4, 1.6, 10.6);
        ctx.fillRect(9.8, -15.4, 1.6, 10.6);
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(-15.5, -10.8, 1.6, 1.8);
        ctx.fillRect(9.8, -10.8, 1.6, 1.8);

        // Twin Cylindrical Storage Tanks & Twin Smokestacks + steam
        for (const ty of [3.2, 10.8]) {
          ctx.fillStyle = '#d4dce0';
          ctx.beginPath();
          ctx.arc(10.6, ty, 3.0, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#94a3b8';
          ctx.lineWidth = 0.5;
          ctx.stroke();
        }
        for (const sx of [16.4, 20.8]) {
          ctx.fillStyle = '#384044';
          ctx.beginPath();
          ctx.arc(sx, 2.4, 1.7, 0, Math.PI * 2);
          ctx.fill();
          const puffT = (simTime * 0.58 + sx * 0.13) % 1;
          ctx.fillStyle = `rgba(246, 250, 248, ${(1 - puffT) * 0.45})`;
          ctx.beginPath();
          ctx.arc(sx + puffT * 6.0, 2.4 - puffT * 3.5, 1.4 + puffT * 2.9, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      if (isLit) {
        ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(255, 216, 132, 0.58)' : 'rgba(255, 216, 132, 0.28)';
        ctx.fillRect(-hw + 2.0, -hd + 0.6, w - 4.0, 1.2);
      }
    } else if (isServiceType(zone.type)) {
      // Soft ambient building shadow
      ctx.fillStyle = 'rgba(22, 34, 26, 0.14)';
      this._roundRect(ctx, -hw + 2.6, -hd + 3.2, w - 3.2, d - 4.0, 1.4);
      ctx.fill();

      if (zone.type === 'hospital') {
        // RUMAH SAKIT (RSUD): Crisp white H-wing medical complex, crimson IGD canopy, Red Cross (+) & Helipad H!
        ctx.fillStyle = '#cbd5e1';
        ctx.fillRect(-hw + 1.0, -hd + 1.0, w - 2.0, d - 2.0);
        // Main H-shaped white hospital roof
        ctx.fillStyle = '#f8fafc';
        this._roundRect(ctx, -hw + 2.2, -hd + 4.4, w - 4.4, d - 6.8, 1.1);
        ctx.fill();
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 0.45;
        ctx.stroke();
        // Elevated center wing + bold Red Cross (+)
        ctx.fillStyle = '#ffffff';
        this._roundRect(ctx, -6.5, -hd + 5.6, 13.0, d - 9.2, 0.8);
        ctx.fill();
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(-3.6, -0.8, 7.2, 2.2);
        ctx.fillRect(-1.1, -3.3, 2.2, 7.2);
        // Front crimson IGD ambulance canopy facing road (-y)
        ctx.fillStyle = '#dc2626';
        this._roundRect(ctx, -5.2, -hd + 1.4, 10.4, 3.0, 0.6);
        ctx.fill();
        // Helipad (H) on right roof wing
        ctx.fillStyle = '#334155';
        ctx.beginPath();
        ctx.arc(hw - 6.2, 1.5, 3.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#facc15';
        ctx.lineWidth = 0.4;
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 3.6px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('H', hw - 6.2, 1.6);
      } else if (zone.type === 'police') {
        // KANTOR POLISI (POLSEK / POLRES): Courtyard, Polri navy-blue hipped roof, gold trim & patrol cars!
        ctx.fillStyle = '#cbd5e1';
        ctx.fillRect(-hw + 1.0, -hd + 1.0, w - 2.0, d - 2.0);
        // Main station building (cream walls + Polri dark navy hipped roof)
        ctx.fillStyle = '#f1f5f9';
        this._roundRect(ctx, -hw + 2.4, -hd + 5.2, w - 4.8, d - 7.4, 0.9);
        ctx.fill();
        ctx.fillStyle = '#1e3a8a';
        this._roundRect(ctx, -hw + 3.0, -hd + 5.8, w - 6.0, d - 8.6, 0.7);
        ctx.fill();
        ctx.fillStyle = '#2563eb';
        this._roundRect(ctx, -hw + 4.8, -hd + 7.4, w - 9.6, d - 11.8, 0.5);
        ctx.fill();
        // Gold Polri emblem star on roof
        ctx.fillStyle = '#facc15';
        ctx.beginPath();
        ctx.arc(0, 1.4, 2.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#1e3a8a';
        ctx.font = '800 2.9px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('★', 0, 1.5);
        // Parked blue-white patrol car in front apron
        ctx.fillStyle = '#ffffff';
        this._roundRect(ctx, -6.5, -hd + 2.0, 4.2, 1.9, 0.4);
        ctx.fill();
        ctx.fillStyle = '#2563eb';
        ctx.fillRect(-5.0, -hd + 2.1, 1.1, 1.7);
      } else if (zone.type === 'fire') {
        // KANTOR DAMKAR: Bright red fire station, twin engine bay doors, hose tower & standby firetruck!
        ctx.fillStyle = '#d6d3d1';
        ctx.fillRect(-hw + 1.0, -hd + 1.0, w - 2.0, d - 2.0);
        // Main firehouse red roof + white-yellow safety stripe
        ctx.fillStyle = '#dc2626';
        this._roundRect(ctx, -hw + 2.2, -hd + 5.0, w - 4.4, d - 7.0, 0.9);
        ctx.fill();
        ctx.fillStyle = '#ef4444';
        this._roundRect(ctx, -hw + 3.8, -hd + 6.4, w - 7.6, d - 9.8, 0.6);
        ctx.fill();
        ctx.fillStyle = '#fde047';
        ctx.fillRect(-hw + 2.6, -hd + 5.2, w - 5.2, 0.8);
        // Twin engine bay aprons in front
        ctx.fillStyle = '#475569';
        ctx.fillRect(-7.2, -hd + 2.0, 5.4, 3.2);
        ctx.fillRect(1.8, -hd + 2.0, 5.4, 3.2);
        // Hose drying tower on right rear corner
        ctx.fillStyle = '#991b1b';
        this._roundRect(ctx, hw - 6.8, hd - 7.4, 4.2, 4.2, 0.5);
        ctx.fill();
        // Standby red firetruck nose peeking out
        ctx.fillStyle = '#ef4444';
        this._roundRect(ctx, -6.2, -hd + 2.4, 3.4, 2.2, 0.4);
        ctx.fill();
      } else if (zone.type === 'school') {
        // SEKOLAH NUSANTARA: U-shaped terracotta-roofed classrooms + central ceremony field + Merah Putih flag!
        ctx.fillStyle = '#e2e8d4';
        ctx.fillRect(-hw + 1.0, -hd + 1.0, w - 2.0, d - 2.0);
        // Central ceremony courtyard (Lapangan Upacara)
        ctx.fillStyle = '#cbd5e1';
        ctx.fillRect(-7.8, -hd + 2.2, 15.6, d - 9.2);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 0.35;
        ctx.strokeRect(-6.8, -hd + 3.0, 13.6, d - 10.8);
        // U-shaped terracotta classroom wings (Left, Right, Back)
        ctx.fillStyle = '#c85a32';
        ctx.fillRect(-hw + 1.8, -hd + 2.2, 6.2, d - 4.0);
        ctx.fillRect(hw - 8.0, -hd + 2.2, 6.2, d - 4.0);
        ctx.fillRect(-hw + 1.8, hd - 7.4, w - 3.6, 5.6);
        // Roof ridge highlights
        ctx.strokeStyle = '#f3d2bc';
        ctx.lineWidth = 0.35;
        ctx.beginPath();
        ctx.moveTo(-hw + 4.9, -hd + 2.6);
        ctx.lineTo(-hw + 4.9, hd - 4.6);
        ctx.lineTo(hw - 4.9, hd - 4.6);
        ctx.lineTo(hw - 4.9, -hd + 2.6);
        ctx.stroke();
        // Merah Putih flagpole in courtyard
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(0.2, -2.8, 2.2, 0.75);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0.2, -2.05, 2.2, 0.75);
      } else if (zone.type === 'worship') {
        // MASJID NUSANTARA: Cream ceramic courtyard, emerald-green dome + gold crescent finial & minaret!
        ctx.fillStyle = '#e7e5d8';
        ctx.fillRect(-hw + 1.0, -hd + 1.0, w - 2.0, d - 2.0);
        // Main prayer hall
        ctx.fillStyle = '#f8faf8';
        this._roundRect(ctx, -hw + 3.2, -hd + 4.4, w - 6.4, d - 6.6, 1.1);
        ctx.fill();
        ctx.strokeStyle = '#059669';
        ctx.lineWidth = 0.5;
        ctx.stroke();
        // Large emerald green central dome (Kubah Hijau)
        const domeR = Math.min(hw, hd) * 0.56;
        const dGrad = ctx.createRadialGradient(-1.2, -0.4, 0.8, 0, 1.0, domeR);
        dGrad.addColorStop(0, '#34d399');
        dGrad.addColorStop(0.65, '#059669');
        dGrad.addColorStop(1, '#065f46');
        ctx.fillStyle = dGrad;
        ctx.beginPath();
        ctx.arc(0, 1.0, domeR, 0, Math.PI * 2);
        ctx.fill();
        // Gold pinnacle finial
        ctx.fillStyle = '#facc15';
        ctx.beginPath();
        ctx.arc(0, 1.0, 1.1, 0, Math.PI * 2);
        ctx.fill();
        // Minaret tower on front-right corner
        ctx.fillStyle = '#f8faf8';
        ctx.beginPath();
        ctx.arc(hw - 3.4, -hd + 3.6, 2.1, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#059669';
        ctx.beginPath();
        ctx.arc(hw - 3.4, -hd + 3.6, 1.35, 0, Math.PI * 2);
        ctx.fill();
      } else if (zone.type === 'pln') {
        // GARDU INDUK PLN (LISTRIK): Concrete substation yard, 3 HV transformers, blue-yellow control room & ⚡ badge!
        ctx.fillStyle = '#d6d8d2';
        ctx.fillRect(-hw + 1.0, -hd + 1.0, w - 2.0, d - 2.0);
        // Yellow-black safety perimeter lines
        ctx.strokeStyle = '#ca8a04';
        ctx.lineWidth = 0.65;
        ctx.strokeRect(-hw + 1.5, -hd + 1.5, w - 3.0, d - 3.0);
        // Left: Blue-yellow PLN control building
        ctx.fillStyle = '#1d4ed8';
        this._roundRect(ctx, -hw + 2.4, -hd + 3.0, w * 0.38, d - 6.0, 0.8);
        ctx.fill();
        ctx.fillStyle = '#facc15';
        ctx.fillRect(-hw + 2.4, -hd + 3.0, w * 0.38, 1.6);
        // Lightning emblem on control roof
        ctx.fillStyle = '#fef08a';
        ctx.font = '800 5.4px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('⚡', -hw + 2.4 + w * 0.19, 0.4);
        // Right: 3 metallic HV transformer bays + busbars
        ctx.fillStyle = '#475569';
        ctx.fillRect(0.2, -hd + 3.2, hw - 2.8, d - 6.4);
        for (let ti = 0; ti < 3; ti++) {
          const ty = -hd + 4.4 + ti * ((d - 9.4) / 2.2);
          ctx.fillStyle = '#94a3b8';
          ctx.fillRect(1.2, ty, hw - 5.2, 3.6);
          ctx.fillStyle = '#cbd5e1';
          ctx.fillRect(1.6, ty + 0.5, hw - 6.2, 1.2);
          // Ceramic insulator dots
          ctx.fillStyle = '#facc15';
          ctx.beginPath();
          ctx.arc(hw - 4.4, ty + 1.8, 0.75, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (zone.type === 'pdam') {
        // INSTALASI PDAM (PENGAIRAN): Water treatment plant with 2 circular clarifier basins, pump house & 💧 badge!
        ctx.fillStyle = '#dce6ec';
        ctx.fillRect(-hw + 1.0, -hd + 1.0, w - 2.0, d - 2.0);
        ctx.strokeStyle = '#0284c7';
        ctx.lineWidth = 0.6;
        ctx.strokeRect(-hw + 1.5, -hd + 1.5, w - 3.0, d - 3.0);
        // Two circular turquoise-blue water clarifier tanks on the right
        const tankR = Math.min(hw * 0.33, hd * 0.40);
        for (const ty of [-tankR * 1.12, tankR * 1.12]) {
          ctx.fillStyle = '#94a3b8';
          ctx.beginPath();
          ctx.arc(hw * 0.34, ty, tankR + 0.85, 0, Math.PI * 2);
          ctx.fill();
          const wg = ctx.createRadialGradient(hw * 0.34 - 1, ty - 1, 0.6, hw * 0.34, ty, tankR);
          wg.addColorStop(0, '#7dd3fc');
          wg.addColorStop(0.6, '#0ea5e9');
          wg.addColorStop(1, '#0369a1');
          ctx.fillStyle = wg;
          ctx.beginPath();
          ctx.arc(hw * 0.34, ty, tankR, 0, Math.PI * 2);
          ctx.fill();
          // Rotating clarifier bridge arm
          const armAng = simTime * 0.45 + ty;
          ctx.strokeStyle = '#e2e8f0';
          ctx.lineWidth = 0.7;
          ctx.beginPath();
          ctx.moveTo(hw * 0.34, ty);
          ctx.lineTo(hw * 0.34 + Math.cos(armAng) * tankR * 0.92, ty + Math.sin(armAng) * tankR * 0.92);
          ctx.stroke();
        }
        // Left: White-blue PDAM pump & filtration house
        ctx.fillStyle = '#f8fafc';
        this._roundRect(ctx, -hw + 2.4, -hd + 3.0, w * 0.40, d - 6.0, 0.9);
        ctx.fill();
        ctx.fillStyle = '#0284c7';
        ctx.fillRect(-hw + 2.4, -hd + 3.0, w * 0.40, 2.2);
        ctx.fillStyle = '#0284c7';
        ctx.font = '800 5.4px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('💧', -hw + 2.4 + w * 0.20, 0.8);
      } else if (zone.type === 'sports_small') {
        // LAPANGAN OLAHRAGA KECIL: Lapangan futsal/basket biru-hijau dengan garis putih, lingkaran tengah & gawang
        ctx.fillStyle = '#dbe5dc';
        ctx.fillRect(-hw + 0.8, -hd + 0.8, w - 1.6, d - 1.6);
        const cw = w - 4.4;
        const ch = d - 4.2;
        ctx.fillStyle = '#15803d';
        this._roundRect(ctx, -cw * 0.5, -ch * 0.5, cw, ch, 1.0);
        ctx.fill();
        // Alternating mowed turf stripes
        ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
        for (let sx = -cw * 0.5; sx < cw * 0.5; sx += 3.2) {
          ctx.fillRect(sx, -ch * 0.5, 1.6, ch);
        }
        // Crisp white court lines
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.lineWidth = 0.55;
        ctx.strokeRect(-cw * 0.5 + 0.9, -ch * 0.5 + 0.9, cw - 1.8, ch - 1.8);
        ctx.beginPath();
        ctx.moveTo(0, -ch * 0.5 + 0.9);
        ctx.lineTo(0, ch * 0.5 - 0.9);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 0, Math.min(cw, ch) * 0.19, 0, Math.PI * 2);
        ctx.stroke();
        // Penalty boxes & small goals
        const pbW = cw * 0.16;
        const pbH = ch * 0.48;
        ctx.strokeRect(-cw * 0.5 + 0.9, -pbH * 0.5, pbW, pbH);
        ctx.strokeRect(cw * 0.5 - 0.9 - pbW, -pbH * 0.5, pbW, pbH);
        // Side spectator benches
        ctx.fillStyle = '#0ea5e9';
        ctx.fillRect(-cw * 0.25, -hd + 1.0, cw * 0.5, 1.0);

        // Animated citizens playing Futsal/Football & flying Indonesian Kites (Pagi & Sore only!)
        if (showDetail && this._timeOfDay !== 'night') {
          const t = simTime || 0;
          const seed = (zone.seed || 0.3) * 10;
          // 1. Moving soccer ball + 3v3 players
          const bx = Math.sin(t * 1.15 + seed) * (cw * 0.32) + Math.cos(t * 2.1 + seed) * 1.1;
          const by = Math.cos(t * 0.92 + seed * 1.3) * (ch * 0.28);
          const teamCols = ['#ef4444', '#2563eb'];
          for (let p = 0; p < 6; p++) {
            const team = p < 3 ? 0 : 1;
            const homeX = (team === 0 ? -1 : 1) * (cw * 0.14 + (p % 3) * (cw * 0.08));
            const homeY = ((p % 3) - 1) * (ch * 0.24);
            const chase = p % 3 === 1 ? 0.58 : 0.28;
            const px = homeX + (bx - homeX) * chase + Math.sin(t * 2.6 + p * 2.1 + seed) * 0.85;
            const py = homeY + (by - homeY) * chase + Math.cos(t * 2.3 + p * 1.7 + seed) * 0.75;
            ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
            ctx.beginPath();
            ctx.ellipse(px + 0.22, py + 0.26, 0.62, 0.45, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = teamCols[team];
            ctx.beginPath();
            ctx.arc(px, py, 0.58, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#1e293b';
            ctx.beginPath();
            ctx.arc(px - 0.06, py - 0.08, 0.32, 0, Math.PI * 2);
            ctx.fill();
          }
          // Soccer ball
          ctx.fillStyle = 'rgba(15, 23, 42, 0.26)';
          ctx.beginPath();
          ctx.arc(bx + 0.18, by + 0.2, 0.36, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(bx, by, 0.36, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#0f172a';
          ctx.beginPath();
          ctx.arc(bx + 0.08, by - 0.05, 0.13, 0, Math.PI * 2);
          ctx.fill();

          // 2. Citizens flying colorful Indonesian kites (Layang-Layang) near field corners
          const kiteSpecs = [
            { x: -hw + 2.4, y: hd - 2.3, col1: '#ef4444', col2: '#ffffff', ph: 0.4 },
            { x: hw - 2.6, y: hd - 2.2, col1: '#facc15', col2: '#0ea5e9', ph: 2.3 },
          ];
          for (let ki = 0; ki < kiteSpecs.length; ki++) {
            const ks = kiteSpecs[ki];
            const swayX = Math.sin(t * 1.9 + ks.ph + seed) * 1.35;
            const swayY = Math.cos(t * 1.5 + ks.ph + seed) * 0.85;
            const kx = ks.x + 2.2 + swayX;
            const ky = ks.y - 3.6 + swayY;
            // Person holding kite string
            ctx.fillStyle = ki === 0 ? '#f97316' : '#06b6d4';
            ctx.beginPath();
            ctx.arc(ks.x, ks.y, 0.56, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#1e293b';
            ctx.beginPath();
            ctx.arc(ks.x, ks.y - 0.08, 0.30, 0, Math.PI * 2);
            ctx.fill();
            // Taut kite string
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.68)';
            ctx.lineWidth = 0.22;
            ctx.beginPath();
            ctx.moveTo(ks.x, ks.y);
            ctx.quadraticCurveTo((ks.x + kx) * 0.5 - 0.5, (ks.y + ky) * 0.5 + 0.6, kx, ky);
            ctx.stroke();
            // Kite shadow on grass
            ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
            ctx.beginPath();
            ctx.ellipse(kx + 1.4, ky + 2.2, 0.7, 0.45, 0.3, 0, Math.PI * 2);
            ctx.fill();
            // Fluttering ribbon tail
            ctx.strokeStyle = ks.col1;
            ctx.lineWidth = 0.28;
            ctx.beginPath();
            ctx.moveTo(kx, ky + 0.8);
            ctx.quadraticCurveTo(kx + Math.sin(t * 5.2 + ki) * 0.7, ky + 1.7, kx - 0.3 + Math.cos(t * 4.6 + ki) * 0.8, ky + 2.6);
            ctx.stroke();
            // Diamond Indonesian kite (Layang-layang wajik)
            ctx.save();
            ctx.translate(kx, ky);
            ctx.rotate(Math.sin(t * 2.4 + ks.ph) * 0.28);
            ctx.fillStyle = ks.col1;
            ctx.beginPath();
            ctx.moveTo(0, -1.05);
            ctx.lineTo(0.82, 0);
            ctx.lineTo(0, 1.05);
            ctx.lineTo(-0.82, 0);
            ctx.closePath();
            ctx.fill();
            ctx.fillStyle = ks.col2;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(0.82, 0);
            ctx.lineTo(0, 1.05);
            ctx.lineTo(-0.82, 0);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
          }
        }
      } else if (zone.type === 'sports_large') {
        // LAPANGAN OLAHRAGA BESAR: Stadion Mini dengan lintasan lari terakota, lapangan sepak bola bergaris & tribun!
        ctx.fillStyle = '#cbd5e1';
        ctx.fillRect(-hw + 0.8, -hd + 0.8, w - 1.6, d - 1.6);
        // Terracotta oval running track
        const trW = w - 4.4;
        const trH = d - 4.4;
        ctx.fillStyle = '#c2593f';
        this._roundRect(ctx, -trW * 0.5, -trH * 0.5, trW, trH, trH * 0.44);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
        ctx.lineWidth = 0.4;
        this._roundRect(ctx, -trW * 0.5 + 1.1, -trH * 0.5 + 1.1, trW - 2.2, trH - 2.2, (trH - 2.2) * 0.42);
        ctx.stroke();
        // Inner soccer pitch
        const pw = trW * 0.68;
        const ph = trH * 0.64;
        ctx.fillStyle = '#16a34a';
        ctx.fillRect(-pw * 0.5, -ph * 0.5, pw, ph);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.09)';
        for (let sx = -pw * 0.5; sx < pw * 0.5; sx += 3.6) {
          ctx.fillRect(sx, -ph * 0.5, 1.8, ph);
        }
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.94)';
        ctx.lineWidth = 0.55;
        ctx.strokeRect(-pw * 0.5 + 0.7, -ph * 0.5 + 0.7, pw - 1.4, ph - 1.4);
        ctx.beginPath();
        ctx.moveTo(0, -ph * 0.5 + 0.7);
        ctx.lineTo(0, ph * 0.5 - 0.7);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 0, Math.min(pw, ph) * 0.2, 0, Math.PI * 2);
        ctx.stroke();
        const pbW = pw * 0.16;
        const pbH = ph * 0.52;
        ctx.strokeRect(-pw * 0.5 + 0.7, -pbH * 0.5, pbW, pbH);
        ctx.strokeRect(pw * 0.5 - 0.7 - pbW, -pbH * 0.5, pbW, pbH);
        // Covered grandstands (tribun penonton) top & bottom
        ctx.fillStyle = '#334155';
        this._roundRect(ctx, -pw * 0.44, -hd + 1.0, pw * 0.88, 2.3, 0.6);
        ctx.fill();
        this._roundRect(ctx, -pw * 0.44, hd - 3.3, pw * 0.88, 2.3, 0.6);
        ctx.fill();
        // 4 corner floodlight towers
        ctx.fillStyle = '#f8fafc';
        for (const [fx, fy] of [[-hw + 2.2, -hd + 2.2], [hw - 2.2, -hd + 2.2], [-hw + 2.2, hd - 2.2], [hw - 2.2, hd - 2.2]]) {
          ctx.beginPath();
          ctx.arc(fx, fy, 1.0, 0, Math.PI * 2);
          ctx.fill();
        }

        // Animated 5v5 Football match + track joggers + kite-flying citizens (Pagi & Sore only!)
        if (showDetail && this._timeOfDay !== 'night') {
          const t = simTime || 0;
          const seed = (zone.seed || 0.7) * 10;
          const bx = Math.sin(t * 1.05 + seed) * (pw * 0.36) + Math.cos(t * 1.9 + seed) * 1.4;
          const by = Math.cos(t * 0.85 + seed * 1.2) * (ph * 0.30);

          // 1. Goalkeepers (2)
          for (const gSide of [-1, 1]) {
            const gx = gSide * (pw * 0.5 - 1.5);
            const gy = Math.max(-pbH * 0.32, Math.min(pbH * 0.32, by * 0.65));
            ctx.fillStyle = gSide === -1 ? '#f59e0b' : '#10b981';
            ctx.beginPath();
            ctx.arc(gx, gy, 0.6, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#1e293b';
            ctx.beginPath();
            ctx.arc(gx, gy - 0.08, 0.32, 0, Math.PI * 2);
            ctx.fill();
          }

          // 2. Outfield football players (4v4: Merah vs Biru)
          const formations = [
            [-0.28, -0.22], [-0.26, 0.22], [-0.10, -0.10], [-0.08, 0.14],
            [0.28, -0.22], [0.26, 0.22], [0.10, 0.10], [0.08, -0.14],
          ];
          for (let p = 0; p < formations.length; p++) {
            const team = p < 4 ? 0 : 1;
            const homeX = formations[p][0] * pw;
            const homeY = formations[p][1] * ph;
            const chase = p % 4 >= 2 ? 0.55 : 0.24;
            const px = homeX + (bx - homeX) * chase + Math.sin(t * 2.5 + p * 1.8 + seed) * 1.1;
            const py = homeY + (by - homeY) * chase + Math.cos(t * 2.2 + p * 1.5 + seed) * 0.9;
            ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
            ctx.beginPath();
            ctx.ellipse(px + 0.24, py + 0.28, 0.65, 0.48, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = team === 0 ? '#ef4444' : '#2563eb';
            ctx.beginPath();
            ctx.arc(px, py, 0.62, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#1e293b';
            ctx.beginPath();
            ctx.arc(px - 0.06, py - 0.08, 0.34, 0, Math.PI * 2);
            ctx.fill();
          }

          // Soccer ball
          ctx.fillStyle = 'rgba(15, 23, 42, 0.28)';
          ctx.beginPath();
          ctx.arc(bx + 0.2, by + 0.22, 0.4, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(bx, by, 0.4, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#0f172a';
          ctx.beginPath();
          ctx.arc(bx + 0.08, by - 0.06, 0.14, 0, Math.PI * 2);
          ctx.fill();

          // 3. Joggers on terracotta running track
          for (let j = 0; j < 2; j++) {
            const angJ = t * (0.55 + j * 0.14) + j * Math.PI + seed;
            const jx = Math.cos(angJ) * (trW * 0.45);
            const jy = Math.sin(angJ) * (trH * 0.43);
            ctx.fillStyle = j === 0 ? '#facc15' : '#ec4899';
            ctx.beginPath();
            ctx.arc(jx, jy, 0.56, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#1e293b';
            ctx.beginPath();
            ctx.arc(jx, jy - 0.06, 0.3, 0, Math.PI * 2);
            ctx.fill();
          }

          // 4. Residents flying Indonesian kites (Layang-Layang) at the grassy outer corners
          const largeKites = [
            { x: -hw + 4.4, y: hd - 3.6, col1: '#ef4444', col2: '#ffffff', ph: 0.7 },
            { x: hw - 4.4, y: hd - 3.6, col1: '#38bdf8', col2: '#facc15', ph: 2.1 },
            { x: hw - 4.6, y: -hd + 3.6, col1: '#a855f7', col2: '#fde047', ph: 3.9 },
          ];
          for (let ki = 0; ki < largeKites.length; ki++) {
            const ks = largeKites[ki];
            const swayX = Math.sin(t * 1.8 + ks.ph + seed) * 1.5;
            const swayY = Math.cos(t * 1.4 + ks.ph + seed) * 0.95;
            const kx = ks.x + (ks.x < 0 ? 2.4 : -2.4) + swayX;
            const ky = ks.y - 4.2 + swayY;
            ctx.fillStyle = ki === 0 ? '#f97316' : ki === 1 ? '#14b8a6' : '#eab308';
            ctx.beginPath();
            ctx.arc(ks.x, ks.y, 0.58, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#1e293b';
            ctx.beginPath();
            ctx.arc(ks.x, ks.y - 0.08, 0.3, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.70)';
            ctx.lineWidth = 0.24;
            ctx.beginPath();
            ctx.moveTo(ks.x, ks.y);
            ctx.quadraticCurveTo((ks.x + kx) * 0.5, (ks.y + ky) * 0.5 + 0.7, kx, ky);
            ctx.stroke();
            ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
            ctx.beginPath();
            ctx.ellipse(kx + 1.6, ky + 2.5, 0.78, 0.48, 0.3, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = ks.col1;
            ctx.lineWidth = 0.3;
            ctx.beginPath();
            ctx.moveTo(kx, ky + 0.9);
            ctx.quadraticCurveTo(kx + Math.sin(t * 5.0 + ki) * 0.8, ky + 1.9, kx - 0.3 + Math.cos(t * 4.4 + ki) * 0.9, ky + 2.9);
            ctx.stroke();
            ctx.save();
            ctx.translate(kx, ky);
            ctx.rotate(Math.sin(t * 2.2 + ks.ph) * 0.26);
            ctx.fillStyle = ks.col1;
            ctx.beginPath();
            ctx.moveTo(0, -1.18);
            ctx.lineTo(0.92, 0);
            ctx.lineTo(0, 1.18);
            ctx.lineTo(-0.92, 0);
            ctx.closePath();
            ctx.fill();
            ctx.fillStyle = ks.col2;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(0.92, 0);
            ctx.lineTo(0, 1.18);
            ctx.lineTo(-0.92, 0);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
          }
        }
      } else if (zone.type === 'spbu_pertamina' || zone.type === 'spbu_shell' || zone.type === 'spbu_vivo') {
        // POM BENSIN (SPBU) 3 BRAND INDONESIA: PERTAMINA, SHELL, VIVO — Alur 1 Arah Masuk (+X) -> Isi BBM -> Keluar (-X)
        const brand =
          zone.type === 'spbu_pertamina'
            ? {
                primary: '#dc2626',
                secondary: '#1d4ed8',
                accent: '#16a34a',
                canopy: '#f8fafc',
                fascia: '#dc2626',
                stripe: '#1d4ed8',
                shopRoof: '#b91c1c',
                label: 'PERTAMINA',
              }
            : zone.type === 'spbu_shell'
              ? {
                  primary: '#facc15',
                  secondary: '#dc2626',
                  accent: '#fef08a',
                  canopy: '#fefce8',
                  fascia: '#facc15',
                  stripe: '#dc2626',
                  shopRoof: '#ca8a04',
                  label: 'SHELL',
                }
              : {
                  primary: '#0284c7',
                  secondary: '#0369a1',
                  accent: '#38bdf8',
                  canopy: '#f0f9ff',
                  fascia: '#0284c7',
                  stripe: '#0369a1',
                  shopRoof: '#0369a1',
                  label: 'VIVO',
                };

        // 1. Concrete forecourt & clean 1-way asphalt drive-through apron (-hd faces main road)
        ctx.fillStyle = '#d4d9dd';
        ctx.fillRect(-hw + 0.5, -hd + 0.5, w - 1.0, d - 1.0);
        ctx.fillStyle = '#475058';
        ctx.fillRect(-hw + 1.2, -hd + 0.8, w - 2.4, 12.8);

        // 2. Crisp 1-way white lane guide arrows (+X Masuk -> -X Keluar) on the forecourt
        ctx.save();
        ctx.strokeStyle = 'rgba(248, 250, 252, 0.72)';
        ctx.fillStyle = 'rgba(248, 250, 252, 0.72)';
        ctx.lineWidth = 0.48;
        // Entry arrow at +X gate curving into forecourt
        for (const [ax, ay] of [[hw - 4.2, -hd + 3.2], [0.2, -hd + 4.9], [0.2, -hd + 9.6], [-hw + 4.8, -hd + 3.2]]) {
          ctx.beginPath();
          ctx.moveTo(ax + 1.6, ay);
          ctx.lineTo(ax - 1.4, ay);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(ax - 1.9, ay);
          ctx.lineTo(ax - 0.7, ay - 0.75);
          ctx.lineTo(ax - 0.7, ay + 0.75);
          ctx.closePath();
          ctx.fill();
        }
        // Subtle green MASUK & red KELUAR gate edge markers
        ctx.fillStyle = '#22c55e';
        ctx.fillRect(hw - 6.8, -hd + 0.6, 5.2, 0.65);
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(-hw + 1.6, -hd + 0.6, 5.2, 0.65);
        ctx.restore();

        // 3. Raised concrete fuel dispenser islands (2 islands with 4 brand-colored fuel pumps)
        for (const iy of [-hd + 7.25]) {
          for (const ix of [-3.6, 4.0]) {
            ctx.fillStyle = '#e2e8f0';
            this._roundRect(ctx, ix - 2.6, iy - 1.05, 5.2, 2.1, 0.85);
            ctx.fill();
            ctx.strokeStyle = brand.primary;
            ctx.lineWidth = 0.35;
            ctx.stroke();
            // Twin fuel dispenser pumps on each island
            for (const dx of [-1.25, 1.25]) {
              ctx.fillStyle = brand.primary;
              ctx.fillRect(ix + dx - 0.55, iy - 0.52, 1.1, 1.04);
              ctx.fillStyle = '#ffffff';
              ctx.fillRect(ix + dx - 0.32, iy - 0.3, 0.64, 0.6);
            }
          }
        }

        // 4. Translucent architectural SPBU canopy frame (brand fascia front/back + open skylight bays so refueling vehicles stay clearly visible!)
        const canX = -10.4;
        const canY = -hd + 2.3;
        const canW = 20.8;
        const canH = 9.9;
        // Soft canopy drop shadow
        ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
        this._roundRect(ctx, canX + 1.0, canY + 1.1, canW, canH, 0.8);
        ctx.fill();
        // Translucent bright canopy glass/roof cover
        ctx.fillStyle = isLit ? 'rgba(254, 249, 195, 0.28)' : 'rgba(248, 250, 252, 0.32)';
        this._roundRect(ctx, canX, canY, canW, canH, 0.7);
        ctx.fill();
        // Iconic bold brand fascia rim along front & rear of canopy
        ctx.fillStyle = brand.fascia;
        ctx.fillRect(canX, canY, canW, 1.25);
        ctx.fillRect(canX, canY + canH - 1.1, canW, 1.1);
        ctx.fillStyle = brand.stripe;
        ctx.fillRect(canX, canY + 1.25, canW, 0.42);
        if (zone.type === 'spbu_pertamina') {
          ctx.fillStyle = brand.accent;
          ctx.fillRect(canX, canY + 1.67, canW * 0.45, 0.34);
        }
        // Structural steel canopy support pillars (4 corners)
        ctx.fillStyle = '#f8fafc';
        for (const [px, py] of [
          [canX + 1.0, canY + 1.0],
          [canX + canW - 1.0, canY + 1.0],
          [canX + 1.0, canY + canH - 1.0],
          [canX + canW - 1.0, canY + canH - 1.0],
        ]) {
          ctx.beginPath();
          ctx.arc(px, py, 0.65, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = brand.primary;
          ctx.lineWidth = 0.25;
          ctx.stroke();
        }
        // Brand emblem on canopy center beam
        ctx.save();
        ctx.translate(0, canY + 0.62);
        if (zone.type === 'spbu_shell') {
          // Shell yellow-red scallop emblem
          ctx.fillStyle = '#dc2626';
          ctx.beginPath();
          ctx.arc(0, 0, 1.05, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#facc15';
          ctx.beginPath();
          ctx.arc(0, 0, 0.68, 0, Math.PI * 2);
          ctx.fill();
        } else if (zone.type === 'spbu_pertamina') {
          // Pertamina red-blue-green tri-bar emblem
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(-1.8, -0.45, 3.6, 0.9);
          ctx.fillStyle = '#dc2626';
          ctx.fillRect(-1.5, -0.32, 0.9, 0.64);
          ctx.fillStyle = '#1d4ed8';
          ctx.fillRect(-0.45, -0.32, 0.9, 0.64);
          ctx.fillStyle = '#16a34a';
          ctx.fillRect(0.6, -0.32, 0.9, 0.64);
        } else {
          // Vivo blue-white emblem pill
          ctx.fillStyle = '#ffffff';
          this._roundRect(ctx, -1.9, -0.42, 3.8, 0.84, 0.35);
          ctx.fill();
          ctx.fillStyle = '#0284c7';
          ctx.fillRect(-1.3, -0.22, 2.6, 0.44);
        }
        ctx.restore();

        // 5. Rear SPBU Office / Minimarket / Musholla & Toilet building (+Y rear strip)
        const shopY = -hd + 14.8;
        const shopH = d - 16.0;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.16)';
        ctx.fillRect(-hw + 2.4, shopY + 0.6, w - 4.4, shopH);
        ctx.fillStyle = '#f8fafc';
        ctx.fillRect(-hw + 2.0, shopY, w - 4.0, shopH);
        // Brand roof parapet accent
        ctx.fillStyle = brand.shopRoof;
        ctx.fillRect(-hw + 2.0, shopY, w - 4.0, 1.8);
        ctx.fillStyle = brand.primary;
        ctx.fillRect(-hw + 2.0, shopY + 1.8, w - 4.0, 0.65);
        // Underground fuel tank inspection hatches (right rear corner)
        ctx.fillStyle = '#94a3b8';
        for (let hi = 0; hi < 3; hi++) {
          ctx.beginPath();
          ctx.arc(hw - 4.5 - hi * 1.9, shopY - 0.95, 0.55, 0, Math.PI * 2);
          ctx.fill();
        }

        // 6. Iconic Brand Price Totem Sign at entry corner (+X, -hd)
        ctx.save();
        ctx.translate(hw - 1.9, -hd + 2.1);
        ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
        ctx.fillRect(-0.85, -0.65, 2.1, 1.8);
        ctx.fillStyle = brand.primary;
        this._roundRect(ctx, -1.0, -0.85, 2.0, 1.7, 0.35);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(-0.65, -0.42, 1.3, 0.84);
        if (isLit) {
          ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(254, 240, 138, 0.30)' : 'rgba(254, 240, 138, 0.16)';
          ctx.beginPath();
          ctx.arc(0, 0, 3.6, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      } else if (zone.type === 'cityhall') {
        // KANTOR WALIKOTA (BALAI KOTA): Megah, luas, area parkir 10 slot kendaraan keluar-masuk, lapangan upacara & bendera Merah Putih!
        // 1. Stone perimeter courtyard & manicured lawns
        ctx.fillStyle = '#e5e2d9';
        ctx.fillRect(-hw + 0.6, -hd + 0.6, w - 1.2, d - 1.2);

        // 2. Wide paved front parking apron (-hd side facing main road) for real vehicle entry/parking/exit
        ctx.fillStyle = '#475058';
        ctx.fillRect(-hw + 1.4, -hd + 0.8, w - 2.8, 12.2);
        // Grand central ceremonial entrance driveway dividing left & right parking wings
        ctx.fillStyle = '#dad6ca';
        ctx.fillRect(-6.0, -hd + 0.6, 12.0, 14.5);
        ctx.strokeStyle = '#b45309';
        ctx.lineWidth = 0.45;
        ctx.strokeRect(-5.8, -hd + 0.8, 11.6, 14.1);

        // Crisp white perpendicular parking bay markings (8 front bays + 2 inner bays matching getLotAccessSpec)
        ctx.strokeStyle = 'rgba(248, 250, 252, 0.72)';
        ctx.lineWidth = 0.34;
        const bayXs = [-20.5, -16.5, -12.5, -8.5, 8.5, 12.5, 16.5, 20.5];
        for (const bx of bayXs) {
          ctx.strokeRect(bx - 1.7, -hd + 1.2, 3.4, 4.6);
        }
        for (const bx of [-16.5, 16.5]) {
          ctx.strokeRect(bx - 1.7, -hd + 7.2, 3.4, 4.6);
        }

        // 3. Flanking formal green gardens & tropical trees
        ctx.fillStyle = '#6ba057';
        ctx.fillRect(-hw + 1.6, -hd + 13.8, 9.5, d - 15.2);
        ctx.fillRect(hw - 11.1, -hd + 13.8, 9.5, d - 15.2);
        for (const [tx, ty] of [
          [-hw + 4.4, -hd + 16.5], [hw - 4.4, -hd + 16.5],
          [-hw + 4.4, hd - 4.0], [hw - 4.4, hd - 4.0],
        ]) {
          ctx.fillStyle = 'rgba(20, 34, 22, 0.22)';
          ctx.beginPath();
          ctx.arc(tx + 0.6, ty + 0.7, 2.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#2f6d3c';
          ctx.beginPath();
          ctx.arc(tx, ty, 2.4, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#529b58';
          ctx.beginPath();
          ctx.arc(tx - 0.5, ty - 0.5, 1.5, 0, Math.PI * 2);
          ctx.fill();
        }

        // 4. Ceremonial Forecourt (Lapangan Upacara) + Flagpole with waving Merah Putih!
        ctx.fillStyle = '#d6d2c5';
        ctx.beginPath();
        ctx.arc(0, -hd + 11.4, 3.4, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#94a3b8';
        ctx.beginPath();
        ctx.arc(0, -hd + 11.4, 0.65, 0, Math.PI * 2);
        ctx.fill();
        const flutter = Math.sin(simTime * 5.2) * 0.45;
        ctx.fillStyle = '#dc2626';
        ctx.beginPath();
        ctx.moveTo(0.2, -hd + 11.4);
        ctx.quadraticCurveTo(2.1, -hd + 10.8 + flutter, 3.8, -hd + 11.1 - flutter * 0.6);
        ctx.lineTo(3.8, -hd + 12.1 - flutter * 0.6);
        ctx.quadraticCurveTo(2.1, -hd + 11.8 + flutter, 0.2, -hd + 12.3);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#f8fafc';
        ctx.beginPath();
        ctx.moveTo(0.2, -hd + 12.3);
        ctx.quadraticCurveTo(2.1, -hd + 11.8 + flutter, 3.8, -hd + 12.1 - flutter * 0.6);
        ctx.lineTo(3.8, -hd + 13.0 - flutter * 0.6);
        ctx.quadraticCurveTo(2.1, -hd + 12.7 + flutter, 0.2, -hd + 13.2);
        ctx.closePath();
        ctx.fill();

        // 5. Majestic Balai Kota Main Building (symmetrical white colonnade wings + Nusantara tiered limasan roof)
        const bx = -15.5, by = -hd + 15.6, bW = 31.0, bD = d - 17.8;
        ctx.fillStyle = 'rgba(20, 30, 36, 0.24)';
        this._roundRect(ctx, bx + 1.0, by + 1.2, bW, bD, 1.0);
        ctx.fill();
        // Lower white colonial/modern wing base
        ctx.fillStyle = '#f8fafc';
        this._roundRect(ctx, bx, by, bW, bD, 0.9);
        ctx.fill();
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 0.5;
        ctx.stroke();

        // Left & right wing terracotta hip roofs
        ctx.fillStyle = '#9a3412';
        ctx.fillRect(bx + 0.8, by + 1.2, 8.6, bD - 2.4);
        ctx.fillRect(bx + bW - 9.4, by + 1.2, 8.6, bD - 2.4);
        ctx.fillStyle = '#c2410c';
        ctx.fillRect(bx + 1.8, by + 2.2, 6.6, bD - 4.4);
        ctx.fillRect(bx + bW - 8.4, by + 2.2, 6.6, bD - 4.4);

        // Grand central Pendopo / Limasan royal dome roof
        const cxW = 14.6, cxD = bD + 1.2;
        ctx.fillStyle = '#7c2d12';
        this._roundRect(ctx, -cxW * 0.5, by - 0.6, cxW, cxD, 0.8);
        ctx.fill();
        ctx.fillStyle = '#b45309';
        this._roundRect(ctx, -cxW * 0.38, by + 1.0, cxW * 0.76, cxD - 3.2, 0.6);
        ctx.fill();
        // Golden Nusantara crest ridge (Mustaka Emas)
        ctx.fillStyle = '#facc15';
        ctx.fillRect(-3.6, by + cxD * 0.5 - 1.1, 7.2, 1.0);
        ctx.beginPath();
        ctx.arc(0, by + cxD * 0.5 - 0.6, 1.15, 0, Math.PI * 2);
        ctx.fill();

        // Front portico pillars & warm night illumination
        ctx.fillStyle = '#ffffff';
        for (const px of [-5.2, -2.6, 2.6, 5.2]) {
          ctx.beginPath();
          ctx.arc(px, by - 0.2, 0.55, 0, Math.PI * 2);
          ctx.fill();
        }
        if (isLit) {
          ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(255, 232, 152, 0.72)' : 'rgba(255, 232, 152, 0.34)';
          ctx.fillRect(-5.6, by - 1.4, 11.2, 1.3);
          for (const lx of [-13.5, 13.5]) {
            ctx.beginPath();
            ctx.arc(lx, -hd + 6.4, 2.4, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
      if (isLit) {
        ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(255, 240, 180, 0.52)' : 'rgba(255, 240, 180, 0.25)';
        ctx.fillRect(-hw + 3.0, -hd + 4.6, w - 6.0, 1.1);
      }
    } else if (zone.type === 'park') {
      // 3-SIZE ROAD-CONNECTED NUSANTARA PARKS (Kecil / Sedang / Besar)
      // Local -Y (-hd) faces the main road with a clean pedestrian entrance plaza!
      const drawParkTree = (tx, ty, tr) => {
        ctx.fillStyle = 'rgba(28, 46, 26, 0.22)';
        ctx.beginPath();
        ctx.ellipse(tx + tr * 0.35, ty + tr * 0.42, tr * 0.92, tr * 0.66, 0.45, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#366534';
        ctx.beginPath();
        ctx.arc(tx + tr * 0.12, ty + tr * 0.14, tr * 0.92, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#4e8445';
        ctx.beginPath();
        ctx.arc(tx, ty, tr * 0.86, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#79ae61';
        ctx.beginPath();
        ctx.arc(tx - tr * 0.24, ty - tr * 0.24, tr * 0.48, 0, Math.PI * 2);
        ctx.fill();
      };
      const drawFlowerBed = (fx, fy, rx, ry) => {
        ctx.fillStyle = '#5c7f43';
        ctx.beginPath();
        ctx.ellipse(fx, fy, rx, ry, 0, 0, Math.PI * 2);
        ctx.fill();
        const dots = ['#f472b6', '#fbbf24', '#fb7185', '#fef08a'];
        for (let k = 0; k < 4; k++) {
          const a = (k / 4) * Math.PI * 2 + 0.4;
          ctx.fillStyle = dots[k];
          ctx.beginPath();
          ctx.arc(fx + Math.cos(a) * rx * 0.48, fy + Math.sin(a) * ry * 0.48, 0.72, 0, Math.PI * 2);
          ctx.fill();
        }
      };

      // Lush manicured lawn base with crisp stone kerb border
      ctx.fillStyle = '#7ea862';
      ctx.fillRect(-hw + 0.5, -hd + 0.5, w - 1.0, d - 1.0);
      ctx.strokeStyle = '#c8cec4';
      ctx.lineWidth = 0.85;
      ctx.strokeRect(-hw + 0.7, -hd + 0.7, w - 1.4, d - 1.4);

      if (lvl === 1) {
        // LEVEL 1 — TAMAN LINGKUNGAN (Kecil 18x16m): Pocket park with front entry path, flower circle & shade trees
        ctx.fillStyle = '#d4d0c2';
        ctx.fillRect(-2.1, -hd + 0.5, 4.2, d * 0.58);
        ctx.beginPath();
        ctx.arc(0, 0.8, 3.6, 0, Math.PI * 2);
        ctx.fill();
        // Central ornamental flower bed
        drawFlowerBed(0, 0.8, 2.2, 2.2);
        // Two wooden benches
        ctx.fillStyle = '#8b5e34';
        ctx.fillRect(-5.2, -0.8, 1.1, 3.2);
        ctx.fillRect(4.1, -0.8, 1.1, 3.2);
        // Corner shade trees
        drawParkTree(-hw + 3.6, -hd + 4.0, 2.6);
        drawParkTree(hw - 3.6, -hd + 4.2, 2.4);
        drawParkTree(-hw + 4.2, hd - 3.8, 2.8);
        drawParkTree(hw - 4.0, hd - 3.6, 2.5);
      } else if (lvl === 2) {
        // LEVEL 2 — TAMAN KOTA (Sedang 28x24m): Crossed stone walkways, central circular fountain, flower beds & trees
        ctx.fillStyle = '#d6d2c4';
        ctx.fillRect(-2.4, -hd + 0.5, 4.8, d - 1.0);
        ctx.fillRect(-hw + 0.8, -2.0, w - 1.6, 4.0);
        // Front entry apron flush at road edge (-hd)
        ctx.fillStyle = '#c6c2b4';
        ctx.fillRect(-4.6, -hd + 0.5, 9.2, 2.4);
        // Central stone plaza & turquoise fountain
        ctx.fillStyle = '#d9d5c8';
        ctx.beginPath();
        ctx.arc(0, 0, 5.4, 0, Math.PI * 2);
        ctx.fill();
        const fg = ctx.createRadialGradient(-0.8, -0.8, 0.5, 0, 0, 3.8);
        fg.addColorStop(0, '#bae6fd');
        fg.addColorStop(0.65, '#38bdf8');
        fg.addColorStop(1, '#0284c7');
        ctx.fillStyle = fg;
        ctx.beginPath();
        ctx.arc(0, 0, 3.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
        ctx.beginPath();
        ctx.arc(0, 0, 1.1, 0, Math.PI * 2);
        ctx.fill();
        // Symmetrical flower beds & benches
        drawFlowerBed(-hw * 0.52, -hd * 0.45, 2.6, 1.9);
        drawFlowerBed(hw * 0.52, -hd * 0.45, 2.6, 1.9);
        drawFlowerBed(-hw * 0.52, hd * 0.45, 2.6, 1.9);
        drawFlowerBed(hw * 0.52, hd * 0.45, 2.6, 1.9);
        ctx.fillStyle = '#8b5e34';
        ctx.fillRect(-6.8, -3.1, 2.6, 0.9);
        ctx.fillRect(4.2, -3.1, 2.6, 0.9);
        ctx.fillRect(-6.8, 2.2, 2.6, 0.9);
        ctx.fillRect(4.2, 2.2, 2.6, 0.9);
        // Corner lush trees
        drawParkTree(-hw + 3.6, -hd + 3.6, 3.0);
        drawParkTree(hw - 3.6, -hd + 3.6, 2.9);
        drawParkTree(-hw + 3.8, hd - 3.6, 3.2);
        drawParkTree(hw - 3.8, hd - 3.6, 3.1);
      } else {
        // LEVEL 3 — ALUN-ALUN NUSANTARA (Besar 42x34m): Grand city square with perimeter promenade, reflecting pool & Pendopo gazebo
        ctx.fillStyle = '#d6d2c4';
        // Outer perimeter walkway
        ctx.fillRect(-hw + 2.6, -hd + 2.6, w - 5.2, d - 5.2);
        ctx.fillStyle = '#7ea862';
        ctx.fillRect(-hw + 5.0, -hd + 5.0, w - 10.0, d - 10.0);
        // Wide crossed promenades + front ceremonial entrance plaza facing road (-hd)
        ctx.fillStyle = '#d6d2c4';
        ctx.fillRect(-3.0, -hd + 0.5, 6.0, d - 1.0);
        ctx.fillRect(-hw + 2.6, -2.6, w - 5.2, 5.2);
        ctx.fillStyle = '#c5c1b3';
        ctx.fillRect(-6.8, -hd + 0.5, 13.6, 3.0);
        // Central grand plaza & reflecting pool
        ctx.fillStyle = '#dcd8cb';
        ctx.beginPath();
        ctx.arc(0, 0, 8.6, 0, Math.PI * 2);
        ctx.fill();
        const pg = ctx.createRadialGradient(-1.2, -1.2, 1.0, 0, 0, 6.6);
        pg.addColorStop(0, '#bae6fd');
        pg.addColorStop(0.65, '#38bdf8');
        pg.addColorStop(1, '#0284c7');
        ctx.fillStyle = pg;
        ctx.beginPath();
        ctx.arc(0, 0, 6.6, 0, Math.PI * 2);
        ctx.fill();
        // Central Nusantara Pendopo / Gazebo pavilion roof
        ctx.fillStyle = 'rgba(20, 32, 22, 0.25)';
        ctx.fillRect(-2.7, -2.4, 6.0, 6.0);
        ctx.fillStyle = '#b45309';
        ctx.fillRect(-3.0, -3.0, 6.0, 6.0);
        ctx.fillStyle = '#d97706';
        ctx.beginPath();
        ctx.moveTo(-3.0, -3.0);
        ctx.lineTo(3.0, -3.0);
        ctx.lineTo(0, 0);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#facc15';
        ctx.beginPath();
        ctx.arc(0, 0, 0.9, 0, Math.PI * 2);
        ctx.fill();
        // 4 quadrant floral gardens
        drawFlowerBed(-hw * 0.52, -hd * 0.48, 4.0, 2.6);
        drawFlowerBed(hw * 0.52, -hd * 0.48, 4.0, 2.6);
        drawFlowerBed(-hw * 0.52, hd * 0.48, 4.0, 2.6);
        drawFlowerBed(hw * 0.52, hd * 0.48, 4.0, 2.6);
        // Perimeter lush tropical trees
        const treePts = [
          [-hw + 3.2, -hd + 3.2, 3.1], [hw - 3.2, -hd + 3.2, 3.1],
          [-hw + 3.2, hd - 3.2, 3.3], [hw - 3.2, hd - 3.2, 3.3],
          [-hw + 3.0, 0, 2.7], [hw - 3.0, 0, 2.7],
          [-hw * 0.45, hd - 3.0, 2.6], [hw * 0.45, hd - 3.0, 2.6],
        ];
        for (const [tx, ty, tr] of treePts) drawParkTree(tx, ty, tr);
      }
      if (isLit) {
        // Warm park pathway lamps at dusk/night
        ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(255, 240, 170, 0.55)' : 'rgba(255, 240, 170, 0.25)';
        for (const lx of [-hw * 0.45, hw * 0.45]) {
          ctx.beginPath();
          ctx.arc(lx, -hd + 3.2, 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // Disconnected-from-road, Industrial-pollution, OR TheoTown-style Citizen Service Protest bubble!
    if (!zone.hasRoadAccess && showDetail) {
      const badgeR = Math.max(4.0, 5.8 * invScale);
      ctx.fillStyle = 'rgba(239, 68, 68, 0.94)';
      ctx.beginPath();
      ctx.arc(0, 0, badgeR, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = `800 ${Math.max(5.0, 7.0 * invScale)}px "Plus Jakarta Sans", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('!', 0, 0);
    } else if (zone.type === 'residential' && (zone.pollution || 0) >= 18 && showDetail) {
      const badgeR = Math.max(4.0, 5.8 * invScale);
      ctx.fillStyle = 'rgba(147, 51, 234, 0.92)';
      ctx.beginPath();
      ctx.arc(0, 0, badgeR, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#fde047';
      ctx.lineWidth = Math.max(0.7, 1.0 * invScale);
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = `700 ${Math.max(4.8, 6.6 * invScale)}px "Plus Jakarta Sans", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('☠', 0, 0.3);
    } else if (zone.type === 'residential' && zone.protesting && zone.missingServices && zone.missingServices.length > 0 && showDetail) {
      // Animated gently bobbing TheoTown-style Citizen Protest Bubble cycling through missing services!
      ctx.save();
      // Undo lot rotation so protest icon always reads upright!
      ctx.rotate(-(zone.angle || 0));
      const bob = Math.sin(simTime * 3.8 + (zone.seed || 0) * 12) * 1.4 * invScale;
      const missIdx = Math.floor((simTime * 0.65 + (zone.seed || 0) * 4) % zone.missingServices.length);
      const missKey = zone.missingServices[missIdx];
      const srv = SERVICE_TYPES[missKey] || SERVICE_TYPES.hospital;
      const br = Math.max(4.4, 6.2 * invScale);
      const by = -br * 0.9 + bob;

      // Speech bubble tail + white pill with bold red protest border
      ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
      ctx.strokeStyle = '#dc2626';
      ctx.lineWidth = Math.max(0.9, 1.35 * invScale);
      ctx.beginPath();
      ctx.arc(0, by, br, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Colored inner dot / missing service icon
      ctx.fillStyle = srv.color;
      ctx.font = `800 ${Math.max(5.2, 7.2 * invScale)}px "Plus Jakarta Sans", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(srv.badgeIcon, 0, by + 0.3 * invScale);

      // Tiny red "!" protest badge on top-right corner of bubble
      const pr = br * 0.42;
      ctx.fillStyle = '#dc2626';
      ctx.beginPath();
      ctx.arc(br * 0.72, by - br * 0.72, pr, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = `800 ${Math.max(3.6, 4.8 * invScale)}px "Plus Jakarta Sans", sans-serif`;
      ctx.fillText('!', br * 0.72, by - br * 0.70);
      ctx.restore();
    }

    ctx.restore();
  }

  /**
   * Flexible 2D Urban Buildings (3-Level Road-Connected) & Custom Park Builder Renderer:
   * - Road-snapped 3-Level Buildings (Penduduk, Komersil, Industri — Kecil / Sedang / Besar)
   * - Polygon & Rectangle Custom Parks with 8 editable park props
   * - TheoTown/SimCity Environmental Auras (Industrial Pollution & Park Greenbelt Cleansing)
   */
  _drawZones(ctx, zoneManager, camera, simTime, uiState = null) {
    if (!zoneManager || !zoneManager.zones || zoneManager.zones.size === 0) return;
    const bounds = camera.getVisibleBounds();
    const pad = 32;
    const isLit = this._timeOfDay === 'dusk' || this._timeOfDay === 'night';
    const showDetail = camera.zoom >= 0.38;
    const invScale = 1 / Math.max(0.25, camera.zoom);
    const selectedId = uiState ? uiState.selectedZoneId : null;
    const showEnvAuras = Boolean(uiState && (uiState.tool === 'zone' || uiState.tool === 'service' || uiState.selectedZoneId));
    const activeServiceFilter =
      uiState && uiState.tool === 'service' && isServiceType(uiState.serviceBrush) ? uiState.serviceBrush : null;

    const tracePoly = (poly) => {
      ctx.beginPath();
      ctx.moveTo(poly[0].x, poly[0].y);
      for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i].x, poly[i].y);
      ctx.closePath();
    };

    ctx.save();

    // 0. TheoTown / SimCity Environmental & City Service Coverage Auras
    if (showEnvAuras) {
      for (const z of zoneManager.zones.values()) {
        const aura = getZoneAuraSpec(z);
        if (!aura) continue;
        // Filter service auras cleanly: show matching service type when placing in Layanan mode,
        // or show the selected service's aura when inspecting in Edit mode!
        if (aura.kind === 'service') {
          const matchesBrush = activeServiceFilter && aura.serviceType === activeServiceFilter;
          const isSel = selectedId && z.id === selectedId;
          if (!matchesBrush && !isSel) continue;
        } else if (uiState.tool === 'service') {
          continue;
        }
        const zx = z.center ? z.center.x : z.bounds.cx;
        const zy = z.center ? z.center.y : z.bounds.cy;
        if (aura.mapWide) {
          // Map-wide utility (PLN / PDAM): draw soft region-wide tint + pulsing beacon around station
          ctx.save();
          ctx.fillStyle = aura.fill;
          ctx.fillRect(bounds.minX, bounds.minY, bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
          const pulseR = 34 + Math.sin(simTime * 2.4) * 5;
          ctx.strokeStyle = aura.stroke;
          ctx.lineWidth = Math.max(1.1, 1.8 * invScale);
          ctx.setLineDash([5 * invScale, 4 * invScale]);
          ctx.beginPath();
          ctx.arc(zx, zy, pulseR, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
          continue;
        }
        if (zx + aura.radius < bounds.minX || zx - aura.radius > bounds.maxX || zy + aura.radius < bounds.minY || zy - aura.radius > bounds.maxY) {
          continue;
        }
        const grad = ctx.createRadialGradient(zx, zy, 6, zx, zy, aura.radius);
        if (aura.kind === 'service') {
          grad.addColorStop(0, aura.fill);
          grad.addColorStop(0.78, aura.fill.replace('0.16', '0.07'));
          grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
        } else if (aura.kind === 'pollution') {
          grad.addColorStop(0, 'rgba(147, 51, 234, 0.24)');
          grad.addColorStop(0.65, 'rgba(180, 83, 9, 0.14)');
          grad.addColorStop(1, 'rgba(147, 51, 234, 0)');
        } else {
          grad.addColorStop(0, 'rgba(20, 184, 166, 0.22)');
          grad.addColorStop(0.7, 'rgba(34, 197, 94, 0.10)');
          grad.addColorStop(1, 'rgba(20, 184, 166, 0)');
        }
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(zx, zy, aura.radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle =
          aura.kind === 'service'
            ? aura.stroke
            : aura.kind === 'pollution'
              ? 'rgba(168, 85, 247, 0.45)'
              : 'rgba(20, 184, 166, 0.42)';
        ctx.lineWidth = Math.max(0.8, 1.3 * invScale);
        ctx.setLineDash([5 * invScale, 4 * invScale]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    for (const zone of zoneManager.zones.values()) {
      const zb = zone.bounds;
      if (!zb || zb.maxX < bounds.minX - pad || zb.minX > bounds.maxX + pad || zb.maxY < bounds.minY - pad || zb.minY > bounds.maxY + pad) {
        continue;
      }
      const spec = ZONE_TYPES[zone.type];
      if (!spec || !zone.polygon || zone.polygon.length < 3) continue;
      const isSelected = selectedId === zone.id;

      // Road-Connected 3-Level Building Lot (Penduduk / Komersil / Industri)
      if (zone.kind === 'building') {
        this._drawBuildingLot(ctx, zone, simTime, isLit, isSelected, invScale, showDetail);
        continue;
      }

      // 1. Custom Park / Legacy Zone Ground Polygon
      tracePoly(zone.polygon);
      const hasDeveloped = zone.type === 'park' || (zone.buildings && zone.buildings.length > 0);
      ctx.fillStyle = hasDeveloped ? spec.ground : spec.fill;
      ctx.fill();

      // Subtle polygon perimeter
      ctx.strokeStyle = isSelected ? '#ffffff' : spec.stroke;
      ctx.lineWidth = isSelected ? Math.max(1.4, 2.2 * invScale) : Math.max(0.75, 1.0 * invScale);
      if (isSelected) ctx.setLineDash([6 * invScale, 4 * invScale]);
      ctx.stroke();
      ctx.setLineDash([]);

      // 2. Clipped Zone Interior (Park Props OR Urban Buildings)
      ctx.save();
      tracePoly(zone.polygon);
      ctx.clip();

      if (zone.type === 'park') {
        // Manicured tropical park lawn stripes
        ctx.fillStyle = 'rgba(255, 255, 255, 0.07)';
        const stripeW = 8;
        for (let sx = Math.floor(zb.minX / stripeW) * stripeW; sx <= zb.maxX; sx += stripeW * 2) {
          ctx.fillRect(sx, zb.minY, stripeW, zb.maxY - zb.minY);
        }

        // Render Park Props in natural bottom-to-top layering order
        const props = zone.props || [];
        // Layer A: Paths & Ponds (ground features)
        for (let i = 0; i < props.length; i++) {
          const pr = props[i];
          if (pr.kind === 'path') {
            ctx.fillStyle = '#e2e6dc';
            ctx.beginPath();
            ctx.arc(pr.x, pr.y, pr.r || 2.4, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = 'rgba(130, 140, 126, 0.45)';
            ctx.lineWidth = 0.45;
            ctx.stroke();
          } else if (pr.kind === 'pond') {
            const rr = pr.r || 5.5;
            ctx.fillStyle = '#cbd5cc';
            ctx.beginPath();
            ctx.arc(pr.x, pr.y, rr + 0.9, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#4ea9d4';
            ctx.beginPath();
            ctx.arc(pr.x, pr.y, rr, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = 'rgba(165, 224, 248, 0.35)';
            ctx.beginPath();
            ctx.arc(pr.x - rr * 0.22, pr.y - rr * 0.22, rr * 0.48, 0, Math.PI * 2);
            ctx.fill();
            const ripple = 1.2 + ((simTime * 1.3 + (pr.variant || 0) * 1.1) % Math.max(1.5, rr * 0.72));
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
            ctx.lineWidth = 0.5;
            ctx.beginPath();
            ctx.arc(pr.x, pr.y, ripple, 0, Math.PI * 2);
            ctx.stroke();
          }
        }

        // Layer B: Flowers, Bushes, Benches, Lamps
        for (let i = 0; i < props.length; i++) {
          const pr = props[i];
          if (pr.kind === 'flower') {
            const rr = pr.r || 2.2;
            ctx.fillStyle = '#4e9e4c';
            ctx.beginPath();
            ctx.arc(pr.x, pr.y, rr, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = pr.color || '#f43f5e';
            for (let k = 0; k < 5; k++) {
              const a = (k / 5) * Math.PI * 2 + (pr.angle || 0);
              ctx.beginPath();
              ctx.arc(pr.x + Math.cos(a) * rr * 0.48, pr.y + Math.sin(a) * rr * 0.48, 0.65, 0, Math.PI * 2);
              ctx.fill();
            }
          } else if (pr.kind === 'bush') {
            const rr = pr.r || 2.0;
            ctx.fillStyle = 'rgba(20, 48, 24, 0.22)';
            ctx.beginPath();
            ctx.arc(pr.x + 0.5, pr.y + 0.6, rr, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#3f9147';
            ctx.beginPath();
            ctx.arc(pr.x, pr.y, rr, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#5eb862';
            ctx.beginPath();
            ctx.arc(pr.x - rr * 0.28, pr.y - rr * 0.25, rr * 0.55, 0, Math.PI * 2);
            ctx.fill();
          } else if (pr.kind === 'bench') {
            ctx.save();
            ctx.translate(pr.x, pr.y);
            ctx.rotate(pr.angle || 0);
            ctx.fillStyle = 'rgba(18, 32, 20, 0.24)';
            ctx.fillRect(-2.0 + 0.4, -0.8 + 0.5, 4.0, 1.6);
            ctx.fillStyle = '#9c6639';
            ctx.fillRect(-2.0, -0.8, 4.0, 1.6);
            ctx.fillStyle = '#c48952';
            ctx.fillRect(-1.8, -0.6, 3.6, 0.5);
            ctx.restore();
          } else if (pr.kind === 'lamp') {
            if (isLit) {
              const glowR = this._timeOfDay === 'night' ? 9.5 : 6.0;
              const grad = ctx.createRadialGradient(pr.x, pr.y, 0.5, pr.x, pr.y, glowR);
              grad.addColorStop(0, this._timeOfDay === 'night' ? 'rgba(255, 224, 145, 0.58)' : 'rgba(255, 224, 145, 0.28)');
              grad.addColorStop(1, 'rgba(255, 224, 145, 0)');
              ctx.fillStyle = grad;
              ctx.beginPath();
              ctx.arc(pr.x, pr.y, glowR, 0, Math.PI * 2);
              ctx.fill();
            }
            ctx.fillStyle = '#374151';
            ctx.beginPath();
            ctx.arc(pr.x, pr.y, 0.9, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = isLit ? '#fef08a' : '#f3f4f6';
            ctx.beginPath();
            ctx.arc(pr.x, pr.y, 0.5, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        // Layer C: Gazebos (Pendopo) & Tropical Trees (tall canopy features)
        for (let i = 0; i < props.length; i++) {
          const pr = props[i];
          if (pr.kind === 'gazebo') {
            const rr = pr.r || 4.2;
            ctx.save();
            ctx.translate(pr.x, pr.y);
            ctx.rotate(pr.angle || 0);
            ctx.fillStyle = 'rgba(18, 30, 20, 0.28)';
            ctx.fillRect(-rr + 1.1, -rr + 1.2, rr * 2, rr * 2);
            ctx.fillStyle = '#b45834';
            ctx.fillRect(-rr, -rr, rr * 2, rr * 2);
            ctx.fillStyle = '#cc7048';
            ctx.fillRect(-rr * 0.62, -rr * 0.62, rr * 1.24, rr * 1.24);
            ctx.fillStyle = '#e08b60';
            ctx.fillRect(-rr * 0.26, -rr * 0.26, rr * 0.52, rr * 0.52);
            ctx.restore();
          } else if (pr.kind === 'tree') {
            const rr = pr.r || 3.4;
            ctx.fillStyle = 'rgba(16, 38, 20, 0.24)';
            ctx.beginPath();
            ctx.arc(pr.x + 1.0, pr.y + 1.2, rr, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = (pr.variant || 0) % 2 === 0 ? '#2f7d3c' : '#3a8f46';
            ctx.beginPath();
            ctx.arc(pr.x, pr.y, rr, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#53ab59';
            ctx.beginPath();
            ctx.arc(pr.x - rr * 0.26, pr.y - rr * 0.26, rr * 0.56, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      } else {
        // Urban Buildings (Residential, Commercial, Industrial)
        const blds = zone.buildings || [];
        for (let i = 0; i < blds.length; i++) {
          const b = blds[i];
          const bw = b.w || 10;
          const bd = b.d || 8;
          const hw = bw * 0.5;
          const hd = bd * 0.5;
          ctx.save();
          ctx.translate(b.x, b.y);
          ctx.rotate(b.angle || 0);

          if (zone.type === 'residential') {
            const roofCol = b.roof || '#c46240';
            if (b.level <= 1) {
              ctx.fillStyle = 'rgba(18,32,20,0.22)';
              ctx.fillRect(-hw + 0.9, -hd + 1.0, bw, bd);
              ctx.fillStyle = roofCol;
              ctx.fillRect(-hw, -hd, bw, bd);
              ctx.strokeStyle = 'rgba(255,240,220,0.62)';
              ctx.lineWidth = 0.55;
              ctx.beginPath();
              ctx.moveTo(-hw * 0.55, 0);
              ctx.lineTo(hw * 0.55, 0);
              ctx.stroke();
            } else if (b.level === 2) {
              ctx.fillStyle = '#cfd6d2';
              ctx.fillRect(-hw - 0.5, -hd - 1.4, bw + 1.0, 2.0);
              const unitW = bw * 0.45;
              for (const side of [-1, 1]) {
                const ox = side * (bw * 0.26);
                ctx.fillStyle = 'rgba(18,32,20,0.24)';
                ctx.fillRect(ox - unitW * 0.5 + 0.8, -hd + 0.9, unitW, bd);
                ctx.fillStyle = roofCol;
                ctx.fillRect(ox - unitW * 0.5, -hd, unitW, bd);
                ctx.fillStyle = 'rgba(255,255,255,0.22)';
                ctx.fillRect(ox - unitW * 0.38, -hd + 0.7, unitW * 0.76, bd * 0.28);
              }
            } else {
              // Level 3: Apartemen / Rusun 2D with rooftop garden & skylight
              ctx.fillStyle = 'rgba(14,26,20,0.32)';
              ctx.fillRect(-hw + 1.8, -hd + 2.0, bw, bd);
              ctx.fillStyle = '#e5ece8';
              ctx.fillRect(-hw, -hd, bw, bd);
              ctx.fillStyle = '#c2cec8';
              ctx.fillRect(-hw + 1.0, -hd + 1.0, bw - 2.0, bd - 2.0);
              ctx.fillStyle = '#6ab064';
              ctx.fillRect(-hw + 2.0, -hd + 1.8, (bw - 4.0) * 0.44, bd - 3.6);
              ctx.fillStyle = '#89b8d4';
              ctx.fillRect(0.4, -hd + 2.0, (bw - 4.0) * 0.46, bd - 4.0);
            }
            if (isLit) {
              ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(255, 224, 138, 0.74)' : 'rgba(255, 224, 138, 0.38)';
              ctx.fillRect(-hw * 0.75, -hd - 0.2, bw * 0.75, 0.95);
            }
          } else if (zone.type === 'commercial') {
            if (b.level <= 1) {
              ctx.fillStyle = 'rgba(18,28,36,0.22)';
              ctx.fillRect(-hw + 0.9, -hd + 1.0, bw, bd);
              ctx.fillStyle = b.roof || '#4f86c6';
              ctx.fillRect(-hw, -hd, bw, bd);
              ctx.fillStyle = '#f4f8fb';
              ctx.fillRect(-hw, -hd, bw, Math.max(1.5, bd * 0.22));
            } else if (b.level === 2) {
              ctx.fillStyle = 'rgba(16,28,38,0.26)';
              ctx.fillRect(-hw + 1.3, -hd + 1.4, bw, bd);
              ctx.fillStyle = '#dbe4ea';
              ctx.fillRect(-hw, -hd, bw, bd);
              ctx.fillStyle = b.roof || '#3b78b8';
              ctx.fillRect(-hw + 0.6, -hd + 0.6, bw - 1.2, Math.max(2.0, bd * 0.24));
              ctx.fillStyle = '#9db1be';
              ctx.fillRect(-hw + 1.0, -hd + bd * 0.36, bw - 2.0, bd * 0.52);
            } else {
              // Level 3: Menara Kantor Kaca / Plaza with H-pad
              ctx.fillStyle = 'rgba(12,22,36,0.36)';
              ctx.fillRect(-hw + 2.2, -hd + 2.4, bw, bd);
              ctx.fillStyle = '#2563a6';
              ctx.fillRect(-hw, -hd, bw, bd);
              ctx.fillStyle = '#4895db';
              ctx.fillRect(-hw + 1.0, -hd + 1.0, bw - 2.0, bd - 2.0);
              ctx.strokeStyle = 'rgba(225, 244, 255, 0.55)';
              ctx.lineWidth = 0.5;
              ctx.strokeRect(-hw + 2.0, -hd + 2.0, bw - 4.0, bd - 4.0);
              ctx.beginPath();
              ctx.arc(0, 0, Math.min(hw, hd) * 0.36, 0, Math.PI * 2);
              ctx.stroke();
            }
            if (isLit) {
              ctx.fillStyle = this._timeOfDay === 'night' ? 'rgba(165, 224, 255, 0.78)' : 'rgba(190, 232, 255, 0.42)';
              ctx.fillRect(-hw * 0.85, -hd - 0.2, bw * 0.85, 1.1);
            }
          } else if (zone.type === 'industrial') {
            if (b.level <= 1) {
              ctx.fillStyle = 'rgba(20,24,22,0.24)';
              ctx.fillRect(-hw + 0.9, -hd + 1.0, bw, bd);
              ctx.fillStyle = b.roof || '#8d999e';
              ctx.fillRect(-hw, -hd, bw, bd);
              ctx.strokeStyle = 'rgba(255,255,255,0.35)';
              ctx.lineWidth = 0.45;
              for (let rx = -hw + 1.6; rx < hw - 0.8; rx += 2.0) {
                ctx.beginPath();
                ctx.moveTo(rx, -hd);
                ctx.lineTo(rx, hd);
                ctx.stroke();
              }
            } else {
              const hallH = bd * 0.72;
              ctx.fillStyle = 'rgba(18,22,20,0.30)';
              ctx.fillRect(-hw + 1.4, -hd + 1.6, bw, hallH);
              ctx.fillStyle = b.level >= 3 ? '#6f7c82' : '#7e8a90';
              ctx.fillRect(-hw, -hd, bw, hallH);
              ctx.fillStyle = 'rgba(220, 235, 240, 0.42)';
              ctx.fillRect(-hw + 1.0, -hd + 1.0, bw - 2.0, hallH * 0.2);
              ctx.fillRect(-hw + 1.0, -hd + hallH * 0.5, bw - 2.0, hallH * 0.2);
              if (b.level >= 3) {
                ctx.fillStyle = '#d96b38';
                ctx.fillRect(-hw + 0.6, -hd + hallH + 0.6, bw * 0.42, bd * 0.22);
                ctx.fillStyle = '#2d7ab8';
                ctx.fillRect(0.4, -hd + hallH + 0.6, bw * 0.44, bd * 0.22);
              }
              const cx = hw * 0.68;
              const cy = -hd + hallH * 0.28;
              ctx.fillStyle = '#475054';
              ctx.beginPath();
              ctx.arc(cx, cy, 1.25, 0, Math.PI * 2);
              ctx.fill();
              const puffT = (simTime * 0.62 + (b.seed || 0) * 3) % 1;
              ctx.fillStyle = `rgba(242, 246, 244, ${(1 - puffT) * 0.36})`;
              ctx.beginPath();
              ctx.arc(cx + puffT * 3.8, cy - puffT * 2.5, 1.1 + puffT * 1.9, 0, Math.PI * 2);
              ctx.fill();
            }
          }

          ctx.restore();
        }
      }
      ctx.restore(); // end polygon clip

      // 3. Zone Status Labels & Access Badges
      if (showDetail && zone.type !== 'park') {
        if (!zone.buildings || zone.buildings.length === 0) {
          const dens = DENSITY_LEVELS[zone.density] || DENSITY_LEVELS.medium;
          ctx.fillStyle = spec.stroke;
          ctx.font = `700 ${Math.max(5.5, 9 * invScale)}px "Plus Jakarta Sans", sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(`${spec.code} · ${dens.name}`, zb.cx, zb.cy);
        }
        if (!zone.hasRoadAccess) {
          const badgeR = Math.max(3.6, 5.4 * invScale);
          ctx.fillStyle = 'rgba(245, 158, 11, 0.92)';
          ctx.beginPath();
          ctx.arc(zb.cx, zb.cy - (zone.buildings.length ? 0 : 10 * invScale), badgeR, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.font = `800 ${Math.max(4.5, 6.5 * invScale)}px "Plus Jakarta Sans", sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('!', zb.cx, zb.cy - (zone.buildings.length ? 0 : 10 * invScale));
        }
      }

      // 4. Interactive Corner Vertex Handles when Selected in Edit Mode
      if (isSelected) {
        const vr = Math.max(3.4, 5.2 * invScale);
        for (let i = 0; i < zone.polygon.length; i++) {
          const pt = zone.polygon[i];
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, vr, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = spec.stroke;
          ctx.lineWidth = Math.max(1.3, 2.0 * invScale);
          ctx.stroke();
        }
      }
    }

    // 5. Growth pop rings whenever a building spawns or upgrades
    for (let i = 0; i < zoneManager.recentPops.length; i++) {
      const pop = zoneManager.recentPops[i];
      const p = Math.min(1, pop.age / pop.duration);
      const r = 4 + p * 12;
      ctx.strokeStyle = pop.color;
      ctx.globalAlpha = (1 - p) * 0.78;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(pop.x, pop.y, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  /**
   * Draw Authentic Indonesian TransJakarta (TJ) Sudirman Bus Stop Road Markings
   * on the kerbside lane (under buses!):
   * - Yellow Zig-Zag No-Parking Markings (Marka Zig-Zag Kuning Permenhub RI) before & after bay
   * - Jakarta Protocol Black-White Kerbstone (Kanstin Hitam-Putih) along shelter edge
   * - Red Asphalt "BUS STOP" Bay with crisp white border, front stop bar, and entry/exit arrows
   * - Auto-upright "BUS STOP" asphalt text so it is never upside down
   */
  _drawBusStopMarkings(ctx, zoneManager, camera) {
    if (!zoneManager || !zoneManager.busStops || zoneManager.busStops.size === 0) return;
    const bounds = camera.getVisibleBounds();
    const pad = 22;

    ctx.save();
    for (const bs of zoneManager.busStops.values()) {
      const bx = bs.bayCenter.x;
      const by = bs.bayCenter.y;
      if (bx < bounds.minX - pad || bx > bounds.maxX + pad || by < bounds.minY - pad || by > bounds.maxY + pad) {
        continue;
      }
      const angle = bs.bayAngle || 0;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      // Determine which local Y side (-1 or +1) is the shelter/kerbside edge
      const toShelterY = bs.shelterPos
        ? (bs.shelterPos.x - bx) * -sinA + (bs.shelterPos.y - by) * cosA
        : -1;
      const kerbY = toShelterY >= 0 ? 1 : -1;
      const roadY = -kerbY;

      ctx.save();
      ctx.translate(bx, by);
      ctx.rotate(angle);

      // 1. Marka Zig-Zag Kuning Khas Indonesia (Larangan Parkir/Berhenti di sisi kerb sebelum & sesudah halte)
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.92)';
      ctx.lineWidth = 0.28;
      ctx.lineJoin = 'miter';
      const drawZigZag = (xStart, xEnd) => {
        const yOuter = kerbY * 1.48;
        const yInner = kerbY * 0.55;
        const steps = 4;
        const dx = (xEnd - xStart) / steps;
        ctx.beginPath();
        ctx.moveTo(xStart, yOuter);
        for (let i = 0; i < steps; i++) {
          ctx.lineTo(xStart + (i + 0.5) * dx, yInner);
          ctx.lineTo(xStart + (i + 1) * dx, yOuter);
        }
        ctx.stroke();
      };
      drawZigZag(-12.4, -7.4);
      drawZigZag(7.4, 12.4);

      // 2. Kanstin Hitam-Putih Khas Jalan Sudirman Jakarta di tepi trotoar halte
      const kanstinY = kerbY * 1.62;
      const blockLen = 1.4;
      for (let kx = -11.2, idx = 0; kx < 11.2; kx += blockLen, idx++) {
        ctx.fillStyle = idx % 2 === 0 ? '#f8fafc' : '#1e293b';
        ctx.fillRect(kx, kanstinY - 0.16, blockLen, 0.32);
      }

      // 3. Zona Aspal Merah Halte TJ (14.4m × 3.0m)
      ctx.fillStyle = 'rgba(195, 28, 32, 0.90)';
      ctx.fillRect(-7.2, -1.5, 14.4, 3.0);

      // Garis tepi putih tebal + garis pengarah masuk/keluar
      ctx.strokeStyle = 'rgba(250, 252, 250, 0.95)';
      ctx.lineWidth = 0.28;
      ctx.strokeRect(-7.2, -1.5, 14.4, 3.0);

      // Garis batas berhenti putih tebal (Stop Bar) di ujung depan bay agar posisi bus presisi
      ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.fillRect(6.55, -1.42, 0.48, 2.84);

      // Garis pembatas kuning putus-putus di sisi jalan (road-side edge)
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.9)';
      ctx.lineWidth = 0.24;
      ctx.setLineDash([1.1, 0.7]);
      ctx.beginPath();
      ctx.moveTo(-10.2, roadY * 1.5);
      ctx.lineTo(-7.2, roadY * 1.5);
      ctx.moveTo(7.2, roadY * 1.5);
      ctx.lineTo(10.2, roadY * 1.5);
      ctx.stroke();
      ctx.setLineDash([]);

      // Panah arah masuk & keluar khas jalur bus TJ (menunjuk arah +x)
      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      for (const ax of [-5.85, 5.55]) {
        ctx.beginPath();
        ctx.moveTo(ax + 0.65, 0);
        ctx.lineTo(ax - 0.35, -0.58);
        ctx.lineTo(ax - 0.12, 0);
        ctx.lineTo(ax - 0.35, 0.58);
        ctx.closePath();
        ctx.fill();
      }

      // 4. Tulisan "BUS STOP" putih — otomatis terbalik 180° bila arah jalan ke kiri agar selalu mudah dibaca!
      ctx.save();
      if (cosA < 0) ctx.rotate(Math.PI);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
      ctx.font = '800 1.72px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('BUS STOP', 0, 0.06);
      ctx.restore();

      ctx.restore();
    }
    ctx.restore();
  }

  /**
   * Draw Iconic Sudirman / TransJabodetabek Roadside Bus Shelters (blue-silver glass canopy,
   * always-upright auto-rotated TJ totem sign, yellow tactile strip facing the road,
   * waiting commuters, and night LED glow).
   */
  _drawBusStopShelters(ctx, zoneManager, camera, simTime = 0) {
    if (!zoneManager || !zoneManager.busStops || zoneManager.busStops.size === 0) return;
    const bounds = camera.getVisibleBounds();
    const pad = 22;
    const isLit = this._timeOfDay === 'dusk' || this._timeOfDay === 'night';
    const COMMUTER_SHIRTS = ['#2563eb', '#f59e0b', '#10b981', '#ec4899', '#f8fafc', '#8b5cf6'];

    ctx.save();
    for (const bs of zoneManager.busStops.values()) {
      const sx = bs.shelterPos.x;
      const sy = bs.shelterPos.y;
      if (sx < bounds.minX - pad || sx > bounds.maxX + pad || sy < bounds.minY - pad || sy > bounds.maxY + pad) {
        continue;
      }
      const angle = bs.bayAngle || 0;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      // Ensure tactile yellow strip & commuters ALWAYS face the road bay (even on 1-way roads!)
      const toRoadY = bs.bayCenter
        ? (bs.bayCenter.x - sx) * -sinA + (bs.bayCenter.y - sy) * cosA
        : 1;
      const faceSign = toRoadY >= 0 ? 1 : -1;

      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(angle);

      // Night/Dusk warm LED shelter light pool
      if (isLit) {
        const glowR = this._timeOfDay === 'night' ? 11.5 : 7.5;
        const grad = ctx.createRadialGradient(0, 0, 1.0, 0, 0, glowR);
        grad.addColorStop(0, this._timeOfDay === 'night' ? 'rgba(186, 230, 255, 0.45)' : 'rgba(224, 242, 255, 0.22)');
        grad.addColorStop(1, 'rgba(186, 230, 255, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(0, 0, glowR, 0, Math.PI * 2);
        ctx.fill();
      }

      // Shelter body oriented toward the road (local +y = road edge)
      ctx.save();
      ctx.scale(1, faceSign);

      // 1. Concrete Sudirman sidewalk platform + bright yellow tactile guiding strip (facing road)
      ctx.fillStyle = '#dce2de';
      this._roundRect(ctx, -6.4, -1.7, 12.8, 3.4, 0.7);
      ctx.fill();
      ctx.fillStyle = '#facc15';
      ctx.fillRect(-5.8, 1.15, 11.6, 0.35);

      // 2. Waiting bench + animated waiting commuters standing patiently under shelter
      ctx.fillStyle = '#94a3b8';
      ctx.fillRect(-3.8, -0.5, 7.6, 0.7);
      const waitCount = Math.min(5, Math.max(1, bs.waitingCount || 3));
      for (let i = 0; i < waitCount; i++) {
        const px = -3.4 + (i / Math.max(1, waitCount - 1)) * 6.8;
        const py = 0.45 + Math.sin(simTime * 2.2 + i * 1.7 + (bs.seed || 0) * 6) * 0.14;
        ctx.fillStyle = COMMUTER_SHIRTS[(i + Math.floor((bs.seed || 0) * 10)) % COMMUTER_SHIRTS.length];
        ctx.beginPath();
        ctx.arc(px, py, 0.56, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#1e293b';
        ctx.beginPath();
        ctx.arc(px, py, 0.28, 0, Math.PI * 2);
        ctx.fill();
      }

      // 3. Sleek Sudirman / TransJabodetabek Blue-Silver Cantilevered Glass Canopy + Shadow
      ctx.fillStyle = 'rgba(12, 24, 38, 0.28)';
      this._roundRect(ctx, -5.6 + 0.7, -1.5 + 0.8, 11.2, 2.7, 0.6);
      ctx.fill();

      // Translucent architectural glass roof
      ctx.fillStyle = 'rgba(186, 230, 253, 0.74)';
      this._roundRect(ctx, -5.6, -1.5, 11.2, 2.7, 0.6);
      ctx.fill();
      // Signature TransJakarta deep blue fascia strip + cyan highlight
      ctx.fillStyle = '#1d4ed8';
      ctx.fillRect(-5.6, -1.5, 11.2, 0.75);
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(-5.6, -0.75, 11.2, 0.24);
      // Modern steel roof ribs
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.85)';
      ctx.lineWidth = 0.22;
      for (let rx = -3.6; rx <= 3.6; rx += 2.4) {
        ctx.beginPath();
        ctx.moveTo(rx, -1.4);
        ctx.lineTo(rx, 1.15);
        ctx.stroke();
      }
      ctx.restore(); // end faceSign flip

      // 4. Iconic TransJakarta Totem Sign ("TJ") — Auto-rotated upright (0° screen orientation)
      //    so "TJ" is ALWAYS crisp and effortless to read in every road direction!
      ctx.save();
      ctx.translate(6.15, 0);
      ctx.rotate(-angle); // Counter-rotate to stay 100% upright in every direction!
      ctx.fillStyle = '#1e3a8a';
      this._roundRect(ctx, -1.25, -1.15, 2.5, 2.3, 0.55);
      ctx.fill();
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 0.22;
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = '900 1.15px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('TJ', 0, 0.06);
      ctx.restore();

      ctx.restore();
    }
    ctx.restore();
  }

  /**
   * Draw Road Markings under vehicles for Indonesian Street Facilities:
   * - Pangkalan Ojol: Emerald-green "OJOL" kerbside pick-up bay with yellow edge & upright text
   * - Gerbang Tol Otomatis (GTO): Jasa Marga blue-yellow e-Toll approach strips & concrete toll islands
   */
  _drawStreetPropMarkings(ctx, zoneManager, camera) {
    if (!zoneManager || !zoneManager.streetProps || zoneManager.streetProps.size === 0) return;
    const bounds = camera.getVisibleBounds();
    const pad = 26;

    ctx.save();
    for (const sp of zoneManager.streetProps.values()) {
      if (sp.x < bounds.minX - pad || sp.x > bounds.maxX + pad || sp.y < bounds.minY - pad || sp.y > bounds.maxY + pad) {
        continue;
      }

      if (sp.type === 'ojol' && sp.bayCenter) {
        const angle = sp.bayAngle || 0;
        ctx.save();
        ctx.translate(sp.bayCenter.x, sp.bayCenter.y);
        ctx.rotate(angle);
        // Green Ojol drop-off / pick-up bay (10.5m x 2.7m)
        ctx.fillStyle = 'rgba(22, 163, 74, 0.85)';
        ctx.fillRect(-5.25, -1.35, 10.5, 2.7);
        ctx.strokeStyle = 'rgba(248, 250, 252, 0.94)';
        ctx.lineWidth = 0.25;
        ctx.strokeRect(-5.25, -1.35, 10.5, 2.7);
        ctx.save();
        if (Math.cos(angle) < 0) ctx.rotate(Math.PI);
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 1.48px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('OJOL', 0, 0.05);
        ctx.restore();
        ctx.restore();
      } else if (sp.type === 'tollgate') {
        const angle = sp.angle || 0;
        const halfC = sp.roadHalfC || 7;
        ctx.save();
        ctx.translate(sp.x, sp.y);
        ctx.rotate(angle);
        // Subtle e-Toll approach warning stripes before & after gantry
        ctx.fillStyle = 'rgba(29, 78, 216, 0.26)';
        ctx.fillRect(-7.5, -halfC, 15.0, halfC * 2);
        ctx.fillStyle = 'rgba(250, 204, 21, 0.85)';
        ctx.fillRect(-5.2, -halfC, 0.45, halfC * 2);
        ctx.fillRect(4.75, -halfC, 0.45, halfC * 2);
        // Concrete toll booth islands between lanes
        if (Array.isArray(sp.laneOffsets)) {
          ctx.fillStyle = '#cbd5e1';
          ctx.strokeStyle = '#334155';
          ctx.lineWidth = 0.18;
          for (let i = 0; i < sp.laneOffsets.length - 1; i++) {
            const midOff = (sp.laneOffsets[i].offset + sp.laneOffsets[i + 1].offset) * 0.5;
            this._roundRect(ctx, -3.4, midOff - 0.36, 6.8, 0.72, 0.3);
            ctx.fill();
            ctx.stroke();
          }
        }
        ctx.restore();
      }
    }
    ctx.restore();
  }

  /**
   * Draw Above-Vehicle Structures for Indonesian Street Facilities:
   * - Pangkalan Ojol: Green-white shelter canopy, waiting green-jacketed drivers, upright OJOL badge
   * - Pak Ogah: Animated marshal in neon-orange safety vest waving arms at unsignalized intersections
   * - Gerbang Tol Otomatis (GTO): Jasa Marga blue-yellow overhead gantry, animated barrier arms & LEDs
   * - Pos Polisi (Polantas): Iconic blue-white police booth with blinking red-blue rotator beacon
   */
  _drawStreetPropStructures(ctx, zoneManager, camera, simTime = 0) {
    if (!zoneManager || !zoneManager.streetProps || zoneManager.streetProps.size === 0) return;
    const bounds = camera.getVisibleBounds();
    const pad = 28;
    const isLit = this._timeOfDay === 'dusk' || this._timeOfDay === 'night';

    ctx.save();
    for (const sp of zoneManager.streetProps.values()) {
      if (sp.x < bounds.minX - pad || sp.x > bounds.maxX + pad || sp.y < bounds.minY - pad || sp.y > bounds.maxY + pad) {
        continue;
      }

      if (sp.type === 'ojol') {
        const angle = sp.bayAngle || 0;
        const cosA = Math.cos(angle);
        const sinA = Math.sin(angle);
        const toRoadY = sp.bayCenter ? (sp.bayCenter.x - sp.x) * -sinA + (sp.bayCenter.y - sp.y) * cosA : 1;
        const faceSign = toRoadY >= 0 ? 1 : -1;

        ctx.save();
        ctx.translate(sp.x, sp.y);
        ctx.rotate(angle);
        ctx.save();
        ctx.scale(1, faceSign);
        // Sidewalk base
        ctx.fillStyle = '#dce2de';
        this._roundRect(ctx, -4.6, -1.5, 9.2, 3.0, 0.6);
        ctx.fill();
        // Waiting Ojol drivers in neon-green jackets
        const cnt = Math.min(4, Math.max(2, sp.waitingCount || 3));
        for (let i = 0; i < cnt; i++) {
          const px = -2.6 + (i / Math.max(1, cnt - 1)) * 5.2;
          const py = 0.45 + Math.sin(simTime * 2.4 + i * 1.9) * 0.12;
          ctx.fillStyle = '#16a34a';
          ctx.beginPath();
          ctx.arc(px, py, 0.56, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#22c55e';
          ctx.beginPath();
          ctx.arc(px, py, 0.3, 0, Math.PI * 2);
          ctx.fill();
        }
        // Translucent green Ojol canopy
        ctx.fillStyle = 'rgba(22, 163, 74, 0.84)';
        this._roundRect(ctx, -4.1, -1.3, 8.2, 2.2, 0.55);
        ctx.fill();
        ctx.fillStyle = '#dcfce7';
        ctx.fillRect(-4.1, -0.35, 8.2, 0.3);
        ctx.restore();

        // Always-upright OJOL badge
        ctx.save();
        ctx.translate(4.6, 0);
        ctx.rotate(-angle);
        ctx.fillStyle = '#15803d';
        this._roundRect(ctx, -1.5, -1.0, 3.0, 2.0, 0.5);
        ctx.fill();
        ctx.strokeStyle = '#86efac';
        ctx.lineWidth = 0.2;
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.font = '900 0.85px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('OJOL', 0, 0.05);
        ctx.restore();
        ctx.restore();
      } else if (sp.type === 'pakogah') {
        const px = typeof sp.posX === 'number' ? sp.posX : sp.x;
        const py = typeof sp.posY === 'number' ? sp.posY : sp.y;
        const face = typeof sp.facingAngle === 'number' ? sp.facingAngle : (sp.angle || 0);
        const isActive = Boolean(sp.isActive);
        const isAllClear = Boolean(sp.allClear);
        const wave = isActive ? Math.sin(simTime * 5.8 + (sp.seed || 0) * 6) : 0;
        const stride = sp.isMoving ? Math.sin(sp.walkPhase || 0) * 0.24 : 0;

        ctx.save();
        ctx.translate(px, py);

        // Subtle, compact ground indicator only when actively directing traffic
        if (isActive) {
          ctx.beginPath();
          ctx.arc(0, 0, 1.05, 0, Math.PI * 2);
          ctx.fillStyle = isAllClear ? 'rgba(239, 68, 68, 0.16)' : 'rgba(249, 115, 22, 0.14)';
          ctx.fill();
        }

        ctx.rotate(face);

        // Compact soft directional ground shadow (proportionate to human size ~0.75m)
        ctx.fillStyle = 'rgba(15, 23, 42, 0.24)';
        ctx.beginPath();
        ctx.ellipse(0.16, 0.2, 0.44, 0.56, 0, 0, Math.PI * 2);
        ctx.fill();

        // Stepping feet only visible while shifting
        if (sp.isMoving) {
          ctx.fillStyle = '#1e293b';
          ctx.beginPath();
          ctx.ellipse(stride, -0.2, 0.18, 0.11, 0, 0, Math.PI * 2);
          ctx.ellipse(-stride, 0.2, 0.18, 0.11, 0, 0, Math.PI * 2);
          ctx.fill();
        }

        // Arms: relaxed at sides when idle; raised STOP + waving baton when actively directing traffic
        ctx.lineCap = 'round';
        if (isActive) {
          // Left arm: steady STOP palm toward cross traffic
          ctx.strokeStyle = '#f1c294';
          ctx.lineWidth = 0.2;
          ctx.beginPath();
          ctx.moveTo(0.04, -0.34);
          ctx.lineTo(isAllClear ? 0.55 : 0.34, isAllClear ? -0.52 : -0.62);
          ctx.stroke();
          ctx.fillStyle = isAllClear ? '#ef4444' : '#f1c294';
          ctx.beginPath();
          ctx.arc(isAllClear ? 0.58 : 0.37, isAllClear ? -0.54 : -0.65, 0.12, 0, Math.PI * 2);
          ctx.fill();

          // Right arm: smooth, rhythmic baton wave ("TERUS!")
          const armSwing = isAllClear ? 0.1 : wave * 0.55;
          const handX = 0.26 + Math.cos(armSwing) * 0.42;
          const handY = 0.34 + Math.sin(armSwing) * 0.38;
          ctx.strokeStyle = '#f1c294';
          ctx.lineWidth = 0.2;
          ctx.beginPath();
          ctx.moveTo(0.04, 0.34);
          ctx.lineTo(handX, handY);
          ctx.stroke();
          ctx.strokeStyle = isAllClear ? '#ef4444' : '#facc15';
          ctx.lineWidth = 0.16;
          ctx.beginPath();
          ctx.moveTo(handX, handY);
          ctx.lineTo(handX + Math.cos(armSwing) * 0.42, handY + Math.sin(armSwing) * 0.42);
          ctx.stroke();
        } else {
          // Calm idle stance: hands resting naturally near hips
          ctx.fillStyle = '#f1c294';
          ctx.beginPath();
          ctx.arc(0.08, -0.44, 0.11, 0, Math.PI * 2);
          ctx.arc(0.08, 0.44, 0.11, 0, Math.PI * 2);
          ctx.fill();
        }

        // Human shoulders/torso with high-vis orange Pak Ogah vest (~0.84m shoulder span)
        ctx.fillStyle = '#f97316';
        ctx.beginPath();
        ctx.ellipse(0, 0, 0.28, 0.44, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#fef08a';
        ctx.lineWidth = 0.11;
        ctx.beginPath();
        ctx.moveTo(-0.08, -0.34);
        ctx.lineTo(-0.08, 0.34);
        ctx.moveTo(0.08, -0.34);
        ctx.lineTo(0.08, 0.34);
        ctx.stroke();

        // Head & dark cap
        ctx.fillStyle = '#1e293b';
        ctx.beginPath();
        ctx.arc(0.04, 0, 0.22, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#334155';
        ctx.beginPath();
        ctx.ellipse(0.22, 0, 0.12, 0.15, 0, 0, Math.PI * 2);
        ctx.fill();

        ctx.restore();
      } else if (sp.type === 'tollgate') {
        const angle = sp.angle || 0;
        const halfP = (sp.roadHalfP || 7.5) + 1.4;
        ctx.save();
        ctx.translate(sp.x, sp.y);
        ctx.rotate(angle);

        // Animated red-white barrier arms per lane (just ahead of gantry center)
        if (Array.isArray(sp.laneOffsets)) {
          for (const l of sp.laneOffsets) {
            const openTimer = sp.gateTimers ? sp.gateTimers[l.index] || 0 : 0;
            const isOpen = openTimer > 0.05;
            const barX = l.dir >= 0 ? 1.8 : -1.8;
            ctx.save();
            ctx.translate(barX, l.offset - 1.35);
            // When open, barrier swings parallel to road; when closed, blocks lane with red-white bar
            ctx.rotate(isOpen ? 0 : Math.PI * 0.5);
            ctx.strokeStyle = isOpen ? '#22c55e' : '#ef4444';
            ctx.lineWidth = 0.35;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(2.4, 0);
            ctx.stroke();
            ctx.strokeStyle = '#ffffff';
            ctx.setLineDash([0.55, 0.55]);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.restore();
          }
        }

        // Gantry shadow
        ctx.fillStyle = 'rgba(10, 18, 28, 0.28)';
        this._roundRect(ctx, -2.2 + 0.9, -halfP + 1.1, 4.4, halfP * 2, 0.7);
        ctx.fill();

        // Iconic Jasa Marga Blue-Yellow GTO Overhead Canopy
        ctx.fillStyle = '#1e3a8a';
        this._roundRect(ctx, -2.4, -halfP, 4.8, halfP * 2, 0.75);
        ctx.fill();
        // Signature bright yellow-gold toll stripe along both eaves
        ctx.fillStyle = '#facc15';
        ctx.fillRect(-2.4, -halfP + 0.3, 0.65, halfP * 2 - 0.6);
        ctx.fillRect(1.75, -halfP + 0.3, 0.65, halfP * 2 - 0.6);
        // Central white roof ribs
        ctx.fillStyle = 'rgba(241, 245, 249, 0.85)';
        ctx.fillRect(-1.1, -halfP + 0.8, 2.2, halfP * 2 - 1.6);

        // Per-lane glowing green e-Toll LED dots on gantry
        if (Array.isArray(sp.laneOffsets)) {
          for (const l of sp.laneOffsets) {
            const isOpen = sp.gateTimers && (sp.gateTimers[l.index] || 0) > 0.05;
            ctx.fillStyle = isOpen ? '#4ade80' : '#38bdf8';
            ctx.beginPath();
            ctx.arc(l.dir >= 0 ? -2.05 : 2.05, l.offset, 0.42, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        // Always-upright "GTO" sign badge at center of canopy
        ctx.save();
        ctx.rotate(-angle);
        ctx.fillStyle = '#1d4ed8';
        this._roundRect(ctx, -2.5, -1.15, 5.0, 2.3, 0.55);
        ctx.fill();
        ctx.strokeStyle = '#facc15';
        ctx.lineWidth = 0.25;
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.font = '900 1.05px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('GTO', 0, 0.05);
        ctx.restore();

        ctx.restore();
      } else if (sp.type === 'polantas') {
        const angle = sp.bayAngle || 0;
        const flashBlue = Math.floor(simTime * 6.0) % 2 === 0;
        ctx.save();
        ctx.translate(sp.x, sp.y);
        ctx.rotate(angle);

        // Night/Dusk blue-red rotator glow
        if (isLit) {
          const grad = ctx.createRadialGradient(0, 0, 0.5, 0, 0, 9.5);
          grad.addColorStop(0, flashBlue ? 'rgba(59, 130, 246, 0.45)' : 'rgba(239, 68, 68, 0.38)');
          grad.addColorStop(1, 'rgba(59, 130, 246, 0)');
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(0, 0, 9.5, 0, Math.PI * 2);
          ctx.fill();
        }

        // Pos Polisi shadow & concrete plinth
        ctx.fillStyle = 'rgba(15, 23, 42, 0.26)';
        this._roundRect(ctx, -2.6 + 0.6, -2.2 + 0.7, 5.2, 4.4, 0.8);
        ctx.fill();
        ctx.fillStyle = '#f8fafc';
        this._roundRect(ctx, -2.6, -2.2, 5.2, 4.4, 0.8);
        ctx.fill();
        // Signature Korlantas Polri deep blue roof & sky-blue trim
        ctx.fillStyle = '#1e40af';
        this._roundRect(ctx, -2.15, -1.75, 4.3, 3.5, 0.65);
        ctx.fill();
        ctx.strokeStyle = '#60a5fa';
        ctx.lineWidth = 0.25;
        ctx.stroke();

        // Blinking Red-Blue Rotator Light Bar on roof
        ctx.fillStyle = flashBlue ? '#38bdf8' : '#1e3a8a';
        ctx.beginPath();
        ctx.arc(-0.75, 0, 0.45, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = !flashBlue ? '#ef4444' : '#7f1d1d';
        ctx.beginPath();
        ctx.arc(0.75, 0, 0.45, 0, Math.PI * 2);
        ctx.fill();

        // Always-upright "POLISI" mini badge
        ctx.save();
        ctx.translate(0, -2.9);
        ctx.rotate(-angle);
        ctx.fillStyle = '#1e3a8a';
        this._roundRect(ctx, -2.2, -0.8, 4.4, 1.6, 0.45);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 0.78px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('POLISI', 0, 0.05);
        ctx.restore();

        ctx.restore();
      }
    }
    ctx.restore();
  }

  /**
   * Fase C: Render Real OpenStreetMap Railway Corridors (ballast bed, concrete sleepers/bantalan, dual metallic rails).
   */
  /**
   * Render clean bridge decks + shadow on water where railway tracks cross rivers.
   */
  _drawRailRiverBridges(ctx, terrain, pts, sc) {
    const rivers = terrain.rivers || [];
    if (rivers.length === 0) return;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const rdx = b.x - a.x;
      const rdy = b.y - a.y;
      const rl = Math.hypot(rdx, rdy) || 1;
      const ux = rdx / rl;
      const uy = rdy / rl;
      for (const river of rivers) {
        const rp = river.points;
        if (!rp) continue;
        for (let k = 0; k < rp.length - 1; k++) {
          const c = rp[k];
          const d = rp[k + 1];
          const sx = d.x - c.x;
          const sy = d.y - c.y;
          const den = rdx * sy - rdy * sx;
          if (Math.abs(den) < 1e-6) continue;
          const t = ((c.x - a.x) * sy - (c.y - a.y) * sx) / den;
          const u = ((c.x - a.x) * rdy - (c.y - a.y) * rdx) / den;
          if (t < 0 || t > 1 || u < 0 || u > 1) continue;
          const ix = a.x + rdx * t;
          const iy = a.y + rdy * t;
          const half = Math.max(7.5, (river.width || 10) * 0.56 + 4.5);
          const halfW = 3.1 * sc;
          ctx.save();
          ctx.translate(ix, iy);
          ctx.rotate(Math.atan2(uy, ux));
          // Soft shadow on water (cast to bottom-right)
          ctx.fillStyle = 'rgba(18, 46, 66, 0.28)';
          ctx.fillRect(-half + 1.6, -halfW + 2.4, half * 2, halfW * 2);
          // Bridge deck
          ctx.fillStyle = '#8b9094';
          ctx.fillRect(-half, -halfW, half * 2, halfW * 2);
          // Top-left sunlit parapet & bottom-right shaded parapet
          ctx.fillStyle = '#c2c7cb';
          ctx.fillRect(-half, -halfW, half * 2, 0.85 * sc);
          ctx.fillStyle = '#5e6469';
          ctx.fillRect(-half, halfW - 0.85 * sc, half * 2, 0.85 * sc);
          // Concrete abutments at both riverbanks
          ctx.fillStyle = '#6c7277';
          ctx.fillRect(-half - 1.5, -halfW - 0.5 * sc, 2.2, (halfW + 0.5 * sc) * 2);
          ctx.fillRect(half - 0.7, -halfW - 0.5 * sc, 2.2, (halfW + 0.5 * sc) * 2);
          ctx.restore();
        }
      }
    }
  }

  /**
   * Render subtle sloped retaining embankments where railway tracks cross hilly terrain.
   */
  _drawRailHillEmbankments(ctx, pts, sc) {
    if (!this._heightfield) return;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const mx = (a.x + b.x) * 0.5;
      const my = (a.y + b.y) * 0.5;
      const h = this._sampleHeightfield(mx, my);
      if (h < 0.14) continue;
      const alpha = Math.min(0.45, (h - 0.14) * 0.85);
      // Shaded SE embankment slope
      ctx.save();
      ctx.translate(1.1 * sc, 1.4 * sc);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = `rgba(54, 62, 46, ${(alpha * 0.65).toFixed(3)})`;
      ctx.lineWidth = 7.4 * sc;
      ctx.stroke();
      ctx.restore();
      // Earth-stone embankment retaining wall
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = `rgba(128, 120, 102, ${(alpha * 0.9).toFixed(3)})`;
      ctx.lineWidth = 6.2 * sc;
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawRailways(ctx, terrain, camera) {
    if (!terrain || !Array.isArray(terrain.railways) || terrain.railways.length === 0) return;
    const zoom = camera ? camera.zoom : 1;
    // Mild proportional scaling so tracks stay crisp & narrow at overview zoom (never thick grey bands!)
    const sc = Math.min(1.45, Math.max(1.0, 0.42 / Math.max(0.25, zoom)));

    ctx.save();
    if (!this._regionClipped && terrain.boundaryPolygons && terrain.boundaryPolygons.length > 0) {
      const bp = this._getBoundaryPath2D(terrain);
      if (bp) ctx.clip(bp);
    }
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';

    for (const rw of terrain.railways) {
      const pts = rw.points;
      if (!pts || pts.length < 2) continue;

      const traceTrack = () => {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      };

      // 0a. Hill embankments where track cuts across elevated terrain
      this._drawRailHillEmbankments(ctx, pts, sc);

      // 0b. River bridges where track crosses waterways (deck + water shadow)
      this._drawRailRiverBridges(ctx, terrain, pts, sc);

      // 1. Double-track gravel ballast bed (with subtle SE shadow)
      ctx.save();
      ctx.translate(0.65 * sc, 0.85 * sc);
      traceTrack();
      ctx.strokeStyle = 'rgba(34, 42, 32, 0.18)';
      ctx.lineWidth = 8.4 * sc;
      ctx.stroke();
      ctx.restore();

      traceTrack();
      ctx.strokeStyle = '#8b8274';
      ctx.lineWidth = 7.9 * sc;
      ctx.stroke();
      traceTrack();
      ctx.strokeStyle = '#a39a8b';
      ctx.lineWidth = 6.7 * sc;
      ctx.stroke();

      // Precompute smooth unit normals per vertex so both parallel tracks curve cleanly
      const normals = new Array(pts.length);
      for (let i = 0; i < pts.length; i++) {
        const prev = pts[Math.max(0, i - 1)];
        const next = pts[Math.min(pts.length - 1, i + 1)];
        const dx = next.x - prev.x;
        const dy = next.y - prev.y;
        const len = Math.hypot(dx, dy) || 1;
        normals[i] = { x: -dy / len, y: dx / len };
      }

      const traceOffsetTrack = (offset) => {
        ctx.beginPath();
        for (let i = 0; i < pts.length; i++) {
          const px = pts[i].x + normals[i].x * offset;
          const py = pts[i].y + normals[i].y * offset;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
      };

      // Subtle darker center ballast divider between the 2 opposing tracks
      traceTrack();
      ctx.strokeStyle = 'rgba(78, 72, 62, 0.34)';
      ctx.lineWidth = 0.75 * sc;
      ctx.stroke();

      // 2 & 3. Render both parallel tracks (left & right opposing lanes): sleepers + twin steel rails each
      const trackSep = 1.95 * sc;
      const railGap = 0.78 * sc;
      for (const trackSide of [-1, 1]) {
        const centerOff = trackSide * trackSep;

        // Concrete/wooden sleepers (bantalan rel)
        traceOffsetTrack(centerOff);
        ctx.strokeStyle = '#473f38';
        ctx.lineWidth = 2.45 * sc;
        ctx.setLineDash([0.6 * sc, 1.15 * sc]);
        ctx.stroke();
        ctx.setLineDash([]);

        // Two thin parallel dark metallic steel rails
        for (const side of [-1, 1]) {
          traceOffsetTrack(centerOff + side * railGap);
          ctx.strokeStyle = '#252b31';
          ctx.lineWidth = 0.46 * sc;
          ctx.stroke();
          if (zoom >= 0.45) {
            ctx.strokeStyle = '#8b959e';
            ctx.lineWidth = 0.16 * sc;
            ctx.stroke();
          }
        }
      }
    }
    ctx.restore();
  }

  /**
   * Fase C (Flush Asphalt Layer — BELOW Ground Vehicles):
   * Concrete level crossing planks, yellow hazard borders, solid white Garis Henti (Stop Line),
   * and Indonesian Dishub/KAI "X KA" pavement warning markings so vehicles always drive cleanly ON TOP!
   */
  _getRailCrossingSkew(rc) {
    const halfP = Math.max(4.5, rc.roadHalfP || 6.5);
    const halfC = Math.max(3.4, halfP - 0.8);
    // Normalize relative angle of railway w.r.t. road into (0, PI) so uy = sin(relAng) > 0
    let relAng = (rc.railAngle || 0) - (rc.roadAngle || 0);
    relAng = ((relAng % Math.PI) + Math.PI) % Math.PI;
    if (relAng < 0.01) relAng = Math.PI * 0.5;
    const ux = Math.cos(relAng);
    const uy = Math.sin(relAng);
    const sinA = Math.max(0.28, uy);
    const k = ux / sinA; // cot(relAng): x_rail(y) = y * k
    return { halfP, halfC, relAng, ux, uy, sinA, k };
  }

  _drawRailCrossingMarkings(ctx, sim, camera) {
    if (!sim || !sim.railCrossings || sim.railCrossings.length === 0) return;
    const bounds = camera.getVisibleBounds();
    const pad = 54;
    ctx.save();
    for (const rc of sim.railCrossings) {
      if (rc.x < bounds.minX - pad || rc.x > bounds.maxX + pad || rc.y < bounds.minY - pad || rc.y > bounds.maxY + pad) {
        continue;
      }
      const { halfP, halfC, sinA, k } = this._getRailCrossingSkew(rc);
      const deckHalfX = 3.95 / sinA;
      const stopOffX = 6.65 / sinA;

      ctx.save();
      ctx.translate(rc.x, rc.y);
      ctx.rotate(rc.roadAngle || 0);

      // 1. Skewed Concrete/Timber Level Crossing Deck Parallelogram aligned EXACTLY to railway angle!
      ctx.fillStyle = 'rgba(71, 85, 105, 0.64)';
      ctx.beginPath();
      ctx.moveTo(-halfP * k - deckHalfX, -halfP);
      ctx.lineTo(-halfP * k + deckHalfX, -halfP);
      ctx.lineTo(halfP * k + deckHalfX, halfP);
      ctx.lineTo(halfP * k - deckHalfX, halfP);
      ctx.closePath();
      ctx.fill();

      // Yellow dashed hazard borders parallel to the skewed railway track
      ctx.strokeStyle = '#facc15';
      ctx.lineWidth = 0.34;
      ctx.setLineDash([0.9, 0.9]);
      ctx.beginPath();
      ctx.moveTo(-halfC * k - deckHalfX, -halfC);
      ctx.lineTo(halfC * k - deckHalfX, halfC);
      ctx.moveTo(-halfC * k + deckHalfX, -halfC);
      ctx.lineTo(halfC * k + deckHalfX, halfC);
      ctx.stroke();
      ctx.setLineDash([]);

      // 2. Authentic Indonesian Railway Crossing Asphalt Markings (Skewed Garis Henti + Marka X KA) on BOTH approaches
      for (const side of [-1, 1]) {
        // Solid white Stop Line (Garis Henti) parallel to the skewed railway & boom gate
        ctx.strokeStyle = 'rgba(248, 250, 248, 0.94)';
        ctx.lineWidth = 0.52;
        ctx.beginPath();
        ctx.moveTo((-halfC + 0.25) * k + side * stopOffX, -halfC + 0.25);
        ctx.lineTo((halfC - 0.25) * k + side * stopOffX, halfC - 0.25);
        ctx.stroke();

        // Large white "X" + "KA" asphalt warning marking cleanly clear of the skewed crossing envelope
        const markX = side * (stopOffX + halfP * Math.abs(k) * 0.55 + 5.8);
        const xHalfW = Math.min(2.3, halfC * 0.56);
        const xHalfL = 2.1;
        ctx.strokeStyle = 'rgba(248, 250, 248, 0.84)';
        ctx.lineWidth = 0.44;
        ctx.beginPath();
        ctx.moveTo(markX - xHalfL, -xHalfW);
        ctx.lineTo(markX + xHalfL, xHalfW);
        ctx.moveTo(markX - xHalfL, xHalfW);
        ctx.lineTo(markX + xHalfL, -xHalfW);
        ctx.stroke();

        // "K" and "A" flanking the X (standard Indonesian Dishub/KAI pavement marking!)
        ctx.save();
        ctx.translate(markX, 0);
        ctx.rotate(side > 0 ? -Math.PI * 0.5 : Math.PI * 0.5);
        ctx.fillStyle = 'rgba(248, 250, 248, 0.86)';
        ctx.font = '800 1.85px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('K', -xHalfW * 0.72, 0);
        ctx.fillText('A', xHalfW * 0.72, 0);
        ctx.restore();
      }

      ctx.restore();
    }
    ctx.restore();
  }

  /**
   * Fase C (Above-Asphalt Layer — ABOVE Ground Vehicles):
   * Skew-Aligned Automated Indonesian Vertical Boom Gates (Palang Naik-Turun Merah-Putih),
   * Twin Alternating Flashing Red Lights, St. Andrew's Cross Sign, Jakarta Pos PJL Guardhouse,
   * and the 4-Car KRL Commuter Line Train!
   */
  _drawRailCrossingsAndTrains(ctx, sim, camera) {
    const bounds = camera.getVisibleBounds();
    const pad = 54;
    const isLit = this._timeOfDay === 'dusk' || this._timeOfDay === 'night';
    const flashA = Math.floor((sim.time || 0) * 5.0) % 2 === 0;

    // 1. Skew-Aligned Boom Gates (Palang Naik-Turun Merah-Putih) + Pos PJL Khas Jakarta + Twin Flashing Lights
    if (sim.railCrossings && sim.railCrossings.length > 0) {
      ctx.save();
      for (const rc of sim.railCrossings) {
        if (rc.x < bounds.minX - pad || rc.x > bounds.maxX + pad || rc.y < bounds.minY - pad || rc.y > bounds.maxY + pad) {
          continue;
        }
        const { halfP, ux, uy, sinA, k } = this._getRailCrossingSkew(rc);
        const gateOffX = 4.15 / sinA;

        ctx.save();
        ctx.translate(rc.x, rc.y);
        ctx.rotate(rc.roadAngle || 0);

        const closed = rc.gateClosed || 0;
        // Vertical pitch angle: 0 = nearly upright (open), PI/2 = fully lowered across road (closed)
        const pitchRad = 0.14 + closed * (Math.PI * 0.5 - 0.14);
        // Full arm spans proportionally across the skewed road width parallel to the railway track
        const fullArmLen = Math.min((halfP * 1.42) / sinA, 24);
        const projArmLen = fullArmLen * Math.sin(pitchRad);
        const liftHeight = fullArmLen * Math.cos(pitchRad);

        // A. Iconic Jakarta KAI Pos PJL (Pos Penjaga Jalan Lintasan) placed safely in the wide obtuse corner!
        const posY = -(halfP + 5.4);
        const obtuseSign = k >= 0 ? 1 : -1;
        const posX = posY * k + obtuseSign * (5.8 / sinA + 3.4);
        ctx.save();
        ctx.translate(posX, posY);
        // Soft 2-layer ground shadow
        ctx.fillStyle = 'rgba(24, 36, 28, 0.085)';
        this._roundRect(ctx, -3.5 + 0.8, -2.5 + 1.0, 7.6, 5.6, 0.9);
        ctx.fill();
        ctx.fillStyle = 'rgba(20, 30, 24, 0.14)';
        this._roundRect(ctx, -3.4 + 0.4, -2.4 + 0.55, 7.0, 5.0, 0.7);
        ctx.fill();

        // Concrete apron / teras pos
        ctx.fillStyle = '#d4d8d4';
        ctx.strokeStyle = '#94a3b8';
        ctx.lineWidth = 0.22;
        this._roundRect(ctx, -3.5, -2.5, 7.0, 5.0, 0.6);
        ctx.fill();
        ctx.stroke();

        // Pos PJL cream-white walls + KAI Daop 1 Jakarta orange & navy stripes
        ctx.fillStyle = '#f5f3ec';
        this._roundRect(ctx, -2.7, -2.0, 5.4, 3.6, 0.35);
        ctx.fill();
        ctx.fillStyle = '#f26522'; // KAI signature orange band
        ctx.fillRect(-2.7, 1.15, 5.4, 0.45);
        ctx.fillStyle = '#1e4e8c'; // KAI navy blue trim
        ctx.fillRect(-2.7, 0.82, 5.4, 0.33);

        // Observation bay window facing the road/crossing (+y)
        ctx.fillStyle = isLit ? '#fef08a' : '#38bdf8';
        ctx.fillRect(-1.5, 1.48, 3.0, 0.34);

        // Jakarta PJL terracotta-red hipped roof (atap limas genteng) with sunlit/shaded facets
        ctx.fillStyle = '#c95432';
        ctx.beginPath();
        ctx.moveTo(-3.0, -2.25);
        ctx.lineTo(3.0, -2.25);
        ctx.lineTo(1.7, -0.3);
        ctx.lineTo(-1.7, -0.3);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = '#b44324';
        ctx.beginPath();
        ctx.moveTo(-3.0, 1.35);
        ctx.lineTo(3.0, 1.35);
        ctx.lineTo(1.7, -0.3);
        ctx.lineTo(-1.7, -0.3);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = '#d86440';
        ctx.beginPath();
        ctx.moveTo(-3.0, -2.25);
        ctx.lineTo(-3.0, 1.35);
        ctx.lineTo(-1.7, -0.3);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = '#9e381d';
        ctx.beginPath();
        ctx.moveTo(3.0, -2.25);
        ctx.lineTo(3.0, 1.35);
        ctx.lineTo(1.7, -0.3);
        ctx.closePath();
        ctx.fill();

        // Crisp roof ridge cap
        ctx.strokeStyle = '#f8e6dc';
        ctx.lineWidth = 0.28;
        ctx.beginPath();
        ctx.moveTo(-1.7, -0.3);
        ctx.lineTo(1.7, -0.3);
        ctx.stroke();

        // Tiny PJL attendant in high-vis orange vest standing on apron when train approaches!
        if (rc.flashing || closed > 0.2) {
          ctx.fillStyle = '#f97316';
          ctx.beginPath();
          ctx.arc(-obtuseSign * 2.1, 1.95, 0.52, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#1e293b';
          ctx.beginPath();
          ctx.arc(-obtuseSign * 2.1, 1.95, 0.26, 0, Math.PI * 2);
          ctx.fill();
          // Red warning flag
          ctx.fillStyle = '#ef4444';
          ctx.fillRect(-obtuseSign * 2.1 + 0.38, 1.65, 0.65, 0.42);
        }
        ctx.restore();

        // B. Skew-Aligned Boom Gates (tilted parallel to railway track!)
        for (const side of [-1, 1]) {
          const postY = side * (halfP + 1.2);
          const postX = postY * k + side * gateOffX;
          // Unit vector parallel to railway extending across the road from this kerb post
          const armDirX = -side * ux;
          const armDirY = -side * uy;

          // Soft dynamic ground shadow of the rising/lowering boom arm
          ctx.save();
          ctx.strokeStyle = 'rgba(20, 30, 24, 0.16)';
          ctx.lineWidth = 0.62;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(postX + 0.25, postY + 0.25);
          ctx.lineTo(
            postX + armDirX * projArmLen + 0.25 + liftHeight * 0.15,
            postY + armDirY * projArmLen + 0.25 + liftHeight * 0.14
          );
          ctx.stroke();
          ctx.restore();

          // Yellow-black KAI motor housing box at base of boom post
          ctx.fillStyle = '#facc15';
          ctx.strokeStyle = '#0f172a';
          ctx.lineWidth = 0.22;
          ctx.fillRect(postX - 0.8, postY - 0.8, 1.6, 1.6);
          ctx.strokeRect(postX - 0.8, postY - 0.8, 1.6, 1.6);

          // Boom gate arm extending parallel to the skewed railway track (Merah-Putih stripes!)
          ctx.save();
          ctx.translate(postX, postY);
          // Counterweight stub behind pivot
          ctx.strokeStyle = '#334155';
          ctx.lineWidth = 0.62;
          ctx.beginPath();
          ctx.moveTo(-armDirX * 0.9, -armDirY * 0.9);
          ctx.lineTo(0, 0);
          ctx.stroke();

          // Main red-and-white striped boom arm (foreshortened cleanly as it raises/lowers!)
          ctx.lineCap = 'round';
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 0.56;
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.lineTo(armDirX * projArmLen, armDirY * projArmLen);
          ctx.stroke();

          ctx.strokeStyle = '#dc2626';
          ctx.lineWidth = 0.56;
          ctx.setLineDash([0.95, 0.95]);
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.lineTo(armDirX * projArmLen, armDirY * projArmLen);
          ctx.stroke();
          ctx.setLineDash([]);

          // Mid-boom blinking red warning LED when closing/closed
          if (rc.flashing && projArmLen > 2.2) {
            const ledDist = projArmLen * 0.58;
            ctx.fillStyle = flashA ? '#ff2d20' : '#7f1d1d';
            ctx.beginPath();
            ctx.arc(armDirX * ledDist, armDirY * ledDist, 0.34, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();

          // St. Andrew's Cross (Rambu Silang Datar Merah-Putih KAI) mounted beside post
          const signX = postX + side * 1.25;
          const signY = postY;
          ctx.save();
          ctx.translate(signX, signY);
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 0.44;
          ctx.beginPath();
          ctx.moveTo(-0.75, -0.75);
          ctx.lineTo(0.75, 0.75);
          ctx.moveTo(-0.75, 0.75);
          ctx.lineTo(0.75, -0.75);
          ctx.stroke();
          ctx.strokeStyle = '#dc2626';
          ctx.lineWidth = 0.22;
          ctx.stroke();
          ctx.restore();

          // Twin Alternating Flashing Red Crossing Siren Lamps (Lampu Kedip Ganda KAI)
          const lampBarX = postX - side * 0.15;
          const lampA_Y = postY - 0.55;
          const lampB_Y = postY + 0.55;
          const aOn = rc.flashing && flashA;
          const bOn = rc.flashing && !flashA;

          for (const [ly, isOn] of [[lampA_Y, aOn], [lampB_Y, bOn]]) {
            if (isOn) {
              const grad = ctx.createRadialGradient(lampBarX, ly, 0.2, lampBarX, ly, 4.8);
              grad.addColorStop(0, 'rgba(239, 68, 68, 0.92)');
              grad.addColorStop(1, 'rgba(239, 68, 68, 0)');
              ctx.fillStyle = grad;
              ctx.beginPath();
              ctx.arc(lampBarX, ly, 4.8, 0, Math.PI * 2);
              ctx.fill();
            }
            ctx.fillStyle = isOn ? '#ff2d20' : '#450a0a';
            ctx.beginPath();
            ctx.arc(lampBarX, ly, 0.42, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = '#0f172a';
            ctx.lineWidth = 0.14;
            ctx.stroke();
          }
        }
        ctx.restore();
      }
      ctx.restore();
    }

    // 2. Iconic Indonesian KRL Commuter Line Merah-Putih (Dual-Track, Shorter Articulated Cars, Liquid-Motion Spline Curving!)
    if (sim.trains && sim.trains.length > 0) {
      const zoom = camera ? camera.zoom : 1;
      const sc = Math.min(1.45, Math.max(1.0, 0.42 / Math.max(0.25, zoom)));

      const sampleRailOffsetPose = (lut, sVal, offset) => {
        const clamped = Math.max(0, Math.min(lut.length, sVal));
        const p = sampleLUT(lut, clamped);
        const nx = -Math.sin(p.angle);
        const ny = Math.cos(p.angle);
        return {
          x: p.x + nx * offset,
          y: p.y + ny * offset,
          angle: p.angle,
          nx,
          ny,
        };
      };

      const traceLiquidRibbon = (samples, halfW, dxOff = 0, dyOff = 0) => {
        ctx.beginPath();
        for (let k = 0; k < samples.length; k++) {
          const sp = samples[k];
          const px = sp.x + sp.nx * halfW + dxOff;
          const py = sp.y + sp.ny * halfW + dyOff;
          if (k === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        for (let k = samples.length - 1; k >= 0; k--) {
          const sp = samples[k];
          const px = sp.x - sp.nx * halfW + dxOff;
          const py = sp.y - sp.ny * halfW + dyOff;
          ctx.lineTo(px, py);
        }
        ctx.closePath();
      };

      ctx.save();
      for (const train of sim.trains) {
        const track = sim.railTracks[train.trackIdx];
        if (!track || !track.lut) continue;
        const stepS = train.carLen + train.carGap;
        const laneOff = (train.trackOffset !== undefined ? train.trackOffset : (train.dir === 1 ? -1.95 : 1.95)) * sc;
        const W = 2.78;
        const hw = W * 0.5;
        const carSamplesList = [];

        // Pre-sample 7 spline points per car (front -> rear) for silky liquid-motion bending on every curve!
        for (let c = 0; c < train.carCount; c++) {
          const frontS = train.s - train.dir * (c * stepS);
          const rearS = frontS - train.dir * train.carLen;
          const midS = (frontS + rearS) * 0.5;
          if (midS < -10 || midS > track.lut.length + 10) {
            carSamplesList.push(null);
            continue;
          }
          const midPose = sampleRailOffsetPose(track.lut, midS, laneOff);
          if (midPose.x < bounds.minX - pad || midPose.x > bounds.maxX + pad || midPose.y < bounds.minY - pad || midPose.y > bounds.maxY + pad) {
            carSamplesList.push(null);
            continue;
          }
          const segs = 6;
          const samples = [];
          for (let k = 0; k <= segs; k++) {
            const frac = k / segs;
            const sPt = frontS + (rearS - frontS) * frac;
            const sp = sampleRailOffsetPose(track.lut, sPt, laneOff);
            // Smoothly align normal consistently with travel direction
            const headAng = train.dir === 1 ? sp.angle : sp.angle + Math.PI;
            samples.push({
              x: sp.x,
              y: sp.y,
              angle: headAng,
              nx: -Math.sin(headAng),
              ny: Math.cos(headAng),
            });
          }
          carSamplesList.push(samples);
        }

        // 2a. Flexible Articulated Gangway Bellows (sambungan akordeon fleksibel antar gerbong)
        for (let c = 0; c < train.carCount - 1; c++) {
          const sA = carSamplesList[c];
          const sB = carSamplesList[c + 1];
          if (!sA || !sB) continue;
          const rearA = sA[sA.length - 1];
          const frontB = sB[0];
          const midG = {
            x: (rearA.x + frontB.x) * 0.5,
            y: (rearA.y + frontB.y) * 0.5,
            nx: (rearA.nx + frontB.nx) * 0.5,
            ny: (rearA.ny + frontB.ny) * 0.5,
          };
          const gLen = Math.hypot(midG.nx, midG.ny) || 1;
          midG.nx /= gLen;
          midG.ny /= gLen;
          traceLiquidRibbon([rearA, midG, frontB], hw * 0.78);
          ctx.fillStyle = '#334155';
          ctx.fill();
          ctx.strokeStyle = '#1e293b';
          ctx.lineWidth = 0.25;
          ctx.stroke();
        }

        // 2b. Liquid-Motion Curved Carriages
        for (let c = 0; c < train.carCount; c++) {
          const samples = carSamplesList[c];
          if (!samples) continue;
          const isHead = c === 0;
          const isTail = c === train.carCount - 1;
          const headPt = samples[0];
          const midPt = samples[3];
          const tailPt = samples[samples.length - 1];

          // Lead car headlight cone
          if (isHead) {
            ctx.save();
            ctx.translate(headPt.x, headPt.y);
            ctx.rotate(headPt.angle);
            ctx.fillStyle = isLit ? 'rgba(255, 250, 210, 0.42)' : 'rgba(255, 250, 210, 0.16)';
            ctx.beginPath();
            ctx.moveTo(0, -hw * 0.55);
            ctx.lineTo(isLit ? 16 : 8, -hw * 1.9);
            ctx.lineTo(isLit ? 16 : 8, hw * 1.9);
            ctx.lineTo(0, hw * 0.55);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
          }

          // Soft curved ground shadow
          traceLiquidRibbon(samples, hw, 0.55, 0.72);
          ctx.fillStyle = 'rgba(10, 18, 22, 0.30)';
          ctx.fill();

          // Curved metallic silver-white KRL body
          traceLiquidRibbon(samples, hw);
          ctx.fillStyle = '#e2e8f0';
          ctx.fill();
          ctx.strokeStyle = 'rgba(71, 85, 105, 0.45)';
          ctx.lineWidth = 0.22;
          ctx.stroke();

          // Signature KAI Commuter Crimson-Red curved side stripes along both edges
          for (const side of [-1, 1]) {
            ctx.beginPath();
            for (let k = 0; k < samples.length; k++) {
              const sp = samples[k];
              const px = sp.x + sp.nx * side * (hw - 0.24);
              const py = sp.y + sp.ny * side * (hw - 0.24);
              if (k === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.strokeStyle = '#dc2626';
            ctx.lineWidth = 0.46;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.stroke();
          }

          // Rounded aerodynamic nose & dark windshield on lead car
          if (isHead) {
            ctx.save();
            ctx.translate(headPt.x, headPt.y);
            ctx.rotate(headPt.angle);
            ctx.fillStyle = '#dc2626';
            ctx.beginPath();
            ctx.ellipse(0, 0, 1.25, hw, 0, -Math.PI * 0.5, Math.PI * 0.5);
            ctx.lineTo(-1.35, hw);
            ctx.lineTo(-1.35, -hw);
            ctx.closePath();
            ctx.fill();
            // Yellow safety brow + dark cab windshield
            ctx.fillStyle = '#facc15';
            ctx.fillRect(0.2, -hw * 0.72, 0.55, W * 0.72);
            ctx.fillStyle = '#0f172a';
            this._roundRect(ctx, -1.1, -hw * 0.72, 0.95, W * 0.72, 0.25);
            ctx.fill();
            ctx.restore();
          } else if (isTail) {
            ctx.save();
            ctx.translate(tailPt.x, tailPt.y);
            ctx.rotate(tailPt.angle + Math.PI);
            ctx.fillStyle = '#dc2626';
            ctx.beginPath();
            ctx.ellipse(0, 0, 1.05, hw, 0, -Math.PI * 0.5, Math.PI * 0.5);
            ctx.lineTo(-1.05, hw);
            ctx.lineTo(-1.05, -hw);
            ctx.closePath();
            ctx.fill();
            // Tail red brake marker lights
            ctx.fillStyle = '#fca5a5';
            ctx.fillRect(0.35, -hw * 0.6, 0.3, 0.45);
            ctx.fillRect(0.35, hw * 0.6 - 0.45, 0.3, 0.45);
            ctx.restore();
          }

          // Compact rooftop AC unit following the local curve tangent
          ctx.save();
          ctx.translate(midPt.x, midPt.y);
          ctx.rotate(midPt.angle);
          ctx.fillStyle = '#94a3b8';
          this._roundRect(ctx, -1.85, -hw * 0.46, 3.7, W * 0.46, 0.3);
          ctx.fill();
          ctx.strokeStyle = 'rgba(51, 65, 85, 0.4)';
          ctx.lineWidth = 0.16;
          ctx.stroke();
          ctx.restore();
        }
      }
      ctx.restore();
    }
  }

  /**
   * Fase C: Indonesian Street Atmosphere — PKL Gerobak Bakso/Kopi (Daytime) & Warung Tenda Pecel Lele/Angkringan (Dusk/Night)
   * Deterministically placed on the sidewalk apron near built Commercial & Residential buildings (never on roofs!).
   */
  _drawIndonesianStreetAtmosphere(ctx, zoneManager, roadGraph, camera, simTime = 0) {
    if (!zoneManager || !roadGraph || camera.zoom < 0.48) return;
    const bounds = camera.getVisibleBounds();
    const pad = 20;
    const isNightish = this._timeOfDay === 'dusk' || this._timeOfDay === 'night';

    ctx.save();
    for (const z of zoneManager.zones.values()) {
      if (z.kind !== 'building' || z.hasRoadAccess === false) continue;
      if (z.type !== 'commercial' && z.type !== 'residential') continue;
      if (!z.driveway || !z.driveway.roadX) continue;
      // Deterministically populate ~45% of commercial & ~25% of residential front sidewalk corners
      const seed = z.seed || 0.5;
      if (z.type === 'commercial' && seed > 0.48) continue;
      if (z.type === 'residential' && seed > 0.26) continue;

      const fx = z.driveway.roadX;
      const fy = z.driveway.roadY;
      if (fx < bounds.minX - pad || fx > bounds.maxX + pad || fy < bounds.minY - pad || fy > bounds.maxY + pad) {
        continue;
      }
      const ang = z.angle || 0;
      const cosA = Math.cos(ang);
      const sinA = Math.sin(ang);
      // Place neatly along the sidewalk beside the driveway (outside the building roof!)
      const sideShift = (seed > 0.18 ? 1 : -1) * Math.min(6.2, (z.width || 18) * 0.28);
      const px = fx + cosA * sideShift;
      const py = fy + sinA * sideShift;

      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(ang);

      if (isNightish) {
        // Warung Tenda Pecel Lele / Angkringan Malam with warm lantern glow pool!
        const glowR = this._timeOfDay === 'night' ? 7.8 : 5.4;
        const grad = ctx.createRadialGradient(0, 0, 0.4, 0, 0, glowR);
        grad.addColorStop(0, this._timeOfDay === 'night' ? 'rgba(255, 200, 90, 0.48)' : 'rgba(255, 210, 110, 0.26)');
        grad.addColorStop(1, 'rgba(255, 200, 90, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(0, 0, glowR, 0, Math.PI * 2);
        ctx.fill();

        // Iconic blue or orange tarpaulin tent roof
        ctx.fillStyle = seed < 0.22 ? '#f97316' : '#2563eb';
        this._roundRect(ctx, -2.2, -1.3, 4.4, 2.6, 0.4);
        ctx.fill();
        ctx.strokeStyle = '#fef3c7';
        ctx.lineWidth = 0.22;
        ctx.stroke();
        // Warm glowing bulb spot in center
        ctx.fillStyle = '#fef08a';
        ctx.beginPath();
        ctx.arc(0, 0, 0.32, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Daytime PKL Gerobak Bakso / Kopi Keliling with colorful umbrella!
        ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
        ctx.beginPath();
        ctx.arc(0.25, 0.3, 1.35, 0, Math.PI * 2);
        ctx.fill();
        // Cart body
        ctx.fillStyle = '#0284c7';
        ctx.fillRect(-1.1, -0.65, 2.2, 1.3);
        // Colorful striped PKL umbrella
        ctx.fillStyle = seed < 0.2 ? '#ef4444' : '#eab308';
        ctx.beginPath();
        ctx.arc(0, 0, 1.15, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(0, 0, 0.45, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
    ctx.restore();
  }

  /**
   * Render Animated 2D Indonesian Citizens / Pedestrians spawned from built Residential zones.
   * Lightweight, viewport-culled, and visible when zoomed in (>= 0.42) for 60 FPS performance!
   */
  _drawFreeNatureProps(ctx, zoneManager, camera, simTime = 0) {
    if (!zoneManager || !Array.isArray(zoneManager.freeProps) || zoneManager.freeProps.length === 0) return;
    const bounds = camera.getVisibleBounds();
    const pad = 16;
    const isNight = this._timeOfDay === 'night' || this._timeOfDay === 'dusk';

    ctx.save();
    // Depth-sort by Y for natural overlap
    const visible = [];
    for (let i = 0; i < zoneManager.freeProps.length; i++) {
      const fp = zoneManager.freeProps[i];
      if (fp.x < bounds.minX - pad || fp.x > bounds.maxX + pad || fp.y < bounds.minY - pad || fp.y > bounds.maxY + pad) {
        continue;
      }
      visible.push(fp);
    }
    visible.sort((a, b) => a.y - b.y);

    for (let i = 0; i < visible.length; i++) {
      const fp = visible[i];
      const r = fp.r || 3.4;
      ctx.save();
      ctx.translate(fp.x, fp.y);

      if (fp.kind === 'tree_shade') {
        // Soft directional ground shadow (top-left light -> bottom-right shadow)
        ctx.fillStyle = 'rgba(20, 38, 24, 0.22)';
        ctx.beginPath();
        ctx.ellipse(r * 0.28, r * 0.34, r * 0.96, r * 0.84, 0, 0, Math.PI * 2);
        ctx.fill();
        // 3-tone leafy shade canopy
        ctx.fillStyle = '#3f7339';
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#579447';
        ctx.beginPath();
        ctx.arc(-r * 0.16, -r * 0.16, r * 0.78, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#7bb85d';
        ctx.beginPath();
        ctx.arc(-r * 0.3, -r * 0.3, r * 0.45, 0, Math.PI * 2);
        ctx.fill();
      } else if (fp.kind === 'tree_pine') {
        ctx.fillStyle = 'rgba(18, 34, 24, 0.24)';
        ctx.beginPath();
        ctx.ellipse(r * 0.3, r * 0.35, r * 0.9, r * 0.78, 0, 0, Math.PI * 2);
        ctx.fill();
        // Star-layered evergreen conifer
        const layers = [
          { rad: r * 1.02, col: '#245238', pts: 7 },
          { rad: r * 0.72, col: '#2f6b47', pts: 7 },
          { rad: r * 0.42, col: '#458a5c', pts: 6 },
        ];
        for (const ly of layers) {
          ctx.fillStyle = ly.col;
          ctx.beginPath();
          for (let k = 0; k < ly.pts * 2; k++) {
            const ang = (k * Math.PI) / ly.pts + (fp.angle || 0);
            const rr = k % 2 === 0 ? ly.rad : ly.rad * 0.66;
            const px = Math.cos(ang) * rr;
            const py = Math.sin(ang) * rr;
            if (k === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.closePath();
          ctx.fill();
        }
      } else if (fp.kind === 'tree_palm') {
        ctx.fillStyle = 'rgba(18, 36, 22, 0.20)';
        ctx.beginPath();
        ctx.ellipse(r * 0.32, r * 0.36, r * 0.85, r * 0.72, 0, 0, Math.PI * 2);
        ctx.fill();
        // 7 radiating tropical palm fronds
        for (let k = 0; k < 7; k++) {
          const ang = (k * Math.PI * 2) / 7 + (fp.angle || 0);
          ctx.save();
          ctx.rotate(ang);
          ctx.fillStyle = k % 2 === 0 ? '#4d8f42' : '#65a84e';
          ctx.beginPath();
          ctx.ellipse(r * 0.56, 0, r * 0.58, r * 0.2, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
        ctx.fillStyle = '#8b5e34';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.22, 0, Math.PI * 2);
        ctx.fill();
      } else if (fp.kind === 'flower') {
        // Lush ornamental flower bed with colorful blossoms
        ctx.fillStyle = '#4e8a42';
        ctx.beginPath();
        ctx.arc(0, 0, r, 0, Math.PI * 2);
        ctx.fill();
        const cols = [fp.color || '#ec4899', '#fbbf24', '#f8fafc', '#fb7185'];
        for (let k = 0; k < 7; k++) {
          const ang = k * 1.1 + (fp.angle || 0);
          const distR = k === 0 ? 0 : r * 0.54;
          ctx.fillStyle = cols[k % cols.length];
          ctx.beginPath();
          ctx.arc(Math.cos(ang) * distR, Math.sin(ang) * distR, r * 0.24, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (fp.kind === 'bush') {
        ctx.fillStyle = 'rgba(20, 38, 24, 0.18)';
        ctx.beginPath();
        ctx.ellipse(r * 0.22, r * 0.26, r * 0.95, r * 0.82, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#457e3c';
        ctx.beginPath();
        ctx.arc(-r * 0.28, 0.1, r * 0.68, 0, Math.PI * 2);
        ctx.arc(r * 0.3, -0.1, r * 0.62, 0, Math.PI * 2);
        ctx.arc(0, -r * 0.25, r * 0.64, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#6da952';
        ctx.beginPath();
        ctx.arc(-r * 0.14, -r * 0.2, r * 0.42, 0, Math.PI * 2);
        ctx.fill();
      } else if (fp.kind === 'rock') {
        ctx.fillStyle = 'rgba(15, 23, 42, 0.18)';
        ctx.beginPath();
        ctx.ellipse(r * 0.24, r * 0.26, r * 0.95, r * 0.72, fp.angle || 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.rotate(fp.angle || 0);
        ctx.fillStyle = '#7c858e';
        ctx.beginPath();
        ctx.ellipse(0, 0, r * 0.92, r * 0.68, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#9ea7b0';
        ctx.beginPath();
        ctx.ellipse(-r * 0.18, -r * 0.14, r * 0.56, r * 0.38, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (fp.kind === 'bench') {
        ctx.rotate(fp.angle || 0);
        ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
        ctx.fillRect(-r * 0.8 + 0.3, -r * 0.35 + 0.35, r * 1.6, r * 0.7);
        ctx.fillStyle = '#92400e';
        ctx.fillRect(-r * 0.8, -r * 0.35, r * 1.6, r * 0.7);
        ctx.fillStyle = '#b45309';
        ctx.fillRect(-r * 0.74, -r * 0.24, r * 1.48, r * 0.2);
        ctx.fillRect(-r * 0.74, r * 0.04, r * 1.48, r * 0.2);
      } else if (fp.kind === 'lamp') {
        if (isNight) {
          const glow = ctx.createRadialGradient(0, 0, 0.4, 0, 0, r * 3.4);
          glow.addColorStop(0, 'rgba(254, 240, 138, 0.62)');
          glow.addColorStop(1, 'rgba(254, 240, 138, 0)');
          ctx.fillStyle = glow;
          ctx.beginPath();
          ctx.arc(0, 0, r * 3.4, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = '#334155';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.42, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = isNight ? '#fef08a' : '#e2e8f0';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.24, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
    ctx.restore();
  }

  _drawCitizens(ctx, zoneManager, camera) {
    if (!zoneManager || !zoneManager.citizens || zoneManager.citizens.length === 0) return;
    if (camera.zoom < 0.42) return;
    const bounds = camera.getVisibleBounds();
    const pad = 10;

    ctx.save();
    for (let i = 0; i < zoneManager.citizens.length; i++) {
      const c = zoneManager.citizens[i];
      if (c.hidden) continue;
      if (c.x < bounds.minX - pad || c.x > bounds.maxX + pad || c.y < bounds.minY - pad || c.y > bounds.maxY + pad) {
        continue;
      }
      const sway = Math.sin(c.phase || 0) * 0.18;
      ctx.save();
      ctx.translate(c.x, c.y);
      ctx.rotate(c.angle || 0);

      // Soft ground shadow
      ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
      ctx.beginPath();
      ctx.ellipse(0.22, 0.28, 0.55, 0.72, 0, 0, Math.PI * 2);
      ctx.fill();

      // Colorful shirt/batik shoulders with subtle walking sway
      ctx.fillStyle = c.shirt || '#2563eb';
      ctx.beginPath();
      ctx.ellipse(sway * 0.4, 0, 0.48, 0.72, 0, 0, Math.PI * 2);
      ctx.fill();

      // Dark hair / head dot
      ctx.fillStyle = '#1e293b';
      ctx.beginPath();
      ctx.arc(0.08, 0, 0.32, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    ctx.restore();
  }

  _drawBottleneckAlerts(ctx, roadGraph, sim) {
    if (!sim || !sim.congestionBySeg || sim.congestionBySeg.size === 0) return;
    const pulse = 0.5 + 0.5 * Math.sin((sim.time || 0) * 4.5);
    ctx.save();
    for (const node of roadGraph.nodes.values()) {
      const segs = roadGraph.getNodeSegments(node.id);
      if (segs.length < 3 || node.isSlipNode) continue;
      let maxC = 0;
      for (const s of segs) {
        const c = sim.congestionBySeg.get(s.id) || 0;
        if (c > maxC) maxC = c;
      }
      if (maxC < 0.58) continue;
      const r = 14 + pulse * 6;
      ctx.beginPath();
      ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
      ctx.strokeStyle = maxC > 0.78 ? `rgba(235, 64, 52, ${(0.45 + pulse * 0.4).toFixed(2)})` : `rgba(245, 166, 35, ${(0.4 + pulse * 0.35).toFixed(2)})`;
      ctx.lineWidth = 2.4;
      ctx.stroke();
    }
    ctx.restore();
  }

  _spawnTreePoof(x, y, radius, kind) {
    const puffs = [];
    const count = 7;
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + (i % 2) * 0.28;
      const spd = 12 + (i % 3) * 6;
      puffs.push({
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        r: Math.max(2.6, radius * (0.34 + (i % 3) * 0.1)),
        isLeaf: i % 2 === 1,
        rot: a,
      });
    }
    this.poofEffects.push({
      x,
      y,
      radius,
      kind,
      age: 0,
      duration: 0.65,
      puffs,
    });
  }

  _drawPoofEffects(ctx) {
    if (this.poofEffects.length === 0) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = this._lastRenderMs > 0 ? Math.min(0.05, Math.max(0.008, (now - this._lastRenderMs) / 1000)) : 0.016;
    this._lastRenderMs = now;

    ctx.save();
    for (let i = this.poofEffects.length - 1; i >= 0; i--) {
      const ef = this.poofEffects[i];
      ef.age += dt;
      if (ef.age >= ef.duration) {
        this.poofEffects.splice(i, 1);
        continue;
      }
      const p = ef.age / ef.duration;
      const ease = 1 - Math.pow(1 - p, 3);
      const alpha = Math.max(0, 1 - p * 1.05);

      // Initial soft pop ring
      if (p < 0.45) {
        const ringAlpha = (1 - p / 0.45) * 0.55;
        ctx.strokeStyle = `rgba(244, 252, 240, ${ringAlpha.toFixed(3)})`;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(ef.x, ef.y, ef.radius * (0.4 + ease * 1.45), 0, Math.PI * 2);
        ctx.stroke();
      }

      // Expanding dust puffs & fluttering leaves
      for (let k = 0; k < ef.puffs.length; k++) {
        const pf = ef.puffs[k];
        const px = ef.x + pf.vx * ease * 0.95;
        const py = ef.y + pf.vy * ease * 0.95;
        if (pf.isLeaf) {
          ctx.save();
          ctx.translate(px, py);
          ctx.rotate(pf.rot + p * 3.8);
          ctx.fillStyle = `rgba(74, 166, 78, ${(alpha * 0.92).toFixed(3)})`;
          ctx.beginPath();
          ctx.ellipse(0, 0, pf.r * 0.65, pf.r * 0.3, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        } else {
          ctx.fillStyle = `rgba(240, 248, 236, ${(alpha * 0.78).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(px, py, pf.r * (0.55 + ease * 0.85), 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.restore();
  }

  _drawRoadDecors(ctx, zoneManager, camera, simTime = 0, layerFilter = 'marking') {
    const list = zoneManager && zoneManager.roadDecors;
    if (!list || list.length === 0) return;
    if (camera && camera.zoom < 0.22) return;
    const isLit = this._timeOfDay === 'night' || this._timeOfDay === 'dusk';

    ctx.save();
    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      const spec = ROAD_DECOR_TYPES[d.kind];
      if (!spec || spec.layer !== layerFilter) continue;
      if (this._viewBounds && !this._inView(d.x, d.y, (d.totalW || 16) + 14)) continue;
      this._drawSingleRoadDecor(ctx, d, simTime, false, isLit);
    }
    ctx.restore();
  }

  _drawSingleRoadDecor(ctx, d, simTime = 0, isPreview = false, isLit = false) {
    const pw = Math.max(5.5, d.pavedW || 8.5);
    const hw = pw * 0.5;
    const tw = Math.max(pw + 2.4, d.totalW || pw + 3.2);
    const htw = tw * 0.5;
    const side = d.side || 1;

    ctx.save();
    ctx.translate(d.x, d.y);
    ctx.rotate(d.angle || 0);
    if (isPreview) ctx.globalAlpha = 0.82;

    switch (d.kind) {
      case 'zebra_cross': {
        const stripeLen = 3.2;
        const count = Math.max(4, Math.floor(pw / 1.35));
        const step = (pw - 1.0) / count;
        ctx.fillStyle = 'rgba(248, 250, 252, 0.92)';
        for (let k = 0; k < count; k++) {
          const y0 = -hw + 0.5 + k * step;
          ctx.fillRect(-stripeLen * 0.5, y0, stripeLen, step * 0.54);
        }
        // Subtle stop bars on both approaches
        ctx.fillStyle = 'rgba(248, 250, 252, 0.78)';
        ctx.fillRect(-stripeLen * 0.5 - 1.5, -hw + 0.35, 0.45, hw - 0.5);
        ctx.fillRect(stripeLen * 0.5 + 1.05, 0.15, 0.45, hw - 0.5);
        break;
      }

      case 'left_turn_direct': {
        // Green lane carpet on left/outer lane + crisp white curved left arrow
        const laneH = Math.min(3.4, hw * 0.85);
        const ly = -hw + 0.3;
        ctx.fillStyle = 'rgba(22, 163, 74, 0.74)';
        this._roundRect(ctx, -4.6, ly, 9.2, laneH, 0.5);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.lineWidth = 0.3;
        ctx.stroke();

        // Curved left-turn arrow
        const cy = ly + laneH * 0.5;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 0.55;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(-2.8, cy + 0.25);
        ctx.lineTo(0.4, cy + 0.25);
        ctx.quadraticCurveTo(1.7, cy + 0.25, 1.7, cy - 0.85);
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.moveTo(1.7, cy - 1.45);
        ctx.lineTo(0.95, cy - 0.5);
        ctx.lineTo(2.45, cy - 0.5);
        ctx.closePath();
        ctx.fill();

        // Compact roadside green sign "BELOK KIRI"
        ctx.fillStyle = '#15803d';
        ctx.fillRect(-1.1, -hw - 1.7, 2.2, 1.05);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 0.18;
        ctx.strokeRect(-1.1, -hw - 1.7, 2.2, 1.05);
        break;
      }

      case 'straight_t': {
        // "Lurus Tetap Lurus" T-Interchange channelization marking
        ctx.fillStyle = 'rgba(22, 163, 74, 0.28)';
        ctx.fillRect(-5.8, -hw + 0.3, 11.6, pw - 0.6);

        // Solid guiding line + dashed lane separator
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.lineWidth = 0.35;
        ctx.beginPath();
        ctx.moveTo(-5.6, -hw + 0.35);
        ctx.lineTo(5.6, -hw + 0.35);
        ctx.moveTo(-5.6, hw - 0.35);
        ctx.lineTo(5.6, hw - 0.35);
        ctx.stroke();

        // Twin bold white straight arrows (both directions)
        const drawStraightArrow = (yPos, dir) => {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
          ctx.beginPath();
          ctx.moveTo(dir * 3.4, yPos);
          ctx.lineTo(dir * 1.6, yPos - 0.85);
          ctx.lineTo(dir * 1.6, yPos - 0.32);
          ctx.lineTo(dir * -2.8, yPos - 0.32);
          ctx.lineTo(dir * -2.8, yPos + 0.32);
          ctx.lineTo(dir * 1.6, yPos + 0.32);
          ctx.lineTo(dir * 1.6, yPos + 0.85);
          ctx.closePath();
          ctx.fill();
        };
        drawStraightArrow(-hw * 0.48, 1);
        drawStraightArrow(hw * 0.48, -1);
        break;
      }

      case 'zoss': {
        // Iconic Indonesian ZOSS (Zona Selamat Sekolah) crimson red carpet + white zig-zag + ZOSS text
        const len = 13.5;
        ctx.fillStyle = 'rgba(214, 40, 40, 0.88)';
        ctx.fillRect(-len * 0.5, -hw + 0.2, len, pw - 0.4);

        // White outer border lines
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.lineWidth = 0.32;
        ctx.strokeRect(-len * 0.5, -hw + 0.25, len, pw - 0.5);

        // Center zebra bars inside ZOSS
        const stripes = Math.max(4, Math.floor(pw / 1.5));
        const step = (pw - 1.0) / stripes;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
        for (let k = 0; k < stripes; k++) {
          ctx.fillRect(-1.35, -hw + 0.5 + k * step, 2.7, step * 0.5);
        }

        // White zig-zag warning lines on both approaches
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.lineWidth = 0.28;
        for (const endDir of [-1, 1]) {
          for (const edgeY of [-hw + 0.65, hw - 0.65]) {
            ctx.beginPath();
            const sx = endDir * (len * 0.5 + 0.2);
            ctx.moveTo(sx, edgeY);
            ctx.lineTo(sx + endDir * 1.4, edgeY + (edgeY < 0 ? 0.55 : -0.55));
            ctx.lineTo(sx + endDir * 2.8, edgeY);
            ctx.lineTo(sx + endDir * 4.2, edgeY + (edgeY < 0 ? 0.55 : -0.55));
            ctx.stroke();
          }
        }

        // Bold ZOSS text
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 1.85px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('ZOSS', -4.2, 0);
        ctx.fillText('ZOSS', 4.2, 0);
        break;
      }

      case 'yellow_box': {
        const bw = Math.min(11, Math.max(7.2, pw * 1.05));
        const bh = pw - 0.5;
        ctx.fillStyle = 'rgba(250, 204, 21, 0.20)';
        ctx.fillRect(-bw * 0.5, -bh * 0.5, bw, bh);
        ctx.strokeStyle = '#facc15';
        ctx.lineWidth = 0.42;
        ctx.strokeRect(-bw * 0.5, -bh * 0.5, bw, bh);
        // Diagonal criss-cross inside box
        ctx.lineWidth = 0.34;
        ctx.beginPath();
        ctx.moveTo(-bw * 0.5, -bh * 0.5);
        ctx.lineTo(bw * 0.5, bh * 0.5);
        ctx.moveTo(bw * 0.5, -bh * 0.5);
        ctx.lineTo(-bw * 0.5, bh * 0.5);
        ctx.moveTo(0, -bh * 0.5);
        ctx.lineTo(bw * 0.5, 0);
        ctx.moveTo(-bw * 0.5, 0);
        ctx.lineTo(0, bh * 0.5);
        ctx.moveTo(0, -bh * 0.5);
        ctx.lineTo(-bw * 0.5, 0);
        ctx.moveTo(bw * 0.5, 0);
        ctx.lineTo(0, bh * 0.5);
        ctx.stroke();
        break;
      }

      case 'speed_bump': {
        // Indonesian Polisi Tidur (yellow-black striped hump)
        const humpW = 1.45;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.32)';
        ctx.fillRect(-humpW * 0.5 + 0.3, -hw + 0.35, humpW, pw - 0.7);
        const segs = Math.max(5, Math.floor(pw / 1.15));
        const step = (pw - 0.7) / segs;
        for (let k = 0; k < segs; k++) {
          ctx.fillStyle = k % 2 === 0 ? '#facc15' : '#1e293b';
          ctx.fillRect(-humpW * 0.5, -hw + 0.35 + k * step, humpW, step + 0.05);
        }
        ctx.fillStyle = 'rgba(255, 255, 255, 0.28)';
        ctx.fillRect(-humpW * 0.22, -hw + 0.35, humpW * 0.32, pw - 0.7);
        break;
      }

      case 'rhk_motor': {
        // Iconic Indonesian RHK Motor (Red box + white border + white motorcycle silhouette)
        const boxLen = 4.6;
        ctx.fillStyle = 'rgba(220, 38, 38, 0.86)';
        ctx.fillRect(-boxLen * 0.5, -hw + 0.3, boxLen, pw - 0.6);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.94)';
        ctx.lineWidth = 0.32;
        ctx.strokeRect(-boxLen * 0.5, -hw + 0.3, boxLen, pw - 0.6);
        // Stop bar ahead
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(boxLen * 0.5 + 0.3, -hw + 0.3, 0.45, pw - 0.6);

        // Two small white motorcycle icons inside RHK
        const drawMotoIcon = (yPos) => {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(-1.0, yPos - 0.25, 2.0, 0.5);
          ctx.beginPath();
          ctx.arc(-0.9, yPos, 0.34, 0, Math.PI * 2);
          ctx.arc(0.95, yPos, 0.34, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillRect(0.2, yPos - 0.65, 0.28, 1.3);
        };
        drawMotoIcon(-hw * 0.42);
        drawMotoIcon(hw * 0.42);
        break;
      }

      case 'no_stop': {
        // Roadside S-Coret (Dilarang Stop) + yellow kerb zig-zag line
        ctx.strokeStyle = '#facc15';
        ctx.lineWidth = 0.42;
        ctx.beginPath();
        const kerbY = -side * 1.15;
        ctx.moveTo(-4.8, kerbY);
        ctx.lineTo(-3.2, kerbY - side * 0.55);
        ctx.lineTo(-1.6, kerbY);
        ctx.lineTo(0, kerbY - side * 0.55);
        ctx.lineTo(1.6, kerbY);
        ctx.lineTo(3.2, kerbY - side * 0.55);
        ctx.lineTo(4.8, kerbY);
        ctx.stroke();

        // Sign post shadow & disc
        ctx.fillStyle = 'rgba(15, 23, 42, 0.28)';
        ctx.beginPath();
        ctx.arc(0.45, 0.5, 1.25, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#1d4ed8';
        ctx.beginPath();
        ctx.arc(0, 0, 1.18, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#dc2626';
        ctx.lineWidth = 0.38;
        ctx.stroke();
        // White "S" + Red slash
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 1.35px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('S', 0, 0.06);
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 0.34;
        ctx.beginPath();
        ctx.moveTo(-0.78, -0.78);
        ctx.lineTo(0.78, 0.78);
        ctx.stroke();
        break;
      }

      case 'jpo': {
        // Modern Indonesian JPO (Jembatan Penyeberangan Orang) spanning the entire carriageway + twin side stairs
        const span = tw + 4.4;
        const hSpan = span * 0.5;
        const deckW = 3.2;

        // Soft cast shadow on asphalt below
        ctx.fillStyle = 'rgba(15, 23, 42, 0.24)';
        this._roundRect(ctx, -deckW * 0.5 + 1.4, -hSpan + 1.2, deckW, span, 0.8);
        ctx.fill();

        // Twin access staircases on both sides of the road
        for (const sgn of [-1, 1]) {
          const sy = sgn * (hSpan - 1.2);
          ctx.fillStyle = '#cbd5e1';
          ctx.fillRect(-1.2, sy - 0.9, 6.2, 1.8);
          ctx.strokeStyle = '#475569';
          ctx.lineWidth = 0.25;
          ctx.strokeRect(-1.2, sy - 0.9, 6.2, 1.8);
          // Stair steps
          ctx.strokeStyle = '#64748b';
          ctx.lineWidth = 0.22;
          for (let st = 0.4; st < 4.6; st += 0.65) {
            ctx.beginPath();
            ctx.moveTo(st, sy - 0.8);
            ctx.lineTo(st, sy + 0.8);
            ctx.stroke();
          }
        }

        // Main steel & polycarbonate bridge deck
        ctx.fillStyle = '#e2e8f0';
        this._roundRect(ctx, -deckW * 0.5, -hSpan, deckW, span, 0.65);
        ctx.fill();
        ctx.strokeStyle = '#334155';
        ctx.lineWidth = 0.35;
        ctx.stroke();

        // Translucent modern Jakarta teal/sky skylight canopy
        ctx.fillStyle = isLit ? 'rgba(56, 189, 248, 0.48)' : 'rgba(14, 165, 233, 0.34)';
        ctx.fillRect(-deckW * 0.36, -hSpan + 0.8, deckW * 0.72, span - 1.6);

        // Decorative modern arch ribs along the JPO span
        ctx.strokeStyle = isLit ? '#38bdf8' : '#0f766e';
        ctx.lineWidth = 0.38;
        const ribCount = Math.max(4, Math.floor(span / 2.8));
        for (let r = 0; r <= ribCount; r++) {
          const ry = -hSpan + 1.0 + (r / ribCount) * (span - 2.0);
          ctx.beginPath();
          ctx.moveTo(-deckW * 0.52, ry);
          ctx.lineTo(deckW * 0.52, ry);
          ctx.stroke();
        }

        // Warm night illumination along JPO bridge
        if (isLit) {
          ctx.strokeStyle = 'rgba(254, 240, 138, 0.72)';
          ctx.lineWidth = 0.4;
          ctx.beginPath();
          ctx.moveTo(0, -hSpan + 1.2);
          ctx.lineTo(0, hSpan - 1.2);
          ctx.stroke();
        }
        break;
      }

      case 'traffic_light': {
        // Standalone Indonesian APILL cantilever traffic signal mast across road edge
        const phase = Math.floor((simTime * 0.45 + (d.x + d.y) * 0.02) % 3);
        const lightCol = phase === 0 ? '#22c55e' : phase === 1 ? '#facc15' : '#ef4444';

        // Cantilever arm from outer side
        const baseY = side * (hw + 1.15);
        const tipY = side * (hw * 0.25);
        ctx.strokeStyle = 'rgba(15, 23, 42, 0.26)';
        ctx.lineWidth = 0.75;
        ctx.beginPath();
        ctx.moveTo(0.6, baseY + 0.6);
        ctx.lineTo(0.6, tipY + 0.6);
        ctx.stroke();

        ctx.strokeStyle = '#475569';
        ctx.lineWidth = 0.55;
        ctx.beginPath();
        ctx.moveTo(0, baseY);
        ctx.lineTo(0, tipY);
        ctx.stroke();

        // Mast pole base
        ctx.fillStyle = '#334155';
        ctx.beginPath();
        ctx.arc(0, baseY, 0.62, 0, Math.PI * 2);
        ctx.fill();

        // Signal housing box
        const boxY = side * (hw * 0.55);
        ctx.fillStyle = '#0f172a';
        this._roundRect(ctx, -0.75, boxY - 1.1, 1.5, 2.2, 0.3);
        ctx.fill();

        // Active glowing lamp
        if (isLit) {
          const g = ctx.createRadialGradient(0, boxY, 0.2, 0, boxY, 3.6);
          g.addColorStop(0, lightCol + 'aa');
          g.addColorStop(1, lightCol + '00');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(0, boxY, 3.6, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = lightCol;
        ctx.beginPath();
        ctx.arc(0, boxY, 0.45, 0, Math.PI * 2);
        ctx.fill();
        break;
      }

      case 'street_lamp': {
        // Indonesian PJU (Penerangan Jalan Umum) pole with overhanging LED luminaire + night pool
        const armY = -side * 2.1;
        if (isLit) {
          const glowR = this._timeOfDay === 'night' ? 12.5 : 7.5;
          const grad = ctx.createRadialGradient(0, armY, 0.4, 0, armY, glowR);
          grad.addColorStop(0, this._timeOfDay === 'night' ? 'rgba(255, 226, 138, 0.52)' : 'rgba(255, 226, 138, 0.24)');
          grad.addColorStop(1, 'rgba(255, 226, 138, 0)');
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(0, armY, glowR, 0, Math.PI * 2);
          ctx.fill();
        }
        // Shadow
        ctx.strokeStyle = 'rgba(15, 23, 42, 0.24)';
        ctx.lineWidth = 0.5;
        ctx.beginPath();
        ctx.moveTo(0.5, 0.5);
        ctx.lineTo(0.5, armY + 0.5);
        ctx.stroke();

        // Steel pole & overhang arm
        ctx.strokeStyle = '#64748b';
        ctx.lineWidth = 0.42;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, armY);
        ctx.stroke();
        ctx.fillStyle = '#334155';
        ctx.beginPath();
        ctx.arc(0, 0, 0.5, 0, Math.PI * 2);
        ctx.fill();
        // Luminaire head
        ctx.fillStyle = isLit ? '#fef08a' : '#e2e8f0';
        this._roundRect(ctx, -0.55, armY - 0.35, 1.1, 0.7, 0.25);
        ctx.fill();
        break;
      }

      case 'cctv_etle': {
        // Indonesian ETLE (Electronic Traffic Law Enforcement) overhead gantry with dual cameras
        const span = tw + 1.8;
        const hSpan = span * 0.5;
        // Shadow
        ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
        ctx.fillRect(-0.55 + 1.0, -hSpan + 0.9, 1.1, span);
        // Steel truss gantry bar
        ctx.fillStyle = '#cbd5e1';
        ctx.fillRect(-0.55, -hSpan, 1.1, span);
        ctx.strokeStyle = '#334155';
        ctx.lineWidth = 0.28;
        ctx.strokeRect(-0.55, -hSpan, 1.1, span);
        // Blue Polantas/ETLE accent badge in middle
        ctx.fillStyle = '#1d4ed8';
        ctx.fillRect(-0.62, -1.6, 1.24, 3.2);
        // Twin CCTV camera pods
        for (const cy of [-hw * 0.46, hw * 0.46]) {
          ctx.fillStyle = '#f8fafc';
          this._roundRect(ctx, -1.1, cy - 0.5, 1.8, 1.0, 0.25);
          ctx.fill();
          ctx.strokeStyle = '#475569';
          ctx.lineWidth = 0.2;
          ctx.stroke();
          // Subtle blinking status LED
          const blink = Math.sin(simTime * 4.5 + cy) > 0;
          ctx.fillStyle = blink ? '#38bdf8' : '#ef4444';
          ctx.beginPath();
          ctx.arc(-0.9, cy, 0.24, 0, Math.PI * 2);
          ctx.fill();
        }
        break;
      }
    }

    ctx.restore();
  }

  _drawSpbuPopups(ctx, sim, camera) {
    const list = sim && sim.spbuPopups;
    if (!list || list.length === 0) return;
    const zoom = camera && camera.zoom ? camera.zoom : 1;
    const invZ = 1 / Math.max(0.55, Math.min(2.6, zoom));

    ctx.save();
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const t = Math.max(0, Math.min(1, p.age / (p.duration || 1.35)));
      const rise = (1 - Math.pow(1 - t, 2.2)) * (6.5 * invZ);
      const alpha = t < 0.16 ? (t / 0.16) : (t > 0.68 ? Math.max(0, (1 - t) / 0.32) : 1);
      if (alpha <= 0.02) continue;

      const x = p.x;
      const y = p.y - rise;
      const fontSize = Math.max(6.2, 7.8 * invZ);
      ctx.font = `600 ${fontSize}px "Plus Jakarta Sans", sans-serif`;
      const text = p.text || '+Rp 50rb';
      const padX = 5.2 * invZ;
      const pillW = ctx.measureText(text).width + padX * 2;
      const pillH = 11.2 * invZ;

      ctx.globalAlpha = alpha;
      // Soft subtle shadow
      ctx.fillStyle = 'rgba(15, 23, 42, 0.12)';
      this._roundRect(ctx, x - pillW * 0.5, y - pillH * 0.5 + 1.0 * invZ, pillW, pillH, pillH * 0.5);
      ctx.fill();

      // Clean soft white-mint pill with delicate emerald border
      ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
      this._roundRect(ctx, x - pillW * 0.5, y - pillH * 0.5, pillW, pillH, pillH * 0.5);
      ctx.fill();
      ctx.strokeStyle = 'rgba(16, 185, 129, 0.48)';
      ctx.lineWidth = Math.max(0.55, 0.75 * invZ);
      ctx.stroke();

      // Clean emerald income text
      ctx.fillStyle = '#047857';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, x, y + 0.25 * invZ);
    }
    ctx.restore();
  }

  _drawRoadsideLandPlots(ctx) {
    if (this.roadsidePlots.length === 0) return;
    ctx.save();
    for (let i = 0; i < this.roadsidePlots.length; i++) {
      const pl = this.roadsidePlots[i];
      ctx.beginPath();
      ctx.moveTo(pl.pts[0].x, pl.pts[0].y);
      for (let k = 1; k < pl.pts.length; k++) ctx.lineTo(pl.pts[k].x, pl.pts[k].y);
      ctx.closePath();

      if (pl.kind === 'sawah') {
        // Fresh newly terraced rice paddy plot (petak sawah baru dengan pematang rapi)
        ctx.fillStyle = pl.tone === 0 ? '#d8e79c' : '#cde08d';
        ctx.fill();

        ctx.save();
        ctx.clip();
        ctx.translate(pl.cx, pl.cy);
        ctx.rotate(pl.angle);
        ctx.strokeStyle = 'rgba(156, 178, 84, 0.55)';
        ctx.lineWidth = 1.2;
        const halfL = pl.len * 0.6;
        const halfD = pl.depth * 0.6;
        for (let y = -halfD; y <= halfD; y += 3.8) {
          ctx.beginPath();
          ctx.moveTo(-halfL, y);
          ctx.lineTo(halfL, y);
          ctx.stroke();
        }
        ctx.restore();

        // Crisp earthen paddy bund (pematang sawah)
        ctx.strokeStyle = 'rgba(122, 146, 68, 0.58)';
        ctx.lineWidth = 1.3;
        ctx.stroke();
      } else {
        // Lush new green buffer / taman & kebun plot on the roadside
        ctx.fillStyle = pl.tone === 0 ? '#a9d896' : '#9bce8b';
        ctx.fill();
        ctx.strokeStyle = 'rgba(78, 134, 72, 0.45)';
        ctx.lineWidth = 1.1;
        ctx.stroke();

        // Tiny ornamental bush cluster inside the new green plot
        ctx.fillStyle = 'rgba(66, 128, 66, 0.48)';
        ctx.beginPath();
        ctx.arc(pl.cx - 3, pl.cy - 2, 2.6, 0, Math.PI * 2);
        ctx.arc(pl.cx + 3.2, pl.cy + 1.5, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  _drawHillEmbankments(ctx) {
    if (this.hillEmbankments.length === 0) return;
    ctx.save();
    for (let i = 0; i < this.hillEmbankments.length; i++) {
      const em = this.hillEmbankments[i];
      const { seg, n0, n1, spec, tA, tB, approxLen } = em;
      const steps = Math.max(6, Math.ceil(((tB - tA) * approxLen) / 5.5));
      const innerOff = spec.totalW * 0.5 + 0.4;
      const outerOff = spec.totalW * 0.5 + 4.4;

      // Soft terraced earthen embankment fill under road edges
      this._traceSubQuad(ctx, n0, seg.ctrl, n1, tA, tB);
      ctx.strokeStyle = 'rgba(138, 148, 112, 0.42)';
      ctx.lineWidth = spec.totalW + 8.5;
      ctx.lineCap = 'round';
      ctx.stroke();

      // Fine slope hachure ticks along both cut-and-fill road banks
      ctx.strokeStyle = 'rgba(92, 108, 72, 0.42)';
      ctx.lineWidth = 0.85;
      ctx.beginPath();
      for (let k = 0; k <= steps; k++) {
        const t = tA + ((tB - tA) * k) / steps;
        const p = quadPoint(n0, seg.ctrl, n1, t);
        const n = quadNormal(n0, seg.ctrl, n1, t);
        const tickLen = k % 2 === 0 ? outerOff : innerOff + 2.4;
        ctx.moveTo(p.x + n.x * innerOff, p.y + n.y * innerOff);
        ctx.lineTo(p.x + n.x * tickLen, p.y + n.y * tickLen);
        ctx.moveTo(p.x - n.x * innerOff, p.y - n.y * innerOff);
        ctx.lineTo(p.x - n.x * tickLen, p.y - n.y * tickLen);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawBridgeShadows(ctx) {
    if (this.bridgeSpans.length === 0) return;
    const bnds = this._activeBounds;
    ctx.save();
    ctx.lineCap = 'butt';

    // 1. Concrete water piers (tiang pancang) & whitewater ripple collars beneath medium/long bridges
    for (let i = 0; i < this.bridgeSpans.length; i++) {
      const br = this.bridgeSpans[i];
      if (bnds && br.bounds && (br.bounds.maxX < bnds.minX || br.bounds.minX > bnds.maxX || br.bounds.maxY < bnds.minY || br.bounds.minY > bnds.maxY)) continue;
      const spanLen = (br.tB - br.tA) * br.approxLen;
      if (spanLen < 16) continue;
      const pierCount = Math.min(4, Math.max(1, Math.floor(spanLen / 16)));
      const pierOff = br.spec.pavedW * 0.5 + 1.8;
      for (let pIdx = 1; pIdx <= pierCount; pIdx++) {
        const t = br.tA + ((br.tB - br.tA) * pIdx) / (pierCount + 1);
        const p = quadPoint(br.n0, br.seg.ctrl, br.n1, t);
        const n = quadNormal(br.n0, br.seg.ctrl, br.n1, t);
        const tan = quadTangent(br.n0, br.seg.ctrl, br.n1, t);
        const ang = Math.atan2(tan.y, tan.x);
        for (const side of [-1, 1]) {
          const px = p.x + n.x * side * pierOff;
          const py = p.y + n.y * side * pierOff;
          ctx.save();
          ctx.translate(px, py);
          ctx.rotate(ang);
          // Subtle whitewater foam collar around submerged pier
          ctx.strokeStyle = 'rgba(232, 248, 255, 0.32)';
          ctx.lineWidth = 0.85;
          ctx.beginPath();
          ctx.ellipse(0.3, 0.3, 2.8, 1.9, 0, 0, Math.PI * 2);
          ctx.stroke();
          // Submerged concrete pier base
          ctx.fillStyle = '#8b938e';
          ctx.beginPath();
          ctx.ellipse(0.2, 0.25, 1.9, 1.25, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }
    }

    // 2. Soft outer penumbra shadow over water (top-left light -> SE cast)
    ctx.save();
    ctx.translate(5.5, 7.2);
    for (let i = 0; i < this.bridgeSpans.length; i++) {
      const br = this.bridgeSpans[i];
      if (bnds && br.bounds && (br.bounds.maxX < bnds.minX || br.bounds.minX > bnds.maxX || br.bounds.maxY < bnds.minY || br.bounds.minY > bnds.maxY)) continue;
      this._traceSubQuad(ctx, br.n0, br.seg.ctrl, br.n1, br.tA, br.tB);
      ctx.strokeStyle = 'rgba(16, 42, 56, 0.11)';
      ctx.lineWidth = br.spec.totalW + 7.2;
      ctx.stroke();
    }
    ctx.restore();

    // 3. Soft core shadow
    ctx.save();
    ctx.translate(3.8, 5.2);
    for (let i = 0; i < this.bridgeSpans.length; i++) {
      const br = this.bridgeSpans[i];
      if (bnds && br.bounds && (br.bounds.maxX < bnds.minX || br.bounds.minX > bnds.maxX || br.bounds.maxY < bnds.minY || br.bounds.minY > bnds.maxY)) continue;
      this._traceSubQuad(ctx, br.n0, br.seg.ctrl, br.n1, br.tA, br.tB);
      ctx.strokeStyle = 'rgba(14, 38, 52, 0.19)';
      ctx.lineWidth = br.spec.totalW + 3.0;
      ctx.stroke();
    }
    ctx.restore();
    ctx.restore();
  }

  _drawBridgeStructures(ctx, elevation) {
    if (this.bridgeSpans.length === 0) return;
    const bnds = this._activeBounds;
    const isLit = this._timeOfDay === 'dusk' || this._timeOfDay === 'night';
    const isNight = this._timeOfDay === 'night';
    ctx.save();
    for (let i = 0; i < this.bridgeSpans.length; i++) {
      const br = this.bridgeSpans[i];
      if (br.elev !== elevation) continue;
      if (bnds && br.bounds && (br.bounds.maxX < bnds.minX || br.bounds.minX > bnds.maxX || br.bounds.maxY < bnds.minY || br.bounds.minY > bnds.maxY)) continue;

      const { seg, n0, n1, spec, tA, tB, approxLen } = br;
      const spanLen = (tB - tA) * approxLen;
      const steps = Math.max(8, Math.ceil(spanLen / 3.2));
      const isPed = seg.type === 'pedestrian';
      const deckOff = spec.pavedW * 0.5 + (isPed ? 0.65 : 1.15);
      const railOff = spec.pavedW * 0.5 + (isPed ? 0.95 : 1.65);
      const isTrussBridge = !isPed && (spanLen >= 18 || spec.pavedW >= 9.5);

      const drawSideCurve = (side, offset, strokeStyle, lineWidth, dash = null) => {
        ctx.beginPath();
        for (let k = 0; k <= steps; k++) {
          const t = tA + ((tB - tA) * k) / steps;
          const p = quadPoint(n0, seg.ctrl, n1, t);
          const n = quadNormal(n0, seg.ctrl, n1, t);
          const x = p.x + n.x * side * offset;
          const y = p.y + n.y * side * offset;
          if (k === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = strokeStyle;
        ctx.lineWidth = lineWidth;
        ctx.lineCap = 'butt';
        if (dash) ctx.setLineDash(dash);
        ctx.stroke();
        if (dash) ctx.setLineDash([]);
      };

      // 0. Metallic Expansion Joints (Siar Muai) across road deck at both bridge approaches
      if (!isPed) {
        for (const tEnd of [tA, tB]) {
          const p = quadPoint(n0, seg.ctrl, n1, tEnd);
          const n = quadNormal(n0, seg.ctrl, n1, tEnd);
          const halfW = spec.pavedW * 0.5 + 0.4;
          ctx.beginPath();
          ctx.moveTo(p.x - n.x * halfW, p.y - n.y * halfW);
          ctx.lineTo(p.x + n.x * halfW, p.y + n.y * halfW);
          ctx.strokeStyle = 'rgba(42, 48, 54, 0.72)';
          ctx.lineWidth = 1.15;
          ctx.stroke();
          ctx.strokeStyle = 'rgba(206, 214, 218, 0.55)';
          ctx.lineWidth = 0.45;
          ctx.stroke();
        }
      }

      // 1. Concrete bridge sidewalk fascia & parapet walls on BOTH sides (with outer edge shadow)
      drawSideCurve(-1, deckOff + 0.45, 'rgba(26, 38, 42, 0.28)', 1.2);
      drawSideCurve(1, deckOff + 0.45, 'rgba(26, 38, 42, 0.28)', 1.2);

      drawSideCurve(-1, deckOff, isPed ? '#d9cdb8' : '#d2d7d4', isPed ? 1.1 : 2.35);
      drawSideCurve(1, deckOff, isPed ? '#d9cdb8' : '#d2d7d4', isPed ? 1.1 : 2.35);

      // Inner curb separator line
      drawSideCurve(-1, spec.pavedW * 0.5 + 0.12, 'rgba(72, 82, 86, 0.42)', 0.45);
      drawSideCurve(1, spec.pavedW * 0.5 + 0.12, 'rgba(72, 82, 86, 0.42)', 0.45);

      // 2. Outer metallic bridge guardrails / parapet cap (Nusantara silver-white or warm wood-steel for pedestrian)
      const railCol = isPed ? '#8a6946' : isTrussBridge ? '#3b82b8' : '#eef2f0';
      const railHi = isPed ? '#b8946c' : isTrussBridge ? '#7dc1f0' : '#ffffff';
      drawSideCurve(-1, railOff, '#647074', isPed ? 0.9 : 1.35);
      drawSideCurve(1, railOff, '#647074', isPed ? 0.9 : 1.35);
      drawSideCurve(-1, railOff, railCol, isPed ? 0.65 : 0.95);
      drawSideCurve(1, railOff, railCol, isPed ? 0.65 : 0.95);
      drawSideCurve(-1, railOff - 0.18, railHi, 0.35);
      drawSideCurve(1, railOff - 0.18, railHi, 0.35);

      // 3. Structural bridge posts (tiang pagar), Indonesian steel arch/truss ribs, abutment wing walls & bridge lamps
      const postSpacing = isPed ? 4.5 : 5.6;
      const postCount = Math.max(2, Math.floor(spanLen / postSpacing));
      for (let k = 0; k <= postCount; k++) {
        const t = tA + ((tB - tA) * k) / postCount;
        const p = quadPoint(n0, seg.ctrl, n1, t);
        const n = quadNormal(n0, seg.ctrl, n1, t);
        const tan = quadTangent(n0, seg.ctrl, n1, t);
        const ang = Math.atan2(tan.y, tan.x);
        const isEnd = k === 0 || k === postCount;

        for (const side of [-1, 1]) {
          const px = p.x + n.x * side * railOff;
          const py = p.y + n.y * side * railOff;
          ctx.save();
          ctx.translate(px, py);
          ctx.rotate(ang);
          if (isEnd) {
            // Concrete bridge abutment wing wall + pillar (Kepala Jembatan khas Indonesia)
            const wingDir = k === 0 ? -1 : 1;
            ctx.fillStyle = '#aeb6b2';
            ctx.beginPath();
            ctx.moveTo(0, -1.2 * side);
            ctx.lineTo(wingDir * 3.4, 0.6 * side);
            ctx.lineTo(wingDir * 3.4, 2.0 * side);
            ctx.lineTo(0, 1.3 * side);
            ctx.closePath();
            ctx.fill();
            ctx.strokeStyle = '#68736e';
            ctx.lineWidth = 0.38;
            ctx.stroke();

            // Sturdy abutment pillar
            const pw = isPed ? 2.2 : 3.6;
            const ph = isPed ? 1.8 : 2.9;
            ctx.fillStyle = '#cfd5d1';
            ctx.fillRect(-pw * 0.5, -ph * 0.5, pw, ph);
            ctx.strokeStyle = '#646e6a';
            ctx.lineWidth = 0.42;
            ctx.strokeRect(-pw * 0.5, -ph * 0.5, pw, ph);
            // Classic Indonesian red-white safety reflector cap
            if (!isPed) {
              ctx.fillStyle = '#e03e36';
              ctx.fillRect(-1.0, -0.58, 1.0, 1.16);
              ctx.fillStyle = '#f8fafc';
              ctx.fillRect(0, -0.58, 1.0, 1.16);
            }
          } else {
            // Mid-span structural truss/guardrail stanchion post
            ctx.fillStyle = isTrussBridge ? '#2e6a98' : '#7d8884';
            ctx.fillRect(-0.75, -1.05, 1.5, 2.1);
            if (isTrussBridge) {
              // Subtle elevated steel truss/arch rib cap + highlight
              ctx.fillStyle = '#9fd3f7';
              ctx.fillRect(-0.45, -0.65, 0.9, 1.3);
            }
          }

          // Bridge street lamp posts on alternate stanchions (with warm glow at dusk/night)
          if (!isPed && !isEnd && postCount >= 3 && k % 2 === 1) {
            ctx.fillStyle = '#475569';
            ctx.beginPath();
            ctx.arc(0, 0, 0.55, 0, Math.PI * 2);
            ctx.fill();
            // Lamp arm extending slightly inward over deck
            ctx.strokeStyle = '#94a3b8';
            ctx.lineWidth = 0.35;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(0, -side * 1.45);
            ctx.stroke();
            ctx.fillStyle = isLit ? '#fef08a' : '#e2e8f0';
            ctx.beginPath();
            ctx.arc(0, -side * 1.5, 0.48, 0, Math.PI * 2);
            ctx.fill();
            if (isLit) {
              ctx.fillStyle = isNight ? 'rgba(254, 240, 138, 0.24)' : 'rgba(254, 240, 138, 0.14)';
              ctx.beginPath();
              ctx.arc(0, -side * 1.5, 3.8, 0, Math.PI * 2);
              ctx.fill();
            }
          }
          ctx.restore();
        }
      }
    }
    ctx.restore();
  }

  /**
   * Build cached 64x64 layered multi-tone tree canopy sprites (6 silhouettes x 3 muted natural green variants).
   * Single top-left light source: sunlit NW crown, rich mid-tone body, shaded SE underside.
   */
  _ensureTreeSprites() {
    if (this._treeSprites) return this._treeSprites;
    const S = 64;
    const cx = S * 0.5;
    const cy = S * 0.5;
    const R = 24;
    const palettes = {
      trembesi: [
        { dark: '#355c33', mid: '#4e7c44', light: '#7aa662' },
        { dark: '#3b6232', mid: '#568344', light: '#84ad64' },
        { dark: '#2f5736', mid: '#467449', light: '#6f9c65' },
      ],
      banyan: [
        { dark: '#2c512d', mid: '#426e3c', light: '#6b9657' },
        { dark: '#32582e', mid: '#4a763f', light: '#749f5c' },
        { dark: '#294c31', mid: '#3d6941', light: '#638f5c' },
      ],
      pine: [
        { dark: '#2a4d36', mid: '#3d6948', light: '#618f64' },
        { dark: '#2e5334', mid: '#437045', light: '#699762' },
        { dark: '#254635', mid: '#376146', light: '#5a8663' },
      ],
      palm: [
        { dark: '#3b6835', mid: '#558747', light: '#81b065' },
        { dark: '#416f34', mid: '#5d9048', light: '#8ab868' },
        { dark: '#366136', mid: '#4f8048', light: '#78a865' },
      ],
      banana: [
        { dark: '#4e7a39', mid: '#6d9b4d', light: '#99c26e' },
        { dark: '#54803a', mid: '#74a24f', light: '#a0c872' },
        { dark: '#487338', mid: '#65934c', light: '#90ba6c' },
      ],
      bamboo: [
        { dark: '#45713c', mid: '#639150', light: '#8eb870' },
        { dark: '#4b783c', mid: '#6a9852', light: '#95bf73' },
        { dark: '#3f6a3d', mid: '#5b8951', light: '#84b06f' },
      ],
    };

    const sprites = {};
    for (const kind of Object.keys(palettes)) {
      sprites[kind] = [];
      for (let v = 0; v < 3; v++) {
        const pal = palettes[kind][v];
        const can = document.createElement('canvas');
        can.width = S;
        can.height = S;
        const g = can.getContext('2d');
        g.save();
        g.translate(cx, cy);

        if (kind === 'palm') {
          // Coconut palm fronds (shaded underside + sunlit upper fronds + warm core)
          const fronds = 7;
          for (let pass = 0; pass < 2; pass++) {
            g.fillStyle = pass === 0 ? pal.dark : pal.mid;
            const ox = pass === 0 ? 1.8 : -0.8;
            const oy = pass === 0 ? 2.0 : -0.8;
            for (let f = 0; f < fronds; f++) {
              const a = (f / fronds) * Math.PI * 2 + v * 0.45;
              g.save();
              g.translate(ox, oy);
              g.rotate(a);
              g.beginPath();
              g.ellipse(R * 0.54, 0, R * 0.58, R * 0.19, 0, 0, Math.PI * 2);
              g.fill();
              g.restore();
            }
          }
          g.fillStyle = pal.light;
          for (let f = 0; f < 4; f++) {
            const a = -Math.PI * 0.85 + f * 0.65 + v * 0.2;
            g.save();
            g.rotate(a);
            g.beginPath();
            g.ellipse(R * 0.44, 0, R * 0.42, R * 0.12, 0, 0, Math.PI * 2);
            g.fill();
            g.restore();
          }
          g.fillStyle = '#6c5335';
          g.beginPath();
          g.arc(0, 0, 3.2, 0, Math.PI * 2);
          g.fill();
        } else if (kind === 'banana') {
          const leaves = 5;
          for (let f = 0; f < leaves; f++) {
            const a = (f / leaves) * Math.PI * 2 + v * 0.5;
            g.save();
            g.rotate(a);
            g.fillStyle = pal.dark;
            g.beginPath();
            g.ellipse(R * 0.46 + 1.2, 1.2, R * 0.52, R * 0.25, 0.12, 0, Math.PI * 2);
            g.fill();
            g.fillStyle = f < 3 ? pal.light : pal.mid;
            g.beginPath();
            g.ellipse(R * 0.44, 0, R * 0.48, R * 0.22, 0.12, 0, Math.PI * 2);
            g.fill();
            g.restore();
          }
        } else if (kind === 'pine') {
          // Layered star-conifer with 3 stepped tiers + NW highlight
          const drawStar = (rad, spikes, rot, col, ox, oy) => {
            g.fillStyle = col;
            g.beginPath();
            for (let k = 0; k < spikes * 2; k++) {
              const rr = k % 2 === 0 ? rad : rad * 0.56;
              const a = (k * Math.PI) / spikes + rot;
              const px = ox + Math.cos(a) * rr;
              const py = oy + Math.sin(a) * rr;
              if (k === 0) g.moveTo(px, py);
              else g.lineTo(px, py);
            }
            g.closePath();
            g.fill();
          };
          drawStar(R * 1.0, 9, v * 0.3, pal.dark, 1.4, 1.8);
          drawStar(R * 0.86, 8, v * 0.3 + 0.22, pal.mid, -0.5, -0.5);
          drawStar(R * 0.54, 7, v * 0.3 + 0.5, pal.light, -3.2, -3.4);
        } else if (kind === 'bamboo') {
          // Clustered bamboo tufts
          const tufts = 5;
          for (let k = 0; k < tufts; k++) {
            const a = (k / tufts) * Math.PI * 2 + v * 0.7;
            const bx = Math.cos(a) * R * 0.44;
            const by = Math.sin(a) * R * 0.44;
            g.fillStyle = pal.dark;
            g.beginPath();
            g.arc(bx + 1.5, by + 1.8, R * 0.46, 0, Math.PI * 2);
            g.fill();
            g.fillStyle = pal.mid;
            g.beginPath();
            g.arc(bx, by, R * 0.42, 0, Math.PI * 2);
            g.fill();
          }
          g.fillStyle = pal.light;
          g.beginPath();
          g.arc(-R * 0.22, -R * 0.24, R * 0.38, 0, Math.PI * 2);
          g.fill();
        } else {
          // Broadleaf multi-lobe canopy (banyan / trembesi)
          const lobes = kind === 'banyan' ? 7 : 6;
          // 1. Shaded SE base lobes
          g.fillStyle = pal.dark;
          for (let k = 0; k < lobes; k++) {
            const a = (k / lobes) * Math.PI * 2 + v * 0.55;
            const d = R * (kind === 'banyan' ? 0.42 : 0.36);
            g.beginPath();
            g.arc(Math.cos(a) * d + 2.0, Math.sin(a) * d + 2.2, R * 0.56, 0, Math.PI * 2);
            g.fill();
          }
          // 2. Mid-tone leafy lobes
          g.fillStyle = pal.mid;
          for (let k = 0; k < lobes; k++) {
            const a = (k / lobes) * Math.PI * 2 + v * 0.55 + 0.35;
            const d = R * 0.34;
            g.beginPath();
            g.arc(Math.cos(a) * d - 0.6, Math.sin(a) * d - 0.8, R * 0.50, 0, Math.PI * 2);
            g.fill();
          }
          // 3. Sunlit NW upper crown clusters (light from top-left)
          g.fillStyle = pal.light;
          g.beginPath();
          g.arc(-R * 0.26, -R * 0.28, R * 0.44, 0, Math.PI * 2);
          g.fill();
          g.beginPath();
          g.arc(-R * 0.42, -R * 0.05, R * 0.26, 0, Math.PI * 2);
          g.fill();
          g.beginPath();
          g.arc(-R * 0.02, -R * 0.42, R * 0.25, 0, Math.PI * 2);
          g.fill();
        }

        g.restore();
        sprites[kind].push(can);
      }
    }
    this._treeSprites = sprites;
    return sprites;
  }

  _ensureTreeLayerCache(terrain) {
    const tHash = terrain.boundaryHash || `${terrain.regionName}_${terrain.size}`;
    const key = `${tHash}|${this._interactionKey || ''}|${this.clearedTreeSet.size}`;
    if (this._treeLayerCache && this._treeLayerKey === key) return this._treeLayerCache;

    if (!terrain._sortedTreeIndices || terrain._sortedTreeIndices.length !== terrain.trees.length) {
      const idxs = new Int32Array(terrain.trees.length);
      for (let i = 0; i < terrain.trees.length; i++) idxs[i] = i;
      idxs.sort((a, b) => terrain.trees[a].y - terrain.trees[b].y);
      terrain._sortedTreeIndices = idxs;
    }

    const res = 2048;
    const off = this._treeLayerCache || document.createElement('canvas');
    if (off.width !== res || off.height !== res) {
      off.width = res;
      off.height = res;
    }
    const c = off.getContext('2d');
    c.clearRect(0, 0, res, res);

    const scale = res / terrain.size;
    const sprites = this._ensureTreeSprites();
    const idxs = terrain._sortedTreeIndices;
    const cleared = this.clearedTreeSet;

    c.save();
    c.scale(scale, scale);
    c.translate(terrain.half, terrain.half);

    // Pass 1: Ground shadows (baked once into offscreen cache!)
    c.fillStyle = 'rgba(30, 44, 28, 0.20)';
    for (let k = 0; k < idxs.length; k++) {
      const idx = idxs[k];
      if (cleared.has(idx)) continue;
      const t = terrain.trees[idx];
      const r = t.radius;
      c.beginPath();
      c.ellipse(t.x + r * 0.42, t.y + r * 0.48, r * 0.92, r * 0.62, 0.52, 0, Math.PI * 2);
      c.fill();
    }

    // Pass 2: Layered multi-tone tree canopies (Y-sorted)
    for (let k = 0; k < idxs.length; k++) {
      const idx = idxs[k];
      if (cleared.has(idx)) continue;
      const t = terrain.trees[idx];
      const set = sprites[t.kind] || sprites.trembesi;
      const spr = set[(t.variant != null ? t.variant : idx) % set.length];
      const sz = t.radius * 1.34;
      c.drawImage(spr, t.x - sz, t.y - sz, sz * 2, sz * 2);
    }

    c.restore();
    this._treeLayerCache = off;
    this._treeLayerKey = key;
    return off;
  }

  _drawTrees(ctx, terrain, camera) {
    if (!terrain || !terrain.trees || terrain.trees.length === 0) return;

    // Fast path (zoom < 1.15): draw ALL native trees in ONE single cached drawImage()!
    if (!camera || camera.zoom < 1.15) {
      const cache = this._ensureTreeLayerCache(terrain);
      if (cache) {
        ctx.drawImage(cache, -terrain.half, -terrain.half, terrain.size, terrain.size);
        return;
      }
    }

    // High-zoom crisp path (>= 1.15): only a few dozen trees are on screen, already pre-sorted by Y!
    if (!terrain._sortedTreeIndices || terrain._sortedTreeIndices.length !== terrain.trees.length) {
      const idxs = new Int32Array(terrain.trees.length);
      for (let i = 0; i < terrain.trees.length; i++) idxs[i] = i;
      idxs.sort((a, b) => terrain.trees[a].y - terrain.trees[b].y);
      terrain._sortedTreeIndices = idxs;
    }

    const bounds = this._activeBounds || camera.getVisibleBounds();
    const pad = 26;
    const sprites = this._ensureTreeSprites();
    const idxs = terrain._sortedTreeIndices;
    const cleared = this.clearedTreeSet;

    const vis = [];
    for (let k = 0; k < idxs.length; k++) {
      const i = idxs[k];
      if (cleared.has(i)) continue;
      const tt = terrain.trees[i];
      if (tt.y < bounds.minY - pad) continue;
      if (tt.y > bounds.maxY + pad) break; // pre-sorted by Y -> early exit!
      if (tt.x < bounds.minX - pad || tt.x > bounds.maxX + pad) continue;
      vis.push(i);
    }
    if (vis.length === 0) return;

    // Pass 1: Thin semi-transparent oval ground shadows
    ctx.save();
    ctx.fillStyle = 'rgba(30, 44, 28, 0.20)';
    for (let k = 0; k < vis.length; k++) {
      const t = terrain.trees[vis[k]];
      const r = t.radius;
      ctx.beginPath();
      ctx.ellipse(t.x + r * 0.42, t.y + r * 0.48, r * 0.92, r * 0.62, 0.52, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Pass 2: Layered multi-tone tree canopies
    for (let k = 0; k < vis.length; k++) {
      const idx = vis[k];
      const t = terrain.trees[idx];
      const set = sprites[t.kind] || sprites.trembesi;
      const spr = set[(t.variant != null ? t.variant : idx) % set.length];
      const sz = t.radius * 1.34;
      ctx.drawImage(spr, t.x - sz, t.y - sz, sz * 2, sz * 2);
    }
  }

  _drawLandmarks(ctx, zoneManager, camera, simTime = 0) {
    if (!zoneManager || !Array.isArray(zoneManager.landmarks) || zoneManager.landmarks.length === 0) return;
    const bounds = camera.getVisibleBounds();
    const isLit = this._timeOfDay === 'dusk' || this._timeOfDay === 'night';
    const isNight = this._timeOfDay === 'night';

    for (let i = 0; i < zoneManager.landmarks.length; i++) {
      const lm = zoneManager.landmarks[i];
      const r = lm.radius || 10;
      if (lm.x < bounds.minX - r - 12 || lm.x > bounds.maxX + r + 12 || lm.y < bounds.minY - r - 12 || lm.y > bounds.maxY + r + 12) {
        continue;
      }
      ctx.save();
      ctx.translate(lm.x, lm.y);

      // Soft stone plaza base (when free-placed, full circular plaza; when in roundabout, sits neatly inside island)
      ctx.fillStyle = 'rgba(20, 32, 24, 0.16)';
      ctx.beginPath();
      ctx.arc(r * 0.06, r * 0.08, r * 1.02, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#e2dfd5';
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#c4bfb2';
      ctx.lineWidth = Math.max(0.4, r * 0.045);
      ctx.stroke();

      if (lm.kind === 'monas') {
        // MONUMEN NASIONAL (MONAS): 4-quadrant green lawn, white marble goblet court, towering obelisk & shimmering golden flame!
        ctx.fillStyle = '#6da358';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.88, 0, Math.PI * 2);
        ctx.fill();
        // Crossed white marble promenades
        ctx.fillStyle = '#ece9e0';
        ctx.fillRect(-r * 0.9, -r * 0.14, r * 1.8, r * 0.28);
        ctx.fillRect(-r * 0.14, -r * 0.9, r * 0.28, r * 1.8);
        // Cawan (marble goblet base) + cast shadow
        ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
        ctx.fillRect(-r * 0.34 + r * 0.12, -r * 0.34 + r * 0.15, r * 0.68, r * 0.68);
        ctx.fillStyle = '#f8fafc';
        ctx.fillRect(-r * 0.36, -r * 0.36, r * 0.72, r * 0.72);
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 0.45;
        ctx.strokeRect(-r * 0.36, -r * 0.36, r * 0.72, r * 0.72);
        // Towering obelisk shadow (long top-left sun cast)
        ctx.fillStyle = 'rgba(15, 23, 42, 0.24)';
        ctx.beginPath();
        ctx.moveTo(-r * 0.08, -r * 0.08);
        ctx.lineTo(r * 0.56, r * 0.46);
        ctx.lineTo(r * 0.46, r * 0.56);
        ctx.lineTo(-r * 0.08, r * 0.08);
        ctx.closePath();
        ctx.fill();
        // Obelisk shaft + observation deck
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(-r * 0.15, -r * 0.15, r * 0.3, r * 0.3);
        // Lidah Api Emas (Golden Flame!)
        const shimmer = 1 + Math.sin(simTime * 4.5) * 0.1;
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.14 * shimmer, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#fef08a';
        ctx.beginPath();
        ctx.arc(-r * 0.03, -r * 0.03, r * 0.075 * shimmer, 0, Math.PI * 2);
        ctx.fill();
      } else if (lm.kind === 'bundaran_hi') {
        // PATUNG SELAMAT DATANG (BUNDARAN HI): Turquoise fountain pool, animated water ripples & twin welcoming monument!
        const poolGrad = ctx.createRadialGradient(-r * 0.15, -r * 0.15, r * 0.1, 0, 0, r * 0.86);
        poolGrad.addColorStop(0, '#bae6fd');
        poolGrad.addColorStop(0.55, '#38bdf8');
        poolGrad.addColorStop(1, '#0284c7');
        ctx.fillStyle = poolGrad;
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.86, 0, Math.PI * 2);
        ctx.fill();
        // Animated fountain concentric rings
        const rip = (simTime * 0.55) % 1;
        ctx.strokeStyle = `rgba(255, 255, 255, ${(1 - rip) * 0.55})`;
        ctx.lineWidth = 0.45;
        ctx.beginPath();
        ctx.arc(0, 0, r * (0.28 + rip * 0.52), 0, Math.PI * 2);
        ctx.stroke();
        // Fountain spray jets (8 symmetrical jets)
        ctx.strokeStyle = 'rgba(224, 242, 254, 0.72)';
        ctx.lineWidth = 0.4;
        for (let j = 0; j < 8; j++) {
          const a = (j / 8) * Math.PI * 2;
          ctx.beginPath();
          ctx.moveTo(Math.cos(a) * r * 0.72, Math.sin(a) * r * 0.72);
          ctx.lineTo(Math.cos(a) * r * 0.36, Math.sin(a) * r * 0.36);
          ctx.stroke();
        }
        // Central stone plinth & twin bronze statue silhouettes
        ctx.fillStyle = '#f1f5f9';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.28, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#475569';
        ctx.beginPath();
        ctx.arc(-r * 0.08, 0, r * 0.09, 0, Math.PI * 2);
        ctx.arc(r * 0.08, 0, r * 0.09, 0, Math.PI * 2);
        ctx.fill();
      } else if (lm.kind === 'pancoran') {
        // PATUNG DIRGANTARA (PANCORAN): Sweeping modern curved concrete arch pedestal + bronze statue pointing forward!
        ctx.fillStyle = '#74a85e';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.86, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#e5e7eb';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.56, 0, Math.PI * 2);
        ctx.fill();
        // Sweeping concrete arch shadow & body
        ctx.strokeStyle = 'rgba(15, 23, 42, 0.24)';
        ctx.lineWidth = r * 0.22;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(-r * 0.42 + 0.5, r * 0.22 + 0.6);
        ctx.quadraticCurveTo(0.5, -r * 0.2 + 0.6, r * 0.38 + 0.5, -r * 0.16 + 0.6);
        ctx.stroke();
        ctx.strokeStyle = '#f8fafc';
        ctx.lineWidth = r * 0.2;
        ctx.beginPath();
        ctx.moveTo(-r * 0.42, r * 0.22);
        ctx.quadraticCurveTo(0, -r * 0.2, r * 0.38, -r * 0.16);
        ctx.stroke();
        // Bronze Dirgantara figure atop tip
        ctx.fillStyle = '#334155';
        ctx.beginPath();
        ctx.ellipse(r * 0.32, -r * 0.16, r * 0.18, r * 0.09, -0.3, 0, Math.PI * 2);
        ctx.fill();
      } else if (lm.kind === 'tugu_jogja') {
        // TUGU JOGJA: Iconic white-gold stepped pillar at the heart of Yogyakarta!
        ctx.fillStyle = '#d4d0c5';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.86, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(15, 23, 42, 0.24)';
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(r * 0.58, r * 0.52);
        ctx.lineTo(r * 0.42, r * 0.62);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(-r * 0.42, -r * 0.42, r * 0.84, r * 0.84);
        ctx.strokeStyle = '#d97706';
        ctx.lineWidth = 0.55;
        ctx.strokeRect(-r * 0.3, -r * 0.3, r * 0.6, r * 0.6);
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.18, 0, Math.PI * 2);
        ctx.fill();
      } else if (lm.kind === 'jam_gadang') {
        // JAM GADANG (BUKITTINGGI): Stepped square garden plaza + iconic curved Minangkabau gonjong roof!
        ctx.fillStyle = '#73a65d';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.86, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#f1efe8';
        ctx.fillRect(-r * 0.54, -r * 0.54, r * 1.08, r * 1.08);
        // White clock tower base + shadow
        ctx.fillStyle = 'rgba(15, 23, 42, 0.24)';
        ctx.fillRect(-r * 0.28 + r * 0.16, -r * 0.28 + r * 0.18, r * 0.56, r * 0.56);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(-r * 0.28, -r * 0.28, r * 0.56, r * 0.56);
        // 4-point Minangkabau gonjong dark roof
        ctx.fillStyle = '#334155';
        ctx.beginPath();
        ctx.moveTo(0, -r * 0.48);
        ctx.quadraticCurveTo(r * 0.12, -r * 0.12, r * 0.48, 0);
        ctx.quadraticCurveTo(r * 0.12, r * 0.12, 0, r * 0.48);
        ctx.quadraticCurveTo(-r * 0.12, r * 0.12, -r * 0.48, 0);
        ctx.quadraticCurveTo(-r * 0.12, -r * 0.12, 0, -r * 0.48);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#facc15';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.1, 0, Math.PI * 2);
        ctx.fill();
      } else if (lm.kind === 'tugu_pahlawan') {
        // TUGU PAHLAWAN (SURABAYA): Star-shaped red-white ceremonial plaza & fluted towering obelisk!
        ctx.fillStyle = '#6da15a';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.88, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#e2e8f0';
        ctx.beginPath();
        for (let p = 0; p < 10; p++) {
          const rad = p % 2 === 0 ? r * 0.68 : r * 0.36;
          const a = (p / 10) * Math.PI * 2 - Math.PI * 0.5;
          if (p === 0) ctx.moveTo(Math.cos(a) * rad, Math.sin(a) * rad);
          else ctx.lineTo(Math.cos(a) * rad, Math.sin(a) * rad);
        }
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(r * 0.62, r * 0.52);
        ctx.lineTo(r * 0.48, r * 0.62);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = '#f8fafc';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.22, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#dc2626';
        ctx.lineWidth = 0.55;
        ctx.stroke();
      } else if (lm.kind === 'gwk') {
        // PATUNG GARUDA WISNU KENCANA (GWK BALI): Grand sandstone plaza + copper-patina Garuda wings!
        ctx.fillStyle = '#d6c5a3';
        ctx.beginPath();
        ctx.arc(0, 0, r * 0.9, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#a89068';
        ctx.lineWidth = 0.55;
        ctx.strokeRect(-r * 0.56, -r * 0.56, r * 1.12, r * 1.12);
        // Outstretched copper-patina Garuda wings
        ctx.fillStyle = 'rgba(15, 23, 42, 0.24)';
        ctx.beginPath();
        ctx.ellipse(r * 0.1, r * 0.14, r * 0.64, r * 0.26, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#0f766e';
        ctx.beginPath();
        ctx.moveTo(0, -r * 0.24);
        ctx.quadraticCurveTo(r * 0.48, -r * 0.34, r * 0.66, 0.04);
        ctx.quadraticCurveTo(r * 0.34, r * 0.24, 0, r * 0.12);
        ctx.quadraticCurveTo(-r * 0.34, r * 0.24, -r * 0.66, 0.04);
        ctx.quadraticCurveTo(-r * 0.48, -r * 0.34, 0, -r * 0.24);
        ctx.closePath();
        ctx.fill();
        // Golden crown centerpiece
        ctx.fillStyle = '#f59e0b';
        ctx.beginPath();
        ctx.arc(0, -r * 0.04, r * 0.17, 0, Math.PI * 2);
        ctx.fill();
      }

      // Dramatic monument uplighting at dusk/night!
      if (isLit) {
        const g = ctx.createRadialGradient(0, 0, r * 0.1, 0, 0, r * 1.05);
        g.addColorStop(0, isNight ? 'rgba(255, 236, 170, 0.42)' : 'rgba(255, 236, 170, 0.20)');
        g.addColorStop(1, 'rgba(255, 236, 170, 0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(0, 0, r * 1.05, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();
    }
  }

  _drawRoundaboutIslands(ctx, roadGraph, camera = null, uiState = null) {
    const zoom = camera ? camera.zoom : 1.0;
    for (const rb of roadGraph.roundabouts) {
      const spec = computeRoundaboutSpec(rb);
      const innerEdgeOff = spec.innerOffset;
      const kerbOff = spec.kerbInnerOffset;
      const lawnOff = kerbOff - 0.85;
      const style = spec.kerbStyle || 'jakarta';
      const isSelected = uiState && uiState.selectedRoundaboutId === rb.id;

      ctx.save();

      // 1. Subtle grounded shadow just outside central island kerb
      traceRoundaboutClosedContour(ctx, spec, kerbOff + 0.45, zoom);
      ctx.strokeStyle = 'rgba(18, 26, 22, 0.22)';
      ctx.lineWidth = 0.85;
      ctx.stroke();

      if (style === 'mini') {
        // Mountable low-profile mini-roundabout dome (terracotta + reflective white apron)
        traceRoundaboutClosedContour(ctx, spec, kerbOff + 0.15, zoom);
        ctx.fillStyle = '#c85a3a';
        ctx.fill();
        ctx.strokeStyle = '#f8fafc';
        ctx.lineWidth = 0.75;
        ctx.stroke();

        // Inner reflective white center dome
        ctx.save();
        ctx.translate(spec.cx, spec.cy);
        ctx.rotate(spec.rotation);
        ctx.beginPath();
        ctx.ellipse(0, 0, Math.max(1.8, spec.islandRx * 0.48), Math.max(1.8, spec.islandRy * 0.48), 0, 0, Math.PI * 2);
        ctx.fillStyle = '#f1f5f9';
        ctx.fill();
        ctx.restore();
      } else {
        // Outer kerb / kanstin base ring
        traceRoundaboutClosedContour(ctx, spec, kerbOff + 0.15, zoom);
        if (style === 'concrete') {
          ctx.fillStyle = '#cbd5d1';
          ctx.fill();
          ctx.strokeStyle = '#64748b';
          ctx.lineWidth = 0.75;
          ctx.stroke();
        } else if (style === 'garden') {
          ctx.fillStyle = '#d6d3cd';
          ctx.fill();
          ctx.strokeStyle = '#78716c';
          ctx.lineWidth = 0.65;
          ctx.stroke();
        } else {
          // Iconic Jakarta black-and-white painted curb (kanstin hitam-putih Bundaran HI)
          ctx.fillStyle = '#ecefed';
          ctx.fill();
          ctx.strokeStyle = '#262b30';
          ctx.lineWidth = 1.25;
          ctx.setLineDash([2.8, 2.8]);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Inner island surface (manicured lawn or architectural concrete apron)
        const hasLawn = spec.islandRadius > 4.2;
        if (hasLawn) {
          traceRoundaboutClosedContour(ctx, spec, lawnOff, zoom);
          ctx.fillStyle = style === 'concrete' ? '#94a39c' : style === 'garden' ? '#65a858' : '#73b864';
          ctx.fill();
        }

        // Central architectural feature scaled smoothly to circle or oval island
        if (spec.islandRadius > 8.5) {
          ctx.save();
          ctx.translate(spec.cx, spec.cy);
          ctx.rotate(spec.rotation);
          const irx = spec.islandRx;
          const iry = spec.islandRy;

          if (style === 'concrete') {
            // Minimalist modern concrete planter ring + central green strip
            ctx.beginPath();
            ctx.ellipse(0, 0, irx * 0.64, iry * 0.64, 0, 0, Math.PI * 2);
            ctx.fillStyle = '#dbe2df';
            ctx.fill();
            ctx.beginPath();
            ctx.ellipse(0, 0, irx * 0.44, iry * 0.44, 0, 0, Math.PI * 2);
            ctx.fillStyle = '#6eb062';
            ctx.fill();
          } else if (style === 'garden') {
            // Nusantara tropical garden with crossed stone footpaths & central gazebo/flower bed
            ctx.strokeStyle = '#e7e5e4';
            ctx.lineWidth = Math.max(1.2, Math.min(2.4, spec.islandRadius * 0.1));
            ctx.beginPath();
            ctx.moveTo(-irx * 0.78, 0);
            ctx.lineTo(irx * 0.78, 0);
            ctx.moveTo(0, -iry * 0.78);
            ctx.lineTo(0, iry * 0.78);
            ctx.stroke();

            ctx.beginPath();
            ctx.ellipse(0, 0, irx * 0.36, iry * 0.36, 0, 0, Math.PI * 2);
            ctx.fillStyle = '#e7e5e4';
            ctx.fill();
            ctx.beginPath();
            ctx.ellipse(0, 0, irx * 0.24, iry * 0.24, 0, 0, Math.PI * 2);
            ctx.fillStyle = '#f59e0b';
            ctx.fill();
          } else {
            // Jakarta HI stone plaza + turquoise fountain basin + monument pedestal
            ctx.fillStyle = '#dfe4df';
            ctx.beginPath();
            ctx.ellipse(0, 0, irx * 0.58, iry * 0.58, 0, 0, Math.PI * 2);
            ctx.fill();

            ctx.fillStyle = '#7fc2de';
            ctx.beginPath();
            ctx.ellipse(0, 0, irx * 0.45, iry * 0.45, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = 'rgba(255,255,255,0.68)';
            ctx.lineWidth = 0.75;
            ctx.stroke();

            ctx.fillStyle = '#eef2ee';
            ctx.beginPath();
            ctx.ellipse(0, 0, Math.max(1.8, irx * 0.14), Math.max(1.8, iry * 0.14), 0, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        }
      }

      // Live Editor selection highlight ring
      if (isSelected) {
        traceRoundaboutClosedContour(ctx, spec, innerEdgeOff - 0.6, zoom);
        ctx.strokeStyle = '#32d988';
        ctx.lineWidth = Math.max(0.8, 1.8 / Math.max(0.4, zoom));
        ctx.setLineDash([3.2, 2.4]);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.restore();
    }
  }

  _buildJunctionInfo(roadGraph, node, connected, elevation) {
    let maxCarriage = 0;
    let dominantType = 'local';
    let matchColor = '#464d52';
    let hasSidewalk = false;
    let allDirt = connected.length > 0;
    let allPaving = connected.length > 0;
    let allPlainAsphalt = connected.length > 0;
    for (const s of connected) {
      const sp = computeRoadGeometrySpec(s);
      if (sp.carriagewayW >= maxCarriage || s.isRoundabout) {
        if (sp.carriagewayW >= maxCarriage) {
          maxCarriage = sp.carriagewayW;
          dominantType = s.type || 'local';
        }
        matchColor = elevation < 0 ? '#2b3237' : (ROAD_TYPES[s.type] || ROAD_TYPES.local).asphalt;
      }
      if (s.sidewalk) hasSidewalk = true;
      if (s.type !== 'dirt') allDirt = false;
      if (s.type !== 'paving') allPaving = false;
      if (s.type !== 'plain_asphalt') allPlainAsphalt = false;
    }

    const shared = computeJunctionArmSetbacks(roadGraph, node, connected);
    return {
      node,
      arms: shared.arms,
      maxCarriage: shared.maxCarriage,
      dominantType,
      matchColor,
      hasSidewalk,
      isDirtJunction: allDirt && elevation >= 0,
      isPavingJunction: allPaving && elevation >= 0,
      isPlainAsphaltJunction: allPlainAsphalt && elevation >= 0,
      isRoundaboutNode: Boolean(node.roundaboutId),
      isSlipJunction: Boolean(shared.isSlipJunction),
      isSignalized:
        !node.roundaboutId &&
        !shared.isSlipJunction &&
        node.signalMode !== 'priority' &&
        connected.length >= 3 &&
        (!(allDirt || allPaving || allPlainAsphalt) || node.signalMode === 'manual'),
    };
  }

  _traceJunctionFilletPoly(ctx, jInfo, widthKey) {
    const { node, arms } = jInfo;
    ctx.beginPath();
    for (let i = 0; i < arms.length; i++) {
      const a = arms[i];
      const b = arms[(i + 1) % arms.length];
      const hwA = a[widthKey];
      const hwB = b[widthKey];
      let delta = b.angle - a.angle;
      if (delta <= 0) delta += Math.PI * 2;

      const pA = {
        x: node.x + a.dir.x * a.setback + a.norm.x * hwA,
        y: node.y + a.dir.y * a.setback + a.norm.y * hwA,
      };
      const pB = {
        x: node.x + b.dir.x * b.setback - b.norm.x * hwB,
        y: node.y + b.dir.y * b.setback - b.norm.y * hwB,
      };

      if (i === 0) ctx.moveTo(pA.x, pA.y);
      else ctx.lineTo(pA.x, pA.y);

      if (Math.abs(delta - Math.PI) < 0.24) {
        ctx.lineTo(pB.x, pB.y);
      } else {
        const ctrlPt = this._computeCurbFilletCtrl(pA, a.dir, pB, b.dir, node, Math.max(a.setback, b.setback));
        ctx.quadraticCurveTo(ctrlPt.x, ctrlPt.y, pB.x, pB.y);
      }
    }
    ctx.closePath();
  }

  _drawJunctionEdgeCurves(ctx, jInfo, roadGraph = null) {
    const { node, arms } = jInfo;
    ctx.save();

    // Precision tangent-matched Cubic Bezier bell-mouth flare for Roundabout approach mouths!
    if (jInfo.isRoundaboutNode && roadGraph) {
      const rb = roadGraph.roundabouts.find((r) => r.id === node.roundaboutId);
      if (rb) {
        const rbSpec = computeRoundaboutSpec(rb);
        const outerKerbColor = rbSpec.kerbStyle === 'concrete' ? '#b8c2be' : rbSpec.kerbStyle === 'garden' ? '#c6c2bc' : '#d8deda';
        const baseTheta = worldToRoundaboutTheta(rbSpec, node.x, node.y);
        const effR = Math.max(12, Math.hypot(
          Math.cos(baseTheta) * (rbSpec.rx + rbSpec.halfC),
          Math.sin(baseTheta) * (rbSpec.ry + rbSpec.halfC)
        ));

        for (const arm of arms) {
          if (arm.isRoundabout) continue;
          const halfGapRad = Math.min(0.48, (arm.halfC + 4.4) / effR);

          // Determine which side of the approach (+norm vs -norm) corresponds to +theta vs -theta on the ring
          const pPos = evalRoundaboutParam(rbSpec, baseTheta + halfGapRad, rbSpec.outerOffset);
          const pNeg = evalRoundaboutParam(rbSpec, baseTheta - halfGapRad, rbSpec.outerOffset);
          const appPos = {
            x: node.x + arm.dir.x * arm.setback + arm.norm.x * arm.halfC,
            y: node.y + arm.dir.y * arm.setback + arm.norm.y * arm.halfC,
          };
          const appNeg = {
            x: node.x + arm.dir.x * arm.setback - arm.norm.x * arm.halfC,
            y: node.y + arm.dir.y * arm.setback - arm.norm.y * arm.halfC,
          };

          // Match closest side pairs cleanly (works for any arm angle, 1-way or 2-way, circular or oval!)
          const dDirect = Math.hypot(appPos.x - pPos.x, appPos.y - pPos.y) + Math.hypot(appNeg.x - pNeg.x, appNeg.y - pNeg.y);
          const dCross = Math.hypot(appPos.x - pNeg.x, appPos.y - pNeg.y) + Math.hypot(appNeg.x - pPos.x, appNeg.y - pPos.y);
          const pairs = dDirect <= dCross
            ? [
                { app: appPos, ring: pPos, thSign: 1, normSign: 1 },
                { app: appNeg, ring: pNeg, thSign: -1, normSign: -1 },
              ]
            : [
                { app: appPos, ring: pNeg, thSign: -1, normSign: 1 },
                { app: appNeg, ring: pPos, thSign: 1, normSign: -1 },
              ];

          for (const pr of pairs) {
            const drawSmoothFlare = (appPt, ringPt, strokeColor, lineW) => {
              const chord = Math.hypot(ringPt.x - appPt.x, ringPt.y - appPt.y);
              const hLen = Math.min(chord * 0.44, 6.2);
              // Approach tangent points inward toward roundabout (-arm.dir)
              const c1 = { x: appPt.x - arm.dir.x * hLen, y: appPt.y - arm.dir.y * hLen };
              // Ring tangent points back toward mouth (-thSign * ring.t)
              const c2 = { x: ringPt.x - pr.thSign * ringPt.tx * hLen, y: ringPt.y - pr.thSign * ringPt.ty * hLen };
              ctx.beginPath();
              ctx.moveTo(appPt.x, appPt.y);
              ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, ringPt.x, ringPt.y);
              ctx.strokeStyle = strokeColor;
              ctx.lineWidth = lineW;
              ctx.stroke();
            };

            // 1. Outer kerb rim flare
            const ringKerb = evalRoundaboutParam(rbSpec, baseTheta + pr.thSign * halfGapRad, rbSpec.kerbOuterOffset);
            const appKerb = {
              x: node.x + arm.dir.x * arm.setback + arm.norm.x * (arm.halfP + 0.15) * pr.normSign,
              y: node.y + arm.dir.y * arm.setback + arm.norm.y * (arm.halfP + 0.15) * pr.normSign,
            };
            drawSmoothFlare(appKerb, ringKerb, outerKerbColor, 0.62);

            // 2. Crisp white road outer edge flare (joins seamlessly with _drawJakartaRoundaboutMarkings!)
            drawSmoothFlare(pr.app, pr.ring, 'rgba(244, 247, 245, 0.92)', 0.36);
          }
        }
        ctx.restore();
        return;
      }
    }

    if (jInfo.isDirtJunction || jInfo.isPlainAsphaltJunction) {
      ctx.restore();
      return;
    }

    ctx.strokeStyle = jInfo.isPavingJunction ? 'rgba(216, 222, 218, 0.85)' : 'rgba(236, 240, 237, 0.90)';
    ctx.lineWidth = jInfo.isPavingJunction ? 0.42 : 0.35;
    for (let i = 0; i < arms.length; i++) {
      const a = arms[i];
      const b = arms[(i + 1) % arms.length];
      // Skip inner roundabout curb edge (central island sits flush there)
      if (a.isRoundabout && b.isRoundabout) continue;
      // On Slip Road merge/branch nodes, keep main road's opposite edge clean & continuous (draw only slip-to-main curves!)
      if (jInfo.isSlipJunction && !a.seg.isSlipRoad && !b.seg.isSlipRoad) continue;
      let delta = b.angle - a.angle;
      if (delta <= 0) delta += Math.PI * 2;

      const pA = {
        x: node.x + a.dir.x * a.setback + a.norm.x * a.halfC,
        y: node.y + a.dir.y * a.setback + a.norm.y * a.halfC,
      };
      const pB = {
        x: node.x + b.dir.x * b.setback - b.norm.x * b.halfC,
        y: node.y + b.dir.y * b.setback - b.norm.y * b.halfC,
      };

      ctx.beginPath();
      ctx.moveTo(pA.x, pA.y);
      if (Math.abs(delta - Math.PI) < 0.24) {
        ctx.lineTo(pB.x, pB.y);
      } else {
        const ctrlPt = this._computeCurbFilletCtrl(pA, a.dir, pB, b.dir, node, Math.max(a.setback, b.setback));
        ctx.quadraticCurveTo(ctrlPt.x, ctrlPt.y, pB.x, pB.y);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  _traceSubQuad(ctx, p0, p1, p2, tStart, tEnd) {
    if (tStart <= 0.0005 && tEnd >= 0.9995) {
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.quadraticCurveTo(p1.x, p1.y, p2.x, p2.y);
      return;
    }
    const q0 = quadPoint(p0, p1, p2, tStart);
    const q2 = quadPoint(p0, p1, p2, tEnd);
    const dt = tEnd - tStart;
    const dx = (1 - tStart) * (p1.x - p0.x) + tStart * (p2.x - p1.x);
    const dy = (1 - tStart) * (p1.y - p0.y) + tStart * (p2.y - p1.y);
    const q1 = { x: q0.x + dt * dx, y: q0.y + dt * dy };
    ctx.beginPath();
    ctx.moveTo(q0.x, q0.y);
    ctx.quadraticCurveTo(q1.x, q1.y, q2.x, q2.y);
  }

  _buildBendInfo(roadGraph, node, connected, elevation) {
    if (connected.length !== 2) return null;
    const trans = computeBottleneckTransition(roadGraph, node, connected);
    if (!trans) return null;

    const s0 = trans.sA;
    const s1 = trans.sB;
    const n0a = roadGraph.nodes.get(s0.n0);
    const n1a = roadGraph.nodes.get(s0.n1);
    const n0b = roadGraph.nodes.get(s1.n0);
    const n1b = roadGraph.nodes.get(s1.n1);
    if (!n0a || !n1a || !n0b || !n1b) return null;

    const isStartA = s0.n0 === node.id;
    const isStartB = s1.n0 === node.id;

    const makeArm = (seg, n0, n1, isStart, spec, approxLen, armSetback) => {
      const tTrim = Math.min(0.42, armSetback / approxLen);
      const tEval = isStart ? tTrim : 1 - tTrim;
      const pTrim = quadPoint(n0, seg.ctrl, n1, tEval);
      const tan = quadTangent(n0, seg.ctrl, n1, tEval);
      const dir = isStart ? tan : { x: -tan.x, y: -tan.y };
      const norm = { x: -dir.y, y: dir.x };
      const preset = ROAD_TYPES[seg.type] || ROAD_TYPES.local;
      return {
        seg,
        spec,
        preset,
        isStart,
        approxLen,
        tTrim,
        trimMeters: tTrim * approxLen,
        pTrim,
        dir,
        norm,
        halfC: spec.carriagewayW * 0.5,
        halfP: spec.pavedW * 0.5,
        halfT: spec.totalW * 0.5,
        halfOuter: (spec.totalW + (seg.barrier ? 1.4 : 0)) * 0.5,
      };
    };

    const armA = makeArm(s0, n0a, n1a, isStartA, trans.spA, trans.lenA, trans.setbackA);
    const armB = makeArm(s1, n0b, n1b, isStartB, trans.spB, trans.lenB, trans.setbackB);
    const matchColor =
      elevation < 0
        ? '#2b3237'
        : trans.spA.pavedW >= trans.spB.pavedW
          ? armA.preset.asphalt
          : armB.preset.asphalt;
    const isDirtBend = s0.type === 'dirt' && s1.type === 'dirt' && elevation >= 0;
    const isPavingBend = s0.type === 'paving' && s1.type === 'paving' && elevation >= 0;
    const isPlainAsphaltBend = s0.type === 'plain_asphalt' && s1.type === 'plain_asphalt' && elevation >= 0;
    const sidewalkColor =
      elevation < 0
        ? '#1d2226'
        : isDirtBend
          ? null
          : isPavingBend
            ? (s0.sidewalk || s1.sidewalk ? '#d6dcd8' : '#788086')
            : isPlainAsphaltBend
              ? (s0.sidewalk || s1.sidewalk ? '#c7ccc7' : '#20252a')
              : s0.sidewalk || s1.sidewalk
                ? '#c7ccc7'
                : '#32383c';

    return {
      node,
      armA,
      armB,
      setback: trans.setback,
      theta: trans.theta,
      isBottleneck: trans.isBottleneck,
      isStraight: trans.isStraight,
      wideSegId: trans.wideSegId,
      narrowSegId: trans.narrowSegId,
      widthDiff: trans.widthDiff,
      laneDiff: trans.laneDiff,
      matchColor,
      sidewalkColor,
      hasSidewalk: Boolean(s0.sidewalk || s1.sidewalk),
      isDirtBend,
      isPavingBend,
      isPlainAsphaltBend,
    };
  }

  _computeBendOffsetCtrl(armA, armB, offA, offB, node, maxReach, isStraight = false) {
    const pA = {
      x: armA.pTrim.x + armA.norm.x * offA,
      y: armA.pTrim.y + armA.norm.y * offA,
    };
    const pB = {
      x: armB.pTrim.x - armB.norm.x * offB,
      y: armB.pTrim.y - armB.norm.y * offB,
    };
    const chordLen = Math.hypot(pB.x - pA.x, pB.y - pA.y);

    // For straight / nearly-straight bottleneck funnels, use true C1-continuous Cubic Bezier S-curve!
    if (isStraight) {
      const h = Math.min(Math.max(chordLen * 0.44, 2.0), 22);
      return {
        isCubic: true,
        pA,
        pB,
        c1: { x: pA.x - armA.dir.x * h, y: pA.y - armA.dir.y * h },
        c2: { x: pB.x - armB.dir.x * h, y: pB.y - armB.dir.y * h },
        ctrl: { x: (pA.x + pB.x) * 0.5, y: (pA.y + pB.y) * 0.5 },
      };
    }

    const dAx = -armA.dir.x;
    const dAy = -armA.dir.y;
    const dBx = -armB.dir.x;
    const dBy = -armB.dir.y;
    const denom = dAx * dBy - dAy * dBx;
    if (Math.abs(denom) > 0.05) {
      const dx = pB.x - pA.x;
      const dy = pB.y - pA.y;
      const t = (dx * dBy - dy * dBx) / denom;
      if (t > 0 && t < maxReach * 2.6) {
        return { isCubic: false, pA, pB, ctrl: { x: pA.x + dAx * t, y: pA.y + dAy * t } };
      }
    }
    const midX = (pA.x + pB.x) * 0.5;
    const midY = (pA.y + pB.y) * 0.5;
    return {
      isCubic: false,
      pA,
      pB,
      ctrl: {
        x: midX * 0.72 + node.x * 0.28,
        y: midY * 0.72 + node.y * 0.28,
      },
    };
  }

  _traceBendFilletPoly(ctx, bendInfo, widthKey) {
    const { node, armA, armB, setback, isStraight } = bendInfo;
    const hwA = armA[widthKey];
    const hwB = armB[widthKey];
    const lap = 0.35; // Tiny overlap onto butt-capped segment end eliminates antialiasing seams

    const side1 = this._computeBendOffsetCtrl(armA, armB, hwA, hwB, node, setback + Math.max(hwA, hwB), isStraight);
    const side2 = this._computeBendOffsetCtrl(armA, armB, -hwA, -hwB, node, setback + Math.max(hwA, hwB), isStraight);

    const pA1Ext = { x: side1.pA.x + armA.dir.x * lap, y: side1.pA.y + armA.dir.y * lap };
    const pB1Ext = { x: side1.pB.x + armB.dir.x * lap, y: side1.pB.y + armB.dir.y * lap };
    const pB2Ext = { x: side2.pB.x + armB.dir.x * lap, y: side2.pB.y + armB.dir.y * lap };
    const pA2Ext = { x: side2.pA.x + armA.dir.x * lap, y: side2.pA.y + armA.dir.y * lap };

    ctx.beginPath();
    ctx.moveTo(pA1Ext.x, pA1Ext.y);
    ctx.lineTo(side1.pA.x, side1.pA.y);
    if (side1.isCubic) {
      ctx.bezierCurveTo(side1.c1.x, side1.c1.y, side1.c2.x, side1.c2.y, side1.pB.x, side1.pB.y);
    } else {
      ctx.quadraticCurveTo(side1.ctrl.x, side1.ctrl.y, side1.pB.x, side1.pB.y);
    }
    ctx.lineTo(pB1Ext.x, pB1Ext.y);
    ctx.lineTo(pB2Ext.x, pB2Ext.y);
    ctx.lineTo(side2.pB.x, side2.pB.y);
    if (side2.isCubic) {
      ctx.bezierCurveTo(side2.c2.x, side2.c2.y, side2.c1.x, side2.c1.y, side2.pA.x, side2.pA.y);
    } else {
      ctx.quadraticCurveTo(side2.ctrl.x, side2.ctrl.y, side2.pA.x, side2.pA.y);
    }
    ctx.lineTo(pA2Ext.x, pA2Ext.y);
    ctx.closePath();
  }

  _drawBendMarkings(ctx, bendInfo, elevation) {
    const { node, armA, armB, setback, isBottleneck, isStraight } = bendInfo;
    const maxReach = setback + Math.max(armA.halfT, armB.halfT);

    const evalCurvePt = (c, t) => {
      const mt = 1 - t;
      if (c.isCubic) {
        return {
          x: mt * mt * mt * c.pA.x + 3 * mt * mt * t * c.c1.x + 3 * mt * t * t * c.c2.x + t * t * t * c.pB.x,
          y: mt * mt * mt * c.pA.y + 3 * mt * mt * t * c.c1.y + 3 * mt * t * t * c.c2.y + t * t * t * c.pB.y,
        };
      }
      return {
        x: mt * mt * c.pA.x + 2 * mt * t * c.ctrl.x + t * t * c.pB.x,
        y: mt * mt * c.pA.y + 2 * mt * t * c.ctrl.y + t * t * c.pB.y,
      };
    };

    const strokeCurve = (offA, offB, style, width, dash = []) => {
      const c = this._computeBendOffsetCtrl(armA, armB, offA, offB, node, maxReach, isStraight);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(c.pA.x, c.pA.y);
      if (c.isCubic) {
        ctx.bezierCurveTo(c.c1.x, c.c1.y, c.c2.x, c.c2.y, c.pB.x, c.pB.y);
      } else {
        ctx.quadraticCurveTo(c.ctrl.x, c.ctrl.y, c.pB.x, c.pB.y);
      }
      ctx.strokeStyle = style;
      ctx.lineWidth = width;
      ctx.lineCap = 'butt';
      ctx.setLineDash(dash);
      ctx.stroke();
      ctx.restore();
      return c;
    };

    // Road-type-specific bend curves: NO center road markings on dirt, paving, or plain_asphalt!
    if (bendInfo.isDirtBend) {
      const lanesA = armA.spec.laneOffsets;
      const lanesB = armB.spec.laneOffsets;
      const count = Math.min(lanesA.length, lanesB.length);
      for (let i = 0; i < count; i++) {
        const offA = lanesA[i].offset * (armA.isStart ? 1 : -1);
        const offB = lanesB[i].offset * (armB.isStart ? -1 : 1);
        strokeCurve(offA - 0.62, offB - 0.62, 'rgba(98, 72, 44, 0.34)', 0.44);
        strokeCurve(offA + 0.62, offB + 0.62, 'rgba(98, 72, 44, 0.34)', 0.44);
      }
      if (armA.seg.barrier && armB.seg.barrier) {
        strokeCurve(armA.halfP, armB.halfP, '#92795e', 0.55);
        strokeCurve(-armA.halfP, -armB.halfP, '#92795e', 0.55);
      }
      return;
    }

    if (bendInfo.isPlainAsphaltBend) {
      if (armA.seg.barrier && armB.seg.barrier) {
        strokeCurve(armA.halfP, armB.halfP, '#d2d7d4', 0.65);
        strokeCurve(-armA.halfP, -armB.halfP, '#d2d7d4', 0.65);
      }
      return;
    }

    if (bendInfo.isPavingBend) {
      // Crisp curved concrete kerb borders matching main paving road, ZERO center line!
      strokeCurve(armA.halfC, armB.halfC, '#d8deda', 0.48);
      strokeCurve(-armA.halfC, -armB.halfC, '#d8deda', 0.48);
      strokeCurve(armA.halfC - 0.32, armB.halfC - 0.32, 'rgba(64, 72, 78, 0.38)', 0.18);
      strokeCurve(-armA.halfC + 0.32, -armB.halfC + 0.32, 'rgba(64, 72, 78, 0.38)', 0.18);
      if (armA.seg.barrier && armB.seg.barrier) {
        strokeCurve(armA.halfP, armB.halfP, '#d2d7d4', 0.65);
        strokeCurve(-armA.halfP, -armB.halfP, '#d2d7d4', 0.65);
      }
      return;
    }

    // 1. Bottleneck Gore Chevron Hatching (Marka Serong Penyatuan Lajur) on narrowing shoulder wedges
    if (isBottleneck && Math.abs(armA.halfC - armB.halfC) >= 1.5) {
      const aWider = armA.halfC > armB.halfC;
      for (const sideSign of [-1, 1]) {
        const outerC = this._computeBendOffsetCtrl(
          armA,
          armB,
          sideSign * armA.halfC,
          sideSign * armB.halfC,
          node,
          maxReach,
          isStraight
        );
        // Inner taper guide sits ~1.6m inside the outer edge on the wider side, converging flush to narrow edge
        const innerOffA = sideSign * (aWider ? Math.max(armB.halfC, armA.halfC - 2.1) : armA.halfC);
        const innerOffB = sideSign * (aWider ? armB.halfC : Math.max(armA.halfC, armB.halfC - 2.1));
        const innerC = this._computeBendOffsetCtrl(armA, armB, innerOffA, innerOffB, node, maxReach, isStraight);

        ctx.save();
        ctx.strokeStyle = 'rgba(248, 224, 128, 0.52)';
        ctx.lineWidth = 0.42;
        const chevCount = 6;
        for (let k = 1; k < chevCount; k++) {
          const t0 = aWider ? k / (chevCount + 1) * 0.72 : 1 - (k / (chevCount + 1)) * 0.72;
          const t1 = Math.max(0.03, Math.min(0.97, t0 + (aWider ? 0.08 : -0.08)));
          const pOut = evalCurvePt(outerC, t0);
          const pIn = evalCurvePt(innerC, t1);
          if (Math.hypot(pOut.x - pIn.x, pOut.y - pIn.y) > 0.55) {
            ctx.beginPath();
            ctx.moveTo(pOut.x, pOut.y);
            ctx.lineTo(pIn.x, pIn.y);
            ctx.stroke();
          }
        }
        ctx.restore();
      }
    }

    // 2. Continuous curved outer solid edge lines (smooth S-curve on bottlenecks!)
    const edgeColor = armA.preset.edgeColor || 'rgba(236, 240, 237, 0.88)';
    strokeCurve(armA.halfC, armB.halfC, edgeColor, 0.38);
    strokeCurve(-armA.halfC, -armB.halfC, edgeColor, 0.38);

    // 3. Continuous curved guardrails / barriers
    if (armA.seg.barrier && armB.seg.barrier) {
      strokeCurve(armA.halfP, armB.halfP, '#d2d7d4', 0.65);
      strokeCurve(-armA.halfP, -armB.halfP, '#d2d7d4', 0.65);
    }

    // 4. Centerline & internal lane dividers (aligned from centerline outward so continuing lanes stay clean!)
    const getDividers = (arm, flip) => {
      const list = [];
      const lanes = arm.spec.laneOffsets;
      for (let i = 0; i < lanes.length - 1; i++) {
        const l1 = lanes[i];
        const l2 = lanes[i + 1];
        const rawMid = (l1.offset + l2.offset) * 0.5;
        const sign = (arm.isStart ? 1 : -1) * (flip ? -1 : 1);
        list.push({
          off: rawMid * sign,
          isCenter: l1.dir !== l2.dir,
          skipMedian: l1.dir !== l2.dir && arm.spec.hasMedian,
        });
      }
      return list.sort((x, y) => x.off - y.off);
    };

    const divA = getDividers(armA, false);
    const divB = getDividers(armB, true);

    const centerA = divA.find((d) => d.isCenter && !d.skipMedian);
    const centerB = divB.find((d) => d.isCenter && !d.skipMedian);
    const medOffA = armA.spec.hasMedian && armA.spec.medianOffset !== null ? armA.spec.medianOffset * (armA.isStart ? 1 : -1) : null;
    const medOffB = armB.spec.hasMedian && armB.spec.medianOffset !== null ? armB.spec.medianOffset * (armB.isStart ? -1 : 1) : null;

    if (centerA && centerB) {
      strokeCurve(centerA.off - 0.32, centerB.off - 0.32, '#f2c14e', 0.28);
      strokeCurve(centerA.off + 0.32, centerB.off + 0.32, '#f2c14e', 0.28);
    } else if ((centerA && medOffB !== null) || (centerB && medOffA !== null)) {
      // Transition between non-median double-yellow centerline and raised avenue median!
      const cOffA = centerA ? centerA.off : medOffA;
      const cOffB = centerB ? centerB.off : medOffB;
      strokeCurve(cOffA - 0.28, cOffB - 0.28, '#f2c14e', 0.26);
      strokeCurve(cOffA + 0.28, cOffB + 0.28, '#f2c14e', 0.26);
    }

    // Separate dashed lane dividers by side of centerline (neg < 0 vs pos > 0) and align from centerline OUTWARD
    const dashA = divA.filter((d) => !d.isCenter);
    const dashB = divB.filter((d) => !d.isCenter);
    const splitSides = (arr) => ({
      neg: arr.filter((d) => d.off < -0.05).sort((a, b) => b.off - a.off), // closest to center first
      pos: arr.filter((d) => d.off > 0.05).sort((a, b) => a.off - b.off),  // closest to center first
    });
    const sidesA = splitSides(dashA);
    const sidesB = splitSides(dashB);

    for (const sideKey of ['neg', 'pos']) {
      const arrA = sidesA[sideKey];
      const arrB = sidesB[sideKey];
      const pairCount = Math.min(arrA.length, arrB.length);
      for (let i = 0; i < pairCount; i++) {
        strokeCurve(arrA[i].off, arrB[i].off, 'rgba(244, 246, 244, 0.85)', 0.24, [3.2, 3.6]);
      }
      // Extra dropping lane divider(s) on wider side: taper smoothly for ~55% of bottleneck as short merge dashes!
      if (isBottleneck && arrA.length !== arrB.length) {
        const widerA = arrA.length > arrB.length;
        const extraArr = widerA ? arrA.slice(pairCount) : arrB.slice(pairCount);
        const targetEdge = widerA
          ? (sideKey === 'neg' ? -armB.halfC + 0.9 : armB.halfC - 0.9)
          : (sideKey === 'neg' ? -armA.halfC + 0.9 : armA.halfC - 0.9);
        for (const extraDiv of extraArr) {
          const c = this._computeBendOffsetCtrl(
            armA,
            armB,
            widerA ? extraDiv.off : targetEdge,
            widerA ? targetEdge : extraDiv.off,
            node,
            maxReach,
            isStraight
          );
          ctx.save();
          ctx.beginPath();
          const tStart = widerA ? 0.0 : 0.42;
          const tEnd = widerA ? 0.58 : 1.0;
          const steps = 10;
          for (let s = 0; s <= steps; s++) {
            const pt = evalCurvePt(c, tStart + (tEnd - tStart) * (s / steps));
            if (s === 0) ctx.moveTo(pt.x, pt.y);
            else ctx.lineTo(pt.x, pt.y);
          }
          ctx.strokeStyle = 'rgba(248, 250, 248, 0.78)';
          ctx.lineWidth = 0.24;
          ctx.setLineDash([1.6, 1.8]);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // 5. Continuous curved raised median OR smooth tapered bullnose median transition
    if (medOffA !== null && medOffB !== null) {
      const medW = (armA.spec.medianW + armB.spec.medianW) * 0.5;
      const mStyle = armA.seg.medianStyle || (armA.seg.type === 'toll' ? 'concrete' : 'trees');
      if (mStyle === 'concrete') {
        strokeCurve(medOffA, medOffB, '#889194', medW);
        strokeCurve(medOffA, medOffB, '#bec5c7', Math.max(0.6, medW - 0.5));
        strokeCurve(medOffA, medOffB, '#dce2e4', Math.max(0.3, medW * 0.25));
      } else if (mStyle === 'lamps') {
        strokeCurve(medOffA, medOffB, '#c8ceca', medW);
        strokeCurve(medOffA, medOffB, '#9da6a1', Math.max(0.55, medW - 0.6));
      } else {
        strokeCurve(medOffA, medOffB, '#c9cfc9', medW);
        strokeCurve(medOffA, medOffB, '#639e56', Math.max(0.5, medW - 0.6));
      }
    } else if (medOffA !== null || medOffB !== null) {
      // One side has a raised median, the other doesn't -> draw clean tapered bullnose island!
      const medArm = medOffA !== null ? armA : armB;
      const mOff = medOffA !== null ? medOffA : -medOffB;
      const medW = medArm.spec.medianW || 2.0;
      const basePt = {
        x: medArm.pTrim.x + medArm.norm.x * mOff,
        y: medArm.pTrim.y + medArm.norm.y * mOff,
      };
      const tipLen = Math.min(8.5, medArm.trimMeters * 0.55);
      const ang = Math.atan2(-medArm.dir.y, -medArm.dir.x);
      ctx.save();
      ctx.translate(basePt.x, basePt.y);
      ctx.rotate(ang);
      ctx.beginPath();
      ctx.moveTo(-0.3, -medW * 0.5);
      ctx.quadraticCurveTo(tipLen * 0.65, -medW * 0.36, tipLen, 0);
      ctx.quadraticCurveTo(tipLen * 0.65, medW * 0.36, -0.3, medW * 0.5);
      ctx.closePath();
      ctx.fillStyle = '#c8ceca';
      ctx.fill();
      ctx.strokeStyle = '#f2c14e';
      ctx.lineWidth = 0.38;
      ctx.stroke();
      ctx.restore();
    }

    // 6. Indonesian Curved White Lane-Drop Merge Arrows (Panah Penyatuan Lajur) on narrowing outer lane(s)
    if (isBottleneck && bendInfo.laneDiff >= 1) {
      const drawMergeArrowsForArm = (inArm, outArm) => {
        const inToward = inArm.spec.laneOffsets.filter((l) => (inArm.isStart ? l.dir === -1 : l.dir === 1));
        const outAway = outArm.spec.laneOffsets.filter((l) => (outArm.isStart ? l.dir === 1 : l.dir === -1));
        if (inToward.length <= outAway.length || outAway.length === 0) return;

        // Sort outer-to-inner (0 = leftmost kerbside dropping lane)
        inToward.sort((a, b) => (a.dir >= 0 ? a.index - b.index : b.index - a.index));
        const droppedCount = inToward.length - outAway.length;
        const travelAng = Math.atan2(-inArm.dir.y, -inArm.dir.x);

        for (let i = 0; i < droppedCount; i++) {
          const laneSpec = inToward[i];
          const off = laneSpec.offset * (inArm.isStart ? 1 : -1);
          // Place crisp curved merge arrow right inside the bottleneck entry!
          const ax = inArm.pTrim.x + inArm.norm.x * off - inArm.dir.x * 3.8;
          const ay = inArm.pTrim.y + inArm.norm.y * off - inArm.dir.y * 3.8;
          ctx.save();
          ctx.translate(ax, ay);
          ctx.rotate(travelAng);
          ctx.strokeStyle = 'rgba(250, 252, 250, 0.92)';
          ctx.fillStyle = 'rgba(250, 252, 250, 0.92)';
          ctx.lineWidth = 0.52;
          ctx.lineCap = 'round';
          // Curved shaft veering smoothly RIGHT (inward toward surviving inner lane in LHT!)
          ctx.beginPath();
          ctx.moveTo(-2.4, -0.3);
          ctx.quadraticCurveTo(0.2, -0.2, 1.5, 1.05);
          ctx.stroke();
          // Crisp triangular arrowhead
          ctx.beginPath();
          ctx.moveTo(2.4, 1.75);
          ctx.lineTo(0.85, 1.45);
          ctx.lineTo(1.75, 0.25);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
      };

      drawMergeArrowsForArm(armA, armB);
      drawMergeArrowsForArm(armB, armA);
    }

    // 7. Clean Modern Bottleneck Style UI Capsule (e.g. "6L ⇄ 2L") beside genuine lane-count transitions
    if (isBottleneck && bendInfo.laneDiff >= 1 && elevation >= 0) {
      const wideArm = armA.spec.lanes >= armB.spec.lanes ? armA : armB;
      const narrowArm = wideArm === armA ? armB : armA;
      const midX = (armA.pTrim.x + armB.pTrim.x) * 0.5;
      const midY = (armA.pTrim.y + armB.pTrim.y) * 0.5;
      const badgeDist = wideArm.halfOuter + 6.2;
      const bx = midX - wideArm.norm.x * badgeDist;
      const by = midY - wideArm.norm.y * badgeDist;
      const label = `${wideArm.spec.lanes}L ⇄ ${narrowArm.spec.lanes}L`;

      ctx.save();
      ctx.font = '700 4.0px "Plus Jakarta Sans", sans-serif';
      const tw = ctx.measureText(label).width;
      const pw = tw + 6.8;
      const ph = 6.6;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
      this._roundRect(ctx, bx - pw * 0.5, by - ph * 0.5, pw, ph, 3.3);
      ctx.fill();
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.88)';
      ctx.lineWidth = 0.55;
      ctx.stroke();

      // Tiny bottleneck funnel icon dot
      ctx.fillStyle = '#f59e0b';
      ctx.beginPath();
      ctx.arc(bx - pw * 0.5 + 2.5, by, 1.15, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#f8fafc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, bx + 1.1, by + 0.2);
      ctx.restore();
    }

    // 8. Underpass subtle dashed roof edge
    if (elevation < 0) {
      strokeCurve(armA.halfT, armB.halfT, 'rgba(255,255,255,0.45)', 0.5, [4, 4]);
      strokeCurve(-armA.halfT, -armB.halfT, 'rgba(255,255,255,0.45)', 0.5, [4, 4]);
    }
  }

  /**
   * Returns true when the Underground X-Ray View should reveal buried underpasses (-1 / -2):
   * Active while editing/deleting/upgrading roads OR while actively drawing an underpass!
   */
  _isUndergroundViewActive(uiState) {
    if (!uiState) return false;
    const tool = uiState.tool;
    if (tool === 'select' || tool === 'delete' || tool === 'upgrade') return true;
    const isBuildingUnderground =
      (tool === 'straight' || tool === 'curve') &&
      Boolean(uiState.buildStart) &&
      ((uiState.buildConfig?.elevation || 0) < 0 || uiState.buildConfig?.type === 'underpass');
    if (isBuildingUnderground) return true;
    if (tool === 'slip' && uiState.slipStartAnchor && (uiState.slipStartAnchor.elevation || 0) < 0) return true;
    return false;
  }

  /**
   * Modern 2D Architectural Cut-and-Cover Underpass Ramp (Surface Approach 0 -> -0.45):
   * Draws tapered precast concrete retaining walls, unbroken road asphalt & markings,
   * and realistic 2D recessed-depth descent shading leading smoothly into the portal canopy.
   */
  _drawOpenUnderpassRamps(ctx, roadGraph, uiState) {
    ctx.save();
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    for (const seg of roadGraph.segments.values()) {
      const el = roadGraph.getSegmentElevations(seg);
      if (!el.isSloped || el.minE >= 0 || el.maxE < 0) continue;
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;

      const tCross = (-0.45 - el.e0) / (el.e1 - el.e0);
      if (tCross <= 0.04 || tCross >= 0.96) continue;
      // Order [tSurface -> tPortal] so t=0 is surface (elev 0) and t=1 is tunnel portal (elev -0.45)
      const isStartSurface = el.e0 >= 0;
      const tStart = isStartSurface ? 0 : tCross;
      const tEnd = isStartSurface ? tCross : 1;

      const spec = computeRoadGeometrySpec(seg);
      const preset = ROAD_TYPES[seg.type] || ROAD_TYPES.local;
      const halfP = spec.pavedW * 0.5;
      const halfC = spec.carriagewayW * 0.5;
      const wallOuter = halfP + 1.45;
      const steps = 12;

      // Sample curve points & unit normals from surface (0) to portal (1)
      const pts = [];
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const t = isStartSurface ? tStart + (tEnd - tStart) * u : tEnd - (tEnd - tStart) * u;
        const p = quadPoint(n0, seg.ctrl, n1, t);
        const n = quadNormal(n0, seg.ctrl, n1, t);
        pts.push({ x: p.x, y: p.y, nx: n.x, ny: n.y, u });
      }

      // 1. Soft outer earth embankment border hugging the retaining walls
      this._traceSubQuad(ctx, n0, seg.ctrl, n1, tStart, tEnd);
      ctx.strokeStyle = 'rgba(72, 86, 76, 0.22)';
      ctx.lineWidth = wallOuter * 2 + 2.2;
      ctx.stroke();

      // 2. Road asphalt body (matches connected ground road width & color seamlessly!)
      this._traceSubQuad(ctx, n0, seg.ctrl, n1, tStart, tEnd);
      ctx.strokeStyle = preset.asphalt;
      ctx.lineWidth = spec.pavedW;
      ctx.stroke();

      // 3. Full road markings continuing unbroken down the ramp into the tunnel mouth
      const traceOffset = (off) => {
        ctx.beginPath();
        for (let i = 0; i <= steps; i++) {
          const x = pts[i].x + pts[i].nx * off;
          const y = pts[i].y + pts[i].ny * off;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
      };
      // Outer crisp white edge lines
      ctx.strokeStyle = preset.edgeColor || 'rgba(244, 247, 245, 0.90)';
      ctx.lineWidth = 0.34;
      traceOffset(-halfC);
      ctx.stroke();
      traceOffset(halfC);
      ctx.stroke();

      // Internal lane dividers (double yellow for opposing, dashed white for same-dir)
      for (let i = 0; i < spec.laneOffsets.length - 1; i++) {
        const lA = spec.laneOffsets[i];
        const lB = spec.laneOffsets[i + 1];
        const midOff = (lA.offset + lB.offset) * 0.5;
        if (lA.dir !== lB.dir) {
          ctx.strokeStyle = '#f2c14e';
          ctx.lineWidth = 0.26;
          traceOffset(midOff - 0.30);
          ctx.stroke();
          traceOffset(midOff + 0.30);
          ctx.stroke();
        } else {
          ctx.strokeStyle = 'rgba(244, 246, 244, 0.85)';
          ctx.lineWidth = 0.24;
          ctx.setLineDash([3.0, 3.2]);
          traceOffset(midOff);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // 4. 2D Depth Descent Shading Gradient (road visibly sinks deeper into shadow toward the portal!)
      const pSurf = pts[0];
      const pPort = pts[steps];
      const depthGrad = ctx.createLinearGradient(pSurf.x, pSurf.y, pPort.x, pPort.y);
      depthGrad.addColorStop(0, 'rgba(12, 18, 24, 0.0)');
      depthGrad.addColorStop(0.55, 'rgba(12, 18, 24, 0.20)');
      depthGrad.addColorStop(1, 'rgba(10, 15, 22, 0.58)');
      this._traceSubQuad(ctx, n0, seg.ctrl, n1, tStart, tEnd);
      ctx.strokeStyle = depthGrad;
      ctx.lineWidth = spec.pavedW;
      ctx.stroke();

      // 5. Tapered Precast Concrete Retaining Walls (Dinding Beton Underpass) + Inner Trench Wall Shadow
      for (const side of [-1, 1]) {
        // Soft recessed shadow cast onto asphalt along inner wall base
        ctx.beginPath();
        for (let i = 0; i <= steps; i++) {
          const inset = halfP - 0.55 * pts[i].u;
          const x = pts[i].x + pts[i].nx * side * inset;
          const y = pts[i].y + pts[i].ny * side * inset;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = 'rgba(10, 16, 22, 0.34)';
        ctx.lineWidth = 1.1;
        ctx.stroke();

        // Tapered concrete retaining wall polygon (flush at ground 0, thickens cleanly to 1.45m at portal!)
        ctx.beginPath();
        for (let i = 0; i <= steps; i++) {
          const x = pts[i].x + pts[i].nx * side * halfP;
          const y = pts[i].y + pts[i].ny * side * halfP;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        for (let i = steps; i >= 0; i--) {
          const wThick = 0.55 + 0.95 * pts[i].u;
          const x = pts[i].x + pts[i].nx * side * (halfP + wThick);
          const y = pts[i].y + pts[i].ny * side * (halfP + wThick);
          ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.fillStyle = '#dce2de';
        ctx.fill();
        ctx.strokeStyle = '#64748b';
        ctx.lineWidth = 0.32;
        ctx.stroke();

        // Architectural precast panel joint ticks along wall
        ctx.strokeStyle = 'rgba(71, 85, 105, 0.45)';
        ctx.lineWidth = 0.24;
        ctx.beginPath();
        for (let i = 2; i < steps; i += 2) {
          const wThick = 0.55 + 0.95 * pts[i].u;
          ctx.moveTo(pts[i].x + pts[i].nx * side * halfP, pts[i].y + pts[i].ny * side * halfP);
          ctx.lineTo(pts[i].x + pts[i].nx * side * (halfP + wThick), pts[i].y + pts[i].ny * side * (halfP + wThick));
        }
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  /**
   * Modern 2D Architectural Concrete Tunnel Portals (Portal Lorong Underpass):
   * Strictly ONE sleek portal per entrance/exit (zero duplicate portals!),
   * featuring cast ramp shadow, recessed dark throat, beveled precast roof canopy,
   * architectural concrete ribs, thin Indonesian yellow-black clearance accent, and subtle LED glow.
   */
  _drawTunnelPortals(ctx, roadGraph) {
    ctx.save();
    const isLit = this._timeOfDay === 'dusk' || this._timeOfDay === 'night';

    const drawPortalAt = (px, py, ang, halfP) => {
      const halfWall = halfP + 1.55;
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(ang); // +x points INTO the buried tunnel, -x points OUT toward the open ramp

      // 1. Recessed dark tunnel throat strictly INSIDE the front mouth (never pokes behind canopy!)
      const throatGrad = ctx.createLinearGradient(-1.6, 0, 2.4, 0);
      throatGrad.addColorStop(0, 'rgba(10, 15, 20, 0.0)');
      throatGrad.addColorStop(0.45, 'rgba(8, 12, 17, 0.88)');
      throatGrad.addColorStop(1, 'rgba(8, 12, 17, 0.96)');
      ctx.fillStyle = throatGrad;
      ctx.fillRect(-1.6, -halfP, 4.0, halfP * 2);

      // 2. Soft cast overhang shadow onto the open ramp just outside the portal lip
      const shGrad = ctx.createLinearGradient(-3.4, 0, -0.2, 0);
      shGrad.addColorStop(0, 'rgba(10, 16, 22, 0.0)');
      shGrad.addColorStop(1, 'rgba(10, 16, 22, 0.42)');
      ctx.fillStyle = shGrad;
      ctx.fillRect(-3.4, -halfWall + 0.2, 3.2, (halfWall - 0.2) * 2);

      // 3. Subtle warm LED portal arch illumination right beneath the front lip
      ctx.fillStyle = isLit ? 'rgba(254, 240, 138, 0.65)' : 'rgba(254, 249, 195, 0.32)';
      ctx.fillRect(-0.55, -halfP + 0.9, 0.55, (halfP - 0.9) * 2);

      // 4. Sleek Modern Precast Concrete Portal Roof Canopy (Atap Beton Berdimensi 2D)
      // Outer drop shadow on earth/grass behind roof
      ctx.fillStyle = 'rgba(15, 23, 30, 0.22)';
      ctx.beginPath();
      ctx.roundRect(-0.4, -halfWall - 0.2, 4.7, (halfWall + 0.2) * 2, 0.9);
      ctx.fill();

      // Main architectural concrete canopy slab
      const roofGrad = ctx.createLinearGradient(-0.6, 0, 4.0, 0);
      roofGrad.addColorStop(0, '#eef2ef');
      roofGrad.addColorStop(0.35, '#dce2de');
      roofGrad.addColorStop(1, '#c3ccc6');
      ctx.fillStyle = roofGrad;
      ctx.beginPath();
      ctx.roundRect(-0.6, -halfWall, 4.5, halfWall * 2, 0.8);
      ctx.fill();

      ctx.strokeStyle = '#52605a';
      ctx.lineWidth = 0.42;
      ctx.stroke();

      // Clean architectural concrete parapet ribs across canopy deck
      ctx.strokeStyle = 'rgba(71, 85, 105, 0.34)';
      ctx.lineWidth = 0.28;
      ctx.beginPath();
      for (const rx of [1.2, 2.5]) {
        ctx.moveTo(rx, -halfWall + 0.45);
        ctx.lineTo(rx, halfWall - 0.45);
      }
      ctx.stroke();

      // Bright top bevel highlight along front parapet edge (creates crisp 2D dimensional lip!)
      ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
      ctx.fillRect(-0.45, -halfWall + 0.35, 0.55, (halfWall - 0.35) * 2);

      // 5. Sleek thin Indonesian yellow-black height-clearance accent strip along front lip
      const barY = -halfP + 0.6;
      const barH = (halfP - 0.6) * 2;
      ctx.fillStyle = '#facc15';
      ctx.fillRect(0.18, barY, 0.62, barH);
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 0.42;
      ctx.setLineDash([0.85, 0.85]);
      ctx.beginPath();
      ctx.moveTo(0.49, barY + 0.2);
      ctx.lineTo(0.49, barY + barH - 0.2);
      ctx.stroke();
      ctx.setLineDash([]);

      // 6. Clean minimalist dark-slate side buttress caps framing the portal
      ctx.fillStyle = '#64748b';
      ctx.fillRect(-0.6, -halfWall, 4.5, 0.55);
      ctx.fillRect(-0.6, halfWall - 0.55, 4.5, 0.55);

      ctx.restore();
    };

    for (const seg of roadGraph.segments.values()) {
      const el = roadGraph.getSegmentElevations(seg);
      if (el.minE >= 0) continue;
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      const halfP = spec.pavedW * 0.5;

      if (el.isSloped && el.maxE >= 0) {
        // Sloped ramp transitioning 0 <-> -1/-2: draw ONE crisp portal right where elevation crosses -0.45
        const tCross = (-0.45 - el.e0) / (el.e1 - el.e0);
        if (tCross > 0.04 && tCross < 0.96) {
          const p = quadPoint(n0, seg.ctrl, n1, tCross);
          const tan = quadTangent(n0, seg.ctrl, n1, tCross);
          const intoSign = el.e1 < el.e0 ? 1 : -1;
          const ang = Math.atan2(tan.y * intoSign, tan.x * intoSign);
          drawPortalAt(p.x, p.y, ang, halfP);
        }
      } else if (!el.isSloped && el.maxE < 0) {
        // Flat underpass segment (-1 or -2): ONLY draw portal at an end if NO connected segment goes underground!
        // (Prevents duplicate portals when connected to a sloped 0 <-> -1 ramp!)
        const segLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
        if (segLen < 16) continue;
        const tInset = Math.min(0.20, 5.5 / segLen);
        const ends = [
          { node: n0, t: tInset, intoSign: 1 },
          { node: n1, t: 1 - tInset, intoSign: -1 },
        ];
        for (const end of ends) {
          const conns = roadGraph.getNodeSegments(end.node.id);
          const hasAnyConnectedUnderground = conns.some(
            (s) => s.id !== seg.id && roadGraph.getSegmentElevations(s).minE < 0
          );
          if (!hasAnyConnectedUnderground) {
            const p = quadPoint(n0, seg.ctrl, n1, end.t);
            const tan = quadTangent(n0, seg.ctrl, n1, end.t);
            const ang = Math.atan2(tan.y * end.intoSign, tan.x * end.intoSign);
            drawPortalAt(p.x, p.y, ang, halfP);
          }
        }
      }
    }
    ctx.restore();
  }

  _getRoadLayerGeom(roadGraph) {
    if (this._roadGeomCache && this._roadGeomCache.graph === roadGraph && this._roadGeomCache.version === roadGraph.version) {
      return this._roadGeomCache;
    }
    const junctionsByLayer = new Map();
    const bendsByLayer = new Map();
    const trimDistByEnd = new Map();
    const rbOuterTrimByEnd = new Map();
    const bendTrimByEnd = new Map();

    const pushTo = (map, layer, item) => {
      let arr = map.get(layer);
      if (!arr) {
        arr = [];
        map.set(layer, arr);
      }
      arr.push(item);
    };

    const slipMouthsByLayer = new Map();

    for (const node of roadGraph.nodes.values()) {
      // Exclude pedestrian walkways from vehicular junction/bend fillets so narrow footpaths join main roads cleanly without flared asphalt funnels!
      const connected = roadGraph.getNodeSegments(node.id).filter((s) => s.type !== 'pedestrian');
      if (connected.length < 2) continue;

      // Determine the highest/lowest renderLayer among physically connected arms at this node
      // so ground <-> flyover ramp junctions render cleanly above both arms, and ground <-> underpass align smoothly!
      let maxL = -99;
      let minL = 99;
      for (const s of connected) {
        const rl = roadGraph.getSegmentElevations(s).renderLayer;
        if (rl > maxL) maxL = rl;
        if (rl < minL) minL = rl;
      }
      const nodeElev = node.elevation || 0;
      const targetLayer = maxL > 0 ? maxL : nodeElev;

      if (connected.length >= 3) {
        const jInfo = this._buildJunctionInfo(roadGraph, node, connected, nodeElev);
        pushTo(junctionsByLayer, targetLayer, jInfo);

        if (jInfo.isSlipJunction) {
          // Find the main road arm to compute exact outer curb edge intersection for every Slip Road arm!
          let mainArm = null;
          for (const arm of jInfo.arms) {
            if (!arm.seg.isSlipRoad && (!mainArm || arm.halfP > mainArm.halfP)) mainArm = arm;
          }
          for (const arm of jInfo.arms) {
            if (!arm.seg.isSlipRoad || !mainArm) continue;
            const s = arm.seg;
            const sn0 = roadGraph.nodes.get(s.n0);
            const sn1 = roadGraph.nodes.get(s.n1);
            if (!sn0 || !sn1) continue;
            // Walk along the Slip Road Bezier from the node until perpendicular distance to main road centerline >= mainArm.halfC!
            const targetEdgeDist = mainArm.halfC + 0.15;
            let clipT = 0.12;
            let mouthPt = null;
            let mouthTan = null;
            let sideSign = 1;
            for (let k = 1; k <= 40; k++) {
              const frac = (k / 40) * 0.45;
              const tEval = arm.isStart ? frac : 1 - frac;
              const pt = quadPoint(sn0, s.ctrl, sn1, tEval);
              const relX = pt.x - node.x;
              const relY = pt.y - node.y;
              const perp = relX * mainArm.norm.x + relY * mainArm.norm.y;
              if (Math.abs(perp) >= targetEdgeDist) {
                clipT = frac;
                mouthPt = pt;
                const rawTan = quadTangent(sn0, s.ctrl, sn1, tEval);
                mouthTan = arm.isStart ? rawTan : { x: -rawTan.x, y: -rawTan.y };
                sideSign = perp >= 0 ? 1 : -1;
                break;
              }
            }
            const key = `${s.id}_${arm.isStart ? 's' : 'e'}`;
            bendTrimByEnd.set(key, Math.max(bendTrimByEnd.get(key) || 0, clipT));
            trimDistByEnd.set(key, Math.max(trimDistByEnd.get(key) || 0, clipT * arm.segLen));
            if (mouthPt && mouthTan) {
              const isIncomingSlip = arm.isStart ? s.direction === 'reverse' : s.direction !== 'reverse';
              pushTo(slipMouthsByLayer, targetLayer, {
                node,
                slipArm: arm,
                mainArm,
                mouthPt,
                mouthTan,
                sideSign,
                isIncomingSlip,
                asphaltColor: jInfo.matchColor,
              });
            }
          }
        } else {
          for (const arm of jInfo.arms) {
            const key = `${arm.seg.id}_${arm.isStart ? 's' : 'e'}`;
            if (!arm.isRoundabout) {
              trimDistByEnd.set(key, Math.max(trimDistByEnd.get(key) || 0, arm.setback));
              // Trim segment body flush to the junction fillet mouth (with 0.35m seam overlap)
              // so a wide stem's round cap NEVER bulges out past the flat top edge of a narrow T-junction!
              if (!jInfo.isRoundaboutNode && arm.segLen > 4) {
                const bodyTrimT = Math.min(0.45, Math.max(0, (arm.setback - 0.35) / arm.segLen));
                bendTrimByEnd.set(key, Math.max(bendTrimByEnd.get(key) || 0, bodyTrimT));
              }
            } else {
              rbOuterTrimByEnd.set(key, Math.max(rbOuterTrimByEnd.get(key) || 0, arm.setback));
            }
          }
        }
      } else if (connected.length === 2 && !node.roundaboutId) {
        const bInfo = this._buildBendInfo(roadGraph, node, connected, nodeElev);
        if (bInfo) {
          pushTo(bendsByLayer, targetLayer, bInfo);
          for (const arm of [bInfo.armA, bInfo.armB]) {
            const key = `${arm.seg.id}_${arm.isStart ? 's' : 'e'}`;
            trimDistByEnd.set(key, Math.max(trimDistByEnd.get(key) || 0, arm.trimMeters));
            bendTrimByEnd.set(key, Math.max(bendTrimByEnd.get(key) || 0, arm.tTrim));
          }
        }
      }
    }

    this._roadGeomCache = {
      graph: roadGraph,
      version: roadGraph.version,
      junctionsByLayer,
      bendsByLayer,
      slipMouthsByLayer,
      trimDistByEnd,
      rbOuterTrimByEnd,
      bendTrimByEnd,
    };
    return this._roadGeomCache;
  }

  _drawRoadLayer(ctx, roadGraph, elevation, uiState, pedFilter = 'all') {
    const bnds = this._activeBounds;
    const segPad = 56;
    const segs = [];
    const slipSegs = [];
    for (const seg of roadGraph.segments.values()) {
      const el = roadGraph.getSegmentElevations(seg);
      if (el.renderLayer !== elevation) continue;
      if (pedFilter === 'only' && seg.type !== 'pedestrian') continue;
      if (pedFilter === 'skip' && seg.type === 'pedestrian') continue;
      if (bnds) {
        const n0 = roadGraph.nodes.get(seg.n0);
        const n1 = roadGraph.nodes.get(seg.n1);
        if (n0 && n1) {
          const cx = seg.ctrl ? seg.ctrl.x : (n0.x + n1.x) * 0.5;
          const cy = seg.ctrl ? seg.ctrl.y : (n0.y + n1.y) * 0.5;
          const sMinX = Math.min(n0.x, n1.x, cx);
          const sMaxX = Math.max(n0.x, n1.x, cx);
          const sMinY = Math.min(n0.y, n1.y, cy);
          const sMaxY = Math.max(n0.y, n1.y, cy);
          if (sMaxX < bnds.minX - segPad || sMinX > bnds.maxX + segPad || sMaxY < bnds.minY - segPad || sMinY > bnds.maxY + segPad) {
            continue;
          }
        }
      }
      if (seg.isSlipRoad) slipSegs.push(seg);
      else segs.push(seg);
    }
    const geom = this._getRoadLayerGeom(roadGraph);
    const rawJunctions = pedFilter === 'only' ? [] : (geom.junctionsByLayer.get(elevation) || []);
    const rawBends = pedFilter === 'only' ? [] : (geom.bendsByLayer.get(elevation) || []);
    const jPad = 64;
    const junctions = bnds && rawJunctions.length > 0
      ? rawJunctions.filter((j) => j.node.x >= bnds.minX - jPad && j.node.x <= bnds.maxX + jPad && j.node.y >= bnds.minY - jPad && j.node.y <= bnds.maxY + jPad)
      : rawJunctions;
    const bendInfos = bnds && rawBends.length > 0
      ? rawBends.filter((b) => b.node.x >= bnds.minX - jPad && b.node.x <= bnds.maxX + jPad && b.node.y >= bnds.minY - jPad && b.node.y <= bnds.maxY + jPad)
      : rawBends;
    const { trimDistByEnd, rbOuterTrimByEnd, bendTrimByEnd } = geom;

    if (segs.length === 0 && slipSegs.length === 0 && junctions.length === 0 && bendInfos.length === 0) return;

    const traceSegBody = (seg, n0, n1) => {
      const btS = bendTrimByEnd.get(`${seg.id}_s`) || 0;
      const btE = bendTrimByEnd.get(`${seg.id}_e`) || 0;
      const hasConn = roadGraph.getNodeDegree(n0.id) >= 2 || roadGraph.getNodeDegree(n1.id) >= 2;
      ctx.lineCap = seg.type === 'pedestrian' ? 'round' : (btS > 0 || btE > 0 || hasConn ? 'butt' : 'round');
      this._traceSubQuad(ctx, n0, seg.ctrl, n1, btS, 1 - btE);
    };

    ctx.save();
    if (elevation < 0) {
      ctx.globalAlpha = elevation <= -2 ? 0.68 : 0.84;
    }

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Elevated layers (+1, +2): soft 2-layer semi-realistic atmospheric shadow, concrete piers (tiang pancang), and tapered oprit walls
    if (elevation > 0) {
      const shX = 5.5 * elevation;
      const shY = 7.5 * elevation;
      const flyShadowPasses = [
        { scale: 1.14, pad: elevation >= 2 ? 9.5 : 6.4, color: elevation >= 2 ? 'rgba(28, 42, 34, 0.075)' : 'rgba(28, 44, 34, 0.085)' },
        { scale: 1.0, pad: elevation >= 2 ? 3.2 : 1.4, color: elevation >= 2 ? 'rgba(24, 36, 28, 0.12)' : 'rgba(24, 38, 30, 0.14)' },
      ];
      for (const sp of flyShadowPasses) {
        ctx.save();
        ctx.translate(shX * sp.scale, shY * sp.scale);
        for (const seg of segs) {
          const n0 = roadGraph.nodes.get(seg.n0);
          const n1 = roadGraph.nodes.get(seg.n1);
          if (!n0 || !n1) continue;
          const spec = computeRoadGeometrySpec(seg);
          const el = roadGraph.getSegmentElevations(seg);
          // For sloped 0 <-> +1 ramps, cast shadow only along the elevated span (t where height >= 0.25) so ground join stays flush!
          if (el.isSloped && el.minE === 0) {
            const tStart = el.e0 === 0 ? 0.28 : 0;
            const tEnd = el.e1 === 0 ? 0.72 : 1;
            ctx.lineCap = 'round';
            this._traceSubQuad(ctx, n0, seg.ctrl, n1, tStart, tEnd);
          } else {
            traceSegBody(seg, n0, n1);
          }
          ctx.strokeStyle = sp.color;
          ctx.lineWidth = spec.totalW + sp.pad;
          ctx.stroke();
        }
        for (const bInfo of bendInfos) {
          if ((bInfo.node.elevation || 0) <= 0) continue;
          this._traceBendFilletPoly(ctx, bInfo, 'halfOuter');
          ctx.fillStyle = sp.color;
          ctx.fill();
        }
        ctx.restore();
      }

      // Concrete Flyover Piers (Tiang Pancang) & Tapered Sloped Oprit Retaining Walls
      ctx.save();
      for (const seg of segs) {
        const n0 = roadGraph.nodes.get(seg.n0);
        const n1 = roadGraph.nodes.get(seg.n1);
        if (!n0 || !n1) continue;
        const spec = computeRoadGeometrySpec(seg);
        const el = roadGraph.getSegmentElevations(seg);
        const approxLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));

        // Tapered concrete oprit retaining wall on the rising mid-span of a 0 <-> +1 ramp (never blunt at ground join!)
        if (el.isSloped && el.minE === 0) {
          const tStart = el.e0 === 0 ? 0.16 : 0.02;
          const tEnd = el.e1 === 0 ? 0.84 : 0.98;
          ctx.lineCap = 'butt';
          this._traceSubQuad(ctx, n0, seg.ctrl, n1, tStart, tEnd);
          ctx.strokeStyle = '#aeb6b0';
          ctx.lineWidth = spec.totalW + 2.2;
          ctx.stroke();
        }

        // Flyover concrete column piers every ~30m where elevation >= 0.65
        const pierCount = Math.floor(approxLen / 30);
        for (let k = 1; k <= pierCount; k++) {
          const t = k / (pierCount + 1);
          if (el.e0 + (el.e1 - el.e0) * t < 0.65) continue;
          const p = quadPoint(n0, seg.ctrl, n1, t);
          const tan = quadTangent(n0, seg.ctrl, n1, t);
          const ang = Math.atan2(tan.y, tan.x);
          ctx.save();
          ctx.translate(p.x + shX * 0.42, p.y + shY * 0.42);
          ctx.rotate(ang);
          ctx.fillStyle = '#9aa39d';
          ctx.fillRect(-1.8, -spec.pavedW * 0.38, 3.6, spec.pavedW * 0.76);
          ctx.strokeStyle = '#626b66';
          ctx.lineWidth = 0.5;
          ctx.strokeRect(-1.8, -spec.pavedW * 0.38, 3.6, spec.pavedW * 0.76);
          ctx.restore();
        }
      }
      ctx.restore();
    }

    // Helper: keep open dead-end terminals (degree === 1) cleanly rounded even when the other end is trimmed flush at a junction or ramp
    const drawDeadEndCaps = (seg, n0, n1, radius, fillStyle) => {
      const btS = bendTrimByEnd.get(`${seg.id}_s`) || 0;
      const btE = bendTrimByEnd.get(`${seg.id}_e`) || 0;
      const deg0 = roadGraph.getNodeDegree(n0.id);
      const deg1 = roadGraph.getNodeDegree(n1.id);
      if (btS === 0 && btE === 0 && deg0 < 2 && deg1 < 2) return; // Already drawn with lineCap='round'
      ctx.fillStyle = fillStyle;
      if (btS === 0 && deg0 === 1) {
        ctx.beginPath();
        ctx.arc(n0.x, n0.y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
      if (btE === 0 && deg1 === 1) {
        ctx.beginPath();
        ctx.arc(n1.x, n1.y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    // PASS 1: Unified Sidewalks, Curbs & Feathered Dirt Road Verges (segments + junction fillets + smooth bend fillets -> zero seams!)
    for (const seg of segs) {
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      if (seg.type === 'dirt' && elevation >= 0) {
        // Multi-layer soft feathered earthen gradient along rural dirt road edges (blends smoothly into grass!)
        const dirtBands = [
          { extra: 5.4, color: 'rgba(146, 118, 78, 0.16)' },
          { extra: 3.3, color: 'rgba(150, 120, 80, 0.34)' },
          { extra: 1.6, color: 'rgba(154, 124, 83, 0.58)' },
        ];
        for (const band of dirtBands) {
          traceSegBody(seg, n0, n1);
          ctx.strokeStyle = band.color;
          ctx.lineWidth = spec.pavedW + band.extra;
          ctx.stroke();
          drawDeadEndCaps(seg, n0, n1, (spec.pavedW + band.extra) * 0.5, band.color);
        }
        continue;
      }
      const swColor =
        elevation < 0
          ? '#1d2226'
          : seg.type === 'pedestrian'
            ? '#ebe3d5'
            : seg.type === 'paving'
              ? (seg.sidewalk ? '#d6dcd8' : '#788086')
              : seg.type === 'plain_asphalt'
                ? (seg.sidewalk ? '#c7ccc7' : '#20252a')
                : seg.type === 'local'
                  ? (seg.sidewalk ? '#cfd3ce' : '#41484d')
                  : seg.sidewalk
                    ? '#c7ccc7'
                    : '#32383c';
      const swWidth = spec.totalW + (seg.barrier ? 1.4 : 0);
      traceSegBody(seg, n0, n1);
      ctx.strokeStyle = swColor;
      ctx.lineWidth = swWidth;
      ctx.stroke();
      drawDeadEndCaps(seg, n0, n1, swWidth * 0.5, swColor);
    }
    if (elevation >= 0) {
      for (const jInfo of junctions) {
        if (jInfo.isSlipJunction) continue;
        if (jInfo.isDirtJunction) {
          // Soft feathered earthen gradient matching rural dirt road verges
          const dirtBands = [
            { lw: 5.4, color: 'rgba(146, 118, 78, 0.16)' },
            { lw: 3.3, color: 'rgba(150, 120, 80, 0.34)' },
            { lw: 1.6, color: 'rgba(154, 124, 83, 0.58)' },
          ];
          this._traceJunctionFilletPoly(ctx, jInfo, 'halfP');
          ctx.lineJoin = 'round';
          for (const band of dirtBands) {
            ctx.strokeStyle = band.color;
            ctx.lineWidth = band.lw;
            ctx.stroke();
          }
          continue;
        }
        if (!jInfo.hasSidewalk) continue;
        this._traceJunctionFilletPoly(ctx, jInfo, 'halfT');
        ctx.fillStyle = jInfo.isPavingJunction ? '#d6dcd8' : '#c7ccc7';
        ctx.fill();
      }
    }
    for (const bInfo of bendInfos) {
      if (bInfo.isDirtBend) {
        // Soft feathered earthen gradient matching rural dirt road segments & junctions
        const dirtBands = [
          { lw: 5.4, color: 'rgba(146, 118, 78, 0.16)' },
          { lw: 3.3, color: 'rgba(150, 120, 80, 0.34)' },
          { lw: 1.6, color: 'rgba(154, 124, 83, 0.58)' },
        ];
        this._traceBendFilletPoly(ctx, bInfo, 'halfP');
        ctx.lineJoin = 'round';
        for (const band of dirtBands) {
          ctx.strokeStyle = band.color;
          ctx.lineWidth = band.lw;
          ctx.stroke();
        }
        continue;
      }
      if (!bInfo.sidewalkColor) continue;
      this._traceBendFilletPoly(ctx, bInfo, 'halfOuter');
      ctx.fillStyle = bInfo.sidewalkColor;
      ctx.fill();
    }

    // PASS 2: Unified Asphalt / Paving / Dirt Surface (segments + junction fillets + smooth bend fillets -> completely seamless!)
    for (const seg of segs) {
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      const preset = ROAD_TYPES[seg.type] || ROAD_TYPES.local;
      const asphaltColor = elevation < 0 ? '#2b3237' : preset.asphalt;
      traceSegBody(seg, n0, n1);
      ctx.strokeStyle = asphaltColor;
      ctx.lineWidth = spec.pavedW;
      ctx.stroke();
      drawDeadEndCaps(seg, n0, n1, spec.pavedW * 0.5, asphaltColor);
    }
    for (const jInfo of junctions) {
      if (jInfo.isSlipJunction) continue;
      this._traceJunctionFilletPoly(ctx, jInfo, 'halfP');
      ctx.fillStyle = jInfo.matchColor;
      ctx.fill();
      const jPat =
        jInfo.matchColor === ROAD_TYPES.paving.asphalt
          ? this.pavingPattern
          : jInfo.matchColor === ROAD_TYPES.dirt.asphalt
            ? this.dirtPattern
            : this.asphaltPattern;
      if (jPat) {
        ctx.fillStyle = jPat;
        ctx.fill();
      }
    }
    for (const bInfo of bendInfos) {
      this._traceBendFilletPoly(ctx, bInfo, 'halfP');
      ctx.fillStyle = bInfo.matchColor;
      ctx.fill();
      const bPat =
        bInfo.matchColor === ROAD_TYPES.paving.asphalt
          ? this.pavingPattern
          : bInfo.matchColor === ROAD_TYPES.dirt.asphalt
            ? this.dirtPattern
            : this.asphaltPattern;
      if (bPat) {
        ctx.fillStyle = bPat;
        ctx.fill();
      }
    }

    // PASS 3: Cached surface grain (asphalt / paving conblock / rural dirt) — skip when zoomed far out (<42% where grain is sub-pixel)
    const activeZoom = this._activeCamera ? this._activeCamera.zoom : 1;
    if (activeZoom >= 0.42) {
      for (const seg of segs) {
        const n0 = roadGraph.nodes.get(seg.n0);
        const n1 = roadGraph.nodes.get(seg.n1);
        if (!n0 || !n1) continue;
        const spec = computeRoadGeometrySpec(seg);
        traceSegBody(seg, n0, n1);
        const segPat =
          elevation >= 0 && seg.type === 'paving'
            ? this.pavingPattern
            : elevation >= 0 && seg.type === 'dirt'
              ? this.dirtPattern
              : this.asphaltPattern;
        if (segPat) {
          ctx.strokeStyle = segPat;
          ctx.lineWidth = spec.pavedW;
          ctx.stroke();
        }
      }
    }

    // PASS 3b: Refactored Real-World Surface Transition Apron (runs AFTER surface grain so paving/dirt/asphalt textures feather seamlessly!)
    if (elevation >= 0 && pedFilter !== 'only') {
      const hexToRgb = (hex) => {
        if (!hex || hex[0] !== '#' || (hex.length !== 7 && hex.length !== 4)) return null;
        const h = hex.length === 4 ? `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}` : hex;
        const v = parseInt(h.slice(1), 16);
        return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
      };
      const surfaceRank = (type) => {
        if (type === 'dirt') return 1;
        if (type === 'paving') return 2;
        if (type === 'plain_asphalt') return 3;
        if (type === 'local') return 4;
        if (type === 'collector' || type === 'oneway') return 5;
        return 6;
      };
      const visitedNodes = new Set();
      for (const seg of segs) {
        const endIds = [seg.n0, seg.n1];
        for (const nid of endIds) {
          if (visitedNodes.has(nid)) continue;
          visitedNodes.add(nid);
          const node = roadGraph.nodes.get(nid);
          if (!node) continue;
          const connected = roadGraph.getNodeSegments(nid).filter(
            (s) => s.type !== 'pedestrian' && !s.isSlipRoad && roadGraph.getSegmentElevations(s).renderLayer === elevation
          );
          if (connected.length < 2) continue;
          const types = new Set(connected.map((s) => s.type));
          if (types.size < 2) continue;

          // Dominant surface at this node: widest road, breaking ties by higher surface tier (asphalt > paving > dirt)
          let domSeg = connected[0];
          let domSpec = computeRoadGeometrySpec(domSeg);
          let domScore = domSpec.pavedW * 10 + surfaceRank(domSeg.type);
          for (let ci = 1; ci < connected.length; ci++) {
            const cSpec = computeRoadGeometrySpec(connected[ci]);
            const cScore = cSpec.pavedW * 10 + surfaceRank(connected[ci].type);
            if (cScore > domScore) {
              domScore = cScore;
              domSeg = connected[ci];
              domSpec = cSpec;
            }
          }
          const domHex = (ROAD_TYPES[domSeg.type] || ROAD_TYPES.local).asphalt;
          const domRgb = hexToRgb(domHex);
          if (!domRgb) continue;
          const [dr, dg, db] = domRgb;
          const domPat =
            domSeg.type === 'paving' ? this.pavingPattern : domSeg.type === 'dirt' ? this.dirtPattern : this.asphaltPattern;

          for (const arm of connected) {
            if (arm.type === domSeg.type) continue;
            const armHex = (ROAD_TYPES[arm.type] || ROAD_TYPES.local).asphalt;
            const armRgb = hexToRgb(armHex);
            if (!armRgb || armHex === domHex) continue;
            const n0 = roadGraph.nodes.get(arm.n0);
            const n1 = roadGraph.nodes.get(arm.n1);
            if (!n0 || !n1) continue;
            const armSpec = computeRoadGeometrySpec(arm);
            const armLen = arm.ctrl ? quadLength(n0, arm.ctrl, n1) : dist(n0.x, n0.y, n1.x, n1.y);
            if (armLen < 2.5) continue;

            const isStart = arm.n0 === nid;
            const endKey = `${arm.id}_${isStart ? 's' : 'e'}`;
            const mouthDist = Math.min(armLen * 0.32, trimDistByEnd.get(endKey) || 0);
            const startDist = Math.max(0, mouthDist - 2.2);
            const blendSpan = Math.min(armLen - startDist, Math.max(9.5, armSpec.pavedW * 1.65));
            if (blendSpan < 2.0) continue;

            const tStart = isStart ? startDist / armLen : 1 - startDist / armLen;
            const tEnd = isStart ? (startDist + blendSpan) / armLen : 1 - (startDist + blendSpan) / armLen;
            const pStart = arm.ctrl
              ? quadPoint(n0, arm.ctrl, n1, tStart)
              : { x: n0.x + (n1.x - n0.x) * tStart, y: n0.y + (n1.y - n0.y) * tStart };
            const pEnd = arm.ctrl
              ? quadPoint(n0, arm.ctrl, n1, tEnd)
              : { x: n0.x + (n1.x - n0.x) * tEnd, y: n0.y + (n1.y - n0.y) * tEnd };

            // 1. Multi-stop cubic-feel feathered apron of dominant surface over the arm (hides sharp pattern & color cut!)
            const grad = ctx.createLinearGradient(pStart.x, pStart.y, pEnd.x, pEnd.y);
            grad.addColorStop(0.0, `rgba(${dr}, ${dg}, ${db}, 0.98)`);
            grad.addColorStop(0.22, `rgba(${dr}, ${dg}, ${db}, 0.80)`);
            grad.addColorStop(0.50, `rgba(${dr}, ${dg}, ${db}, 0.42)`);
            grad.addColorStop(0.78, `rgba(${dr}, ${dg}, ${db}, 0.14)`);
            grad.addColorStop(1.0, `rgba(${dr}, ${dg}, ${db}, 0.0)`);

            ctx.save();
            ctx.lineCap = 'butt';
            ctx.lineWidth = armSpec.pavedW + 0.25;
            ctx.strokeStyle = grad;
            this._traceSubQuad(ctx, n0, arm.ctrl, n1, Math.min(tStart, tEnd), Math.max(tStart, tEnd));
            ctx.stroke();

            // 2. Subtle dominant grain overlay near the mouth so asphalt texture carries smoothly into the joint
            if (domPat) {
              const tHalf = isStart ? (startDist + blendSpan * 0.45) / armLen : 1 - (startDist + blendSpan * 0.45) / armLen;
              ctx.globalAlpha = 0.55;
              ctx.strokeStyle = domPat;
              ctx.lineWidth = armSpec.pavedW;
              this._traceSubQuad(ctx, n0, arm.ctrl, n1, Math.min(tStart, tHalf), Math.max(tStart, tHalf));
              ctx.stroke();
            }

            // 3. Real-world tire-dust / concrete lip feather for dirt <-> paved joints
            if (arm.type === 'dirt' && domSeg.type !== 'dirt') {
              const [ar, ag, ab] = armRgb;
              const dustGrad = ctx.createLinearGradient(pStart.x, pStart.y, pEnd.x, pEnd.y);
              dustGrad.addColorStop(0.0, `rgba(${ar}, ${ag}, ${ab}, 0.26)`);
              dustGrad.addColorStop(0.45, `rgba(${ar}, ${ag}, ${ab}, 0.10)`);
              dustGrad.addColorStop(1.0, `rgba(${ar}, ${ag}, ${ab}, 0.0)`);
              ctx.globalAlpha = 1;
              ctx.strokeStyle = dustGrad;
              ctx.lineWidth = armSpec.pavedW * 0.82;
              this._traceSubQuad(ctx, n0, arm.ctrl, n1, Math.min(tStart, tEnd), Math.max(tStart, tEnd));
              ctx.stroke();
            }
            ctx.restore();
          }
        }
      }
    }

    // PASS 3c: Selection / Upgrade / Delete hover highlights
    for (const seg of segs) {
      if (
        uiState.selectedSegId !== seg.id &&
        !(uiState.hoverSegId === seg.id && (uiState.tool === 'upgrade' || uiState.tool === 'delete'))
      ) continue;
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      traceSegBody(seg, n0, n1);
      if (uiState.selectedSegId === seg.id) {
        ctx.strokeStyle = 'rgba(70, 204, 144, 0.36)';
        ctx.lineWidth = spec.totalW + 4;
        ctx.stroke();
      } else if (uiState.hoverSegId === seg.id && uiState.tool === 'upgrade') {
        ctx.strokeStyle = 'rgba(42, 184, 232, 0.52)';
        ctx.lineWidth = spec.totalW + 4.5;
        ctx.stroke();
      } else if (uiState.hoverSegId === seg.id && uiState.tool === 'delete') {
        ctx.strokeStyle = 'rgba(220, 65, 55, 0.45)';
        ctx.lineWidth = spec.totalW + 4;
        ctx.stroke();
      }
    }

    // PASS 4: Road markings trimmed cleanly at junction, bend & roundabout mouths!
    ctx.lineCap = 'butt';
    for (const seg of segs) {
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const trimS = trimDistByEnd.get(`${seg.id}_s`) || 0;
      const trimE = trimDistByEnd.get(`${seg.id}_e`) || 0;
      const outerTrimS = rbOuterTrimByEnd.get(`${seg.id}_s`) || 0;
      const outerTrimE = rbOuterTrimByEnd.get(`${seg.id}_e`) || 0;
      this._drawSegmentMarkings(ctx, roadGraph, seg, n0, n1, trimS, trimE, outerTrimS, outerTrimE);
    }

    // PASS 5: Unified Bend & Junction Markings (curved edge/lane lines, Yellow Box, Zebra/Stop, Jakarta Roundabouts)
    if (elevation === 0) {
      this._drawJakartaRoundaboutMarkings(ctx, roadGraph);
    }
    for (const bInfo of bendInfos) {
      this._drawBendMarkings(ctx, bInfo, elevation);
    }
    for (const jInfo of junctions) {
      if (jInfo.isSlipJunction) continue;
      // Crisp curved white outer edge lines seamlessly connecting approach edges around every corner
      this._drawJunctionEdgeCurves(ctx, jInfo, roadGraph);

      if (jInfo.isRoundaboutNode) {
        // Jakarta-style dotted lane-guiding arcs smoothly stitching approach lanes into 1/2/3-lane ring
        this._drawRoundaboutMouthGuidingArcs(ctx, roadGraph, jInfo);
        // Double dashed Give Way line, yield triangles & curved teardrop chevron splitter island
        for (const arm of jInfo.arms) {
          if (arm.isRoundabout) continue;
          this._drawYieldLineAtRoundabout(ctx, roadGraph, arm.seg, jInfo.node, arm.setback + 0.55);
        }
        continue;
      }

      const wantYellowBox =
        jInfo.node.showYellowBox !== undefined ? Boolean(jInfo.node.showYellowBox) : jInfo.isSignalized;
      if (wantYellowBox && elevation >= 0) {
        this._drawYellowBoxJunction(ctx, jInfo.node, jInfo.arms, jInfo.maxCarriage);
      }

      if (jInfo.node.showZebraCross !== false) {
        for (const arm of jInfo.arms) {
          this._drawZebraAtNode(ctx, roadGraph, arm.seg, jInfo.node, arm.setback + 1.8, jInfo.isSignalized);
        }
      }
    }

    // Engineered 1-Lane Slip Roads (Single Source of Truth: C1 Cubic Bezier + Diverge/Merge Tapers + Clean Curbs!)
    for (const sSeg of slipSegs) {
      this._drawEngineeredSlipRoad(ctx, roadGraph, sSeg, uiState, elevation);
    }
    if (roadGraph.slipRoads && roadGraph.slipRoads.size > 0) {
      for (const slip of roadGraph.slipRoads.values()) {
        const sg = computeIndependentSlipGeometry(roadGraph, slip);
        if (!sg) continue;
        const sLayer = sg.startRenderLayer ?? Math.round(sg.startElev || 0);
        const minL = sg.minLayer ?? Math.min(sLayer, sg.endRenderLayer ?? sLayer);
        const maxL = sg.maxLayer ?? Math.max(sLayer, sg.endRenderLayer ?? sLayer);
        if (!sg.isElevatedRamp && minL === maxL) {
          if (sLayer === elevation) {
            this._drawEngineeredSlipRoadGeom(ctx, sg, slip.id, uiState, elevation, true);
          }
        } else {
          // Multi-level Elevated Slip Road (-2..+2, e.g. -1<->0, 0<->+1, +1<->+2, -1<->+1):
          // Render each elevation band on its true Z-layer so underpasses sit UNDER ground roads
          // and flyovers/stack viaducts soar OVER lower levels with realistic shadows, piers, and flush tapers!
          if (elevation >= minL && elevation <= maxL) {
            this._drawElevatedSlipRoadLayer(ctx, sg, slip.id, uiState, elevation);
          }
        }
      }
    }
    ctx.restore();
  }

  /**
   * Render one elevation layer (-2, -1, 0, +1, or +2) of a Multi-Level Elevated Slip Road (1L or 2L).
   * Draws outer structural parapets FIRST (including smooth taper shoulders), then fills unified asphalt
   * extending slightly into host carriageway to cleanly erase host sidewalks/parapets at the mouth,
   * followed by continuous white curbs, 2-lane dashed center divider, and dashed diverge/merge guide lines.
   */
  _drawElevatedSlipRoadLayer(ctx, sg, id, uiState, layerElev) {
    const nPts = sg.rampPts.length;
    if (nPts < 2) return;

    const getLZ = (p) => (p.layerZ !== undefined ? p.layerZ : p.elev);
    // Strict Z-ordering invariant: upper-layer asphalt starts at lz >= 0.20 (or 1.20),
    // while vehicles promote to the upper layer earlier at lz >= 0.12 (or 1.12) -> ZERO vehicle hiding!
    const inLayer = (lz) => {
      if (layerElev <= -2) return lz <= -1.20;
      if (layerElev === -1) return lz > -1.24 && lz <= -0.20;
      if (layerElev === 0) return lz >= -0.24 && lz <= 0.24;
      if (layerElev === 1) return lz >= 0.20 && lz < 1.24;
      return lz >= 1.20;
    };

    // Find contiguous index range [i0..i1] of rampPts belonging to this render layer
    let i0 = -1;
    let i1 = -1;
    for (let i = 0; i < nPts; i++) {
      if (inLayer(getLZ(sg.rampPts[i]))) {
        if (i0 === -1) i0 = i;
        i1 = i;
      }
    }

    const sRL = sg.startRenderLayer ?? Math.round(sg.startElev || 0);
    const eRL = sg.endRenderLayer ?? Math.round(sg.endElev || 0);
    const drawStartTaper = sRL === layerElev;
    const drawEndTaper = eRL === layerElev;

    // Extend by 1 sample on interior seams ONLY if it stays safely above the vehicle-promotion threshold
    if (i0 > 0) {
      const prevLZ = getLZ(sg.rampPts[i0 - 1]);
      if (layerElev <= 0 || prevLZ >= layerElev - 0.86) i0 = i0 - 1;
    }
    if (i1 >= 0 && i1 < nPts - 1) {
      const nextLZ = getLZ(sg.rampPts[i1 + 1]);
      if (layerElev <= 0 || nextLZ >= layerElev - 0.86) i1 = i1 + 1;
    }

    const asphalt = layerElev < 0 ? '#2b3237' : sg.asphaltColor;
    const parapetPad = layerElev > 0 ? 0.95 : layerElev < 0 ? 1.05 : 0.6;
    const parapetColor = layerElev > 0 ? '#cbd5e1' : layerElev < 0 ? '#1b2226' : '#32383c';
    const isSelected = uiState.selectedSlipId === id;
    const isDeleteHover = uiState.tool === 'delete' && uiState.hoverSlipId === id;

    const strokePoly = (pts) => {
      if (!pts || pts.length < 2) return;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    };

    // Helper: offset a polyline outward by `pad` along its left normal (for smooth outer taper parapet)
    const offsetOuterPts = (pts, pad) =>
      pts.map((p, idx) => {
        const prev = pts[Math.max(0, idx - 1)];
        const next = pts[Math.min(pts.length - 1, idx + 1)];
        const dx = next.x - prev.x;
        const dy = next.y - prev.y;
        const len = Math.hypot(dx, dy) || 1;
        return { x: p.x + (dy / len) * pad, y: p.y - (dx / len) * pad };
      });

    // Helper: draw ONLY the outer parapet/shoulder rim of a taper (drawn BEFORE asphalt so it never cuts across!)
    const drawTaperRim = (outerPts, edgeStart, edgeEnd, isDiverge) => {
      const rimPts = offsetOuterPts(outerPts, parapetPad);
      ctx.beginPath();
      ctx.moveTo(rimPts[0].x, rimPts[0].y);
      for (let i = 1; i < rimPts.length; i++) ctx.lineTo(rimPts[i].x, rimPts[i].y);
      if (isDiverge) {
        ctx.lineTo(edgeEnd.x, edgeEnd.y);
        ctx.lineTo(edgeStart.x, edgeStart.y);
      } else {
        ctx.lineTo(edgeEnd.x, edgeEnd.y);
        ctx.lineTo(edgeStart.x, edgeStart.y);
      }
      ctx.closePath();
      ctx.fillStyle = parapetColor;
      ctx.fill();
    };

    // Helper: fill unified taper asphalt extending 0.9m into host carriageway (erasing host sidewalk/parapet/edge!)
    const drawTaperAsphalt = (outerPts, edgeStart, edgeEnd, leftN, isDiverge) => {
      const inX = -leftN.x * 0.9;
      const inY = -leftN.y * 0.9;
      ctx.beginPath();
      ctx.moveTo(outerPts[0].x, outerPts[0].y);
      for (let i = 1; i < outerPts.length; i++) ctx.lineTo(outerPts[i].x, outerPts[i].y);
      if (isDiverge) {
        // outerPts goes from edgeStart -> pRamp0+outer; return via edgeEnd+in -> edgeStart+in
        ctx.lineTo(edgeEnd.x + inX, edgeEnd.y + inY);
        ctx.lineTo(edgeStart.x + inX, edgeStart.y + inY);
      } else {
        // outerPts goes from pRamp3+outer -> edgeEnd; return via edgeEnd+in -> edgeStart+in
        ctx.lineTo(edgeEnd.x + inX, edgeEnd.y + inY);
        ctx.lineTo(edgeStart.x + inX, edgeStart.y + inY);
      }
      ctx.closePath();
      ctx.fillStyle = asphalt;
      ctx.fill();
      if (this.asphaltPattern) {
        ctx.fillStyle = this.asphaltPattern;
        ctx.fill();
      }
    };

    // Helper: draw crisp dashed highway diverge/merge guide line & outer white curb on taper
    const drawTaperMarkings = (outerPts, edgeStart, edgeEnd, isDiverge) => {
      ctx.strokeStyle = 'rgba(248, 250, 248, 0.9)';
      ctx.lineWidth = 0.28;
      ctx.setLineDash(isDiverge ? [2.0, 1.8] : [1.2, 1.1]);
      ctx.beginPath();
      ctx.moveTo(edgeStart.x, edgeStart.y);
      ctx.lineTo(edgeEnd.x, edgeEnd.y);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.strokeStyle = layerElev > 0 ? 'rgba(248, 250, 252, 0.95)' : 'rgba(240, 244, 241, 0.92)';
      ctx.lineWidth = 0.35;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      strokePoly(outerPts);
    };

    ctx.save();

    const hasSlice = i0 >= 0 && i1 > i0;
    const subRamp = hasSlice ? sg.rampPts.slice(i0, i1 + 1) : null;
    const subOuter = hasSlice ? sg.outerCurbPts.slice(i0, i1 + 1) : null;
    const subInner = hasSlice ? sg.innerCurbPts.slice(i0, i1 + 1) : null;

    const buildSlicePoly = (pad = 0, shadowScale = 0) => {
      ctx.beginPath();
      for (let i = 0; i < subRamp.length; i++) {
        const p = subRamp[i];
        const off = sg.slipHalfC + pad;
        const h = Math.max(0, getLZ(p));
        const sx = shadowScale ? h * 3.0 * shadowScale : 0;
        const sy = shadowScale ? h * 4.0 * shadowScale : 0;
        const x = p.x + p.lx * off + sx;
        const y = p.y + p.ly * off + sy;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      for (let i = subRamp.length - 1; i >= 0; i--) {
        const p = subRamp[i];
        const off = sg.slipHalfC + pad;
        const h = Math.max(0, getLZ(p));
        const sx = shadowScale ? h * 3.0 * shadowScale : 0;
        const sy = shadowScale ? h * 4.0 * shadowScale : 0;
        ctx.lineTo(p.x - p.lx * off + sx, p.y - p.ly * off + sy);
      }
      ctx.closePath();
    };

    // PASS 1: Flyover (+1) Soft 2-Layer Ground Shadow & Concrete Support Piers (drawn underneath everything)
    if (hasSlice && layerElev > 0) {
      buildSlicePoly(2.4, 1.12);
      ctx.fillStyle = 'rgba(28, 42, 34, 0.08)';
      ctx.fill();
      buildSlicePoly(0.7, 1.0);
      ctx.fillStyle = 'rgba(24, 36, 30, 0.14)';
      ctx.fill();

      for (let i = 4; i < subRamp.length - 3; i += 7) {
        const p = subRamp[i];
        if (getLZ(p) < 0.32) continue;
        ctx.fillStyle = '#64748b';
        ctx.beginPath();
        ctx.arc(p.x + getLZ(p) * 1.1, p.y + getLZ(p) * 1.5, 1.05, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // PASS 2: Outer Structural Parapet / Shoulder Rims (both ramp slice AND tapers, BEFORE asphalt!)
    if (hasSlice) {
      buildSlicePoly(parapetPad);
      ctx.fillStyle = parapetColor;
      ctx.fill();
    }
    if (drawStartTaper) {
      drawTaperRim(sg.divergeOuterPts, sg.divergeEdgeStart, sg.divergeEdgeEnd, true);
    }
    if (drawEndTaper) {
      drawTaperRim(sg.mergeOuterPts, sg.mergeEdgeStart, sg.mergeEdgeEnd, false);
    }

    // PASS 3: Unified Flush Asphalt (ramp slice + host-merged tapers — ZERO parapet line cutting across!)
    if (hasSlice) {
      buildSlicePoly(0);
      ctx.fillStyle = asphalt;
      ctx.fill();
      if (this.asphaltPattern) {
        ctx.fillStyle = this.asphaltPattern;
        ctx.fill();
      }
    }
    if (drawStartTaper) {
      drawTaperAsphalt(sg.divergeOuterPts, sg.divergeEdgeStart, sg.divergeEdgeEnd, sg.leftA, true);
    }
    if (drawEndTaper) {
      drawTaperAsphalt(sg.mergeOuterPts, sg.mergeEdgeStart, sg.mergeEdgeEnd, sg.leftB, false);
    }

    // PASS 4: Underpass Tunnel Portal Lintel at elev ≈ -0.35
    if (hasSlice && layerElev < 0) {
      for (let i = 0; i < subRamp.length - 1; i++) {
        const pA = subRamp[i];
        const pB = subRamp[i + 1];
        if ((pA.elev > -0.36 && pB.elev <= -0.36) || (pA.elev <= -0.36 && pB.elev > -0.36)) {
          const mx = (pA.x + pB.x) * 0.5;
          const my = (pA.y + pB.y) * 0.5;
          const w = sg.slipHalfC + 1.25;
          ctx.save();
          ctx.strokeStyle = '#94a3b8';
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.moveTo(mx - pA.lx * w, my - pA.ly * w);
          ctx.lineTo(mx + pA.lx * w, my + pA.ly * w);
          ctx.stroke();
          ctx.strokeStyle = '#334155';
          ctx.lineWidth = 0.5;
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // PASS 5: Selection / Delete Hover Highlight
    if (hasSlice && (isSelected || isDeleteHover)) {
      buildSlicePoly(1.3);
      ctx.strokeStyle = isDeleteHover ? 'rgba(220, 65, 55, 0.7)' : 'rgba(70, 204, 144, 0.65)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // PASS 6: Crisp Continuous White Curbs, 2-Lane Dashed Divider, Dashed Diverge/Merge Guides & Flow Arrows
    if (hasSlice) {
      ctx.strokeStyle = layerElev > 0 ? 'rgba(248, 250, 252, 0.95)' : 'rgba(240, 244, 241, 0.9)';
      ctx.lineWidth = 0.35;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      strokePoly(subOuter);
      strokePoly(subInner);

      // 2-Lane Slip Road dashed white lane divider along ramp centerline
      if (sg.lanes === 2) {
        ctx.strokeStyle = 'rgba(244, 246, 244, 0.86)';
        ctx.lineWidth = 0.24;
        ctx.setLineDash([2.8, 3.0]);
        strokePoly(subRamp);
        ctx.setLineDash([]);
      }

      ctx.fillStyle = layerElev < 0 ? 'rgba(203, 213, 225, 0.72)' : 'rgba(246, 249, 246, 0.82)';
      const arrowIndices = [Math.floor(subRamp.length * 0.33), Math.floor(subRamp.length * 0.67)];
      const laneOffsets = sg.lanes === 2 ? [LANE_WIDTH * 0.5, -LANE_WIDTH * 0.5] : [0];
      for (const idx of arrowIndices) {
        if (idx <= 1 || idx >= subRamp.length - 2) continue;
        const pt = subRamp[idx];
        for (const lo of laneOffsets) {
          ctx.save();
          ctx.translate(pt.x + pt.lx * lo, pt.y + pt.ly * lo);
          ctx.rotate(Math.atan2(pt.ty, pt.tx));
          ctx.beginPath();
          ctx.moveTo(1.7, 0);
          ctx.lineTo(-0.9, -0.75);
          ctx.lineTo(-0.4, 0);
          ctx.lineTo(-0.9, 0.75);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
      }
    }
    if (drawStartTaper) {
      drawTaperMarkings(sg.divergeOuterPts, sg.divergeEdgeStart, sg.divergeEdgeEnd, true);
    }
    if (drawEndTaper) {
      drawTaperMarkings(sg.mergeOuterPts, sg.mergeEdgeStart, sg.mergeEdgeEnd, false);
    }

    ctx.restore();
  }

  _drawEngineeredSlipRoad(ctx, roadGraph, seg, uiState, elevation) {
    const sg = computeSlipRoadGeometry(roadGraph, seg);
    if (!sg) return;
    this._drawEngineeredSlipRoadGeom(ctx, sg, seg.id, uiState, elevation, false);
  }

  _drawEngineeredSlipRoadGeom(ctx, sg, id, uiState, elevation, isIndependent = false) {
    const hasMainA = sg.hasMainA !== false;
    const hasMainB = sg.hasMainB !== false;
    const asphalt = elevation < 0 ? '#2b3237' : sg.asphaltColor;
    const strokePoly = (pts) => {
      if (pts.length < 2) return;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    };

    ctx.save();

    // 1. Subtle dark shoulder border along outer & inner ramp silhouette
    const buildUnifiedAsphaltPath = (extraPad = 0) => {
      const outer = sg.fullOuterCurb.map((p, idx) => {
        if (extraPad === 0) return p;
        const prev = sg.fullOuterCurb[Math.max(0, idx - 1)];
        const next = sg.fullOuterCurb[Math.min(sg.fullOuterCurb.length - 1, idx + 1)];
        const dx = next.x - prev.x;
        const dy = next.y - prev.y;
        const len = Math.hypot(dx, dy) || 1;
        return { x: p.x + (dy / len) * extraPad, y: p.y - (dx / len) * extraPad };
      });
      const innerRev = [...sg.innerCurbPts].reverse().map((p, idx, arr) => {
        if (extraPad === 0) return p;
        const prev = arr[Math.max(0, idx - 1)];
        const next = arr[Math.min(arr.length - 1, idx + 1)];
        const dx = next.x - prev.x;
        const dy = next.y - prev.y;
        const len = Math.hypot(dx, dy) || 1;
        return { x: p.x + (dy / len) * extraPad, y: p.y - (dx / len) * extraPad };
      });

      ctx.beginPath();
      ctx.moveTo(outer[0].x, outer[0].y);
      for (let i = 1; i < outer.length; i++) ctx.lineTo(outer[i].x, outer[i].y);
      // Connect cleanly along the merge edge opening back to innerCurb end (flush with main road B outer edge)
      ctx.lineTo(sg.mergeEdgeStart.x, sg.mergeEdgeStart.y);
      for (let i = 1; i < innerRev.length; i++) ctx.lineTo(innerRev[i].x, innerRev[i].y);
      // Connect cleanly along the diverge edge opening back to start (flush with main road A outer edge)
      ctx.lineTo(sg.divergeEdgeStart.x, sg.divergeEdgeStart.y);
      ctx.closePath();
    };

    // Outer shoulder rim
    buildUnifiedAsphaltPath(0.6);
    ctx.fillStyle = elevation < 0 ? '#1d2226' : '#32383c';
    ctx.fill();

    // Main unified Slip Road + Diverge/Merge Taper asphalt (100% flush with main road!)
    buildUnifiedAsphaltPath(0);
    ctx.fillStyle = asphalt;
    ctx.fill();
    if (this.asphaltPattern) {
      ctx.fillStyle = this.asphaltPattern;
      ctx.fill();
    }

    // Selection / Delete hover highlight (only while hovering/selected — 0% visual artifacts otherwise!)
    const isSelected = isIndependent ? uiState.selectedSlipId === id : uiState.selectedSegId === id;
    const isDeleteHover =
      uiState.tool === 'delete' && (isIndependent ? uiState.hoverSlipId === id : uiState.hoverSegId === id);
    if (isSelected || isDeleteHover) {
      buildUnifiedAsphaltPath(1.2);
      ctx.strokeStyle = isDeleteHover ? 'rgba(220, 65, 55, 0.65)' : 'rgba(70, 204, 144, 0.55)';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // 2. Cleanly erase main road's solid white edge line ONLY along the Diverge & Merge openings
    const eraseEdgeStrip = (pStart, pEnd, leftN) => {
      const inX = -leftN.x * 0.75;
      const inY = -leftN.y * 0.75;
      ctx.beginPath();
      ctx.moveTo(pStart.x, pStart.y);
      ctx.lineTo(pEnd.x, pEnd.y);
      ctx.lineTo(pEnd.x + inX, pEnd.y + inY);
      ctx.lineTo(pStart.x + inX, pStart.y + inY);
      ctx.closePath();
      ctx.fillStyle = asphalt;
      ctx.fill();
    };
    if (hasMainA) eraseEdgeStrip(sg.divergeEdgeStart, sg.divergeEdgeEnd, sg.leftA);
    if (hasMainB) eraseEdgeStrip(sg.mergeEdgeStart, sg.mergeEdgeEnd, sg.leftB);

    // 3. Crisp Highway Dashed Diverge & Merge Guide Lines right along the leftmost lane boundary!
    ctx.strokeStyle = 'rgba(248, 250, 248, 0.88)';
    ctx.lineWidth = 0.28;
    if (hasMainA) {
      ctx.setLineDash([2.0, 1.8]);
      ctx.beginPath();
      ctx.moveTo(sg.divergeEdgeStart.x, sg.divergeEdgeStart.y);
      ctx.lineTo(sg.divergeEdgeEnd.x, sg.divergeEdgeEnd.y);
      ctx.stroke();
    }
    if (hasMainB) {
      ctx.setLineDash([1.2, 1.1]); // Tighter Give-Way merge dashes on exit
      ctx.beginPath();
      ctx.moveTo(sg.mergeEdgeStart.x, sg.mergeEdgeStart.y);
      ctx.lineTo(sg.mergeEdgeEnd.x, sg.mergeEdgeEnd.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // 4. Seamless Continuous White Outer & Inner Edge Lines (ZERO breaks, ZERO crossing lines!)
    ctx.strokeStyle = 'rgba(240, 244, 241, 0.92)';
    ctx.lineWidth = 0.35;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    strokePoly(sg.fullOuterCurb);
    strokePoly(sg.innerCurbPts);

    if (sg.lanes === 2) {
      ctx.strokeStyle = 'rgba(244, 246, 244, 0.86)';
      ctx.lineWidth = 0.24;
      ctx.setLineDash([2.8, 3.0]);
      strokePoly(sg.rampPts);
      ctx.setLineDash([]);
    }

    // 5. Crisp One-Way Directional Arrows following the exact actual Cubic Bezier curvature
    ctx.fillStyle = 'rgba(246, 249, 246, 0.78)';
    const nPts = sg.rampPts.length;
    for (const frac of [0.24, 0.5, 0.76]) {
      const pt = sg.rampPts[Math.min(nPts - 1, Math.round(frac * (nPts - 1)))];
      ctx.save();
      ctx.translate(pt.x, pt.y);
      ctx.rotate(Math.atan2(pt.ty, pt.tx));
      ctx.beginPath();
      ctx.moveTo(1.75, 0);
      ctx.lineTo(-1.05, -0.92);
      ctx.lineTo(-0.5, 0);
      ctx.lineTo(-1.05, 0.92);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();
  }

  /**
   * Unified Parametric Roundabout Markings & Outer Edge/Kerb (Shared Geometry Engine):
   * - Exact trimmed outer kerb & outer edge line (ZERO seam breaks or overlapping strokes!)
   * - Seamless 360° inner boundary line (Jakarta solid yellow / Standard white / Minimal)
   * - Seamless 360° concentric dashed white lane dividers for 1..6 circulating lanes (circle OR oval!)
   * - Curved circulating directional arrows aligned to exact ellipse/circle tangent
   */
  _drawJakartaRoundaboutMarkings(ctx, roadGraph, zoom = 1.0) {
    if (!roadGraph.roundabouts || roadGraph.roundabouts.length === 0) return;
    ctx.save();
    for (const rb of roadGraph.roundabouts) {
      const spec = computeRoundaboutSpec(rb);
      const mode = spec.markingMode || 'jakarta';
      const lanes = spec.lanes;

      // Collect all connected approach arm mouths so outer kerb & outer edge trim seamlessly!
      const arms = roadGraph.getRoundaboutArms ? roadGraph.getRoundaboutArms(rb.id) : [];
      const armMouths = [];
      for (const a of arms) {
        const armSpec = computeRoadGeometrySpec(a.seg);
        const effR = Math.max(12, Math.hypot(
          Math.cos(a.theta) * (spec.rx + spec.halfC),
          Math.sin(a.theta) * (spec.ry + spec.halfC)
        ));
        // Exact angular half-span matching _drawJunctionEdgeCurves Cubic Bezier bell-mouth flare endpoints!
        const halfGapRad = Math.min(0.48, (armSpec.carriagewayW * 0.5 + 4.4) / effR);
        armMouths.push({ theta: a.theta, halfGapRad });
      }
      const outerIntervals = computeRoundaboutOuterArcIntervals(spec, armMouths);

      // 1. Clean Outer Kerb & Outer Road Edge Line along every uninterrupted arc between arms
      const outerKerbColor = spec.kerbStyle === 'concrete' ? '#b8c2be' : spec.kerbStyle === 'garden' ? '#c6c2bc' : '#d8deda';
      for (const iv of outerIntervals) {
        // Outer kerb rim just outside paved shoulder
        traceRoundaboutOpenArc(ctx, spec, spec.kerbOuterOffset, iv.start, iv.end, zoom);
        ctx.strokeStyle = outerKerbColor;
        ctx.lineWidth = 0.65;
        ctx.setLineDash([]);
        ctx.stroke();

        // Crisp outer solid white road edge line
        traceRoundaboutOpenArc(ctx, spec, spec.outerOffset, iv.start, iv.end, zoom);
        ctx.strokeStyle = 'rgba(244, 247, 245, 0.92)';
        ctx.lineWidth = 0.36;
        ctx.stroke();
      }

      // 2. Continuous 360° Inner Boundary Line (follows exact circle or oval inner carriageway edge)
      traceRoundaboutClosedContour(ctx, spec, spec.innerOffset + 0.14, zoom);
      ctx.strokeStyle = mode === 'jakarta' ? '#f2c14e' : mode === 'standard' ? 'rgba(246, 248, 246, 0.92)' : 'rgba(235, 240, 237, 0.65)';
      ctx.lineWidth = mode === 'minimal' ? 0.28 : 0.38;
      ctx.setLineDash([]);
      ctx.stroke();

      // 3. Continuous 360° Concentric Dashed White Lane Dividers (1..6 lanes, exact offset curves!)
      if (lanes >= 2) {
        ctx.strokeStyle = mode === 'minimal' ? 'rgba(244, 246, 244, 0.62)' : 'rgba(248, 250, 248, 0.90)';
        ctx.lineWidth = 0.26;
        ctx.setLineDash([3.6, 3.2]);
        for (let k = 1; k < lanes; k++) {
          const divOff = spec.innerOffset + k * spec.laneWidth;
          traceRoundaboutClosedContour(ctx, spec, divOff, zoom);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }

      // 4. Curved Clockwise Circulating Directional Arrows in every lane (skip in minimal mode)
      if (mode !== 'minimal') {
        const approxPerim = Math.PI * (3 * (spec.rx + spec.ry) - Math.sqrt((3 * spec.rx + spec.ry) * (spec.rx + 3 * spec.ry)));
        const arrowCount = Math.max(4, Math.min(10, Math.round(approxPerim / 38)));
        ctx.fillStyle = 'rgba(246, 249, 246, 0.72)';
        for (let k = 0; k < lanes; k++) {
          const laneOff = spec.innerOffset + (k + 0.5) * spec.laneWidth;
          const isOuterLane = k === lanes - 1;
          for (let aIdx = 0; aIdx < arrowCount; aIdx++) {
            const th = (aIdx / arrowCount) * Math.PI * 2 + 0.35;
            const pose = evalRoundaboutParam(spec, th, laneOff);
            ctx.save();
            ctx.translate(pose.x, pose.y);
            ctx.rotate(pose.angle);
            // Main forward circulating arrow shaft
            ctx.beginPath();
            ctx.moveTo(1.85, 0);
            ctx.lineTo(0.45, -0.62);
            ctx.lineTo(0.45, -0.24);
            ctx.lineTo(-1.35, -0.24);
            ctx.lineTo(-1.35, 0.24);
            ctx.lineTo(0.45, 0.24);
            ctx.lineTo(0.45, 0.62);
            ctx.closePath();
            ctx.fill();
            // Outermost lane also shows subtle left-exit branch (toward -y = outward from center!)
            if (isOuterLane && lanes >= 2) {
              ctx.beginPath();
              ctx.moveTo(0.1, -0.18);
              ctx.lineTo(0.85, -1.02);
              ctx.lineTo(0.35, -1.02);
              ctx.lineTo(-0.25, -0.22);
              ctx.closePath();
              ctx.fill();
            }
            ctx.restore();
          }
        }
      }
    }
    ctx.restore();
  }

  /**
   * Smooth Cubic Bezier Lane-Guiding Arcs (Marka Pengarah Bundaran) that seamlessly stitch
   * 1, 2, 3, or 4+ lane approach roads into the roundabout's 1..6 concentric ring lanes (circle OR oval!).
   */
  _drawRoundaboutMouthGuidingArcs(ctx, roadGraph, jInfo, zoom = 1.0) {
    const { node, arms } = jInfo;
    const rb = roadGraph.roundabouts.find((r) => r.id === node.roundaboutId);
    if (!rb) return;
    const spec = computeRoundaboutSpec(rb);
    if (spec.markingMode === 'minimal') return;

    const rbLanes = spec.lanes;
    ctx.save();
    ctx.strokeStyle = 'rgba(248, 250, 248, 0.74)';
    ctx.lineWidth = 0.26;
    ctx.setLineDash([1.35, 1.35]);

    for (const arm of arms) {
      if (arm.isRoundabout) continue;
      const seg = arm.seg;
      const armSpec = computeRoadGeometrySpec(seg);
      const flip = arm.isStart ? 1 : -1;
      const baseTheta = worldToRoundaboutTheta(spec, node.x, node.y);
      const effR = Math.max(12, Math.hypot(
        Math.cos(baseTheta) * (spec.rx + spec.halfC),
        Math.sin(baseTheta) * (spec.ry + spec.halfC)
      ));

      // 1. Subtle continuation dashed arc along outer rim across the approach mouth (guides circulating drivers!)
      const mouthHalfRad = Math.min(0.44, (arm.halfC + 2.4) / effR);
      traceRoundaboutOpenArc(ctx, spec, spec.outerOffset, baseTheta - mouthHalfRad, baseTheta + mouthHalfRad, zoom);
      ctx.stroke();

      // 2. Smooth tangent-matched Cubic Bezier guiding curves connecting approach dividers into concentric ring dividers
      if (rbLanes >= 2 && armSpec.laneOffsets.length >= 2) {
        const inLanes = armSpec.laneOffsets.filter((l) => (arm.isStart ? l.dir === -1 : l.dir === 1));
        const outLanes = armSpec.laneOffsets.filter((l) => (arm.isStart ? l.dir === 1 : l.dir === -1));

        const drawCubicGuideSweep = (laneGroup, isEntry) => {
          if (laneGroup.length < 2) return;
          const sorted = [...laneGroup].sort((a, b) => a.offset * flip - b.offset * flip);
          for (let i = 0; i < sorted.length - 1; i++) {
            const divOff = ((sorted[i].offset + sorted[i + 1].offset) * 0.5) * flip;
            const pStart = {
              x: node.x + arm.dir.x * (arm.setback + 0.25) + arm.norm.x * divOff,
              y: node.y + arm.dir.y * (arm.setback + 0.25) + arm.norm.y * divOff,
            };
            const frac = (i + 1) / sorted.length;
            const targetRingIdx = Math.max(1, Math.min(rbLanes - 1, Math.round(frac * rbLanes)));
            const ringDivOff = spec.innerOffset + targetRingIdx * spec.laneWidth;

            // Entry sweeps clockwise (+theta); Exit sweeps counter-clockwise (-theta)
            const sweepRad = Math.min(0.46, (arm.setback * 0.88 + 2.2) / Math.max(12, effR));
            const endTheta = baseTheta + (isEntry ? sweepRad : -sweepRad);
            const pEnd = evalRoundaboutParam(spec, endTheta, ringDivOff);
            const chord = Math.hypot(pEnd.x - pStart.x, pEnd.y - pStart.y);
            const hLen = Math.min(chord * 0.42, 7.5);

            // Tangent at pStart points inward along -arm.dir; tangent at pEnd aligns with ring clockwise/CCW tangent
            const c1 = { x: pStart.x - arm.dir.x * hLen, y: pStart.y - arm.dir.y * hLen };
            const tSign = isEntry ? -1 : 1;
            const c2 = { x: pEnd.x + pEnd.tx * hLen * tSign, y: pEnd.y + pEnd.ty * hLen * tSign };

            ctx.beginPath();
            ctx.moveTo(pStart.x, pStart.y);
            ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, pEnd.x, pEnd.y);
            ctx.stroke();
          }
        };

        drawCubicGuideSweep(inLanes, true);
        drawCubicGuideSweep(outLanes, false);
      }
    }

    ctx.setLineDash([]);
    ctx.restore();
  }

  _drawYieldLineAtRoundabout(ctx, roadGraph, seg, node, distFromCenter) {
    const n0 = roadGraph.nodes.get(seg.n0);
    const n1 = roadGraph.nodes.get(seg.n1);
    if (!n0 || !n1) return;
    const rb = roadGraph.roundabouts.find((r) => r.id === node.roundaboutId);
    const rbSpec = rb ? computeRoundaboutSpec(rb) : null;
    const markingMode = rbSpec ? rbSpec.markingMode : 'jakarta';
    const showZebra = rbSpec ? rbSpec.showZebraCross : true;

    const spec = computeRoadGeometrySpec(seg);
    const segLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
    const isStart = seg.n0 === node.id;
    const t = isStart ? Math.min(0.38, distFromCenter / segLen) : Math.max(0.62, 1 - distFromCenter / segLen);
    const p = quadPoint(n0, seg.ctrl, n1, t);
    const tan = quadTangent(n0, seg.ctrl, n1, t);
    const outAngle = isStart ? Math.atan2(tan.y, tan.x) : Math.atan2(-tan.y, -tan.x);
    const flip = isStart ? 1 : -1;

    const inLanes = spec.laneOffsets.filter((l) => (isStart ? l.dir === -1 : l.dir === 1));
    const outLanes = spec.laneOffsets.filter((l) => (isStart ? l.dir === 1 : l.dir === -1));

    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(outAngle); // +x points away from roundabout, -x points into roundabout

    // 1. Double-Dashed White Give Way / Yield Line + crisp yield triangles on incoming lanes
    if (inLanes.length > 0 && markingMode !== 'minimal') {
      const yMin = Math.min(...inLanes.map((l) => l.offset * flip - l.width * 0.45));
      const yMax = Math.max(...inLanes.map((l) => l.offset * flip + l.width * 0.45));

      ctx.strokeStyle = 'rgba(250, 252, 250, 0.95)';
      ctx.lineWidth = 0.46;
      ctx.setLineDash([0.95, 0.75]);
      ctx.beginPath();
      ctx.moveTo(0.15, yMin);
      ctx.lineTo(0.15, yMax);
      ctx.moveTo(0.95, yMin);
      ctx.lineTo(0.95, yMax);
      ctx.stroke();
      ctx.setLineDash([]);

      // White Give Way triangles pointing toward incoming drivers (+x)
      ctx.fillStyle = 'rgba(250, 252, 250, 0.94)';
      for (const l of inLanes) {
        const ly = l.offset * flip;
        ctx.beginPath();
        ctx.moveTo(3.15, ly);
        ctx.lineTo(1.75, ly - 0.72);
        ctx.lineTo(1.75, ly + 0.72);
        ctx.closePath();
        ctx.fill();
      }
    }

    // 2. Exit-only 1-way / Ramp-out directional flow arrows (no Give Way line!)
    if (outLanes.length > 0 && inLanes.length === 0 && markingMode !== 'minimal') {
      ctx.fillStyle = 'rgba(250, 252, 250, 0.86)';
      for (const l of outLanes) {
        const ly = l.offset * flip;
        ctx.beginPath();
        ctx.moveTo(3.3, ly);
        ctx.lineTo(1.1, ly - 0.82);
        ctx.lineTo(1.1, ly - 0.28);
        ctx.lineTo(-0.4, ly - 0.28);
        ctx.lineTo(-0.4, ly + 0.28);
        ctx.lineTo(1.1, ly + 0.28);
        ctx.lineTo(1.1, ly + 0.82);
        ctx.closePath();
        ctx.fill();
      }
    }

    // 3. Approach Zebra Crossing cleanly behind Give Way line (when approach is long enough & enabled!)
    if (showZebra && markingMode !== 'minimal' && segLen > distFromCenter + 9.5) {
      const zebraX = 4.9;
      const zebraW = 2.6;
      const halfC = spec.carriagewayW * 0.5 - 0.35;
      ctx.fillStyle = 'rgba(248, 250, 248, 0.86)';
      for (let y = -halfC + 0.3; y <= halfC - 0.75; y += 1.35) {
        ctx.fillRect(zebraX, y, zebraW, 0.68);
      }
    }

    // 4. Subtle Teardrop Splitter Island Chevron on wide 2-way approaches (separates entry & exit cleanly!)
    if (inLanes.length > 0 && outLanes.length > 0 && markingMode === 'jakarta' && spec.carriagewayW >= 7.0) {
      const splitY = ((Math.max(...inLanes.map((l) => l.offset * flip)) + Math.min(...outLanes.map((l) => l.offset * flip))) * 0.5) || 0;
      ctx.fillStyle = '#dfe5e1';
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 0.26;
      ctx.beginPath();
      ctx.moveTo(0.2, splitY - 0.85);
      ctx.quadraticCurveTo(2.4, splitY - 0.55, 3.8, splitY);
      ctx.quadraticCurveTo(2.4, splitY + 0.55, 0.2, splitY + 0.85);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    ctx.restore();
  }

  _computeCurbFilletCtrl(pA, dirA, pB, dirB, node, maxReach) {
    // Intersect curb lines moving back toward the corner vertex
    const dAx = -dirA.x;
    const dAy = -dirA.y;
    const dBx = -dirB.x;
    const dBy = -dirB.y;
    const denom = dAx * dBy - dAy * dBx;
    if (Math.abs(denom) > 0.12) {
      const dx = pB.x - pA.x;
      const dy = pB.y - pA.y;
      const t = (dx * dBy - dy * dBx) / denom;
      if (t > 0 && t < maxReach * 1.5) {
        return { x: pA.x + dAx * t, y: pA.y + dAy * t };
      }
    }
    // Smooth fallback for near-collinear obtuse bends (e.g., wide Y-junction)
    const midX = (pA.x + pB.x) * 0.5;
    const midY = (pA.y + pB.y) * 0.5;
    return {
      x: midX * 0.68 + node.x * 0.32,
      y: midY * 0.68 + node.y * 0.32,
    };
  }

  _drawYellowBoxJunction(ctx, node, arms, maxCarriage) {
    if (arms.length < 3) return;
    let mainArm = arms[0];
    let widest = 0;
    let maxReach = 10;
    for (const a of arms) {
      if (a.halfC > widest) {
        widest = a.halfC;
        mainArm = a;
      }
      if (a.setback > maxReach) maxReach = a.setback;
    }

    // Trace exact-fit intersection polygon right up to every arm mouth & curved corner fillet
    // (Automatically forms T-box, Y-box, + square, skewed X diamond/parallelogram, or 5-way Perlimaan!)
    const traceExactBox = () => {
      ctx.beginPath();
      for (let i = 0; i < arms.length; i++) {
        const a = arms[i];
        const b = arms[(i + 1) % arms.length];
        let delta = b.angle - a.angle;
        if (delta <= 0) delta += Math.PI * 2;

        const reachA = Math.max(2.6, a.setback - 0.75);
        const reachB = Math.max(2.6, b.setback - 0.75);
        const hwA = Math.max(2.2, a.halfC * 0.88);
        const hwB = Math.max(2.2, b.halfC * 0.88);

        const pA = {
          x: node.x + a.dir.x * reachA + a.norm.x * hwA,
          y: node.y + a.dir.y * reachA + a.norm.y * hwA,
        };
        const pB = {
          x: node.x + b.dir.x * reachB - b.norm.x * hwB,
          y: node.y + b.dir.y * reachB - b.norm.y * hwB,
        };

        if (i === 0) ctx.moveTo(pA.x, pA.y);
        else ctx.lineTo(pA.x, pA.y);

        if (Math.abs(delta - Math.PI) < 0.24) {
          ctx.lineTo(pB.x, pB.y);
        } else {
          const ctrl = this._computeCurbFilletCtrl(pA, a.dir, pB, b.dir, node, Math.max(reachA, reachB));
          ctx.quadraticCurveTo(ctrl.x, ctrl.y, pB.x, pB.y);
        }
      }
      ctx.closePath();
    };

    ctx.save();

    // 1. Subtle dark asphalt contrast backing inside the exact yellow box
    traceExactBox();
    ctx.fillStyle = 'rgba(26, 30, 34, 0.24)';
    ctx.fill();

    // 2. Clipped diagonal yellow criss-cross hatch lines (Yellow Box khas Indonesia)
    ctx.save();
    traceExactBox();
    ctx.clip();

    ctx.translate(node.x, node.y);
    ctx.rotate(mainArm.angle);
    const span = maxReach + maxCarriage + 10;
    const step = 3.2;
    ctx.strokeStyle = 'rgba(245, 198, 48, 0.88)';
    ctx.lineWidth = 0.46;
    ctx.beginPath();
    for (let d = -span * 1.5; d <= span * 1.5; d += step) {
      ctx.moveTo(d - span, -span);
      ctx.lineTo(d + span, span);
      ctx.moveTo(d + span, -span);
      ctx.lineTo(d - span, span);
    }
    ctx.stroke();
    ctx.restore();

    // 3. Crisp outer yellow box border hugging the exact intersection silhouette
    traceExactBox();
    ctx.strokeStyle = '#f5c630';
    ctx.lineWidth = 0.66;
    ctx.lineJoin = 'round';
    ctx.stroke();

    ctx.restore();
  }

  /**
   * Minimalist Region Border (Layer 7): subtle inner bevel glow + crisp thin dashed dark outline.
   */
  _drawRegionBorder(ctx, terrain, camera) {
    const bp = this._getBoundaryPath2D(terrain);
    if (!bp) return;
    const invZ = camera && camera.zoom ? 1 / camera.zoom : 1;

    // Crisp solid continuous soft-red boundary outline using cached Path2D (inner bevel drawn inside single region clip)
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = TERRAIN_COLORS.boundaryHalo;
    ctx.lineWidth = Math.max(2.6, 3.6 * invZ);
    ctx.stroke(bp);
    ctx.strokeStyle = TERRAIN_COLORS.boundaryStroke;
    ctx.lineWidth = Math.max(1.6, 2.0 * invZ);
    ctx.setLineDash([]);
    ctx.stroke(bp);
    ctx.restore();
  }

  _drawAlignmentGrid(ctx, terrain, camera, isBuildTool = false) {
    if (!camera || camera.zoom < 0.25) return; // hide grid completely below 25% zoom
    const bounds = this._activeBounds || camera.getVisibleBounds();
    const half = terrain ? terrain.half : 1200;
    const minX = Math.max(-half, bounds.minX);
    const maxX = Math.min(half, bounds.maxX);
    const minY = Math.max(-half, bounds.minY);
    const maxY = Math.min(half, bounds.maxY);

    const showMinor = camera.zoom >= 0.55 || (isBuildTool && camera.zoom >= 0.42);
    const minorStep = camera.zoom > 0.85 ? 25 : 50;
    const majorStep = 100;
    const invZ = 1 / camera.zoom;

    ctx.save();
    if (!this._regionClipped) {
      const bp = this._getBoundaryPath2D(terrain);
      if (bp) ctx.clip(bp);
    }

    // Minor grid lines (8-10% opacity, shown only when zoomed in or actively building)
    if (showMinor) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
      ctx.lineWidth = 0.75 * invZ;
      ctx.beginPath();
      const startX = Math.floor(minX / minorStep) * minorStep;
      const startY = Math.floor(minY / minorStep) * minorStep;
      for (let x = startX; x <= maxX; x += minorStep) {
        if (x % majorStep === 0) continue;
        ctx.moveTo(x, minY);
        ctx.lineTo(x, maxY);
      }
      for (let y = startY; y <= maxY; y += minorStep) {
        if (y % majorStep === 0) continue;
        ctx.moveTo(minX, y);
        ctx.lineTo(maxX, y);
      }
      ctx.stroke();
    }

    // Major 100m grid lines (8-13% subtle opacity)
    const majorAlpha = camera.zoom < 0.4 ? 0.08 : 0.12;
    ctx.strokeStyle = `rgba(34, 56, 42, ${majorAlpha})`;
    ctx.lineWidth = 0.85 * invZ;
    ctx.beginPath();
    const mStartX = Math.floor(minX / majorStep) * majorStep;
    const mStartY = Math.floor(minY / majorStep) * majorStep;
    for (let x = mStartX; x <= maxX; x += majorStep) {
      ctx.moveTo(x, minY);
      ctx.lineTo(x, maxY);
    }
    for (let y = mStartY; y <= maxY; y += majorStep) {
      ctx.moveTo(minX, y);
      ctx.lineTo(maxX, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  _drawSegmentMarkings(
    ctx,
    roadGraph,
    seg,
    n0,
    n1,
    trimStartMeters = 0,
    trimEndMeters = 0,
    outerTrimStartMeters = 0,
    outerTrimEndMeters = 0
  ) {
    const spec = computeRoadGeometrySpec(seg);
    const preset = ROAD_TYPES[seg.type] || ROAD_TYPES.local;
    const steps = adaptiveQuadSteps(n0, seg.ctrl, n1, 22, 64);

    // Compute exact normalized [tStart, tEnd] so markings stop cleanly at intersection/roundabout mouths
    const approxLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
    const tStart = seg.isRoundabout ? 0 : Math.min(0.42, trimStartMeters / approxLen);
    const tEnd = seg.isRoundabout ? 1 : Math.max(tStart + 0.04, 1 - Math.min(0.42, trimEndMeters / approxLen));

    const drawOffsetCurve = (offset, style, width, dash = [], customStart = tStart, customEnd = tEnd) => {
      if (customEnd <= customStart + 0.01) return;
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const t = customStart + ((customEnd - customStart) * i) / steps;
        const p = quadPoint(n0, seg.ctrl, n1, t);
        const n = quadNormal(n0, seg.ctrl, n1, t);
        const x = p.x + n.x * offset;
        const y = p.y + n.y * offset;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = style;
      ctx.lineWidth = width;
      ctx.setLineDash(dash);
      ctx.stroke();
      ctx.restore();
    };

    // All roundabout outer kerb, outer edge, inner boundary, concentric lane dividers & curved arrows
    // are rendered seamlessly from one shared parametric contour in _drawJakartaRoundaboutMarkings!
    const edgeOff = spec.carriagewayW * 0.5;
    if (seg.isRoundabout) return;

    const markStyle = preset.markingStyle || 'standard';

    // Rural Dirt Road: subtle compacted wheel ruts along each lane, ZERO painted road markings!
    if (seg.type === 'dirt') {
      for (const l of spec.laneOffsets) {
        drawOffsetCurve(l.offset - 0.62, 'rgba(98, 72, 44, 0.34)', 0.44);
        drawOffsetCurve(l.offset + 0.62, 'rgba(98, 72, 44, 0.34)', 0.44);
      }
      if (seg.barrier) {
        drawOffsetCurve(-spec.pavedW * 0.5, '#92795e', 0.55);
        drawOffsetCurve(spec.pavedW * 0.5, '#92795e', 0.55);
      }
      return;
    }

    // Plain Black Hotmix Asphalt: 100% clean polos without any painted road markings!
    if (markStyle === 'none') {
      if (seg.barrier) {
        drawOffsetCurve(-spec.pavedW * 0.5, '#d2d7d4', 0.65);
        drawOffsetCurve(spec.pavedW * 0.5, '#d2d7d4', 0.65);
      }
      if ((seg.elevation || 0) < 0) {
        drawOffsetCurve(-spec.totalW * 0.5, 'rgba(255,255,255,0.45)', 0.5, [4, 4]);
        drawOffsetCurve(spec.totalW * 0.5, 'rgba(255,255,255,0.45)', 0.5, [4, 4]);
      }
      return;
    }

    // Residential Paving Road (2-lane Conblock): crisp concrete kerb borders, ZERO center markings!
    if (markStyle === 'paving') {
      drawOffsetCurve(-edgeOff, '#d8deda', 0.48);
      drawOffsetCurve(edgeOff, '#d8deda', 0.48);
      drawOffsetCurve(-edgeOff + 0.32, 'rgba(64, 72, 78, 0.38)', 0.18);
      drawOffsetCurve(edgeOff - 0.32, 'rgba(64, 72, 78, 0.38)', 0.18);
      if (seg.barrier) {
        drawOffsetCurve(-spec.pavedW * 0.5, '#d2d7d4', 0.65);
        drawOffsetCurve(spec.pavedW * 0.5, '#d2d7d4', 0.65);
      }
      return;
    }

    // Outer solid edge lines (Local = subtle thin neighborhood edge; Collector/Arterial/Utama = crisp bold edge)
    const edgeLineW = markStyle === 'local' ? 0.22 : markStyle === 'collector' ? 0.38 : 0.35;
    drawOffsetCurve(-edgeOff, preset.edgeColor, edgeLineW);
    drawOffsetCurve(edgeOff, preset.edgeColor, edgeLineW);

    // Collector distinctive Indonesian black-and-white kanstin curb accent along sidewalk borders!
    if (markStyle === 'collector' && seg.sidewalk && (seg.elevation || 0) >= 0) {
      const curbOff = spec.pavedW * 0.5 + 0.18;
      drawOffsetCurve(-curbOff, '#eef2ef', 0.42);
      drawOffsetCurve(-curbOff, '#252b30', 0.42, [1.8, 1.8]);
      drawOffsetCurve(curbOff, '#eef2ef', 0.42);
      drawOffsetCurve(curbOff, '#252b30', 0.42, [1.8, 1.8]);
    }

    // Guardrail / barrier visual on edges
    if (seg.barrier) {
      drawOffsetCurve(-spec.pavedW * 0.5, '#d2d7d4', 0.65);
      drawOffsetCurve(spec.pavedW * 0.5, '#d2d7d4', 0.65);
    }

    // Internal lane dividers
    for (let i = 0; i < spec.laneOffsets.length - 1; i++) {
      const lA = spec.laneOffsets[i];
      const lB = spec.laneOffsets[i + 1];
      const midOff = (lA.offset + lB.offset) * 0.5;
      if (lA.dir !== lB.dir) {
        if (spec.hasMedian) continue;
        if (markStyle === 'local') {
          // Local neighborhood road: single subtle dashed white center line (clearly distinct from Collector!)
          drawOffsetCurve(midOff, 'rgba(232, 238, 234, 0.62)', 0.22, [2.4, 3.8]);
        } else {
          // Collector / Arterial / Utama: crisp Indonesian Dishub double yellow center line
          drawOffsetCurve(midOff - 0.32, '#f2c14e', 0.28);
          drawOffsetCurve(midOff + 0.32, '#f2c14e', 0.28);
        }
      } else {
        // Dashed white lane divider
        drawOffsetCurve(midOff, 'rgba(244, 246, 244, 0.85)', 0.24, [3.2, 3.6]);
      }
    }

    // Raised Avenue / Median strip — 3 player-selectable styles: 'trees' (Pepohonan), 'lamps' (Lampu), 'concrete' (Beton)
    const mStyle = seg.medianStyle || (seg.type === 'toll' ? 'concrete' : 'trees');
    if (spec.hasMedian && spec.medianOffset !== null) {
      if (mStyle === 'concrete') {
        // Precast concrete Jersey barrier median with bevel ridge & block joints
        drawOffsetCurve(spec.medianOffset, '#848d91', spec.medianW);
        drawOffsetCurve(spec.medianOffset, '#bcc4c7', Math.max(0.6, spec.medianW - 0.45));
        drawOffsetCurve(spec.medianOffset, '#dce3e6', Math.max(0.28, spec.medianW * 0.24));
        drawOffsetCurve(spec.medianOffset, 'rgba(72, 80, 84, 0.45)', Math.max(0.6, spec.medianW - 0.55), [0.4, 4.8]);
      } else if (mStyle === 'lamps') {
        // Architectural stone median plaza for double-arm PJU street lamps
        drawOffsetCurve(spec.medianOffset, '#ccd2ce', spec.medianW);
        drawOffsetCurve(spec.medianOffset, '#9ea7a2', Math.max(0.55, spec.medianW - 0.55));
        drawOffsetCurve(spec.medianOffset, 'rgba(235, 240, 237, 0.35)', 0.25, [2.2, 3.8]);
      } else {
        // Tropical manicured green avenue median (Pepohonan)
        drawOffsetCurve(spec.medianOffset, '#c9cfc9', spec.medianW);
        drawOffsetCurve(spec.medianOffset, '#5f9e53', Math.max(0.5, spec.medianW - 0.55));
      }
    }

    // Underpass subtle dashed subterranean roof edge hint
    if ((seg.elevation || 0) < 0) {
      drawOffsetCurve(-spec.totalW * 0.5, 'rgba(255,255,255,0.45)', 0.5, [4, 4]);
      drawOffsetCurve(spec.totalW * 0.5, 'rgba(255,255,255,0.45)', 0.5, [4, 4]);
    }

    // Directional lane arrows along the curve (omitted on quiet Local neighborhood roads for clear distinction from Collector!)
    if (markStyle !== 'local') {
      const arrowTs = seg.isRoundabout ? [0.5] : [0.3, 0.7];
      ctx.fillStyle = seg.busway ? 'rgba(255, 240, 232, 0.75)' : 'rgba(244, 247, 244, 0.62)';
      for (const t of arrowTs) {
        const p = quadPoint(n0, seg.ctrl, n1, t);
        const n = quadNormal(n0, seg.ctrl, n1, t);
        const tan = quadTangent(n0, seg.ctrl, n1, t);
        const baseAngle = Math.atan2(tan.y, tan.x);
        for (const l of spec.laneOffsets) {
          ctx.save();
          ctx.translate(p.x + n.x * l.offset, p.y + n.y * l.offset);
          ctx.rotate(l.dir > 0 ? baseAngle : baseAngle + Math.PI);
          ctx.beginPath();
          ctx.moveTo(1.7, 0);
          ctx.lineTo(-1.1, -0.95);
          ctx.lineTo(-0.55, 0);
          ctx.lineTo(-1.1, 0.95);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
      }
    }

    // Road-furniture details: Avenue Trees / Concrete Reflectors & Road-Type PJU Street Lamps (generous spacing, never crowded!)
    if (!seg.isRoundabout && !seg.isSlipRoad && (seg.elevation || 0) >= 0) {
      this._drawSegmentFurnitureAndLamps(ctx, seg, n0, n1, spec, trimStartMeters, trimEndMeters, mStyle);
    }
  }

  _drawSegmentFurnitureAndLamps(ctx, seg, n0, n1, spec, trimStart, trimEnd, mStyle) {
    const approxLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
    const startPad = Math.max(trimStart + 10, 12);
    const endPad = Math.max(trimEnd + 10, 12);
    const usableLen = approxLen - startPad - endPad;
    if (usableLen < 16) return;

    const sampleAtDist = (d) => {
      const t = Math.max(0.03, Math.min(0.97, d / approxLen));
      const p = quadPoint(n0, seg.ctrl, n1, t);
      const n = quadNormal(n0, seg.ctrl, n1, t);
      const tan = quadTangent(n0, seg.ctrl, n1, t);
      return { p, n, tan, ang: Math.atan2(tan.y, tan.x) };
    };

    // Helper: crisp top-down PJU street lamp (single-arm roadside or double-arm center median)
    const isNight = this._timeOfDay === 'night';
    const isDusk = this._timeOfDay === 'dusk';
    const glowScale = isNight ? 2.35 : isDusk ? 1.55 : 1.0;
    const glowAlpha = isNight ? 0.46 : isDusk ? 0.32 : 0.20;

    // Sleek 2D Halte Busway (Trans-Nusantara BRT shelter) at midpoint of busway corridors
    if (seg.busway && usableLen >= 34) {
      const { p, n, ang } = sampleAtDist(approxLen * 0.5);
      const shelterOff = spec.pavedW * 0.5 + (spec.sidewalkW > 0 ? spec.sidewalkW * 0.52 : 1.6);
      const sx = p.x - n.x * shelterOff;
      const sy = p.y - n.y * shelterOff;
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(ang);
      ctx.fillStyle = 'rgba(14, 26, 22, 0.24)';
      ctx.fillRect(-5.8 + 0.6, -1.6 + 0.7, 11.6, 3.2);
      // Metallic canopy roof
      ctx.fillStyle = '#dde5e9';
      this._roundRect(ctx, -5.8, -1.6, 11.6, 3.2, 0.7);
      ctx.fill();
      // Signature Trans-Nusantara blue-sky glass roof strip & orange accent bar
      ctx.fillStyle = '#2678c5';
      ctx.fillRect(-5.0, -1.05, 10.0, 2.1);
      ctx.fillStyle = '#f28b30';
      ctx.fillRect(-5.4, 1.05, 10.8, 0.42);
      if (isNight || isDusk) {
        ctx.fillStyle = 'rgba(225, 245, 255, 0.42)';
        ctx.fillRect(-4.6, -0.5, 9.2, 1.0);
      }
      ctx.restore();
    }

    const drawLamp = (x, y, ang, armDir, isDouble, style) => {
      const armLen = style === 'highway' ? 3.2 : style === 'major' ? 2.8 : style === 'local' ? 1.9 : 2.35;
      const headR = style === 'highway' ? 1.05 : style === 'local' ? 0.72 : 0.88;
      const glowR = (style === 'highway' ? 4.4 : style === 'local' ? 2.8 : 3.5) * glowScale;
      const glowColor =
        style === 'local'
          ? `rgba(255, 220, 130, ${glowAlpha})`
          : style === 'collector'
            ? `rgba(255, 240, 190, ${glowAlpha})`
            : `rgba(218, 242, 255, ${glowAlpha})`;
      const headColor = style === 'local' ? '#fff3c4' : '#f4fbff';

      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(ang);

      const drawHead = (dy) => {
        // Soft subtle luminaire glow halo
        ctx.fillStyle = glowColor;
        ctx.beginPath();
        ctx.arc(0, dy, glowR, 0, Math.PI * 2);
        ctx.fill();

        // Metallic cantilevered arm
        ctx.strokeStyle = '#5a656a';
        ctx.lineWidth = 0.42;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, dy);
        ctx.stroke();

        // Sleek cobra-head housing + bright LED/sodium lens
        ctx.fillStyle = '#3b4449';
        ctx.beginPath();
        ctx.ellipse(0, dy, headR * 0.75, headR * 1.15, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = headColor;
        ctx.beginPath();
        ctx.arc(0, dy, headR * 0.56, 0, Math.PI * 2);
        ctx.fill();
      };

      if (isDouble) {
        drawHead(-armLen);
        drawHead(armLen);
      } else {
        drawHead(armDir * armLen);
      }

      // Steel pole base cap
      ctx.fillStyle = '#353e42';
      ctx.beginPath();
      ctx.arc(0, 0, 0.65, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#adb8bc';
      ctx.beginPath();
      ctx.arc(0, 0, 0.32, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    };

    // 1. AVENUE / MEDIAN DECORATIONS (when road has a median)
    if (spec.hasMedian && spec.medianOffset !== null) {
      if (mStyle === 'trees') {
        // Neat tropical avenue trees & ornamental shrubs along the green median
        const treeSpacing = 22;
        const count = Math.max(1, Math.floor(usableLen / treeSpacing) + 1);
        const step = count > 1 ? usableLen / (count - 1) : 0;
        const startD = count > 1 ? startPad : approxLen * 0.5;
        for (let k = 0; k < count; k++) {
          const { p, n } = sampleAtDist(startD + k * step);
          const tx = p.x + n.x * spec.medianOffset;
          const ty = p.y + n.y * spec.medianOffset;
          const r = k % 2 === 0 ? Math.min(2.15, spec.medianW * 0.85) : Math.min(1.65, spec.medianW * 0.68);
          ctx.save();
          // Ground shadow
          ctx.fillStyle = 'rgba(18, 36, 20, 0.22)';
          ctx.beginPath();
          ctx.arc(tx + 0.55, ty + 0.65, r, 0, Math.PI * 2);
          ctx.fill();
          // Outer lush tropical canopy
          ctx.fillStyle = k % 2 === 0 ? '#367d3f' : '#439249';
          ctx.beginPath();
          ctx.arc(tx, ty, r, 0, Math.PI * 2);
          ctx.fill();
          // Sunlit crown highlight
          ctx.fillStyle = k % 2 === 0 ? '#57ab57' : '#6cc165';
          ctx.beginPath();
          ctx.arc(tx - r * 0.24, ty - r * 0.24, r * 0.56, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      } else if (mStyle === 'lamps') {
        // Grand Indonesian Double-Arm PJU Street Lamps along the center median (wide spacing!)
        const spacing = seg.type === 'toll' ? 56 : 44;
        const count = Math.max(1, Math.floor(usableLen / spacing) + 1);
        const step = count > 1 ? usableLen / (count - 1) : 0;
        const startD = count > 1 ? startPad : approxLen * 0.5;
        const lampType = seg.type === 'toll' ? 'highway' : 'major';
        for (let k = 0; k < count; k++) {
          const { p, n, ang } = sampleAtDist(startD + k * step);
          const lx = p.x + n.x * spec.medianOffset;
          const ly = p.y + n.y * spec.medianOffset;
          drawLamp(lx, ly, ang, 1, true, lampType);
        }
      } else if (mStyle === 'concrete') {
        // Subtle amber highway cat's-eye reflectors along concrete Jersey barrier
        const refSpacing = 24;
        const count = Math.max(1, Math.floor(usableLen / refSpacing) + 1);
        const step = count > 1 ? usableLen / (count - 1) : 0;
        const startD = count > 1 ? startPad : approxLen * 0.5;
        ctx.save();
        ctx.fillStyle = '#f5be41';
        for (let k = 0; k < count; k++) {
          const { p, n } = sampleAtDist(startD + k * step);
          const rx = p.x + n.x * spec.medianOffset;
          const ry = p.y + n.y * spec.medianOffset;
          ctx.beginPath();
          ctx.arc(rx, ry, 0.38, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    // 2. ROADSIDE PJU STREET LAMPS (tailored by road type, generous non-crowded spacing!)
    // Skip roadside lamps if the road already has double-arm center median PJU lamps!
    const hasCenterLamps = spec.hasMedian && mStyle === 'lamps';
    if (hasCenterLamps) return;

    const roadType = seg.type || 'local';
    const spacingByType = {
      local: 54,
      collector: 46,
      oneway: 48,
      busway: 48,
      arterial: 48,
      avenue: 48,
      toll: 58,
      flyover: 54,
      ramp: 56,
    };
    const lampSpacing = spacingByType[roadType] || 50;
    const count = Math.max(1, Math.floor(usableLen / lampSpacing) + 1);
    const step = count > 1 ? usableLen / (count - 1) : 0;
    const startD = count > 1 ? startPad : approxLen * 0.5;

    // Position pole cleanly on outer sidewalk/verge right outside the paved carriageway
    const poleOff = spec.pavedW * 0.5 + (spec.sidewalkW > 0 ? Math.min(1.0, spec.sidewalkW * 0.45) : 0.75);
    const lampVisualStyle =
      roadType === 'toll' || roadType === 'ramp' || roadType === 'flyover'
        ? 'highway'
        : roadType === 'arterial' || roadType === 'avenue' || roadType === 'busway'
          ? 'major'
          : roadType === 'collector'
            ? 'collector'
            : 'local';

    for (let k = 0; k < count; k++) {
      const { p, n, ang } = sampleAtDist(startD + k * step);
      if (roadType === 'toll' && spec.hasMedian && spec.medianOffset !== null) {
        // Toll road with concrete/tree median: place tall PJU cleanly on outer verge staggered
        const side = k % 2 === 0 ? -1 : 1;
        drawLamp(p.x + n.x * side * poleOff, p.y + n.y * side * poleOff, ang, -side, false, 'highway');
      } else if (roadType === 'oneway') {
        // One-way road: neat single-side outer kerb PJU lamps
        drawLamp(p.x - n.x * poleOff, p.y - n.y * poleOff, ang, 1, false, lampVisualStyle);
      } else {
        // Alternating left/right staggered PJU lamps (authentic Indonesian street lighting, never cluttered!)
        const side = k % 2 === 0 ? -1 : 1;
        drawLamp(p.x + n.x * side * poleOff, p.y + n.y * side * poleOff, ang, -side, false, lampVisualStyle);
      }
    }
  }

  _drawZebraAtNode(ctx, roadGraph, seg, node, distFromCenter, drawStopLine = true) {
    const n0 = roadGraph.nodes.get(seg.n0);
    const n1 = roadGraph.nodes.get(seg.n1);
    if (!n0 || !n1) return;
    const spec = computeRoadGeometrySpec(seg);
    const segLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
    const isStart = seg.n0 === node.id;
    const t = isStart ? Math.min(0.42, distFromCenter / segLen) : Math.max(0.58, 1 - distFromCenter / segLen);
    const p = quadPoint(n0, seg.ctrl, n1, t);
    const tan = quadTangent(n0, seg.ctrl, n1, t);
    const outAngle = isStart ? Math.atan2(tan.y, tan.x) : Math.atan2(-tan.y, -tan.x);
    const flip = isStart ? 1 : -1;

    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(outAngle); // +x points away from intersection, -x points into intersection

    // 1. Zebra cross stripes (high-contrast Indonesian white markings, cleanly split across raised medians!)
    const halfW = spec.carriagewayW * 0.46;
    const medY = spec.hasMedian && spec.medianOffset !== null ? spec.medianOffset * flip : null;
    const medHalf = spec.hasMedian ? spec.medianW * 0.55 : 0;

    // Subtle dark asphalt backing strip behind zebra for high contrast
    ctx.fillStyle = 'rgba(24, 28, 32, 0.18)';
    ctx.fillRect(-1.55, -halfW - 0.2, 3.1, (halfW + 0.2) * 2);

    ctx.fillStyle = 'rgba(249, 251, 249, 0.94)';
    for (let y = -halfW; y < halfW - 0.5; y += 1.42) {
      if (medY !== null && Math.abs(y + 0.36 - medY) < medHalf) continue;
      ctx.fillRect(-1.35, y, 2.7, 0.72);
    }

    // 2. Indonesian Red Motorcycle Stop Zone (Zona Henti Motor Merah / RHK), Stop Lines & Approach Turn Arrows
    const inLanes = spec.laneOffsets.filter((l) => (isStart ? l.dir === -1 : l.dir === 1));
    if (drawStopLine && inLanes.length > 0) {
      const yMin = Math.min(...inLanes.map((l) => l.offset * flip - l.width * 0.48));
      const yMax = Math.max(...inLanes.map((l) => l.offset * flip + l.width * 0.48));
      const boxH = Math.max(1.4, yMax - yMin);
      const canDrawRhk = segLen > distFromCenter + 8.6;

      // Front white Stop Line (Garis Berhenti Depan / Motor) right behind Zebra Cross
      ctx.fillStyle = 'rgba(250, 252, 250, 0.96)';
      ctx.fillRect(1.85, yMin, 0.56, boxH);

      if (canDrawRhk) {
        // Authentic Indonesian Red Motorcycle Box (Ruang Henti Khusus / RHK)
        const rhkX = 2.41;
        const rhkW = 4.15;
        ctx.fillStyle = 'rgba(198, 46, 40, 0.86)';
        ctx.fillRect(rhkX, yMin, rhkW, boxH);

        // Crisp white side borders framing the red RHK zone
        ctx.strokeStyle = 'rgba(250, 252, 250, 0.78)';
        ctx.lineWidth = 0.24;
        ctx.beginPath();
        ctx.moveTo(rhkX, yMin + 0.12);
        ctx.lineTo(rhkX + rhkW, yMin + 0.12);
        ctx.moveTo(rhkX, yMax - 0.12);
        ctx.lineTo(rhkX + rhkW, yMax - 0.12);
        ctx.stroke();

        // Rear thick white Stop Line (Garis Berhenti Mobil / Bus / Truk)
        ctx.fillStyle = 'rgba(250, 252, 250, 0.96)';
        ctx.fillRect(rhkX + rhkW, yMin, 0.68, boxH);

        // Painted white top-down motorcycle stencils inside each incoming lane of the RHK
        ctx.fillStyle = 'rgba(252, 253, 252, 0.92)';
        ctx.strokeStyle = 'rgba(252, 253, 252, 0.92)';
        for (let i = 0; i < inLanes.length; i++) {
          const ly = inLanes[i].offset * flip;
          ctx.save();
          ctx.translate(rhkX + rhkW * 0.5, ly);
          // Front & rear tires (facing -x into the intersection)
          ctx.fillRect(-1.25, -0.14, 0.62, 0.28);
          ctx.fillRect(0.62, -0.15, 0.62, 0.30);
          // Sleek motorcycle body / seat
          ctx.beginPath();
          ctx.ellipse(0.05, 0, 0.68, 0.28, 0, 0, Math.PI * 2);
          ctx.fill();
          // Handlebars
          ctx.lineWidth = 0.22;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(-0.55, -0.62);
          ctx.lineTo(-0.78, 0);
          ctx.lineTo(-0.55, 0.62);
          ctx.stroke();
          ctx.restore();
        }
      }

      // Crisp Indonesian approach lane turn arrows right behind the RHK (matching strict lane-turn discipline!)
      const arrowX = canDrawRhk ? 9.4 : 5.2;
      if (segLen > distFromCenter + arrowX + 3.2) {
        const at = node.allowedTurns || { left: true, straight: true, right: true };
        // Sort incoming lanes outer-to-inner (+y outermost left -> -y innermost right)
        const sortedIn = [...inLanes].sort((a, b) => b.offset * flip - a.offset * flip);
        ctx.fillStyle = 'rgba(246, 249, 246, 0.80)';
        for (let i = 0; i < sortedIn.length; i++) {
          const ly = sortedIn[i].offset * flip;
          const isLeftmost = i === 0;
          const isRightmost = i === sortedIn.length - 1;
          const isDedicatedLeftArrow = sortedIn.length >= 3 && isLeftmost && at.left !== false;
          ctx.save();
          ctx.translate(arrowX, ly);
          // Straight shaft pointing into intersection (-x) unless dedicated left-turn lane on 3+ lanes
          if (!isDedicatedLeftArrow && (at.straight !== false || (!at.left && !at.right))) {
            ctx.beginPath();
            ctx.moveTo(-1.4, 0);
            ctx.lineTo(-0.2, -0.58);
            ctx.lineTo(-0.2, -0.22);
            ctx.lineTo(1.2, -0.22);
            ctx.lineTo(1.2, 0.22);
            ctx.lineTo(-0.2, 0.22);
            ctx.lineTo(-0.2, 0.58);
            ctx.closePath();
            ctx.fill();
          }
          // Left-turn arrow on outermost left lane (+y in local coords)
          if (at.left !== false && (isLeftmost || sortedIn.length === 1)) {
            if (isDedicatedLeftArrow) {
              // Dedicated crisp bent left-turn arrow (Lajur Khusus Belok Kiri Langsung)
              ctx.beginPath();
              ctx.moveTo(1.15, -0.18);
              ctx.lineTo(0.05, -0.18);
              ctx.lineTo(-0.45, 0.55);
              ctx.lineTo(-0.95, 0.45);
              ctx.lineTo(-0.45, 1.15);
              ctx.lineTo(0.18, 0.62);
              ctx.lineTo(-0.15, 0.58);
              ctx.lineTo(0.28, 0.18);
              ctx.lineTo(1.15, 0.18);
              ctx.closePath();
              ctx.fill();
            } else {
              ctx.beginPath();
              ctx.moveTo(-0.1, 0.15);
              ctx.lineTo(-0.7, 0.95);
              ctx.lineTo(-0.25, 0.95);
              ctx.lineTo(0.25, 0.25);
              ctx.closePath();
              ctx.fill();
            }
          }
          // Right-turn branch on innermost right lane (-y in local coords)
          if (at.right !== false && (isRightmost || sortedIn.length === 1)) {
            ctx.beginPath();
            ctx.moveTo(-0.1, -0.15);
            ctx.lineTo(-0.7, -0.95);
            ctx.lineTo(-0.25, -0.95);
            ctx.lineTo(0.25, -0.25);
            ctx.closePath();
            ctx.fill();
          }
          ctx.restore();
        }
      }
    }

    ctx.restore();
  }

  _drawTrafficLights(ctx, roadGraph, elevation) {
    const geom = this._getRoadLayerGeom(roadGraph);
    const junctions = geom.junctionsByLayer.get(elevation) || [];

    for (const jInfo of junctions) {
      const node = jInfo.node;
      if (!jInfo.isSignalized || node.roundaboutId || node.signalMode === 'priority') continue;

      for (const arm of jInfo.arms) {
        const seg = arm.seg;
        const n0 = roadGraph.nodes.get(seg.n0);
        const n1 = roadGraph.nodes.get(seg.n1);
        if (!n0 || !n1) continue;
        const spec = computeRoadGeometrySpec(seg);
        const isStart = arm.isStart;

        // Only mount APILL traffic light poles on arms that have incoming traffic!
        const inLanes = spec.laneOffsets.filter((l) => (isStart ? l.dir === -1 : l.dir === 1));
        if (inLanes.length === 0) continue;

        const segLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
        const isLocalSurface = seg.type === 'dirt' || seg.type === 'paving' || seg.type === 'plain_asphalt';
        // Align pole precisely beside the stop line / Red Motorcycle Box (NEVER inside junction surface!)
        const distFromNode = Math.min(segLen * 0.42, arm.setback + (isLocalSurface ? 3.0 : 4.4));
        const t = isStart ? Math.min(0.45, distFromNode / segLen) : Math.max(0.55, 1 - distFromNode / segLen);
        const p = quadPoint(n0, seg.ctrl, n1, t);
        const tan = quadTangent(n0, seg.ctrl, n1, t);
        const outAngle = isStart ? Math.atan2(tan.y, tan.x) : Math.atan2(-tan.y, -tan.x);
        const nrm = { x: -Math.sin(outAngle), y: Math.cos(outAngle) };

        // Position pole neatly outside the kerb/earthen edge on the left side (Indonesia LHT)
        const sideOffset = spec.pavedW * 0.5 + (seg.type === 'dirt' ? 2.2 : seg.sidewalk ? 1.65 : 1.35);
        const lx = p.x + nrm.x * sideOffset;
        const ly = p.y + nrm.y * sideOffset;

        const color = roadGraph.getApproachSignalColor(node.id, seg.id);
        const isMultiLane = inLanes.length >= 2;
        const gantryReach = isMultiLane
          ? Math.min(6.5, inLanes.length * 2.2 + 1.4)
          : isLocalSurface
            ? 2.4
            : 2.1;

        ctx.save();
        ctx.translate(lx, ly);
        ctx.rotate(outAngle); // +x away from junction, -y reaches across incoming lanes

        // 1. Grounded pole base & shadow
        ctx.fillStyle = 'rgba(18, 26, 22, 0.34)';
        ctx.beginPath();
        ctx.arc(0.45, 0.45, 1.05, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#aeb6b0';
        ctx.strokeStyle = '#3c4540';
        ctx.lineWidth = 0.25;
        ctx.beginPath();
        ctx.arc(0, 0, 0.85, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        // 2. Overhead Indonesian APILL cantilever mast arm (tiang lengkung) reaching over incoming lanes
        ctx.strokeStyle = 'rgba(18, 26, 22, 0.28)';
        ctx.lineWidth = 0.85;
        ctx.beginPath();
        ctx.moveTo(0.4, 0.3);
        ctx.lineTo(0.4, -gantryReach + 0.3);
        ctx.stroke();

        ctx.strokeStyle = '#cfd6d2';
        ctx.lineWidth = 0.65;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(0, -gantryReach);
        ctx.stroke();

        // 3. Dark 3-aspect Indonesian APILL signal head (Merah, Kuning, Hijau) mounted on gantry
        const headY = -gantryReach * 0.62;
        ctx.fillStyle = '#181d21';
        ctx.strokeStyle = '#424c54';
        ctx.lineWidth = 0.28;
        this._roundRect(ctx, -1.15, headY - 2.6, 2.3, 5.2, 0.68);
        ctx.fill();
        ctx.stroke();

        // Red aspect
        const isRed = color === 'red' || color === 'allred';
        ctx.fillStyle = isRed ? '#ff453a' : '#4a201f';
        ctx.beginPath();
        ctx.arc(0, headY - 1.45, 0.58, 0, Math.PI * 2);
        ctx.fill();
        if (isRed) {
          ctx.fillStyle = 'rgba(255, 69, 58, 0.38)';
          ctx.beginPath();
          ctx.arc(0, headY - 1.45, 1.45, 0, Math.PI * 2);
          ctx.fill();
        }

        // Yellow aspect
        const isYellow = color === 'yellow';
        ctx.fillStyle = isYellow ? '#ffd60a' : '#4a4116';
        ctx.beginPath();
        ctx.arc(0, headY, 0.58, 0, Math.PI * 2);
        ctx.fill();
        if (isYellow) {
          ctx.fillStyle = 'rgba(255, 214, 10, 0.38)';
          ctx.beginPath();
          ctx.arc(0, headY, 1.45, 0, Math.PI * 2);
          ctx.fill();
        }

        // Green aspect
        const isGreen = color === 'green';
        ctx.fillStyle = isGreen ? '#30d158' : '#163d22';
        ctx.beginPath();
        ctx.arc(0, headY + 1.45, 0.58, 0, Math.PI * 2);
        ctx.fill();
        if (isGreen) {
          ctx.fillStyle = 'rgba(48, 209, 88, 0.38)';
          ctx.beginPath();
          ctx.arc(0, headY + 1.45, 1.45, 0, Math.PI * 2);
          ctx.fill();
        }

        // 4. Subtle green Belok Kiri Jalan Terus (LTOR) side indicator dot when enabled
        if (node.leftTurnOnRed !== false && (!node.allowedTurns || node.allowedTurns.left !== false)) {
          ctx.fillStyle = '#30d158';
          ctx.beginPath();
          ctx.arc(0, headY + 2.55, 0.32, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.restore();
      }
    }
  }

  _drawVehicles(ctx, vehicles, elevation, simTime, surfaceRampOnly = false) {
    if (!vehicles || vehicles.length === 0) return;
    const blinkOn = Math.floor(simTime * 3.5) % 2 === 0;
    const isNight = this._timeOfDay === 'night';
    const isDusk = this._timeOfDay === 'dusk';
    const headlightsOn = isNight || isDusk;
    const bnds = this._activeBounds;
    const zoom = this._activeCamera ? this._activeCamera.zoom : 1;
    const lowDetail = zoom < 0.36;

    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (bnds) {
        if (v.x < bnds.minX - 18 || v.x > bnds.maxX + 18 || v.y < bnds.minY - 18 || v.y > bnds.maxY + 18) continue;
      }
      let vLayer;
      if (v.lotState) {
        vLayer = 0;
      } else if (v.lane && v.lane.isElevatedRamp) {
        const sRL = v.lane.startRenderLayer ?? Math.round(v.lane.startElev ?? 0);
        const eRL = v.lane.endRenderLayer ?? Math.round(v.lane.endElev ?? 0);
        const sFrac = v.lane.lut && v.lane.lut.length > 0.1 ? Math.max(0, Math.min(1, v.s / v.lane.lut.length)) : 0;
        const smoothU = sFrac * sFrac * (3 - 2 * sFrac);
        const lz = sRL + (eRL - sRL) * smoothU;
        if (lz >= 1.12) vLayer = 2;
        else if (lz >= 0.12) vLayer = 1;
        else if (lz <= -1.12) vLayer = -2;
        else if (lz <= -0.12) vLayer = -1;
        else vLayer = 0;
      } else {
        vLayer = v.lane && v.lane.renderLayer !== undefined ? v.lane.renderLayer : Math.round(v.elevation);
      }
      if (vLayer !== elevation) continue;
      // In Normal Mode (buried underpass), hide vehicles once they pass beneath the concrete tunnel portal (-0.42)!
      if (surfaceRampOnly && (v.elevation ?? -1) < -0.42) continue;

      const vAlpha = v.alpha !== undefined ? v.alpha : 1;
      if (vAlpha <= 0.02) continue;

      const { length, width } = v.spec;
      ctx.save();
      if (vAlpha < 0.999) ctx.globalAlpha = vAlpha;
      ctx.translate(v.x, v.y);
      ctx.rotate(v.angle);

      const isBike = v.type === 'motorcycle' || v.type === 'ojol';
      if (lowDetail) {
        // Overview LOD (<36% zoom): fast crisp silhouette + shadow (saves ~85% per-vehicle draw calls!)
        ctx.fillStyle = 'rgba(20, 30, 24, 0.16)';
        ctx.fillRect(-length * 0.5 + 0.25, -width * 0.5 + 0.3, length, width);
        ctx.fillStyle = v.type === 'ojol' ? '#334155' : (v.color === '#262b30' ? '#525b66' : v.color);
        ctx.fillRect(-length * 0.5, -width * 0.5, length, width);
        ctx.restore();
        continue;
      }

      // 2D Headlight beams at Sore (dusk) & Malam (night)
      if (headlightsOn) {
        const beamLen = isBike ? 5.5 : 8.5;
        const beamSpread = isBike ? 1.5 : width * 0.95;
        ctx.fillStyle = isNight ? 'rgba(255, 246, 200, 0.34)' : 'rgba(255, 246, 200, 0.18)';
        ctx.beginPath();
        ctx.moveTo(length * 0.45, -width * 0.32);
        ctx.lineTo(length * 0.45 + beamLen, -beamSpread);
        ctx.lineTo(length * 0.45 + beamLen, beamSpread);
        ctx.lineTo(length * 0.45, width * 0.32);
        ctx.closePath();
        ctx.fill();
      }

      // Soft 2-layer semi-realistic grounded shadow (ambient penumbra + subtle contact shadow)
      ctx.fillStyle = 'rgba(24, 36, 28, 0.085)';
      this._roundRect(ctx, -length * 0.5 + 0.18, -width * 0.5 + 0.28, length + 0.52, width + 0.52, isBike ? 0.5 : 0.85);
      ctx.fill();
      ctx.fillStyle = 'rgba(20, 30, 24, 0.145)';
      this._roundRect(ctx, -length * 0.5 + 0.22, -width * 0.5 + 0.3, length, width, isBike ? 0.35 : 0.65);
      ctx.fill();

      // Main body (use matte metallic charcoal instead of flat asphalt-black for ojol frame)
      const isDarkMatte = v.color === '#56606b' || v.color === '#525b66' || v.color === '#3c444d' || v.color === '#262b30';
      ctx.fillStyle = v.type === 'ojol' ? '#334155' : (v.color === '#262b30' ? '#525b66' : v.color);
      this._roundRect(ctx, -length * 0.5, -width * 0.5, length, width, isBike ? 0.4 : 0.65);
      ctx.fill();
      if (isDarkMatte && !isBike) {
        // Subtle matte-metallic roof sheen so dark cars read clearly on dark asphalt
        ctx.fillStyle = 'rgba(226, 232, 240, 0.16)';
        this._roundRect(ctx, -length * 0.34, -width * 0.36, length * 0.56, width * 0.72, 0.42);
        ctx.fill();
      }
      ctx.strokeStyle = isDarkMatte ? 'rgba(226, 232, 240, 0.38)' : 'rgba(15, 23, 42, 0.22)';
      ctx.lineWidth = isBike ? 0.12 : 0.15;
      ctx.stroke();

      // Subtle vehicle details
      if (v.type === 'ojol') {
        // Iconic Indonesian Ojol neon-green jacket shoulders + matching green helmet!
        ctx.fillStyle = '#22c55e';
        ctx.beginPath();
        ctx.ellipse(-0.08, 0, length * 0.24, width * 0.58, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#15803d';
        ctx.beginPath();
        ctx.arc(0.05, 0, width * 0.38, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#86efac';
        ctx.beginPath();
        ctx.arc(0.18, 0, width * 0.16, 0, Math.PI * 2);
        ctx.fill();
      } else if (v.type === 'motorcycle') {
        ctx.fillStyle = '#3f4956';
        ctx.beginPath();
        ctx.arc(0, 0, width * 0.42, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(226, 232, 240, 0.36)';
        ctx.beginPath();
        ctx.arc(0.12, -0.06, width * 0.15, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Windshield
        ctx.fillStyle = 'rgba(28, 44, 58, 0.78)';
        const wsW = v.type === 'bus' ? 1.5 : v.type === 'firetruck' ? 1.25 : 1.05;
        ctx.fillRect(length * 0.16, -width * 0.38, wsW, width * 0.76);

        // Truck cargo box highlight
        if (v.type === 'truck') {
          ctx.fillStyle = 'rgba(255,255,255,0.22)';
          ctx.fillRect(-length * 0.46, -width * 0.42, length * 0.6, width * 0.84);
        }
        // Angkot roof stripe
        if (v.type === 'angkot') {
          ctx.fillStyle = 'rgba(255,255,255,0.65)';
          ctx.fillRect(-length * 0.32, -width * 0.15, length * 0.42, width * 0.3);
        }
        // Indonesian Ambulance (PMI / Kemenkes): crimson side stripes, bold Red Cross (+) & red-blue strobes
        if (v.type === 'ambulance') {
          ctx.fillStyle = '#dc2626';
          ctx.fillRect(-length * 0.46, -width * 0.5, length * 0.92, 0.22);
          ctx.fillRect(-length * 0.46, width * 0.5 - 0.22, length * 0.92, 0.22);
          // Roof Red Cross (+)
          ctx.fillRect(-length * 0.22, -0.18, 1.1, 0.36);
          ctx.fillRect(-length * 0.22 + 0.37, -0.55, 0.36, 1.1);
          // Flashing red-blue emergency lightbar + soft radial glow
          const strobePhase = Math.floor(simTime * 11 + v.id) % 2 === 0;
          const leftCol = strobePhase ? '#ef4444' : '#3b82f6';
          const rightCol = strobePhase ? '#3b82f6' : '#ef4444';
          ctx.fillStyle = strobePhase ? 'rgba(239, 68, 68, 0.26)' : 'rgba(59, 130, 246, 0.26)';
          ctx.beginPath();
          ctx.arc(length * 0.08, -width * 0.2, 2.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = strobePhase ? 'rgba(59, 130, 246, 0.26)' : 'rgba(239, 68, 68, 0.26)';
          ctx.beginPath();
          ctx.arc(length * 0.08, width * 0.2, 2.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = leftCol;
          ctx.fillRect(length * 0.02, -width * 0.36, 0.42, width * 0.32);
          ctx.fillStyle = rightCol;
          ctx.fillRect(length * 0.02, width * 0.04, 0.42, width * 0.32);
        }
        // Indonesian Damkar (Pemadam Kebakaran): white-yellow safety stripe, silver roof ladder & strobes
        if (v.type === 'firetruck') {
          // Side white-yellow reflective accent
          ctx.fillStyle = '#fef08a';
          ctx.fillRect(-length * 0.44, -width * 0.5, length * 0.88, 0.2);
          ctx.fillRect(-length * 0.44, width * 0.5 - 0.2, length * 0.88, 0.2);
          // Rear pump bay compartment
          ctx.fillStyle = '#991b1b';
          ctx.fillRect(-length * 0.46, -width * 0.42, length * 0.16, width * 0.84);
          // Metallic silver extension ladder along roof
          ctx.fillStyle = '#cbd5e1';
          ctx.fillRect(-length * 0.36, -0.34, length * 0.5, 0.14);
          ctx.fillRect(-length * 0.36, 0.2, length * 0.5, 0.14);
          ctx.fillStyle = '#e2e8f0';
          for (let rx = -length * 0.32; rx <= length * 0.1; rx += 0.55) {
            ctx.fillRect(rx, -0.24, 0.12, 0.48);
          }
          // Flashing red-blue emergency lightbar + soft radial glow
          const strobePhase = Math.floor(simTime * 11 + v.id) % 2 === 0;
          ctx.fillStyle = strobePhase ? 'rgba(239, 68, 68, 0.28)' : 'rgba(59, 130, 246, 0.28)';
          ctx.beginPath();
          ctx.arc(length * 0.26, -width * 0.22, 2.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = strobePhase ? 'rgba(59, 130, 246, 0.28)' : 'rgba(239, 68, 68, 0.28)';
          ctx.beginPath();
          ctx.arc(length * 0.26, width * 0.22, 2.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = strobePhase ? '#ef4444' : '#3b82f6';
          ctx.fillRect(length * 0.22, -width * 0.4, 0.46, width * 0.36);
          ctx.fillStyle = strobePhase ? '#3b82f6' : '#ef4444';
          ctx.fillRect(length * 0.22, width * 0.04, 0.46, width * 0.36);
        }
      }

      // Brake lights (or dimmed night taillights)
      if (v.braking || headlightsOn) {
        ctx.fillStyle = v.braking ? '#ff3b30' : 'rgba(255, 65, 54, 0.72)';
        ctx.fillRect(-length * 0.5 - 0.12, -width * 0.38, 0.32, width * 0.24);
        ctx.fillRect(-length * 0.5 - 0.12, width * 0.14, 0.32, width * 0.24);
      }

      // Blinking turn signals (lampu sein)
      if (blinkOn && v.signal !== 'none') {
        ctx.fillStyle = '#ffae00';
        const sy = v.signal === 'left' ? -width * 0.52 : width * 0.32;
        ctx.beginPath();
        ctx.arc(length * 0.44, sy + 0.12, 0.48, 0, Math.PI * 2);
        ctx.arc(-length * 0.42, sy + 0.12, 0.42, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();
    }
  }

  _roundRect(ctx, x, y, w, h, r) {
    const cr = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + cr, y);
    ctx.lineTo(x + w - cr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + cr);
    ctx.lineTo(x + w, y + h - cr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - cr, y + h);
    ctx.lineTo(x + cr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - cr);
    ctx.lineTo(x, y + cr);
    ctx.quadraticCurveTo(x, y, x + cr, y);
    ctx.closePath();
  }

  _drawNodeHandles(ctx, roadGraph, uiState) {
    for (const node of roadGraph.nodes.values()) {
      const isSelected = uiState.selectedNodeId === node.id;
      const isHovered = uiState.hoverNodeId === node.id;
      const r = isSelected ? 6.2 : isHovered ? 5.6 : 3.8;
      ctx.beginPath();
      ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
      ctx.fillStyle = uiState.tool === 'delete' && isHovered ? '#dc4137' : isSelected ? '#1d6b4c' : '#fafcf8';
      ctx.fill();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = isSelected ? '#fff' : '#1d6b4c';
      ctx.stroke();
    }
  }

  _drawBuildPreview(ctx, roadGraph, uiState, camera, terrain = null, zoneManager = null) {
    const { tool, buildStart, curveCtrl, curveStage, pointerWorld, snapPoint, buildConfig, rbRadius, rbLanes, showGrid, snappedAngleDeg } = uiState;
    const invScale = 1 / Math.sqrt(Math.max(0.35, camera.zoom));

    const drawPinLabel = (x, y, text, color = '#1d6b4c') => {
      ctx.save();
      ctx.font = `700 ${Math.max(8, 10 / camera.zoom)}px "Plus Jakarta Sans", sans-serif`;
      ctx.textAlign = 'center';
      const padX = 5 / camera.zoom;
      const w = ctx.measureText(text).width + padX * 2;
      const h = 14 / camera.zoom;
      const ly = y - h - 7 / camera.zoom;
      ctx.fillStyle = color;
      this._roundRect(ctx, x - w * 0.5, ly, w, h, 4 / camera.zoom);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(text, x, ly + h * 0.72);
      ctx.restore();
    };

    // TheoTown-style "Medan" Terrain Painter live preview (brush, circle, or rectangle + 3 sizes)
    if (tool === 'terrain' && pointerWorld) {
      const tKind = uiState.terrainBrush || 'grass';
      const tShape = uiState.terrainShape || 'brush';
      const r = uiState.terrainBrushRadius || 28;
      const inB = !terrain || isPointInBoundary(pointerWorld.x, pointerWorld.y, terrain);
      const isErase = tKind === 'erase';
      const spec = TERRAIN_BRUSH_TYPES[tKind];

      ctx.save();
      ctx.beginPath();
      if (tShape === 'rect') {
        this._roundRect(ctx, pointerWorld.x - r, pointerWorld.y - r, r * 2, r * 2, Math.min(3.5, r * 0.08));
      } else {
        ctx.arc(pointerWorld.x, pointerWorld.y, r, 0, Math.PI * 2);
      }
      if (isErase) {
        ctx.fillStyle = 'rgba(239, 68, 68, 0.22)';
        ctx.strokeStyle = '#ef4444';
      } else if (!inB) {
        ctx.fillStyle = 'rgba(220, 38, 38, 0.20)';
        ctx.strokeStyle = '#dc2626';
      } else {
        ctx.fillStyle = (spec ? spec.color : '#9ab47a') + '66';
        ctx.strokeStyle = '#ffffff';
      }
      ctx.fill();
      ctx.lineWidth = Math.max(1.4, 2.0 * invScale);
      ctx.setLineDash([4.5 * invScale, 3.2 * invScale]);
      ctx.stroke();
      ctx.setLineDash([]);

      const shapeTxt = tShape === 'rect' ? 'Kotak' : tShape === 'circle' ? 'Lingkaran' : 'Kuas';
      const lbl = !inB
        ? '⚠ DI LUAR WILAYAH'
        : isErase
          ? `RESET LAHAN · ${shapeTxt} (${Math.round(r * 2)}m)`
          : `${spec ? spec.name : tKind} · ${shapeTxt} (${Math.round(r * 2)}m)`;
      drawPinLabel(pointerWorld.x, pointerWorld.y - r - 4 * invScale, lbl, (!inB || isErase) ? '#c93338' : '#0f766e');
      ctx.restore();
      return;
    }

    // Modular Road Decorations live preview (12 road markings & overhead structures + erase)
    if (tool === 'decor' && pointerWorld && zoneManager) {
      const dKind = uiState.decorBrush || 'traffic_light';
      ctx.save();
      if (dKind === 'erase') {
        let near = null;
        let bestD = 14;
        for (const d of (zoneManager.roadDecors || [])) {
          const dd = Math.hypot(d.x - pointerWorld.x, d.y - pointerWorld.y);
          if (dd < bestD) { bestD = dd; near = d; }
        }
        if (near) {
          ctx.beginPath();
          ctx.arc(near.x, near.y, 7.5 * invScale, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(239, 68, 68, 0.28)';
          ctx.fill();
          ctx.strokeStyle = '#ef4444';
          ctx.lineWidth = Math.max(1.5, 2.1 * invScale);
          ctx.stroke();
          const sp = ROAD_DECOR_TYPES[near.kind];
          drawPinLabel(near.x, near.y - 7 * invScale, `HAPUS ${sp ? sp.short.toUpperCase() : 'DEKORASI'}`, '#c93338');
        } else {
          ctx.beginPath();
          ctx.arc(pointerWorld.x, pointerWorld.y, 8.5 * invScale, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
          ctx.lineWidth = 1.6 * invScale;
          ctx.stroke();
          drawPinLabel(pointerWorld.x, pointerWorld.y - 8 * invScale, 'KLIK DEKORASI / SIMPANG UNTUK HAPUS', '#c93338');
        }
        ctx.restore();
        return;
      }

      const snap = zoneManager.computeRoadDecorPlacement(dKind, pointerWorld.x, pointerWorld.y, roadGraph);
      const spec = ROAD_DECOR_TYPES[dKind];
      if (snap.ok) {
        this._drawSingleRoadDecor(ctx, snap, 0, true, this._timeOfDay === 'night' || this._timeOfDay === 'dusk');
        ctx.beginPath();
        ctx.arc(snap.x, snap.y, Math.max(5.5, (snap.pavedW || 8) * 0.55), 0, Math.PI * 2);
        ctx.strokeStyle = '#10b981';
        ctx.lineWidth = Math.max(1.2, 1.8 * invScale);
        ctx.setLineDash([3.5 * invScale, 2.5 * invScale]);
        ctx.stroke();
        ctx.setLineDash([]);
        const lbl = snap.atJunction
          ? `${spec.short} · Aktifkan Simpang`
          : `${spec ? spec.name : dKind} · Klik Pasang`;
        drawPinLabel(snap.x, snap.y - Math.max(6, (snap.pavedW || 8) * 0.55), lbl, '#0f766e');
      } else {
        ctx.beginPath();
        ctx.arc(pointerWorld.x, pointerWorld.y, 6.5 * invScale, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(220, 38, 38, 0.85)';
        ctx.lineWidth = 1.6 * invScale;
        ctx.stroke();
        drawPinLabel(pointerWorld.x, pointerWorld.y - 7 * invScale, snap.reason || 'Arahkan ke ruas jalan', '#c93338');
      }
      ctx.restore();
      return;
    }

    // Flexible 2D Zoning & City Services live preview (Road-snapped Buildings, Services with Coverage Aura, Parks, or Erase)
    if ((tool === 'zone' || tool === 'service') && pointerWorld) {
      const activeBrush = tool === 'service' ? (uiState.serviceBrush || 'hospital') : uiState.zoneBrush;
      const isErase = activeBrush === 'erase';
      const zSpec = ZONE_TYPES[activeBrush] || ZONE_TYPES.residential;
      const shape = uiState.zoneShape || 'rect';

      ctx.save();
      if (isErase) {
        const hit = zoneManager ? zoneManager.findZoneAt(pointerWorld.x, pointerWorld.y) : null;
        if (hit && hit.polygon && hit.polygon.length >= 3) {
          ctx.beginPath();
          ctx.moveTo(hit.polygon[0].x, hit.polygon[0].y);
          for (let i = 1; i < hit.polygon.length; i++) ctx.lineTo(hit.polygon[i].x, hit.polygon[i].y);
          ctx.closePath();
          ctx.fillStyle = 'rgba(239, 68, 68, 0.34)';
          ctx.fill();
          ctx.strokeStyle = '#ef4444';
          ctx.lineWidth = Math.max(1.5, 2.2 * invScale);
          ctx.stroke();
          drawPinLabel(
            hit.bounds.cx,
            hit.bounds.minY,
            hit.type === 'park' ? 'HAPUS TAMAN' : isServiceType(hit.type) ? 'HAPUS LAYANAN' : 'HAPUS BANGUNAN',
            '#c93338'
          );
        } else {
          ctx.beginPath();
          ctx.arc(pointerWorld.x, pointerWorld.y, 10 * invScale, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
          ctx.lineWidth = 1.6 * invScale;
          ctx.stroke();
          drawPinLabel(pointerWorld.x, pointerWorld.y - 10 * invScale, tool === 'service' ? 'KLIK LAYANAN' : 'KLIK BANGUNAN / TAMAN', '#c93338');
        }
        ctx.restore();
        return;
      }

      // Live Indonesian Landmark Preview (auto-snaps dead-center into Roundabouts OR places freely on land!)
      if (tool === 'zone' && uiState.zoneBrush === 'landmark' && zoneManager) {
        const lKind = uiState.landmarkBrush || 'tugu_jogja';
        const snap = zoneManager.computeLandmarkPlacement(lKind, pointerWorld.x, pointerWorld.y, roadGraph, terrain);
        const lSpec = LANDMARK_TYPES[lKind] || LANDMARK_TYPES.tugu_jogja;
        if (snap.ok) {
          ctx.beginPath();
          ctx.arc(snap.x, snap.y, snap.radius, 0, Math.PI * 2);
          ctx.fillStyle = snap.inRoundabout ? 'rgba(245, 158, 11, 0.28)' : 'rgba(15, 118, 110, 0.24)';
          ctx.fill();
          ctx.strokeStyle = snap.inRoundabout ? '#d97706' : '#0f766e';
          ctx.lineWidth = Math.max(1.3, 1.9 * invScale);
          ctx.setLineDash([4 * invScale, 3 * invScale]);
          ctx.stroke();
          ctx.setLineDash([]);
          const lbl = snap.inRoundabout
            ? `${lSpec.name.toUpperCase()} · PUSAT BUNDARAN ✓`
            : `${lSpec.name.toUpperCase()} (${lSpec.sizeLabel.toUpperCase()})`;
          drawPinLabel(snap.x, snap.y - snap.radius - 6 * invScale, lbl, snap.inRoundabout ? '#b45309' : '#0f766e');
        } else {
          ctx.beginPath();
          ctx.arc(pointerWorld.x, pointerWorld.y, lSpec.radius, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
          ctx.lineWidth = 1.6 * invScale;
          ctx.stroke();
          drawPinLabel(pointerWorld.x, pointerWorld.y - lSpec.radius - 6 * invScale, `⚠ ${snap.reason || 'LOKASI TIDAK VALID'}`, '#c93338');
        }
        ctx.restore();
        return;
      }

      // Live Free-Placement RTH Nature Prop Preview (trees, flowers, bushes, rocks, benches, lamps)
      if (tool === 'zone' && uiState.zoneBrush === 'nature') {
        const nKind = uiState.natureBrush || 'tree_shade';
        const labels = {
          tree_shade: '🌳 POHON RINDANG',
          tree_pine: '🌲 CEMARA',
          tree_palm: '🌴 PALEM',
          flower: '🌸 TAMAN BUNGA',
          bush: '🌿 SEMAK',
          rock: '🪨 BATU TAMAN',
          bench: '🪑 BANGKU',
          lamp: '💡 LAMPU TAMAN',
        };
        const r = nKind.startsWith('tree') ? 4.4 : 3.0;
        ctx.beginPath();
        ctx.arc(pointerWorld.x, pointerWorld.y, r, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(34, 197, 94, 0.34)';
        ctx.fill();
        ctx.strokeStyle = '#16a34a';
        ctx.lineWidth = Math.max(1.2, 1.8 * invScale);
        ctx.stroke();
        drawPinLabel(pointerWorld.x, pointerWorld.y - r - 6 * invScale, labels[nKind] || '🌿 RTH', '#15803d');
        ctx.restore();
        return;
      }

      // Live Sudirman / TransJabodetabek Roadside Bus Stop Preview
      if (tool === 'zone' && uiState.zoneBrush === 'busstop' && zoneManager) {
        const snap = zoneManager.computeBusStopPlacement(pointerWorld.x, pointerWorld.y, roadGraph, terrain);
        if (snap.ok) {
          ctx.save();
          ctx.globalAlpha = 0.78;
          // Preview red BUS STOP bay on asphalt
          const pAngle = snap.bayAngle || 0;
          ctx.save();
          ctx.translate(snap.bayCenter.x, snap.bayCenter.y);
          ctx.rotate(pAngle);
          ctx.fillStyle = 'rgba(195, 28, 32, 0.85)';
          ctx.fillRect(-7.2, -1.5, 14.4, 3.0);
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 0.3;
          ctx.strokeRect(-7.2, -1.5, 14.4, 3.0);
          ctx.save();
          if (Math.cos(pAngle) < 0) ctx.rotate(Math.PI);
          ctx.fillStyle = '#ffffff';
          ctx.font = '800 1.72px "Plus Jakarta Sans", sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('BUS STOP', 0, 0.06);
          ctx.restore();
          ctx.restore();
          // Preview Sudirman glass shelter + upright TJ totem on sidewalk
          ctx.save();
          ctx.translate(snap.shelterPos.x, snap.shelterPos.y);
          ctx.rotate(pAngle);
          ctx.fillStyle = 'rgba(29, 78, 216, 0.78)';
          this._roundRect(ctx, -5.6, -1.5, 11.2, 2.7, 0.6);
          ctx.fill();
          ctx.strokeStyle = '#38bdf8';
          ctx.lineWidth = 0.45;
          ctx.stroke();
          ctx.translate(6.15, 0);
          ctx.rotate(-pAngle);
          ctx.fillStyle = '#1e3a8a';
          this._roundRect(ctx, -1.25, -1.15, 2.5, 2.3, 0.55);
          ctx.fill();
          ctx.strokeStyle = '#38bdf8';
          ctx.lineWidth = 0.22;
          ctx.stroke();
          ctx.fillStyle = '#ffffff';
          ctx.font = '900 1.15px "Plus Jakarta Sans", sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('TJ', 0, 0.06);
          ctx.restore();
          ctx.restore();
          drawPinLabel(snap.shelterPos.x, snap.shelterPos.y - 4 * invScale, 'HALTE SUDIRMAN · BUS STOP', '#1d4ed8');
        } else {
          ctx.beginPath();
          ctx.arc(pointerWorld.x, pointerWorld.y, 9 * invScale, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
          ctx.lineWidth = 1.6 * invScale;
          ctx.stroke();
          drawPinLabel(pointerWorld.x, pointerWorld.y - 9 * invScale, `⚠ ${snap.reason || 'ARAHKAN KE TEPI JALAN'}`, '#c93338');
        }
        ctx.restore();
        return;
      }

      // Live Preview for Indonesian Street Facilities: Pangkalan Ojol, Pak Ogah, Gerbang Tol GTO, Pos Polantas
      if (
        tool === 'zone' &&
        (uiState.zoneBrush === 'ojol' ||
          uiState.zoneBrush === 'pakogah' ||
          uiState.zoneBrush === 'tollgate' ||
          uiState.zoneBrush === 'polantas') &&
        zoneManager
      ) {
        const snap = zoneManager.computeStreetPropPlacement(uiState.zoneBrush, pointerWorld.x, pointerWorld.y, roadGraph, terrain);
        if (snap.ok) {
          ctx.save();
          if (uiState.zoneBrush === 'polantas') {
            ctx.beginPath();
            ctx.arc(snap.x, snap.y, snap.patrolRadius || 75, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(37, 99, 235, 0.08)';
            ctx.fill();
            ctx.strokeStyle = 'rgba(37, 99, 235, 0.48)';
            ctx.lineWidth = 1.4 * invScale;
            ctx.setLineDash([5, 4]);
            ctx.stroke();
            ctx.setLineDash([]);
            drawPinLabel(snap.x, snap.y - 5 * invScale, 'POS POLANTAS · RADIUS 75m', '#1d4ed8');
          } else if (uiState.zoneBrush === 'tollgate') {
            const halfP = (snap.roadHalfP || 7.5) + 1.4;
            ctx.save();
            ctx.translate(snap.x, snap.y);
            ctx.rotate(snap.angle || 0);
            ctx.fillStyle = 'rgba(30, 58, 138, 0.78)';
            this._roundRect(ctx, -2.4, -halfP, 4.8, halfP * 2, 0.75);
            ctx.fill();
            ctx.strokeStyle = '#facc15';
            ctx.lineWidth = 0.55;
            ctx.stroke();
            ctx.restore();
            drawPinLabel(snap.x, snap.y - 5 * invScale, `GERBANG TOL GTO (${snap.lanes}L e-TOLL)`, '#1d4ed8');
          } else if (uiState.zoneBrush === 'pakogah') {
            ctx.beginPath();
            ctx.arc(snap.nodeX, snap.nodeY, 10, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(249, 115, 22, 0.72)';
            ctx.lineWidth = 1.6 * invScale;
            ctx.setLineDash([4, 3]);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.arc(snap.x, snap.y, 1.4, 0, Math.PI * 2);
            ctx.fillStyle = '#f97316';
            ctx.fill();
            drawPinLabel(snap.x, snap.y - 5 * invScale, 'PAK OGAH · ATUR SIMPANG', '#ea580c');
          } else {
            ctx.save();
            ctx.translate(snap.bayCenter.x, snap.bayCenter.y);
            ctx.rotate(snap.bayAngle || 0);
            ctx.fillStyle = 'rgba(22, 163, 74, 0.78)';
            ctx.fillRect(-5.25, -1.35, 10.5, 2.7);
            ctx.restore();
            drawPinLabel(snap.x, snap.y - 5 * invScale, 'PANGKALAN OJOL', '#15803d');
          }
          ctx.restore();
        } else {
          ctx.beginPath();
          ctx.arc(pointerWorld.x, pointerWorld.y, 9 * invScale, 0, Math.PI * 2);
          ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
          ctx.lineWidth = 1.6 * invScale;
          ctx.stroke();
          drawPinLabel(pointerWorld.x, pointerWorld.y - 9 * invScale, `⚠ ${snap.reason || 'LOKASI TIDAK VALID'}`, '#c93338');
        }
        ctx.restore();
        return;
      }

      // Road-Connected 3-Level Building (Penduduk/Komersil/Industri/Taman) OR City Service Live Snap Preview
      if (
        (activeBrush === 'residential' ||
          activeBrush === 'commercial' ||
          activeBrush === 'industrial' ||
          activeBrush === 'park' ||
          isServiceType(activeBrush)) &&
        zoneManager
      ) {
        const snap = zoneManager.computeRoadSnapPlacement(
          pointerWorld.x,
          pointerWorld.y,
          activeBrush,
          isServiceType(activeBrush) ? 'medium' : uiState.zoneDensity,
          roadGraph,
          terrain
        );

        // Live Service Coverage Radius Ring OR Park Air-Cleansing Aura OR Industrial Pollution Radius Ring!
        if (snap.ok && isServiceType(snap.type) && snap.center) {
          const srv = SERVICE_TYPES[snap.type];
          ctx.save();
          if (srv.mapWide) {
            const vb = camera.getVisibleBounds();
            ctx.fillStyle = srv.auraFill;
            ctx.fillRect(vb.minX, vb.minY, vb.maxX - vb.minX, vb.maxY - vb.minY);
            ctx.strokeStyle = srv.auraEdge;
            ctx.lineWidth = Math.max(1.2, 1.8 * invScale);
            ctx.setLineDash([6 * invScale, 4 * invScale]);
            ctx.beginPath();
            ctx.arc(snap.center.x, snap.center.y, 38, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);
          } else {
            const grad = ctx.createRadialGradient(snap.center.x, snap.center.y, 6, snap.center.x, snap.center.y, srv.radius);
            grad.addColorStop(0, srv.auraFill);
            grad.addColorStop(0.75, srv.auraFill.replace('0.16', '0.07'));
            grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
            ctx.beginPath();
            ctx.arc(snap.center.x, snap.center.y, srv.radius, 0, Math.PI * 2);
            ctx.fillStyle = grad;
            ctx.fill();
            ctx.strokeStyle = srv.auraEdge;
            ctx.lineWidth = Math.max(1.1, 1.6 * invScale);
            ctx.setLineDash([6 * invScale, 4 * invScale]);
            ctx.stroke();
            ctx.setLineDash([]);
          }
          ctx.restore();
        } else if (snap.ok && snap.type === 'park' && snap.center) {
          const pRad = snap.spec?.parkRadius || 118;
          ctx.save();
          const grad = ctx.createRadialGradient(snap.center.x, snap.center.y, 6, snap.center.x, snap.center.y, pRad);
          grad.addColorStop(0, 'rgba(20, 184, 166, 0.20)');
          grad.addColorStop(0.72, 'rgba(34, 197, 94, 0.08)');
          grad.addColorStop(1, 'rgba(20, 184, 166, 0)');
          ctx.beginPath();
          ctx.arc(snap.center.x, snap.center.y, pRad, 0, Math.PI * 2);
          ctx.fillStyle = grad;
          ctx.fill();
          ctx.strokeStyle = 'rgba(20, 184, 166, 0.56)';
          ctx.lineWidth = Math.max(1.0, 1.5 * invScale);
          ctx.setLineDash([6 * invScale, 4 * invScale]);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        } else if (snap.ok && snap.type === 'industrial' && snap.center) {
          const pSpec = POLLUTION_BY_LEVEL[snap.levelKey] || POLLUTION_BY_LEVEL.medium;
          ctx.save();
          ctx.beginPath();
          ctx.arc(snap.center.x, snap.center.y, pSpec.radius, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(147, 51, 234, 0.14)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(168, 85, 247, 0.65)';
          ctx.lineWidth = Math.max(1.0, 1.4 * invScale);
          ctx.setLineDash([6 * invScale, 4 * invScale]);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }

        if (snap.ok) {
          ctx.save();
          ctx.globalAlpha = 0.72;
          this._drawBuildingLot(
            ctx,
            {
              kind: 'building',
              type: snap.type,
              density: snap.levelKey,
              level: snap.level,
              width: snap.width,
              depth: snap.depth,
              center: snap.center,
              angle: snap.angle,
              bounds: snap.bounds,
              driveway: snap.driveway,
              hasRoadAccess: true,
              variant: 0,
              seed: 0.3,
            },
            0,
            false,
            false,
            invScale,
            false
          );
          ctx.restore();
        }

        // Smart Gridless Precision & Symmetry Guides (SEJAJAR RAPI / SIMETRIS SEBERANG / LURUS BLOK)
        if (snap.ok && Array.isArray(snap.guides) && snap.guides.length > 0) {
          ctx.save();
          for (const g of snap.guides) {
            if (!g.from || !g.to) continue;
            const col = g.kind === 'mirror' ? '#06b6d4' : g.kind === 'axis' ? '#38bdf8' : '#10b981';
            ctx.strokeStyle = col;
            ctx.lineWidth = Math.max(1.2, 1.8 * invScale);
            ctx.setLineDash([5 * invScale, 3.5 * invScale]);
            ctx.beginPath();
            ctx.moveTo(g.from.x, g.from.y);
            ctx.lineTo(g.to.x, g.to.y);
            ctx.stroke();
            ctx.setLineDash([]);

            // Crisp anchor dots at aligned building centers
            ctx.fillStyle = col;
            for (const pt of [g.from, g.to]) {
              ctx.beginPath();
              ctx.arc(pt.x, pt.y, Math.max(2.0, 3.0 * invScale), 0, Math.PI * 2);
              ctx.fill();
            }
            // Center symmetry diamond on road centerline for opposite-side mirror snap
            if (g.kind === 'mirror' && g.roadPt) {
              const dr = Math.max(2.6, 3.8 * invScale);
              ctx.fillStyle = '#ffffff';
              ctx.strokeStyle = col;
              ctx.lineWidth = Math.max(1.0, 1.5 * invScale);
              ctx.beginPath();
              ctx.moveTo(g.roadPt.x, g.roadPt.y - dr);
              ctx.lineTo(g.roadPt.x + dr, g.roadPt.y);
              ctx.lineTo(g.roadPt.x, g.roadPt.y + dr);
              ctx.lineTo(g.roadPt.x - dr, g.roadPt.y);
              ctx.closePath();
              ctx.fill();
              ctx.stroke();
            }
          }
          ctx.restore();
        }

        // Crisp footprint outline (amber if polluted/warning, emerald/cyan if aligned, category color if clean, red if invalid)
        if (snap.polygon && snap.polygon.length >= 3) {
          ctx.beginPath();
          ctx.moveTo(snap.polygon[0].x, snap.polygon[0].y);
          for (let i = 1; i < snap.polygon.length; i++) ctx.lineTo(snap.polygon[i].x, snap.polygon[i].y);
          ctx.closePath();
          if (!snap.ok) {
            ctx.fillStyle = 'rgba(229, 72, 77, 0.30)';
            ctx.fill();
          } else if (snap.envWarning) {
            ctx.fillStyle = 'rgba(217, 119, 6, 0.22)';
            ctx.fill();
          }
          ctx.strokeStyle = !snap.ok ? '#ef4444' : snap.envWarning ? '#f59e0b' : snap.alignLabel ? '#10b981' : zSpec.stroke;
          ctx.lineWidth = Math.max(1.6, 2.2 * invScale);
          ctx.setLineDash([6 * invScale, 4 * invScale]);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        const srvPreview = isServiceType(snap.type) ? SERVICE_TYPES[snap.type] : null;
        const alignSuffix = snap.alignLabel ? ` · ${snap.alignLabel}` : '';
        const badge = !snap.ok
          ? `⚠ ${snap.reason || 'HARUS DI TEPI JALAN'}`
          : snap.envWarning
            ? `⚠ ${snap.envWarning.toUpperCase()}`
            : srvPreview
              ? srvPreview.mapWide
                ? `${srvPreview.name.toUpperCase()} · SELURUH PETA${alignSuffix}`
                : `${srvPreview.name.toUpperCase()} · JANGKAUAN ${srvPreview.radius}M${alignSuffix}`
              : `${snap.spec.name.toUpperCase()} (${snap.spec.sizeLabel.toUpperCase()}) · ${snap.width}×${snap.depth}m${alignSuffix}`;
        drawPinLabel(
          snap.bounds.cx,
          snap.bounds.minY,
          badge,
          !snap.ok ? '#c93338' : snap.envWarning ? '#b45309' : snap.alignLabel ? '#059669' : zSpec.stroke
        );
        ctx.restore();
        return;
      }

      if (shape === 'polygon') {
        const pts = uiState.zonePolyPoints || [];
        const previewPts = [...pts, pointerWorld];
        const inBounds = isPointInBoundary(pointerWorld.x, pointerWorld.y, terrain);

        if (previewPts.length >= 3) {
          const check = zoneManager ? zoneManager.validateZonePolygon(previewPts, terrain) : { valid: inBounds };
          ctx.beginPath();
          ctx.moveTo(previewPts[0].x, previewPts[0].y);
          for (let i = 1; i < previewPts.length; i++) ctx.lineTo(previewPts[i].x, previewPts[i].y);
          ctx.closePath();
          ctx.fillStyle = check.valid ? zSpec.fill : 'rgba(229, 72, 77, 0.25)';
          ctx.fill();
          ctx.strokeStyle = check.valid ? zSpec.stroke : '#e5484d';
          ctx.lineWidth = Math.max(1.4, 2.0 * invScale);
          ctx.setLineDash([6 * invScale, 4 * invScale]);
          ctx.stroke();
          ctx.setLineDash([]);
        } else if (previewPts.length === 2) {
          ctx.beginPath();
          ctx.moveTo(previewPts[0].x, previewPts[0].y);
          ctx.lineTo(previewPts[1].x, previewPts[1].y);
          ctx.strokeStyle = inBounds ? zSpec.stroke : '#e5484d';
          ctx.lineWidth = Math.max(1.4, 2.0 * invScale);
          ctx.setLineDash([6 * invScale, 4 * invScale]);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Draw placed vertices; highlight first vertex green when ready to close (>= 3 pts)
        for (let i = 0; i < pts.length; i++) {
          const isCloseTarget = i === 0 && pts.length >= 3;
          const r = (isCloseTarget ? 6.2 : 4.2) * invScale;
          ctx.beginPath();
          ctx.arc(pts[i].x, pts[i].y, r, 0, Math.PI * 2);
          ctx.fillStyle = isCloseTarget ? '#22c55e' : '#ffffff';
          ctx.fill();
          ctx.strokeStyle = isCloseTarget ? '#ffffff' : zSpec.stroke;
          ctx.lineWidth = 1.8 * invScale;
          ctx.stroke();
        }

        // Cursor dot
        ctx.beginPath();
        ctx.arc(pointerWorld.x, pointerWorld.y, 4.0 * invScale, 0, Math.PI * 2);
        ctx.fillStyle = inBounds ? zSpec.stroke : '#e5484d';
        ctx.fill();

        const label = !inBounds
          ? '⚠ DI LUAR WILAYAH'
          : pts.length >= 3
            ? `${zSpec.name.toUpperCase()} · ${pts.length} TITIK (KLIK AWAL / ENTER)`
            : `POLIGON ${zSpec.name.toUpperCase()} · ${pts.length} TITIK`;
        drawPinLabel(pointerWorld.x, pointerWorld.y - 8 * invScale, label, inBounds ? zSpec.stroke : '#c93338');
        ctx.restore();
        return;
      }

      // Rectangle drag preview (or 36×36m ghost box before dragging)
      const isDragging = Boolean(uiState.zoneDragStart);
      const poly = isDragging
        ? makeRectPolygon(uiState.zoneDragStart.x, uiState.zoneDragStart.y, pointerWorld.x, pointerWorld.y)
        : makeRectPolygon(pointerWorld.x - 18, pointerWorld.y - 18, pointerWorld.x + 18, pointerWorld.y + 18);
      const check = zoneManager ? zoneManager.validateZonePolygon(poly, terrain) : { valid: true };

      ctx.beginPath();
      ctx.moveTo(poly[0].x, poly[0].y);
      for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i].x, poly[i].y);
      ctx.closePath();
      ctx.fillStyle = check.valid ? zSpec.fill : 'rgba(229, 72, 77, 0.28)';
      ctx.fill();
      ctx.strokeStyle = check.valid ? zSpec.stroke : '#e5484d';
      ctx.lineWidth = Math.max(1.4, 2.0 * invScale);
      ctx.setLineDash([6 * invScale, 4 * invScale]);
      ctx.stroke();
      ctx.setLineDash([]);

      const wM = Math.round(Math.abs(poly[1].x - poly[0].x));
      const hM = Math.round(Math.abs(poly[2].y - poly[1].y));
      const midX = (poly[0].x + poly[2].x) * 0.5;
      const topY = Math.min(poly[0].y, poly[2].y);
      const badge = check.valid
        ? `${zSpec.name.toUpperCase()} · ${wM}×${hM}m`
        : `⚠ ${check.reason || 'TIDAK VALID'}`;
      drawPinLabel(midX, topY, badge, check.valid ? zSpec.stroke : '#c93338');
      ctx.restore();
      return;
    }

    // Custom Park Builder cursor ring when a park is selected in Edit mode with a prop brush active
    if (tool === 'select' && pointerWorld && uiState.selectedZoneId && zoneManager) {
      const selZone = zoneManager.zones.get(uiState.selectedZoneId);
      if (selZone && selZone.type === 'park' && uiState.parkPropBrush && uiState.parkPropBrush !== 'move') {
        const isEraseProp = uiState.parkPropBrush === 'erase';
        ctx.save();
        ctx.beginPath();
        ctx.arc(pointerWorld.x, pointerWorld.y, (isEraseProp ? 7 : 5) * invScale, 0, Math.PI * 2);
        ctx.fillStyle = isEraseProp ? 'rgba(239, 68, 68, 0.22)' : 'rgba(20, 184, 166, 0.24)';
        ctx.fill();
        ctx.strokeStyle = isEraseProp ? '#ef4444' : '#14b8a6';
        ctx.lineWidth = 1.6 * invScale;
        ctx.stroke();
        ctx.restore();
      }
    }

    // Subtle snap targets on existing open road endpoints (degree === 1) & junctions
    if (tool === 'straight' || tool === 'curve') {
      ctx.save();
      for (const node of roadGraph.nodes.values()) {
        const deg = roadGraph.getNodeDegree(node.id);
        const isOpen = deg === 1;
        const r = (isOpen ? 5.5 : 3.6) * invScale;
        ctx.beginPath();
        ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
        ctx.fillStyle = isOpen ? 'rgba(50, 217, 136, 0.25)' : 'rgba(255, 255, 255, 0.22)';
        ctx.fill();
        ctx.strokeStyle = isOpen ? 'rgba(50, 217, 136, 0.85)' : 'rgba(255, 255, 255, 0.65)';
        ctx.lineWidth = (isOpen ? 1.8 : 1.1) * invScale;
        ctx.stroke();
      }
      ctx.restore();
    }

    // Snap indicator (red warning if pointer is outside the selected region boundary!)
    if (snapPoint && (tool === 'straight' || tool === 'curve')) {
      const snapInBounds = isPointInBoundary(snapPoint.x, snapPoint.y, terrain);
      ctx.save();
      ctx.beginPath();
      ctx.arc(snapPoint.x, snapPoint.y, (snapPoint.type === 'free' ? 4.2 : 7.5) * invScale, 0, Math.PI * 2);
      ctx.strokeStyle = !snapInBounds ? '#e5484d' : snapPoint.type === 'free' ? 'rgba(255,255,255,0.8)' : '#32d988';
      ctx.lineWidth = 2.4 * invScale;
      ctx.stroke();
      if (!snapInBounds && !buildStart) {
        drawPinLabel(snapPoint.x, snapPoint.y - 4 * invScale, '⚠ DI LUAR WILAYAH', '#c93338');
      }
      ctx.restore();
    }

    // Roundabout placement preview (snapped dead-center onto intersections or main road centerlines!)
    if (tool === 'roundabout' && pointerWorld) {
      const center = snapPoint || pointerWorld;
      const isCentered = snapPoint && (snapPoint.type === 'rb-node' || snapPoint.type === 'rb-road');
      const rbSpec = computeRoundaboutSpec({
        cx: center.x,
        cy: center.y,
        radius: rbRadius,
        lanes: rbLanes,
        laneWidth: uiState.rbLaneWidth || LANE_WIDTH,
        aspectRatio: uiState.rbAspectRatio || 1.0,
        rotation: uiState.rbRotation || 0,
        kerbStyle: uiState.rbKerbStyle || 'jakarta',
        markingMode: uiState.rbMarkingMode || 'jakarta',
      });
      const boundR = Math.max(rbSpec.rx, rbSpec.ry) + rbSpec.halfP + 2;
      const rbInBounds = isCircleInBoundary(center.x, center.y, boundR, terrain);

      ctx.save();
      // Center alignment crosshair axes
      ctx.strokeStyle = !rbInBounds ? 'rgba(229, 72, 77, 0.78)' : isCentered ? 'rgba(50, 217, 136, 0.85)' : 'rgba(29, 107, 76, 0.4)';
      ctx.lineWidth = 1.4 * invScale;
      ctx.setLineDash([5 / camera.zoom, 4 / camera.zoom]);
      const cross = Math.max(rbSpec.rx, rbSpec.ry) + 16;
      ctx.beginPath();
      ctx.moveTo(center.x - cross, center.y);
      ctx.lineTo(center.x + cross, center.y);
      ctx.moveTo(center.x, center.y - cross);
      ctx.lineTo(center.x, center.y + cross);
      ctx.stroke();
      ctx.setLineDash([]);

      // Asphalt ring preview (exact circle or oval contour!)
      traceRoundaboutClosedContour(ctx, rbSpec, 0, camera.zoom);
      ctx.strokeStyle = !rbInBounds ? 'rgba(229, 72, 77, 0.52)' : isCentered ? 'rgba(42, 60, 52, 0.74)' : 'rgba(29, 107, 76, 0.50)';
      ctx.lineWidth = rbSpec.pavedW;
      ctx.stroke();

      // Concentric lane divider preview lines
      if (rbSpec.lanes >= 2) {
        ctx.strokeStyle = 'rgba(248, 250, 248, 0.65)';
        ctx.lineWidth = 0.9 * invScale;
        ctx.setLineDash([3.5, 3.0]);
        for (let k = 1; k < rbSpec.lanes; k++) {
          traceRoundaboutClosedContour(ctx, rbSpec, rbSpec.innerOffset + k * rbSpec.laneWidth, camera.zoom);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }

      // Dashed centerline ring
      traceRoundaboutClosedContour(ctx, rbSpec, 0, camera.zoom);
      ctx.strokeStyle = !rbInBounds ? '#ff999c' : isCentered ? '#32d988' : '#f5c451';
      ctx.lineWidth = 1.4 * invScale;
      ctx.setLineDash([4, 4]);
      ctx.stroke();
      ctx.setLineDash([]);

      // Central island preview (exact circle or oval!)
      traceRoundaboutClosedContour(ctx, rbSpec, rbSpec.kerbInnerOffset, camera.zoom);
      ctx.fillStyle = !rbInBounds ? 'rgba(229, 72, 77, 0.28)' : rbSpec.kerbStyle === 'mini' ? 'rgba(200, 90, 58, 0.72)' : 'rgba(115, 184, 100, 0.72)';
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.2 * invScale;
      ctx.stroke();

      // Center dot + alignment badge
      ctx.fillStyle = !rbInBounds ? '#e5484d' : isCentered ? '#32d988' : '#fff';
      ctx.beginPath();
      ctx.arc(center.x, center.y, 3.5 * invScale, 0, Math.PI * 2);
      ctx.fill();

      const shapeTag = rbSpec.isOval ? 'OVAL' : 'BUNDARAN';
      const badgeText = !rbInBounds
        ? '⚠ DI LUAR WILAYAH'
        : isCentered
          ? snapPoint.label
          : `${shapeTag} · Ø ${rbSpec.diameter}m · ${rbSpec.lanes}L`;
      drawPinLabel(center.x, center.y - Math.max(rbSpec.rx, rbSpec.ry) - rbSpec.halfP, badgeText, !rbInBounds ? '#c93338' : isCentered ? '#1d6b4c' : '#3a4a42');

      ctx.restore();
      return;
    }

    // Interactive Slip Road Smart Anchor Node Preview (ONLY visible while Slip tool is active!)
    if (tool === 'slip') {
      const drawSlipCapsule = (x, y, text, accentColor = '#10b981') => {
        ctx.save();
        const fontSize = Math.max(5.8, 7.6 / camera.zoom);
        ctx.font = `600 ${fontSize}px "Plus Jakarta Sans", sans-serif`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const dotR = Math.max(1.5, 2.0 / camera.zoom);
        const dotGap = Math.max(2.6, 3.6 / camera.zoom);
        const padX = Math.max(4.4, 5.8 / camera.zoom);
        const textW = ctx.measureText(text).width;
        const w = padX * 2 + dotR * 2 + dotGap + textW;
        const h = Math.max(9.5, 12.2 / camera.zoom);
        const rx = x - w * 0.5;
        const ry = y - h - 5.2 / camera.zoom;

        // Sleek frosted dark capsule with subtle shadow & crisp border
        ctx.shadowColor = 'rgba(10, 22, 18, 0.24)';
        ctx.shadowBlur = 4 / camera.zoom;
        ctx.shadowOffsetY = 1.2 / camera.zoom;
        ctx.fillStyle = 'rgba(15, 28, 23, 0.86)';
        this._roundRect(ctx, rx, ry, w, h, h * 0.5);
        ctx.fill();
        ctx.shadowColor = 'transparent';

        ctx.strokeStyle = accentColor;
        ctx.lineWidth = Math.max(0.7, 1.0 / camera.zoom);
        ctx.stroke();

        // Tiny glowing accent status dot inside left end of capsule
        ctx.beginPath();
        ctx.arc(rx + padX + dotR, ry + h * 0.5, dotR, 0, Math.PI * 2);
        ctx.fillStyle = accentColor;
        ctx.fill();

        // Crisp compact label text
        ctx.fillStyle = '#f4faf6';
        ctx.fillText(text, rx + padX + dotR * 2 + dotGap, ry + h * 0.52);
        ctx.restore();
      };

      const drawAnchorNode = (anc, color, label, isGhost = false) => {
        if (!anc) return;
        ctx.save();
        // Outer glow ring snapped cleanly onto lane centerline
        ctx.beginPath();
        ctx.arc(anc.x, anc.y, (isGhost ? 4.2 : 5.0) * invScale, 0, Math.PI * 2);
        ctx.fillStyle = isGhost ? 'rgba(15, 28, 22, 0.35)' : color;
        ctx.fill();
        ctx.strokeStyle = isGhost ? color : '#ffffff';
        ctx.lineWidth = 1.8 * invScale;
        ctx.stroke();

        // Directional travel arrow inside Anchor Node showing exact lane flow
        ctx.save();
        ctx.translate(anc.x, anc.y);
        ctx.rotate(Math.atan2(anc.ty, anc.tx));
        ctx.fillStyle = isGhost ? color : '#ffffff';
        const s = 2.4 * invScale;
        ctx.beginPath();
        ctx.moveTo(s, 0);
        ctx.lineTo(-s * 0.65, -s * 0.58);
        ctx.lineTo(-s * 0.3, 0);
        ctx.lineTo(-s * 0.65, s * 0.58);
        ctx.closePath();
        ctx.fill();
        ctx.restore();

        // Subtle connector tick from lane centerline to ramp curb edge
        ctx.beginPath();
        ctx.moveTo(anc.x, anc.y);
        ctx.lineTo(anc.rampX, anc.rampY);
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.3 * invScale;
        ctx.setLineDash([2.2, 2.0]);
        ctx.stroke();
        ctx.setLineDash([]);

        if (label) {
          drawSlipCapsule(anc.x, anc.y - 3.2 * invScale, label, color);
        }
        ctx.restore();
      };

      // 0. Live Modular Interchange Blueprint Preview (Semanggi / Parclo / Trumpet / Stack 3L)
      if (uiState.slipPreset && uiState.slipPreset !== 'free' && pointerWorld) {
        const bp = computeInterchangeBlueprint(
          uiState.slipPreset,
          pointerWorld.x,
          pointerWorld.y,
          uiState.interchangeRot || 0,
          terrain
        );
        if (bp) {
          ctx.save();
          const okColor = '#10b981';
          const errColor = '#ef4444';
          // Outer footprint ring
          ctx.beginPath();
          ctx.arc(bp.cx, bp.cy, bp.radius * 0.92, 0, Math.PI * 2);
          ctx.fillStyle = bp.valid ? 'rgba(16, 185, 129, 0.08)' : 'rgba(239, 68, 68, 0.12)';
          ctx.fill();
          ctx.strokeStyle = bp.valid ? 'rgba(16, 185, 129, 0.5)' : 'rgba(239, 68, 68, 0.7)';
          ctx.lineWidth = 1.4 * invScale;
          ctx.setLineDash([6, 4]);
          ctx.stroke();
          ctx.setLineDash([]);

          // Draw highway axes colored by elevation (0 = emerald, +1 = sky, +2 = amber)
          for (const ax of bp.axes) {
            ctx.beginPath();
            ctx.moveTo(ax.p0.x, ax.p0.y);
            ctx.lineTo(ax.p1.x, ax.p1.y);
            ctx.strokeStyle = !bp.valid
              ? 'rgba(239, 68, 68, 0.65)'
              : ax.elev >= 2
                ? 'rgba(245, 158, 11, 0.85)'
                : ax.elev >= 1
                  ? 'rgba(14, 165, 233, 0.85)'
                  : 'rgba(16, 185, 129, 0.85)';
            ctx.lineWidth = ax.lanes * LANE_WIDTH;
            ctx.lineCap = 'butt';
            ctx.stroke();

            // Center dashed line
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
            ctx.lineWidth = 0.6;
            ctx.setLineDash([4, 4]);
            ctx.stroke();
            ctx.setLineDash([]);
          }

          // Stylized preview petals for loop & direct ramps
          const cosR = Math.cos(bp.rotRad);
          const sinR = Math.sin(bp.rotRad);
          const toW = (lx, ly) => ({ x: bp.cx + lx * cosR - ly * sinR, y: bp.cy + lx * sinR + ly * cosR });
          ctx.strokeStyle = bp.valid ? 'rgba(255, 255, 255, 0.82)' : 'rgba(254, 202, 202, 0.75)';
          ctx.lineWidth = (uiState.slipLanes === 2 ? 6.2 : 3.6);
          if (bp.presetKey === 'cloverleaf' || bp.presetKey === 'parclo') {
            const loopQuads = bp.presetKey === 'cloverleaf'
              ? [[42, 42], [-42, -42], [-42, 42], [42, -42]]
              : [[42, 42], [-42, -42]];
            for (const [qx, qy] of loopQuads) {
              const c = toW(qx, qy);
              ctx.beginPath();
              ctx.arc(c.x, c.y, 26, 0, Math.PI * 2);
              ctx.stroke();
            }
          } else if (bp.presetKey === 'trumpet') {
            const c = toW(46, -48);
            ctx.beginPath();
            ctx.arc(c.x, c.y, 26, 0, Math.PI * 2);
            ctx.stroke();
          }

          const badgeTxt = bp.valid
            ? `${bp.meta.name} · Klik pasang · R Putar`
            : `⚠ ${bp.reason || 'Keluar batas wilayah'}`;
          drawSlipCapsule(bp.cx, bp.cy - 12 * invScale, badgeTxt, bp.valid ? okColor : errColor);
          ctx.restore();
        }
        return;
      }

      // 1. Show subtle existing Slip Road Anchor Nodes so players see spacing clearances
      if (roadGraph.slipRoads && roadGraph.slipRoads.size > 0) {
        ctx.save();
        for (const sl of roadGraph.slipRoads.values()) {
          for (const ancRef of [sl.startAnchor, sl.endAnchor]) {
            const ev = evaluateSlipAnchor(roadGraph, ancRef);
            if (!ev) continue;
            ctx.beginPath();
            ctx.arc(ev.x, ev.y, 3.0 * invScale, 0, Math.PI * 2);
            ctx.fillStyle = 'rgba(245, 196, 81, 0.85)';
            ctx.fill();
            ctx.strokeStyle = '#ffffff';
            ctx.lineWidth = 1.1 * invScale;
            ctx.stroke();
            // Highlight spacing zone if hover pointer is close to this anchor
            if (uiState.slipHoverAnchor && dist(ev.x, ev.y, uiState.slipHoverAnchor.x, uiState.slipHoverAnchor.y) < MIN_ANCHOR_SPACING * 1.45) {
              ctx.beginPath();
              ctx.arc(ev.x, ev.y, MIN_ANCHOR_SPACING, 0, Math.PI * 2);
              ctx.strokeStyle = 'rgba(245, 196, 81, 0.35)';
              ctx.lineWidth = 1.1 * invScale;
              ctx.setLineDash([3, 3]);
              ctx.stroke();
              ctx.setLineDash([]);
            }
          }
        }
        ctx.restore();
      }

      const startAnc = uiState.slipStartAnchor;
      const hoverAnc = uiState.slipHoverAnchor;
      const val = uiState.slipValidation;

      // 2. Live Preview of the curved 1L/2L Direct or 270° Loop Slip Road + Diverge/Merge Tapers + Conflict Warning
      if (startAnc && hoverAnc) {
        const isValid = !val || val.valid;
        const previewSg = computeIndependentSlipGeometry(roadGraph, {
          startAnchor: startAnc,
          endAnchor: hoverAnc,
          lanes: uiState.slipLanes || 1,
          rampStyle: uiState.slipStyle || 'direct',
        });

        if (previewSg && previewSg.fullOuterCurb.length >= 2) {
          ctx.save();
          // Unified preview silhouette
          ctx.beginPath();
          ctx.moveTo(previewSg.fullOuterCurb[0].x, previewSg.fullOuterCurb[0].y);
          for (let i = 1; i < previewSg.fullOuterCurb.length; i++) {
            ctx.lineTo(previewSg.fullOuterCurb[i].x, previewSg.fullOuterCurb[i].y);
          }
          ctx.lineTo(previewSg.mergeEdgeStart.x, previewSg.mergeEdgeStart.y);
          for (let i = previewSg.innerCurbPts.length - 1; i >= 0; i--) {
            ctx.lineTo(previewSg.innerCurbPts[i].x, previewSg.innerCurbPts[i].y);
          }
          ctx.lineTo(previewSg.divergeEdgeStart.x, previewSg.divergeEdgeStart.y);
          ctx.closePath();

          ctx.fillStyle = isValid ? 'rgba(38, 198, 138, 0.32)' : 'rgba(229, 72, 77, 0.34)';
          ctx.fill();
          ctx.strokeStyle = isValid ? '#26c68a' : '#e5484d';
          ctx.lineWidth = 1.6 * invScale;
          ctx.stroke();

          // Centerline dashed trajectory + flow arrows
          ctx.beginPath();
          ctx.moveTo(previewSg.rampPts[0].x, previewSg.rampPts[0].y);
          for (let i = 1; i < previewSg.rampPts.length; i++) {
            ctx.lineTo(previewSg.rampPts[i].x, previewSg.rampPts[i].y);
          }
          ctx.strokeStyle = isValid ? 'rgba(255, 255, 255, 0.92)' : 'rgba(255, 220, 220, 0.9)';
          ctx.lineWidth = 1.3 * invScale;
          ctx.setLineDash([4, 3]);
          ctx.stroke();
          ctx.setLineDash([]);

          // Flow chevrons along preview
          ctx.fillStyle = isValid ? '#ffffff' : '#ffe3e3';
          const np = previewSg.rampPts.length;
          for (const f of [0.25, 0.5, 0.75]) {
            const pt = previewSg.rampPts[Math.min(np - 1, Math.round(f * (np - 1)))];
            ctx.save();
            ctx.translate(pt.x, pt.y);
            ctx.rotate(Math.atan2(pt.ty, pt.tx));
            ctx.beginPath();
            ctx.moveTo(2.0, 0);
            ctx.lineTo(-1.1, -1.0);
            ctx.lineTo(-0.5, 0);
            ctx.lineTo(-1.1, 1.0);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
          }

          // Elevation transition badge or conflict warning capsule at midpoint
          const midPt = previewSg.rampPts[Math.floor(np * 0.5)];
          if (!isValid && val && val.reason) {
            drawSlipCapsule(midPt.x, midPt.y - 5 * invScale, val.reason, '#ef4444');
          } else if (previewSg.isElevatedRamp) {
            const fmtE = (e) => (e > 0 ? `+${e}` : `${e}`);
            const arrow = previewSg.deltaElev > 0 ? '↗' : '↘';
            const badge = `${arrow} ${fmtE(previewSg.startElev)}→${fmtE(previewSg.endElev)} · ${previewSg.gradePct.toFixed(1)}% · ${Math.round(previewSg.rampLength)}m`;
            const badgeColor = previewSg.maxElev > 0 ? '#0284c7' : '#7c3aed';
            drawSlipCapsule(midPt.x, midPt.y - 5 * invScale, badge, badgeColor);
          }
          ctx.restore();
        }
      }

      // 3. Draw Start Anchor & Hover End Anchor with compact modern elevation-aware capsules
      const fmtLv = (e) => (e > 0 ? `Lv +${e}` : e < 0 ? `Lv ${e}` : 'Lv 0');
      if (startAnc) {
        const sLabel = startAnc.elevation !== 0 ? `Awal · ${fmtLv(startAnc.elevation)}` : 'Awal Slip';
        drawAnchorNode(startAnc, '#10b981', sLabel, false);
        if (hoverAnc) {
          const isValid = !val || val.valid;
          const eLabel = !isValid
            ? 'Konflik'
            : hoverAnc.elevation !== startAnc.elevation
              ? `Akhir · ${fmtLv(hoverAnc.elevation)}`
              : 'Akhir Slip';
          drawAnchorNode(hoverAnc, isValid ? '#38bdf8' : '#ef4444', eLabel, true);
        }
      } else if (hoverAnc) {
        const roadLabel = ROAD_TYPES[hoverAnc.type]?.name || 'Jalan';
        const lvSuffix = hoverAnc.elevation !== 0 ? ` · ${fmtLv(hoverAnc.elevation)}` : '';
        drawAnchorNode(hoverAnc, hoverAnc.elevation > 0 ? '#0ea5e9' : hoverAnc.elevation < 0 ? '#8b5cf6' : '#10b981', `${roadLabel} · ${hoverAnc.laneCount}L${lvSuffix}`, true);
      }
      return;
    }

    // Straight / Curve live road preview
    if ((tool === 'straight' || tool === 'curve') && buildStart && pointerWorld) {
      const previewCfg = buildConfig;
      const spec = computeRoadGeometrySpec(previewCfg);
      const end = snapPoint || pointerWorld;
      const ctrl =
        tool === 'curve' && curveCtrl
          ? curveCtrl
          : { x: (buildStart.x + end.x) * 0.5, y: (buildStart.y + end.y) * 0.5 };

      ctx.save();

      // Straight/45° guide rays from start point when alignment grid is active
      if (showGrid) {
        const rayLen = 420;
        const angles = [0, Math.PI * 0.25, Math.PI * 0.5, Math.PI * 0.75, Math.PI, -Math.PI * 0.75, -Math.PI * 0.5, -Math.PI * 0.25];
        ctx.save();
        ctx.strokeStyle = 'rgba(29, 107, 76, 0.22)';
        ctx.lineWidth = 1 * invScale;
        ctx.setLineDash([6 / camera.zoom, 6 / camera.zoom]);
        for (const a of angles) {
          ctx.beginPath();
          ctx.moveTo(buildStart.x, buildStart.y);
          ctx.lineTo(buildStart.x + Math.cos(a) * rayLen, buildStart.y + Math.sin(a) * rayLen);
          ctx.stroke();
        }
        // Highlight snapped axis ray cleanly
        if (snappedAngleDeg !== null && snappedAngleDeg !== undefined) {
          const sa = (snappedAngleDeg * Math.PI) / 180;
          ctx.strokeStyle = 'rgba(50, 217, 136, 0.85)';
          ctx.lineWidth = 1.7 * invScale;
          ctx.setLineDash([8 / camera.zoom, 4 / camera.zoom]);
          ctx.beginPath();
          ctx.moveTo(buildStart.x, buildStart.y);
          ctx.lineTo(buildStart.x + Math.cos(sa) * rayLen, buildStart.y + Math.sin(sa) * rayLen);
          ctx.stroke();
        }
        ctx.restore();
      }

      // Curve tangent guide handle for precise smooth bends
      if (tool === 'curve') {
        ctx.strokeStyle = 'rgba(29, 107, 76, 0.6)';
        ctx.lineWidth = 1.3 * invScale;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(buildStart.x, buildStart.y);
        ctx.lineTo(ctrl.x, ctrl.y);
        ctx.lineTo(end.x, end.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#f5c630';
        ctx.beginPath();
        ctx.arc(ctrl.x, ctrl.y, 4.5 * invScale, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#1b2024';
        ctx.lineWidth = 1.2 * invScale;
        ctx.stroke();
      }

      const previewStartElev = buildStart.elevation ?? (buildConfig.type === 'underpass' || (buildConfig.elevation || 0) < 0 ? 0 : (buildConfig.elevation || 0));
      const previewEndSnapElev =
        snapPoint && snapPoint.node
          ? (snapPoint.node.elevation || 0)
          : snapPoint && snapPoint.seg
            ? Math.round(roadGraph.getSegmentElevationAt(snapPoint.seg, snapPoint.t))
            : 0;
      const isAutoUnderpassPreview =
        !uiState.parallelMode &&
        (buildConfig.type === 'underpass' || (buildConfig.elevation || 0) < 0) &&
        previewStartElev === 0 &&
        previewEndSnapElev >= 0 &&
        quadLength(buildStart, ctrl, end) >= 42;

      // Gridless & Asymmetric Obstacle Detection + Bypass Recommendation Preview!
      let bypassInfo = null;
      if (zoneManager && !isAutoUnderpassPreview && (previewStartElev >= 0 || previewEndSnapElev >= 0)) {
        const checkHW = (spec.pavedW || 6) * 0.5 + (uiState.parallelMode ? (spec.totalW || 10) * 0.65 : 0);
        bypassInfo = zoneManager.computeRoadBypassSuggestion(buildStart, ctrl, end, checkHW, terrain);
      }
      const activeCtrl = bypassInfo && bypassInfo.hasBypass && bypassInfo.bypassCtrl ? bypassInfo.bypassCtrl : ctrl;
      const isBlockedNoBypass = Boolean(bypassInfo && bypassInfo.blocked && !bypassInfo.hasBypass);
      const roadInBounds = isCurveInBoundary(buildStart, activeCtrl, end, terrain, 14);
      const previewValid = roadInBounds && !isBlockedNoBypass;
      ctx.lineCap = 'round';

      if (bypassInfo && bypassInfo.blocked && bypassInfo.obstacle) {
        const obs = bypassInfo.obstacle;
        ctx.save();
        if (obs.polygon && obs.polygon.length >= 3) {
          ctx.beginPath();
          ctx.moveTo(obs.polygon[0].x, obs.polygon[0].y);
          for (let oi = 1; oi < obs.polygon.length; oi++) ctx.lineTo(obs.polygon[oi].x, obs.polygon[oi].y);
          ctx.closePath();
          ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(239, 68, 68, 0.88)';
          ctx.lineWidth = 1.8 * invScale;
          ctx.setLineDash([5 / camera.zoom, 3 / camera.zoom]);
          ctx.stroke();
        } else if (obs.cx !== undefined) {
          ctx.beginPath();
          ctx.arc(obs.cx, obs.cy, (obs.radius || 9) + 1.2, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(239, 68, 68, 0.16)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(239, 68, 68, 0.88)';
          ctx.lineWidth = 1.8 * invScale;
          ctx.setLineDash([5 / camera.zoom, 3 / camera.zoom]);
          ctx.stroke();
        }
        if (bypassInfo.hasBypass) {
          ctx.beginPath();
          ctx.moveTo(buildStart.x, buildStart.y);
          ctx.quadraticCurveTo(ctrl.x, ctrl.y, end.x, end.y);
          ctx.strokeStyle = 'rgba(239, 68, 68, 0.52)';
          ctx.lineWidth = 2.0 * invScale;
          ctx.setLineDash([5 / camera.zoom, 4 / camera.zoom]);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.restore();
      }

      if (isAutoUnderpassPreview) {
        const totalL = quadLength(buildStart, ctrl, end);
        const rampFrac = Math.min(0.28, Math.max(0.16, 24 / Math.max(1, totalL)));
        const tPortalIn = rampFrac * 0.42;
        const tPortalOut = 1 - rampFrac * 0.42;

        // 1. Buried Underground Tunnel Preview (-1) in crisp X-ray cyan-slate with dashed walls
        this._traceSubQuad(ctx, buildStart, ctrl, end, tPortalIn, tPortalOut);
        ctx.strokeStyle = roadInBounds ? 'rgba(14, 165, 233, 0.24)' : 'rgba(229, 72, 77, 0.42)';
        ctx.lineWidth = spec.totalW + 3.2;
        ctx.stroke();

        this._traceSubQuad(ctx, buildStart, ctrl, end, tPortalIn, tPortalOut);
        ctx.strokeStyle = roadInBounds ? 'rgba(30, 48, 62, 0.72)' : 'rgba(201, 51, 56, 0.55)';
        ctx.lineWidth = spec.pavedW;
        ctx.stroke();

        this._traceSubQuad(ctx, buildStart, ctrl, end, tPortalIn, tPortalOut);
        ctx.strokeStyle = roadInBounds ? '#38bdf8' : '#ffd2d4';
        ctx.lineWidth = 0.75;
        ctx.setLineDash([4.2, 3.6]);
        ctx.stroke();
        ctx.setLineDash([]);

        // 2. Open Surface Entrance (0 -> -1) & Exit (-1 -> 0) Ramps
        for (const [tA, tB] of [[0, tPortalIn], [tPortalOut, 1]]) {
          this._traceSubQuad(ctx, buildStart, ctrl, end, tA, tB);
          ctx.strokeStyle = roadInBounds ? 'rgba(29, 107, 76, 0.38)' : 'rgba(229, 72, 77, 0.45)';
          ctx.lineWidth = spec.totalW + 2.0;
          ctx.stroke();
          this._traceSubQuad(ctx, buildStart, ctrl, end, tA, tB);
          ctx.strokeStyle = roadInBounds ? 'rgba(65, 74, 80, 0.90)' : 'rgba(201, 51, 56, 0.65)';
          ctx.lineWidth = spec.pavedW;
          ctx.stroke();
        }

        // 3. Live Tunnel Portal Lintel Preview Markers at BOTH entrance & exit!
        const drawPreviewPortal = (tPos, label) => {
          const pp = quadPoint(buildStart, ctrl, end, tPos);
          const pt = quadTangent(buildStart, ctrl, end, tPos);
          const ang = Math.atan2(pt.y, pt.x);
          const hw = spec.pavedW * 0.5 + 1.4;
          ctx.save();
          ctx.translate(pp.x, pp.y);
          ctx.rotate(ang);
          ctx.fillStyle = '#dfe5e0';
          ctx.strokeStyle = '#0ea5e9';
          ctx.lineWidth = 0.5;
          ctx.fillRect(-1.5, -hw, 3.0, hw * 2);
          ctx.strokeRect(-1.5, -hw, 3.0, hw * 2);
          ctx.fillStyle = '#facc15';
          ctx.fillRect(-0.5, -hw + 1.0, 1.0, (hw - 1.0) * 2);
          ctx.restore();
          drawPinLabel(pp.x, pp.y - hw - 3 * invScale, label, '#0369a1');
        };
        drawPreviewPortal(tPortalIn, 'PORTAL MASUK (0→-1)');
        drawPreviewPortal(tPortalOut, 'PORTAL KELUAR (-1→0)');
      } else if (uiState.parallelMode) {
        // Parallel Road Mode (Fase 2): preview TWO opposing one-way carriageways simultaneously!
        const singleCfg = { ...buildConfig, direction: 'forward', median: false };
        const singleSpec = computeRoadGeometrySpec(singleCfg);
        const halfGap = singleSpec.totalW * 0.5 + 2.2;
        const t0 = quadTangent(buildStart, activeCtrl, end, 0);
        const tM = quadTangent(buildStart, activeCtrl, end, 0.5);
        const t1 = quadTangent(buildStart, activeCtrl, end, 1);
        const n0 = { x: -t0.y, y: t0.x };
        const nM = { x: -tM.y, y: tM.x };
        const n1 = { x: -t1.y, y: t1.x };
        for (const side of [-1, 1]) {
          ctx.beginPath();
          ctx.moveTo(buildStart.x + n0.x * side * halfGap, buildStart.y + n0.y * side * halfGap);
          ctx.quadraticCurveTo(
            activeCtrl.x + nM.x * side * halfGap,
            activeCtrl.y + nM.y * side * halfGap,
            end.x + n1.x * side * halfGap,
            end.y + n1.y * side * halfGap
          );
          ctx.strokeStyle = previewValid ? 'rgba(29, 107, 76, 0.34)' : 'rgba(229, 72, 77, 0.45)';
          ctx.lineWidth = singleSpec.totalW + 2;
          ctx.stroke();
          ctx.strokeStyle = previewValid ? 'rgba(65, 74, 80, 0.85)' : 'rgba(201, 51, 56, 0.65)';
          ctx.lineWidth = singleSpec.pavedW;
          ctx.stroke();
          ctx.strokeStyle = previewValid ? '#32d988' : '#ffd2d4';
          ctx.lineWidth = 0.65;
          ctx.setLineDash([4, 4]);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      } else {
        const isBypassRec = Boolean(bypassInfo && bypassInfo.hasBypass);
        ctx.beginPath();
        ctx.moveTo(buildStart.x, buildStart.y);
        ctx.quadraticCurveTo(activeCtrl.x, activeCtrl.y, end.x, end.y);
        ctx.strokeStyle = !previewValid
          ? 'rgba(229, 72, 77, 0.45)'
          : isBypassRec
            ? 'rgba(16, 185, 129, 0.42)'
            : 'rgba(29, 107, 76, 0.35)';
        ctx.lineWidth = spec.totalW + (isBypassRec ? 3.4 : 2.5);
        ctx.stroke();

        ctx.strokeStyle = previewValid ? 'rgba(65, 74, 80, 0.88)' : 'rgba(201, 51, 56, 0.65)';
        ctx.lineWidth = spec.pavedW;
        ctx.stroke();

        ctx.strokeStyle = !previewValid ? '#ffd2d4' : isBypassRec ? '#34d399' : '#f5c451';
        ctx.lineWidth = isBypassRec ? 0.95 : 0.65;
        ctx.setLineDash([4, 4]);
        ctx.stroke();
        ctx.setLineDash([]);

        if (isBypassRec && bypassInfo.apexPt) {
          ctx.fillStyle = '#10b981';
          ctx.beginPath();
          ctx.arc(bypassInfo.apexPt.x, bypassInfo.apexPt.y, 3.6 * invScale, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.1 * invScale;
          ctx.stroke();
        }
      }

      // Live elevation-aware auto-intersection crossing preview indicators!
      const startElev = buildStart.elevation ?? (buildStart.node ? (buildStart.node.elevation || 0) : (buildConfig.elevation || 0));
      const endElev =
        snapPoint && snapPoint.node
          ? (snapPoint.node.elevation || 0)
          : snapPoint && snapPoint.seg
            ? Math.round(roadGraph.getSegmentElevationAt(snapPoint.seg, snapPoint.t))
            : (buildConfig.elevation || 0);
      const minPE = Math.min(startElev, endElev);
      const maxPE = Math.max(startElev, endElev);

      const previewHits = [];
      for (const other of roadGraph.segments.values()) {
        const oEl = roadGraph.getSegmentElevations(other);
        if (oEl.maxE < minPE - 0.45 || oEl.minE > maxPE + 0.45) continue;
        const o0 = roadGraph.nodes.get(other.n0);
        const o1 = roadGraph.nodes.get(other.n1);
        if (!o0 || !o1) continue;
        const hits = findQuadIntersections(buildStart, activeCtrl, end, o0, other.ctrl, o1, 20);
        for (const h of hits) {
          const eNew = startElev + (endElev - startElev) * h.tA;
          const eOth = oEl.e0 + (oEl.e1 - oEl.e0) * h.tB;
          if (Math.abs(eNew - eOth) < 0.45) previewHits.push(h);
        }
      }
      ctx.setLineDash([]);
      for (const h of previewHits) {
        const r = 6.5 * invScale;
        ctx.beginPath();
        ctx.arc(h.x, h.y, r, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(50, 217, 136, 0.28)';
        ctx.fill();
        ctx.strokeStyle = '#32d988';
        ctx.lineWidth = 2 * invScale;
        ctx.stroke();
      }

      // Clear start / control / end pin badges
      ctx.fillStyle = '#1d6b4c';
      ctx.beginPath();
      ctx.arc(buildStart.x, buildStart.y, 4.2 * invScale, 0, Math.PI * 2);
      ctx.fill();
      drawPinLabel(buildStart.x, buildStart.y, startElev !== 0 ? `AWAL (${startElev > 0 ? '+' : ''}${startElev})` : 'AWAL', '#1d6b4c');

      const endTag = !roadInBounds
        ? '⚠ DI LUAR WILAYAH'
        : isBlockedNoBypass
          ? `⚠ TERHALANG ${bypassInfo.obstacle.name}`
          : bypassInfo && bypassInfo.hasBypass
            ? '↪ BELOK OTOMATIS ✓'
            : snapPoint && snapPoint.label
              ? snapPoint.label
              : snapPoint && snapPoint.type !== 'free'
                ? (endElev !== startElev ? `RAMP (${endElev > 0 ? '+' : ''}${endElev})` : 'SAMBUNG')
                : (endElev !== 0 ? `AKHIR (${endElev > 0 ? '+' : ''}${endElev})` : 'AKHIR');
      const endPinColor = !previewValid ? '#c93338' : (bypassInfo && bypassInfo.hasBypass ? '#059669' : '#2c6fb8');
      if (tool === 'curve' && curveStage === 1) {
        drawPinLabel(end.x, end.y, !roadInBounds ? '⚠ DI LUAR WILAYAH' : 'KONTROL', !roadInBounds ? '#c93338' : '#c78c18');
      } else if (tool === 'curve' && curveStage === 2) {
        drawPinLabel(activeCtrl.x, activeCtrl.y, 'KONTROL', '#c78c18');
        drawPinLabel(end.x, end.y, endTag, endPinColor);
      } else {
        drawPinLabel(end.x, end.y, endTag, endPinColor);
      }

      // Distance, angle, parallel & live elevation/slope gradient tooltip in world space
      const len = Math.max(1, Math.round(quadLength(buildStart, activeCtrl, end)));
      const angDeg = Math.round((Math.atan2(end.y - buildStart.y, end.x - buildStart.x) * 180) / Math.PI);
      const mid = quadPoint(buildStart, activeCtrl, end, 0.5);
      const dElev = endElev - startElev;
      const gradePct = dElev !== 0 ? ((Math.abs(dElev) * 5.5) / len) * 100 : 0;
      const isSteep = gradePct > 14;
      let elevInfo = '';
      if (dElev !== 0) {
        const arrow = dElev > 0 ? '↗' : '↘';
        elevInfo = ` · ${arrow} ${startElev > 0 ? '+' : ''}${startElev}→${endElev > 0 ? '+' : ''}${endElev} (${gradePct.toFixed(1)}%)`;
      } else if (endElev !== 0) {
        elevInfo = ` · Lv ${endElev > 0 ? '+' : ''}${endElev}`;
      }
      const parInfo = uiState.parallelMode ? ' · PARALEL ×2' : '';
      ctx.font = `600 ${Math.max(10, 12 / camera.zoom)}px "JetBrains Mono", monospace`;
      ctx.textAlign = 'center';
      ctx.fillStyle = !previewValid
        ? 'rgba(185, 28, 28, 0.92)'
        : bypassInfo && bypassInfo.hasBypass
          ? 'rgba(5, 122, 85, 0.92)'
          : isSteep
            ? 'rgba(166, 46, 36, 0.92)'
            : 'rgba(18, 36, 28, 0.88)';
      const xInfo = previewHits.length > 0 ? ` · +${previewHits.length} simpang` : '';
      const angInfo = snappedAngleDeg !== null && snappedAngleDeg !== undefined ? ` · ${snappedAngleDeg}° ✓` : ` · ${angDeg}°`;
      const label = bypassInfo && bypassInfo.hasBypass
        ? `↪ Rekomendasi Belok · Hindari ${bypassInfo.obstacle.name} (${len} m)`
        : isBlockedNoBypass
          ? `⚠ Terhalang ${bypassInfo.obstacle.name}`
          : `${len} m${angInfo}${elevInfo}${parInfo}${xInfo}`;
      const tw = ctx.measureText(label).width + 14;
      const th = Math.max(14, 18 / camera.zoom);
      ctx.fillRect(mid.x - tw * 0.5, mid.y - th - 6 / camera.zoom, tw, th);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, mid.x, mid.y - 10 / camera.zoom);

      ctx.restore();
    }
  }

  _drawTrafficHeatmap(ctx, roadGraph, sim) {
    const congMap = sim && sim.congestionBySeg ? sim.congestionBySeg : null;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (const seg of roadGraph.segments.values()) {
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      const c = congMap ? (congMap.get(seg.id) || 0) : 0;

      // Smooth Trafficity / CS2 color ramp: Green (lancar) -> Amber (padat) -> Red (macet)
      let color;
      if (c < 0.28) color = 'rgba(34, 197, 94, 0.44)';
      else if (c < 0.58) color = 'rgba(245, 158, 11, 0.58)';
      else color = 'rgba(239, 68, 68, 0.72)';

      ctx.beginPath();
      ctx.moveTo(n0.x, n0.y);
      ctx.quadraticCurveTo(seg.ctrl.x, seg.ctrl.y, n1.x, n1.y);
      ctx.strokeStyle = color;
      ctx.lineWidth = spec.carriagewayW + 2.2;
      ctx.stroke();
    }

    // Highlight congested bottleneck junctions with a crisp warning halo
    if (congMap) {
      for (const node of roadGraph.nodes.values()) {
        const segs = roadGraph.getNodeSegments(node.id);
        if (segs.length < 3) continue;
        let maxC = 0;
        for (const s of segs) {
          const val = congMap.get(s.id) || 0;
          if (val > maxC) maxC = val;
        }
        if (maxC >= 0.55) {
          ctx.beginPath();
          ctx.arc(node.x, node.y, 13, 0, Math.PI * 2);
          ctx.strokeStyle = maxC >= 0.75 ? 'rgba(239, 68, 68, 0.85)' : 'rgba(245, 158, 11, 0.82)';
          ctx.lineWidth = 2.6;
          ctx.stroke();
        }
      }
    }
    ctx.restore();
  }
}

