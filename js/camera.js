// Unified 2D Top-Down Camera with strict zoom bounds, smooth cursor-anchored zoom,
// world boundary clamping, and zero parallax across all layers.

import { CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM } from './constants.js';
import { clamp } from './geometry.js';

export class Camera {
  constructor(worldWidth = 2400, worldHeight = 2400) {
    this.worldWidth = worldWidth;
    this.worldHeight = worldHeight;

    this.x = 0;
    this.y = 0;
    this.targetX = 0;
    this.targetY = 0;

    this.zoom = 0.65;
    this.targetZoom = 0.65;

    this.minZoom = CAMERA_MIN_ZOOM;
    this.maxZoom = CAMERA_MAX_ZOOM;

    this.viewWidth = 1280;
    this.viewHeight = 720;
  }

  setViewport(w, h) {
    this.viewWidth = Math.max(1, w);
    this.viewHeight = Math.max(1, h);
    this._updateMinZoom();
    this._clampTarget();
    this.x = this.targetX;
    this.y = this.targetY;
    this.zoom = this.targetZoom;
  }

  setWorldSize(w, h) {
    this.worldWidth = w;
    this.worldHeight = h;
    this._updateMinZoom();
  }

  _updateMinZoom() {
    // Allow zooming out enough to see the whole region with a small margin
    const fitX = this.viewWidth / (this.worldWidth * 1.15);
    const fitY = this.viewHeight / (this.worldHeight * 1.15);
    this.minZoom = Math.max(CAMERA_MIN_ZOOM, Math.min(fitX, fitY));
    this.targetZoom = clamp(this.targetZoom, this.minZoom, this.maxZoom);
    this.zoom = clamp(this.zoom, this.minZoom, this.maxZoom);
  }

  fitWorld(instant = false) {
    const fitX = (this.viewWidth * 0.9) / this.worldWidth;
    const fitY = (this.viewHeight * 0.86) / this.worldHeight;
    const z = clamp(Math.min(fitX, fitY), this.minZoom, this.maxZoom);
    this.targetZoom = z;
    this.targetX = 0;
    this.targetY = 0;
    if (instant) {
      this.zoom = this.targetZoom;
      this.x = this.targetX;
      this.y = this.targetY;
    }
  }

  // Smooth zoom anchored at screen coordinate (sx, sy); pass instant=true for 1:1 touch pinch-zoom
  zoomAt(screenX, screenY, factor, instant = false) {
    const oldZoom = instant ? this.zoom : this.targetZoom;
    const newZoom = clamp(oldZoom * factor, this.minZoom, this.maxZoom);
    if (Math.abs(newZoom - oldZoom) < 1e-6) return;

    const baseX = instant ? this.x : this.targetX;
    const baseY = instant ? this.y : this.targetY;
    const wx = (screenX - this.viewWidth * 0.5) / oldZoom + baseX;
    const wy = (screenY - this.viewHeight * 0.5) / oldZoom + baseY;

    this.targetZoom = newZoom;
    this.targetX = wx - (screenX - this.viewWidth * 0.5) / newZoom;
    this.targetY = wy - (screenY - this.viewHeight * 0.5) / newZoom;
    this._clampTarget();

    if (instant) {
      this.zoom = this.targetZoom;
      this.x = this.targetX;
      this.y = this.targetY;
    }
  }

  panByScreen(dx, dy) {
    this.targetX -= dx / this.zoom;
    this.targetY -= dy / this.zoom;
    this._clampTarget();
    // Immediate response during dragging
    this.x = this.targetX;
    this.y = this.targetY;
  }

  panWorld(dx, dy) {
    this.targetX += dx;
    this.targetY += dy;
    this._clampTarget();
  }

  _clampTarget() {
    const halfW = this.worldWidth * 0.5;
    const halfH = this.worldHeight * 0.5;
    // Allow modest margin past boundary for comfortable edge road building
    const margin = 180;
    const maxOffsetX = Math.max(0, halfW + margin - (this.viewWidth * 0.25) / this.targetZoom);
    const maxOffsetY = Math.max(0, halfH + margin - (this.viewHeight * 0.25) / this.targetZoom);
    this.targetX = clamp(this.targetX, -maxOffsetX, maxOffsetX);
    this.targetY = clamp(this.targetY, -maxOffsetY, maxOffsetY);
  }

  update(dt) {
    const smooth = 1 - Math.exp(-24 * dt);
    this.zoom += (this.targetZoom - this.zoom) * smooth;
    this.x += (this.targetX - this.x) * smooth;
    this.y += (this.targetY - this.y) * smooth;

    if (Math.abs(this.targetZoom - this.zoom) < 0.0005) this.zoom = this.targetZoom;
    if (Math.abs(this.targetX - this.x) < 0.05) this.x = this.targetX;
    if (Math.abs(this.targetY - this.y) < 0.05) this.y = this.targetY;
  }

  screenToWorld(sx, sy) {
    return {
      x: (sx - this.viewWidth * 0.5) / this.zoom + this.x,
      y: (sy - this.viewHeight * 0.5) / this.zoom + this.y,
    };
  }

  worldToScreen(wx, wy) {
    return {
      x: (wx - this.x) * this.zoom + this.viewWidth * 0.5,
      y: (wy - this.y) * this.zoom + this.viewHeight * 0.5,
    };
  }

  // Apply the SINGLE unified camera transform (zero parallax)
  applyTransform(ctx, dpr = 1) {
    ctx.setTransform(
      this.zoom * dpr,
      0,
      0,
      this.zoom * dpr,
      (this.viewWidth * 0.5 - this.x * this.zoom) * dpr,
      (this.viewHeight * 0.5 - this.y * this.zoom) * dpr
    );
  }

  getVisibleBounds() {
    const halfW = this.viewWidth * 0.5 / this.zoom;
    const halfH = this.viewHeight * 0.5 / this.zoom;
    return {
      minX: this.x - halfW,
      maxX: this.x + halfW,
      minY: this.y - halfH,
      maxY: this.y + halfH,
    };
  }

  toJSON() {
    return { x: this.x, y: this.y, zoom: this.zoom };
  }

  fromJSON(data) {
    if (!data) return;
    this.zoom = this.targetZoom = clamp(data.zoom ?? 0.65, this.minZoom, this.maxZoom);
    this.x = this.targetX = data.x ?? 0;
    this.y = this.targetY = data.y ?? 0;
    this._clampTarget();
  }
}
