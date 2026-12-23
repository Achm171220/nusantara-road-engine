// High-FPS Canvas 2D Renderer for Nusantara Road Engine
// Features:
// - Single unified camera transform (ZERO parallax across all layers)
// - Offscreen cached terrain canvas (water, coast, rice paddies, forests, hills, contours)
// - Cached subtle asphalt noise pattern
// - Dynamic road layering: underpass (-1) -> ground (0) -> flyover (+1 with grounded shadow)
// - Roundabouts with lush tropical central islands
// - Detailed Indonesian vehicles with shadows, windshields, brake lights, and blinking turn signals

import { TERRAIN_COLORS, ROAD_TYPES, LANE_WIDTH } from './constants.js';
import { quadPoint, quadNormal, quadTangent, dist, adaptiveQuadSteps, findQuadIntersections } from './geometry.js';
import { computeRoadGeometrySpec } from './roadGraph.js';

export class GameRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.terrainCache = null;
    this.terrainCacheMeta = null;
    this.showContours = true;
    this.asphaltPattern = null;
    this._initPatterns();
  }

  _initPatterns() {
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
  }

  invalidateTerrain() {
    this.terrainCache = null;
  }

  _ensureTerrainCache(terrain) {
    if (!terrain) return;
    if (
      this.terrainCache &&
      this.terrainCacheMeta &&
      this.terrainCacheMeta.regionName === terrain.regionName &&
      this.terrainCacheMeta.size === terrain.size &&
      this.terrainCacheMeta.showContours === this.showContours
    ) {
      return;
    }

    const res = 2048; // crisp cached terrain bitmap
    const off = document.createElement('canvas');
    off.width = res;
    off.height = res;
    const c = off.getContext('2d');

    const scale = res / terrain.size;
    c.save();
    c.scale(scale, scale);
    c.translate(terrain.half, terrain.half);

    // Base lush Indonesian countryside grass
    c.fillStyle = TERRAIN_COLORS.grassBase;
    c.fillRect(-terrain.half, -terrain.half, terrain.size, terrain.size);

    // Subtle organic meadow variation patches
    c.fillStyle = TERRAIN_COLORS.grassAlt;
    for (let i = -3; i <= 3; i++) {
      for (let j = -3; j <= 3; j++) {
        if ((i + j) % 2 === 0) {
          c.beginPath();
          c.ellipse(i * 340, j * 310, 210, 160, (i * 0.4), 0, Math.PI * 2);
          c.fill();
        }
      }
    }

    // Hills with layered contour bands
    for (const hill of terrain.hills) {
      for (let lvl = 0; lvl < hill.levels; lvl++) {
        const frac = 1 - lvl / (hill.levels + 0.35);
        c.save();
        c.translate(hill.cx, hill.cy);
        c.rotate(hill.angle);
        c.beginPath();
        c.ellipse(0, 0, hill.rx * frac, hill.ry * frac, 0, 0, Math.PI * 2);
        c.fillStyle = lvl === 0 ? TERRAIN_COLORS.hillLight : lvl === 1 ? TERRAIN_COLORS.hillMid : TERRAIN_COLORS.hillHigh;
        c.fill();
        if (this.showContours) {
          c.strokeStyle = TERRAIN_COLORS.contourLine;
          c.lineWidth = 2.2;
          c.stroke();
        }
        c.restore();
      }
    }

    // Rice paddies / Farmlands (persawahan) with subtle terraced stripes
    for (const poly of terrain.farmlands) {
      c.save();
      this._tracePoly(c, poly);
      c.fillStyle = TERRAIN_COLORS.farmland;
      c.fill();
      c.clip();
      c.strokeStyle = TERRAIN_COLORS.farmlandStripe;
      c.lineWidth = 4;
      const minX = Math.min(...poly.map((p) => p.x));
      const maxX = Math.max(...poly.map((p) => p.x));
      const minY = Math.min(...poly.map((p) => p.y));
      const maxY = Math.max(...poly.map((p) => p.y));
      for (let y = minY; y < maxY; y += 22) {
        c.beginPath();
        c.moveTo(minX - 20, y);
        c.lineTo(maxX + 20, y + 8);
        c.stroke();
      }
      c.restore();
      this._tracePoly(c, poly);
      c.strokeStyle = 'rgba(122, 148, 65, 0.45)';
      c.lineWidth = 2;
      c.stroke();
    }

    // Parks & green reserves
    for (const poly of terrain.parks) {
      this._tracePoly(c, poly);
      c.fillStyle = TERRAIN_COLORS.park;
      c.fill();
    }

    // Forests / dense tropical vegetation zones
    for (const poly of terrain.forests) {
      this._tracePoly(c, poly);
      c.fillStyle = TERRAIN_COLORS.forest;
      c.fill();
      c.strokeStyle = 'rgba(52, 102, 58, 0.4)';
      c.lineWidth = 3;
      c.stroke();
    }

    // Beaches / Coastal sand
    for (const poly of terrain.beaches) {
      this._tracePoly(c, poly);
      c.fillStyle = TERRAIN_COLORS.coastSand;
      c.fill();
    }

    // Rivers & Waterways (with soft banks)
    for (const river of terrain.rivers) {
      if (river.points.length < 2) continue;
      c.lineCap = 'round';
      c.lineJoin = 'round';
      // Bank
      c.beginPath();
      c.moveTo(river.points[0].x, river.points[0].y);
      for (let i = 1; i < river.points.length; i++) c.lineTo(river.points[i].x, river.points[i].y);
      c.strokeStyle = '#cfc79d';
      c.lineWidth = river.width + 8;
      c.stroke();
      // Shallow water
      c.strokeStyle = TERRAIN_COLORS.water;
      c.lineWidth = river.width;
      c.stroke();
      // Deep center
      c.strokeStyle = TERRAIN_COLORS.waterDeep;
      c.lineWidth = Math.max(3, river.width * 0.42);
      c.stroke();
    }

    // Lakes, seas & water polygons
    for (const poly of terrain.waterPolygons) {
      this._tracePoly(c, poly);
      c.fillStyle = TERRAIN_COLORS.water;
      c.fill();
      c.strokeStyle = 'rgba(226, 215, 167, 0.7)';
      c.lineWidth = 6;
      c.stroke();
    }

    // World boundary frame
    c.strokeStyle = 'rgba(30, 56, 40, 0.35)';
    c.lineWidth = 6;
    c.strokeRect(-terrain.half + 3, -terrain.half + 3, terrain.size - 6, terrain.size - 6);

    c.restore();

    this.terrainCache = off;
    this.terrainCacheMeta = {
      regionName: terrain.regionName,
      size: terrain.size,
      showContours: this.showContours,
    };
  }

  _tracePoly(ctx, poly) {
    if (!poly || poly.length < 3) return;
    ctx.beginPath();
    ctx.moveTo(poly[0].x, poly[0].y);
    for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i].x, poly[i].y);
    ctx.closePath();
  }

  render(state) {
    const {
      camera,
      terrain,
      roadGraph,
      sim,
      uiState,
      dpr = 1,
    } = state;

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Outer background beyond world bounds (matches soft sea/horizon tone)
    ctx.fillStyle = '#5a8fa9';
    ctx.fillRect(0, 0, camera.viewWidth, camera.viewHeight);

    // APPLY SINGLE UNIFIED CAMERA TRANSFORM (zero parallax!)
    camera.applyTransform(ctx, dpr);

    // 1. Cached terrain layer
    if (terrain) {
      this._ensureTerrainCache(terrain);
      if (this.terrainCache) {
        ctx.drawImage(
          this.terrainCache,
          -terrain.half,
          -terrain.half,
          terrain.size,
          terrain.size
        );
      }
      // Subtle tropical trees (cleared dynamically near built roads)
      this._drawTrees(ctx, terrain, roadGraph, camera);
    }

    // 2. Road layer: Underpass (-1)
    this._drawRoadLayer(ctx, roadGraph, -1, uiState);

    // 3. Road layer: Ground (0)
    this._drawRoadLayer(ctx, roadGraph, 0, uiState);

    // 4. Roundabout central tropical islands (sit flush inside the circular ring)
    this._drawRoundaboutIslands(ctx, roadGraph);

    // 5. Vehicles on underpass & ground
    this._drawVehicles(ctx, sim.vehicles, -1, sim.time);
    this._drawVehicles(ctx, sim.vehicles, 0, sim.time);

    // 6. Traffic lights at ground junctions
    this._drawTrafficLights(ctx, roadGraph, 0);

    // 7. Road layer: Flyover (+1) with soft grounded shadow underneath
    this._drawRoadLayer(ctx, roadGraph, 1, uiState);
    this._drawVehicles(ctx, sim.vehicles, 1, sim.time);
    this._drawTrafficLights(ctx, roadGraph, 1);

    // 8. Node handles in Edit/Select mode
    if (uiState.tool === 'select' || uiState.tool === 'delete') {
      this._drawNodeHandles(ctx, roadGraph, uiState);
    }

    // 9. Interactive construction preview (straight, curve, roundabout, snap indicator)
    this._drawBuildPreview(ctx, roadGraph, uiState, camera);
  }

  _drawTrees(ctx, terrain, roadGraph, camera) {
    const bounds = camera.getVisibleBounds();
    const pad = 20;
    const segs = Array.from(roadGraph.segments.values());
    const showDetail = camera.zoom > 0.65;

    for (let i = 0; i < terrain.trees.length; i++) {
      const t = terrain.trees[i];
      if (t.x < bounds.minX - pad || t.x > bounds.maxX + pad || t.y < bounds.minY - pad || t.y > bounds.maxY + pad) {
        continue;
      }

      // Skip trees overlapping built roads
      let blocked = false;
      for (let j = 0; j < segs.length; j++) {
        const s = segs[j];
        const n0 = roadGraph.nodes.get(s.n0);
        const n1 = roadGraph.nodes.get(s.n1);
        if (!n0 || !n1) continue;
        // Fast bbox check
        const minX = Math.min(n0.x, n1.x, s.ctrl.x) - 24;
        const maxX = Math.max(n0.x, n1.x, s.ctrl.x) + 24;
        const minY = Math.min(n0.y, n1.y, s.ctrl.y) - 24;
        const maxY = Math.max(n0.y, n1.y, s.ctrl.y) + 24;
        if (t.x < minX || t.x > maxX || t.y < minY || t.y > maxY) continue;
        const mid = quadPoint(n0, s.ctrl, n1, 0.5);
        if (dist(t.x, t.y, mid.x, mid.y) < 18) {
          blocked = true;
          break;
        }
        const p25 = quadPoint(n0, s.ctrl, n1, 0.25);
        const p75 = quadPoint(n0, s.ctrl, n1, 0.75);
        if (dist(t.x, t.y, p25.x, p25.y) < 16 || dist(t.x, t.y, p75.x, p75.y) < 16) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      if (showDetail) {
        // Soft shadow
        ctx.fillStyle = 'rgba(20, 40, 22, 0.16)';
        ctx.beginPath();
        ctx.arc(t.x + 2.2, t.y + 2.4, t.radius * 0.92, 0, Math.PI * 2);
        ctx.fill();
      }

      if (t.kind === 'palm' && showDetail) {
        ctx.save();
        ctx.translate(t.x, t.y);
        ctx.rotate(t.rot);
        ctx.fillStyle = '#3b8c47';
        for (let f = 0; f < 6; f++) {
          ctx.rotate(Math.PI / 3);
          ctx.beginPath();
          ctx.ellipse(t.radius * 0.55, 0, t.radius * 0.65, t.radius * 0.22, 0, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = '#6b4f2d';
        ctx.beginPath();
        ctx.arc(0, 0, 2.0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      } else if (t.kind === 'banana' && showDetail) {
        ctx.save();
        ctx.translate(t.x, t.y);
        ctx.rotate(t.rot);
        ctx.fillStyle = '#66b04a';
        for (let f = 0; f < 4; f++) {
          ctx.rotate(Math.PI / 2);
          ctx.beginPath();
          ctx.ellipse(t.radius * 0.48, 0, t.radius * 0.58, t.radius * 0.28, 0.15, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      } else {
        ctx.fillStyle = t.kind === 'bush' ? '#4a8f4d' : '#35733e';
        ctx.beginPath();
        ctx.arc(t.x, t.y, t.radius, 0, Math.PI * 2);
        ctx.fill();
        if (showDetail) {
          ctx.fillStyle = '#4e9c55';
          ctx.beginPath();
          ctx.arc(t.x - t.radius * 0.22, t.y - t.radius * 0.22, t.radius * 0.55, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }

  _drawRoundaboutIslands(ctx, roadGraph) {
    for (const rb of roadGraph.roundabouts) {
      const innerR = Math.max(6, rb.radius - rb.lanes * LANE_WIDTH * 0.65 - 2.5);
      // Curb
      ctx.fillStyle = '#cfd5cf';
      ctx.beginPath();
      ctx.arc(rb.cx, rb.cy, innerR + 1.8, 0, Math.PI * 2);
      ctx.fill();
      // Tropical grass island
      ctx.fillStyle = '#6fb35b';
      ctx.beginPath();
      ctx.arc(rb.cx, rb.cy, innerR, 0, Math.PI * 2);
      ctx.fill();
      // Inner planter / monument ring
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(rb.cx, rb.cy, innerR * 0.52, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = '#3f8a4b';
      ctx.beginPath();
      ctx.arc(rb.cx, rb.cy, innerR * 0.34, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  _drawRoadLayer(ctx, roadGraph, elevation, uiState) {
    const segs = [];
    for (const seg of roadGraph.segments.values()) {
      if ((seg.elevation || 0) === elevation) segs.push(seg);
    }
    if (segs.length === 0) return;

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Flyover soft shadow underneath
    if (elevation > 0) {
      ctx.save();
      ctx.translate(6, 8);
      for (const seg of segs) {
        const n0 = roadGraph.nodes.get(seg.n0);
        const n1 = roadGraph.nodes.get(seg.n1);
        if (!n0 || !n1) continue;
        const spec = computeRoadGeometrySpec(seg);
        ctx.beginPath();
        ctx.moveTo(n0.x, n0.y);
        ctx.quadraticCurveTo(seg.ctrl.x, seg.ctrl.y, n1.x, n1.y);
        ctx.strokeStyle = 'rgba(12, 24, 18, 0.28)';
        ctx.lineWidth = spec.totalW + 2;
        ctx.stroke();
      }
      ctx.restore();
    }

    // Pass 1: Sidewalks & outer curbs (also fills junction aprons seamlessly!)
    for (const seg of segs) {
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      ctx.beginPath();
      ctx.moveTo(n0.x, n0.y);
      ctx.quadraticCurveTo(seg.ctrl.x, seg.ctrl.y, n1.x, n1.y);
      ctx.strokeStyle = elevation < 0 ? '#1d2226' : seg.sidewalk ? '#c7ccc7' : '#32383c';
      ctx.lineWidth = spec.totalW + (seg.barrier ? 1.4 : 0);
      ctx.stroke();
    }

    // Pass 2: Paved shoulder / outer edge base
    for (const seg of segs) {
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      const preset = ROAD_TYPES[seg.type] || ROAD_TYPES.local;
      ctx.beginPath();
      ctx.moveTo(n0.x, n0.y);
      ctx.quadraticCurveTo(seg.ctrl.x, seg.ctrl.y, n1.x, n1.y);
      ctx.strokeStyle = elevation < 0 ? '#2b3237' : preset.asphalt;
      ctx.lineWidth = spec.pavedW;
      ctx.stroke();
    }

    // Pass 3: Subtle asphalt texture overlay & selection glow
    for (const seg of segs) {
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      ctx.beginPath();
      ctx.moveTo(n0.x, n0.y);
      ctx.quadraticCurveTo(seg.ctrl.x, seg.ctrl.y, n1.x, n1.y);

      if (this.asphaltPattern) {
        ctx.strokeStyle = this.asphaltPattern;
        ctx.lineWidth = spec.pavedW;
        ctx.stroke();
      }

      if (uiState.selectedSegId === seg.id) {
        ctx.strokeStyle = 'rgba(70, 204, 144, 0.36)';
        ctx.lineWidth = spec.totalW + 4;
        ctx.stroke();
      } else if (uiState.hoverSegId === seg.id && uiState.tool === 'delete') {
        ctx.strokeStyle = 'rgba(220, 65, 55, 0.45)';
        ctx.lineWidth = spec.totalW + 4;
        ctx.stroke();
      }
    }

    // Pass 4: Road markings (edge lines, lane dividers, median, directional arrows, zebra)
    for (const seg of segs) {
      const n0 = roadGraph.nodes.get(seg.n0);
      const n1 = roadGraph.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      this._drawSegmentMarkings(ctx, roadGraph, seg, n0, n1);
    }

    // Pass 5: Smooth junction aprons & corner caps (eliminates jagged spikes on bends & intersections)
    for (const node of roadGraph.nodes.values()) {
      if ((node.elevation || 0) !== elevation) continue;
      const connected = roadGraph.getNodeSegments(node.id).filter((s) => (s.elevation || 0) === elevation);
      if (connected.length < 2 || node.roundaboutId) continue;

      let maxCarriage = 8;
      let matchColor = '#464d52';
      let hasSidewalk = false;
      for (const s of connected) {
        const sp = computeRoadGeometrySpec(s);
        if (sp.carriagewayW >= maxCarriage) {
          maxCarriage = sp.carriagewayW;
          matchColor = elevation < 0 ? '#2b3237' : (ROAD_TYPES[s.type] || ROAD_TYPES.local).asphalt;
        }
        if (s.sidewalk) hasSidewalk = true;
      }

      if (connected.length === 2) {
        // Compute angle between the two segments at this node; skip straight continuations
        const dirs = connected.map((s) => {
          const isStart = s.n0 === node.id;
          const t = quadTangent(roadGraph.nodes.get(s.n0), s.ctrl, roadGraph.nodes.get(s.n1), isStart ? 0.05 : 0.95);
          return isStart ? t : { x: -t.x, y: -t.y };
        });
        const dot = Math.max(-1, Math.min(1, dirs[0].x * dirs[1].x + dirs[0].y * dirs[1].y));
        const angleBetween = Math.acos(dot); // PI = straight line
        if (angleBetween > Math.PI - 0.28) continue;

        ctx.fillStyle = matchColor;
        ctx.beginPath();
        ctx.arc(node.x, node.y, maxCarriage * 0.5, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }

      // True intersection (degree >= 3): rounded sidewalk apron + clean asphalt disc + zebra crossings
      const apronR = maxCarriage * 0.56;
      if (hasSidewalk && elevation >= 0) {
        ctx.fillStyle = '#c7ccc7';
        ctx.beginPath();
        ctx.arc(node.x, node.y, apronR + 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = matchColor;
      ctx.beginPath();
      ctx.arc(node.x, node.y, apronR, 0, Math.PI * 2);
      ctx.fill();

      // Zebra crossings on approaches
      for (const s of connected) {
        this._drawZebraAtNode(ctx, roadGraph, s, node, apronR + 2.6);
      }
    }
  }

  _drawSegmentMarkings(ctx, roadGraph, seg, n0, n1) {
    const spec = computeRoadGeometrySpec(seg);
    const preset = ROAD_TYPES[seg.type] || ROAD_TYPES.local;
    const steps = adaptiveQuadSteps(n0, seg.ctrl, n1, 22, 64);

    const drawOffsetCurve = (offset, style, width, dash = []) => {
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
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

    // Outer solid lines
    const edgeOff = spec.carriagewayW * 0.5;
    drawOffsetCurve(-edgeOff, preset.edgeColor, 0.35);
    drawOffsetCurve(edgeOff, preset.edgeColor, 0.35);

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
        // Double yellow center line for opposing directions
        drawOffsetCurve(midOff - 0.32, '#f2c14e', 0.28);
        drawOffsetCurve(midOff + 0.32, '#f2c14e', 0.28);
      } else {
        // Dashed white lane divider
        drawOffsetCurve(midOff, 'rgba(244, 246, 244, 0.85)', 0.24, [3.2, 3.6]);
      }
    }

    // Raised median strip with tropical green hint
    if (spec.hasMedian && spec.medianOffset !== null) {
      drawOffsetCurve(spec.medianOffset, '#c9cfc9', spec.medianW);
      drawOffsetCurve(spec.medianOffset, '#639e56', Math.max(0.5, spec.medianW - 0.6));
    }

    // Underpass subtle dashed subterranean roof edge hint
    if ((seg.elevation || 0) < 0) {
      drawOffsetCurve(-spec.totalW * 0.5, 'rgba(255,255,255,0.45)', 0.5, [4, 4]);
      drawOffsetCurve(spec.totalW * 0.5, 'rgba(255,255,255,0.45)', 0.5, [4, 4]);
    }

    // Directional lane arrows along the curve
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

  _drawZebraAtNode(ctx, roadGraph, seg, node, distFromCenter) {
    const n0 = roadGraph.nodes.get(seg.n0);
    const n1 = roadGraph.nodes.get(seg.n1);
    if (!n0 || !n1) return;
    const spec = computeRoadGeometrySpec(seg);
    const segLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
    const t = seg.n0 === node.id ? Math.min(0.35, distFromCenter / segLen) : Math.max(0.65, 1 - distFromCenter / segLen);
    const p = quadPoint(n0, seg.ctrl, n1, t);
    const tan = quadTangent(n0, seg.ctrl, n1, t);
    const angle = Math.atan2(tan.y, tan.x);

    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(angle);
    ctx.fillStyle = 'rgba(245, 247, 244, 0.8)';
    const halfW = spec.carriagewayW * 0.48;
    for (let y = -halfW; y < halfW - 0.5; y += 1.55) {
      ctx.fillRect(-1.1, y, 2.2, 0.72);
    }
    ctx.restore();
  }

  _drawTrafficLights(ctx, roadGraph, elevation) {
    for (const node of roadGraph.nodes.values()) {
      if ((node.elevation || 0) !== elevation) continue;
      if (node.roundaboutId || node.signalMode === 'priority') continue;
      const connected = roadGraph.getNodeSegments(node.id).filter((s) => (s.elevation || 0) === elevation);
      if (connected.length < 3) continue;

      for (const seg of connected) {
        const n0 = roadGraph.nodes.get(seg.n0);
        const n1 = roadGraph.nodes.get(seg.n1);
        if (!n0 || !n1) continue;
        const spec = computeRoadGeometrySpec(seg);
        const segLen = Math.max(1, dist(n0.x, n0.y, n1.x, n1.y));
        const t = seg.n0 === node.id ? Math.min(0.32, (spec.carriagewayW * 0.65 + 4) / segLen) : Math.max(0.68, 1 - (spec.carriagewayW * 0.65 + 4) / segLen);
        const p = quadPoint(n0, seg.ctrl, n1, t);
        const n = quadNormal(n0, seg.ctrl, n1, t);
        const sideSign = seg.n0 === node.id ? 1 : -1;
        const lx = p.x + n.x * (spec.carriagewayW * 0.5 + 1.8) * sideSign;
        const ly = p.y + n.y * (spec.carriagewayW * 0.5 + 1.8) * sideSign;

        const color = roadGraph.getApproachSignalColor(node.id, seg.id);
        ctx.fillStyle = '#1f2428';
        ctx.beginPath();
        ctx.arc(lx, ly, 1.85, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = color === 'green' ? '#36d97c' : color === 'yellow' ? '#f5c451' : '#f0524d';
        ctx.beginPath();
        ctx.arc(lx, ly, 1.15, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  _drawVehicles(ctx, vehicles, elevation, simTime) {
    const blinkOn = Math.floor(simTime * 3.5) % 2 === 0;

    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      if (Math.round(v.elevation) !== elevation) continue;

      const { length, width } = v.spec;
      ctx.save();
      ctx.translate(v.x, v.y);
      ctx.rotate(v.angle);

      // Soft grounded shadow
      ctx.fillStyle = 'rgba(10, 18, 14, 0.28)';
      this._roundRect(ctx, -length * 0.5 + 0.35, -width * 0.5 + 0.45, length, width, v.type === 'motorcycle' ? 0.35 : 0.65);
      ctx.fill();

      // Main body
      ctx.fillStyle = v.color;
      this._roundRect(ctx, -length * 0.5, -width * 0.5, length, width, v.type === 'motorcycle' ? 0.4 : 0.65);
      ctx.fill();

      // Subtle vehicle details
      if (v.type === 'motorcycle') {
        ctx.fillStyle = '#1c2024';
        ctx.beginPath();
        ctx.arc(0, 0, width * 0.42, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Windshield
        ctx.fillStyle = 'rgba(28, 44, 58, 0.78)';
        const wsW = v.type === 'bus' ? 1.5 : 1.05;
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
      }

      // Brake lights
      if (v.braking) {
        ctx.fillStyle = '#ff3b30';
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

  _drawBuildPreview(ctx, roadGraph, uiState, camera) {
    const { tool, buildStart, curveCtrl, pointerWorld, snapPoint, buildConfig, rbRadius, rbLanes } = uiState;

    // Snap indicator
    if (snapPoint && (tool === 'straight' || tool === 'curve')) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(snapPoint.x, snapPoint.y, snapPoint.type === 'free' ? 3.5 : 7, 0, Math.PI * 2);
      ctx.strokeStyle = snapPoint.type === 'free' ? 'rgba(255,255,255,0.75)' : '#32d988';
      ctx.lineWidth = 2.2 / Math.sqrt(Math.max(0.4, camera.zoom));
      ctx.stroke();
      ctx.restore();
    }

    // Roundabout placement preview
    if (tool === 'roundabout' && pointerWorld) {
      const spec = computeRoadGeometrySpec({ lanes: rbLanes, direction: 'forward', median: false, sidewalk: false, shoulder: true });
      ctx.save();
      ctx.beginPath();
      ctx.arc(pointerWorld.x, pointerWorld.y, rbRadius, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(29, 107, 76, 0.55)';
      ctx.lineWidth = spec.pavedW;
      ctx.stroke();
      ctx.strokeStyle = '#32d988';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 4]);
      ctx.stroke();
      ctx.restore();
      return;
    }

    // Straight / Curve live road preview
    if ((tool === 'straight' || tool === 'curve') && buildStart && pointerWorld) {
      const spec = computeRoadGeometrySpec(buildConfig);
      const end = snapPoint || pointerWorld;
      const ctrl = tool === 'curve' && curveCtrl
        ? curveCtrl
        : { x: (buildStart.x + end.x) * 0.5, y: (buildStart.y + end.y) * 0.5 };

      ctx.save();

      // Curve tangent guide handle for precise smooth bends
      if (tool === 'curve') {
        ctx.strokeStyle = 'rgba(29, 107, 76, 0.55)';
        ctx.lineWidth = 1.2 / Math.sqrt(Math.max(0.4, camera.zoom));
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(buildStart.x, buildStart.y);
        ctx.lineTo(ctrl.x, ctrl.y);
        ctx.lineTo(end.x, end.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#32d988';
        ctx.beginPath();
        ctx.arc(ctrl.x, ctrl.y, 4 / Math.sqrt(Math.max(0.4, camera.zoom)), 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(buildStart.x, buildStart.y);
      ctx.quadraticCurveTo(ctrl.x, ctrl.y, end.x, end.y);
      ctx.strokeStyle = 'rgba(29, 107, 76, 0.35)';
      ctx.lineWidth = spec.totalW + 2;
      ctx.stroke();

      ctx.strokeStyle = 'rgba(65, 74, 80, 0.85)';
      ctx.lineWidth = spec.pavedW;
      ctx.stroke();

      ctx.strokeStyle = '#f5c451';
      ctx.lineWidth = 0.65;
      ctx.setLineDash([4, 4]);
      ctx.stroke();

      // Live auto-intersection crossing preview indicators!
      const elev = buildConfig.elevation || 0;
      const previewHits = [];
      for (const other of roadGraph.segments.values()) {
        if ((other.elevation || 0) !== elev) continue;
        const o0 = roadGraph.nodes.get(other.n0);
        const o1 = roadGraph.nodes.get(other.n1);
        if (!o0 || !o1) continue;
        const hits = findQuadIntersections(buildStart, ctrl, end, o0, other.ctrl, o1, 20);
        for (const h of hits) previewHits.push(h);
      }
      ctx.setLineDash([]);
      for (const h of previewHits) {
        const r = 6.5 / Math.sqrt(Math.max(0.4, camera.zoom));
        ctx.beginPath();
        ctx.arc(h.x, h.y, r, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(50, 217, 136, 0.28)';
        ctx.fill();
        ctx.strokeStyle = '#32d988';
        ctx.lineWidth = 2 / Math.sqrt(Math.max(0.4, camera.zoom));
        ctx.stroke();
      }

      // Distance & angle tooltip in world space
      const len = Math.round(dist(buildStart.x, buildStart.y, end.x, end.y));
      const mid = quadPoint(buildStart, ctrl, end, 0.5);
      ctx.font = `600 ${Math.max(10, 12 / camera.zoom)}px "JetBrains Mono", monospace`;
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(18, 36, 28, 0.88)';
      const xInfo = previewHits.length > 0 ? ` · +${previewHits.length} simpang` : '';
      const label = `${len} m · ${buildConfig.lanes} lajur${xInfo}`;
      const tw = ctx.measureText(label).width + 10;
      const th = Math.max(14, 18 / camera.zoom);
      ctx.fillRect(mid.x - tw * 0.5, mid.y - th - 6 / camera.zoom, tw, th);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, mid.x, mid.y - 10 / camera.zoom);

      ctx.restore();
    }
  }
}
