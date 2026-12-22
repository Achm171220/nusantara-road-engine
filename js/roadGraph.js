// Core RoadGraph: nodes, Bezier segments, roundabouts, splitting, snapping,
// automatic lane layout (Indonesian Left-Hand Traffic), traffic light state, and undo/redo.

import {
  LANE_WIDTH,
  MEDIAN_WIDTH,
  SHOULDER_WIDTH,
  SIDEWALK_WIDTH,
  ROAD_TYPES,
  SIGNAL_GREEN_TIME,
  SIGNAL_YELLOW_TIME,
  SIGNAL_ALL_RED_TIME,
} from './constants.js';
import {
  dist,
  quadPoint,
  quadLength,
  closestPointOnQuad,
  splitQuad,
  clamp,
} from './geometry.js';

export function defaultLaneDirs(lanes, direction) {
  const arr = [];
  if (direction === 'forward') {
    for (let i = 0; i < lanes; i++) arr.push(1);
    return arr;
  }
  if (direction === 'reverse') {
    for (let i = 0; i < lanes; i++) arr.push(-1);
    return arr;
  }
  // Two-way (Indonesia LHT): left half of road goes forward (+1), right half goes reverse (-1)
  const fwdCount = Math.ceil(lanes / 2);
  for (let i = 0; i < lanes; i++) {
    arr.push(i < fwdCount ? 1 : -1);
  }
  return arr;
}

export function computeRoadGeometrySpec(seg) {
  const lanes = Math.max(1, Math.min(12, seg.lanes || 2));
  const laneDirs = Array.isArray(seg.laneDirs) && seg.laneDirs.length === lanes
    ? seg.laneDirs
    : defaultLaneDirs(lanes, seg.direction || 'both');

  const hasMedian = Boolean(seg.median && lanes >= 2 && laneDirs.includes(1) && laneDirs.includes(-1));
  const medianW = hasMedian ? MEDIAN_WIDTH : 0;
  const shoulderW = seg.shoulder ? SHOULDER_WIDTH : 0;
  const sidewalkW = seg.sidewalk ? SIDEWALK_WIDTH : 0;

  const carriagewayW = lanes * LANE_WIDTH + medianW;
  const pavedW = carriagewayW + shoulderW * 2;
  const totalW = pavedW + sidewalkW * 2;

  // Compute exact perpendicular offset from centerline for each lane (negative = left, positive = right)
  const laneOffsets = [];
  // Find split boundary between forward (+1) and reverse (-1) if median is present
  let splitIdx = -1;
  if (hasMedian) {
    for (let i = 0; i < lanes - 1; i++) {
      if (laneDirs[i] !== laneDirs[i + 1]) {
        splitIdx = i + 1;
        break;
      }
    }
  }

  let cursor = -carriagewayW * 0.5;
  let medianOffset = null;
  for (let i = 0; i < lanes; i++) {
    if (hasMedian && i === splitIdx) {
      medianOffset = cursor + medianW * 0.5;
      cursor += medianW;
    }
    laneOffsets.push({
      index: i,
      dir: laneDirs[i],
      offset: cursor + LANE_WIDTH * 0.5,
      width: LANE_WIDTH,
    });
    cursor += LANE_WIDTH;
  }

  return {
    lanes,
    laneDirs,
    hasMedian,
    medianW,
    medianOffset,
    shoulderW,
    sidewalkW,
    carriagewayW,
    pavedW,
    totalW,
    laneOffsets,
  };
}

export class RoadGraph {
  constructor() {
    this.nodes = new Map();
    this.segments = new Map();
    this.roundabouts = []; // metadata for central tropical islands
    this._nextId = 1;
    this.version = 1;

    this.undoStack = [];
    this.redoStack = [];
    this._maxHistory = 40;
  }

  _id(prefix) {
    return `${prefix}_${this._nextId++}`;
  }

  pushHistory() {
    this.undoStack.push(JSON.stringify(this.toJSON()));
    if (this.undoStack.length > this._maxHistory) this.undoStack.shift();
    this.redoStack = [];
  }

  undo() {
    if (this.undoStack.length === 0) return false;
    this.redoStack.push(JSON.stringify(this.toJSON()));
    const snap = JSON.parse(this.undoStack.pop());
    this.fromJSON(snap);
    return true;
  }

  redo() {
    if (this.redoStack.length === 0) return false;
    this.undoStack.push(JSON.stringify(this.toJSON()));
    const snap = JSON.parse(this.redoStack.pop());
    this.fromJSON(snap);
    return true;
  }

  clear(recordHistory = true) {
    if (recordHistory && (this.nodes.size > 0 || this.segments.size > 0)) this.pushHistory();
    this.nodes.clear();
    this.segments.clear();
    this.roundabouts = [];
    this.version++;
  }

  addNode(x, y, elevation = 0) {
    const id = this._id('n');
    const node = {
      id,
      x,
      y,
      elevation,
      signalMode: 'auto', // 'auto' | 'manual' | 'priority'
      signalPhase: 0,
      signalState: 'green', // 'green' | 'yellow' | 'allred'
      signalTimer: 0,
      roundaboutId: null,
    };
    this.nodes.set(id, node);
    this.version++;
    return node;
  }

  addSegment(n0Id, n1Id, config = {}, ctrl = null) {
    if (n0Id === n1Id) return null;
    const n0 = this.nodes.get(n0Id);
    const n1 = this.nodes.get(n1Id);
    if (!n0 || !n1) return null;

    // Prevent exact duplicate segment between same nodes
    for (const s of this.segments.values()) {
      if ((s.n0 === n0Id && s.n1 === n1Id) || (s.n0 === n1Id && s.n1 === n0Id)) {
        if (!config.isRoundabout) return s;
      }
    }

    const preset = ROAD_TYPES[config.type] || ROAD_TYPES.local;
    const lanes = clamp(config.lanes ?? preset.defaultLanes, 1, 12);
    const direction = config.direction ?? preset.defaultDir;
    const laneDirs = Array.isArray(config.laneDirs) && config.laneDirs.length === lanes
      ? [...config.laneDirs]
      : defaultLaneDirs(lanes, direction);

    const seg = {
      id: this._id('s'),
      n0: n0Id,
      n1: n1Id,
      ctrl: ctrl ? { x: ctrl.x, y: ctrl.y } : { x: (n0.x + n1.x) * 0.5, y: (n0.y + n1.y) * 0.5 },
      type: preset.id,
      lanes,
      direction,
      laneDirs,
      median: config.median ?? preset.median,
      sidewalk: config.sidewalk ?? preset.sidewalk,
      shoulder: config.shoulder ?? preset.shoulder,
      barrier: config.barrier ?? preset.barrier,
      busway: config.busway ?? preset.busway,
      elevation: config.elevation ?? preset.elevation ?? 0,
      speedLimit: config.speedLimit ?? preset.speedLimit,
      isRoundabout: Boolean(config.isRoundabout),
      roundaboutId: config.roundaboutId || null,
    };

    this.segments.set(seg.id, seg);
    this.version++;
    return seg;
  }

  // Create a smooth 4-segment clockwise roundabout (Indonesia LHT)
  addRoundabout(cx, cy, radius = 24, lanes = 2, type = 'arterial') {
    this.pushHistory();
    const rbId = this._id('rb');
    const r = clamp(radius, 14, 70);
    // Exact quadratic Bezier approximation factor for quarter circle
    const k = r * 1.41421356 * 0.995; // control point on tangent intersection
    const nodeIds = [];
    // 4 cardinal points clockwise in y-down coords: N(-y), E(+x), S(+y), W(-x)
    const pts = [
      { x: cx, y: cy - r }, // 0: North
      { x: cx + r, y: cy }, // 1: East
      { x: cx, y: cy + r }, // 2: South
      { x: cx - r, y: cy }, // 3: West
    ];
    for (const p of pts) {
      const n = this.addNode(p.x, p.y, 0);
      n.signalMode = 'priority';
      n.roundaboutId = rbId;
      nodeIds.push(n.id);
    }

    const ctrls = [
      { x: cx + r, y: cy - r }, // NE corner
      { x: cx + r, y: cy + r }, // SE corner
      { x: cx - r, y: cy + r }, // SW corner
      { x: cx - r, y: cy - r }, // NW corner
    ];
    void k;

    for (let i = 0; i < 4; i++) {
      const n0 = nodeIds[i];
      const n1 = nodeIds[(i + 1) % 4];
      this.addSegment(
        n0,
        n1,
        {
          type,
          lanes: clamp(lanes, 1, 4),
          direction: 'forward',
          laneDirs: Array(clamp(lanes, 1, 4)).fill(1),
          median: false,
          sidewalk: false,
          shoulder: true,
          barrier: false,
          elevation: 0,
          speedLimit: 32,
          isRoundabout: true,
          roundaboutId: rbId,
        },
        ctrls[i]
      );
    }

    this.roundabouts.push({ id: rbId, cx, cy, radius: r, lanes: clamp(lanes, 1, 4) });
    this.version++;
    return rbId;
  }

  // Split an existing segment at parameter t and return the new junction node
  splitSegment(segId, t) {
    const seg = this.segments.get(segId);
    if (!seg) return null;
    const n0 = this.nodes.get(seg.n0);
    const n1 = this.nodes.get(seg.n1);
    if (!n0 || !n1) return null;

    const ct = clamp(t, 0.08, 0.92);
    const [qA, qB] = splitQuad(n0, seg.ctrl, n1, ct);
    const midNode = this.addNode(qA.p2.x, qA.p2.y, seg.elevation);
    if (seg.isRoundabout) {
      midNode.signalMode = 'priority';
      midNode.roundaboutId = seg.roundaboutId;
    }

    const baseCfg = {
      type: seg.type,
      lanes: seg.lanes,
      direction: seg.direction,
      laneDirs: [...seg.laneDirs],
      median: seg.median,
      sidewalk: seg.sidewalk,
      shoulder: seg.shoulder,
      barrier: seg.barrier,
      busway: seg.busway,
      elevation: seg.elevation,
      speedLimit: seg.speedLimit,
      isRoundabout: seg.isRoundabout,
      roundaboutId: seg.roundaboutId,
    };

    this.segments.delete(segId);
    this.addSegment(n0.id, midNode.id, baseCfg, qA.p1);
    this.addSegment(midNode.id, n1.id, baseCfg, qB.p1);
    this.version++;
    return midNode;
  }

  deleteSegment(segId, recordHistory = true) {
    const seg = this.segments.get(segId);
    if (!seg) return false;
    if (recordHistory) this.pushHistory();
    this.segments.delete(segId);
    // Clean up orphaned nodes
    for (const nId of [seg.n0, seg.n1]) {
      if (this.getNodeDegree(nId) === 0) {
        this.nodes.delete(nId);
      }
    }
    this._cleanupRoundabouts();
    this.version++;
    return true;
  }

  deleteNode(nodeId, recordHistory = true) {
    const node = this.nodes.get(nodeId);
    if (!node) return false;
    if (recordHistory) this.pushHistory();
    const toRemove = [];
    for (const seg of this.segments.values()) {
      if (seg.n0 === nodeId || seg.n1 === nodeId) toRemove.push(seg.id);
    }
    for (const sid of toRemove) this.segments.delete(sid);
    this.nodes.delete(nodeId);
    // Clean up orphaned neighbor nodes
    for (const n of Array.from(this.nodes.values())) {
      if (this.getNodeDegree(n.id) === 0) this.nodes.delete(n.id);
    }
    this._cleanupRoundabouts();
    this.version++;
    return true;
  }

  _cleanupRoundabouts() {
    this.roundabouts = this.roundabouts.filter((rb) => {
      for (const s of this.segments.values()) {
        if (s.roundaboutId === rb.id) return true;
      }
      return false;
    });
  }

  moveNode(nodeId, x, y) {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    const dx = x - node.x;
    const dy = y - node.y;
    node.x = x;
    node.y = y;
    // Shift attached segment control points gently so curves stay natural
    for (const seg of this.segments.values()) {
      if (seg.n0 === nodeId || seg.n1 === nodeId) {
        seg.ctrl.x += dx * 0.5;
        seg.ctrl.y += dy * 0.5;
      }
    }
    this.version++;
  }

  flipSegmentDirection(segId) {
    const seg = this.segments.get(segId);
    if (!seg) return;
    this.pushHistory();
    if (seg.direction === 'forward') {
      seg.direction = 'reverse';
    } else if (seg.direction === 'reverse') {
      seg.direction = 'forward';
    } else {
      seg.laneDirs = seg.laneDirs.map((d) => -d).reverse();
    }
    if (seg.direction !== 'both') {
      seg.laneDirs = defaultLaneDirs(seg.lanes, seg.direction);
    }
    this.version++;
  }

  updateSegmentProps(segId, patch) {
    const seg = this.segments.get(segId);
    if (!seg) return;
    Object.assign(seg, patch);
    if (patch.type && ROAD_TYPES[patch.type]) {
      const p = ROAD_TYPES[patch.type];
      seg.speedLimit = p.speedLimit;
      seg.busway = p.busway;
    }
    if (patch.lanes !== undefined) {
      seg.lanes = clamp(patch.lanes, 1, 12);
      if (!patch.laneDirs) seg.laneDirs = defaultLaneDirs(seg.lanes, seg.direction);
    }
    if (patch.direction !== undefined && !patch.laneDirs) {
      seg.laneDirs = defaultLaneDirs(seg.lanes, seg.direction);
    }
    this.version++;
  }

  getNodeSegments(nodeId) {
    const out = [];
    for (const seg of this.segments.values()) {
      if (seg.n0 === nodeId || seg.n1 === nodeId) out.push(seg);
    }
    return out;
  }

  getNodeDegree(nodeId) {
    let count = 0;
    for (const seg of this.segments.values()) {
      if (seg.n0 === nodeId || seg.n1 === nodeId) count++;
    }
    return count;
  }

  getTotalRoadLengthMeters() {
    let total = 0;
    for (const seg of this.segments.values()) {
      const n0 = this.nodes.get(seg.n0);
      const n1 = this.nodes.get(seg.n1);
      if (n0 && n1) total += quadLength(n0, seg.ctrl, n1, 14);
    }
    return total;
  }

  findNearestNode(x, y, maxDist = 14) {
    let best = null;
    let bestD = maxDist;
    for (const node of this.nodes.values()) {
      const d = dist(node.x, node.y, x, y);
      if (d < bestD) {
        bestD = d;
        best = node;
      }
    }
    return best;
  }

  findNearestSegment(x, y, maxDist = 12, elevationFilter = null) {
    let best = null;
    let bestD = maxDist;
    for (const seg of this.segments.values()) {
      if (elevationFilter !== null && seg.elevation !== elevationFilter) continue;
      const n0 = this.nodes.get(seg.n0);
      const n1 = this.nodes.get(seg.n1);
      if (!n0 || !n1) continue;
      const spec = computeRoadGeometrySpec(seg);
      const res = closestPointOnQuad(n0, seg.ctrl, n1, x, y, 28);
      const hitRadius = Math.max(maxDist, spec.totalW * 0.55);
      if (res.dist < hitRadius && res.dist < bestD + hitRadius * 0.5) {
        bestD = res.dist;
        best = { seg, ...res };
      }
    }
    return best;
  }

  /**
   * Snap pointer position to an existing node or midpoint on an existing road segment.
   */
  findSnapPoint(x, y, snapRadius = 15, excludeNodeId = null, elevation = 0) {
    // Priority 1: Snap to existing node (prefer matching elevation)
    let bestNode = null;
    let bestNodeD = snapRadius;
    for (const node of this.nodes.values()) {
      if (node.id === excludeNodeId) continue;
      const d = dist(node.x, node.y, x, y);
      if (d < bestNodeD) {
        bestNodeD = d;
        bestNode = node;
      }
    }
    if (bestNode) {
      return { type: 'node', x: bestNode.x, y: bestNode.y, node: bestNode };
    }

    // Priority 2: Snap to existing segment at the same elevation (will split on commit!)
    const segHit = this.findNearestSegment(x, y, snapRadius * 0.9, elevation);
    if (segHit && segHit.t > 0.06 && segHit.t < 0.94) {
      return {
        type: 'segment',
        x: segHit.point.x,
        y: segHit.point.y,
        seg: segHit.seg,
        t: segHit.t,
      };
    }

    return { type: 'free', x, y };
  }

  // Determine how many signal phases a junction has based on connected approach angles
  getJunctionPhases(nodeId) {
    const segs = this.getNodeSegments(nodeId);
    if (segs.length <= 2) return [];
    const node = this.nodes.get(nodeId);
    if (!node) return [];

    // Group roughly opposing approaches (within 35 deg of 180 deg) into same green phase
    const approaches = segs.map((seg) => {
      const isStart = seg.n0 === nodeId;
      const p = quadPoint(
        this.nodes.get(seg.n0),
        seg.ctrl,
        this.nodes.get(seg.n1),
        isStart ? 0.12 : 0.88
      );
      return {
        segId: seg.id,
        angle: Math.atan2(p.y - node.y, p.x - node.x),
      };
    });

    const groups = [];
    const used = new Set();
    for (let i = 0; i < approaches.length; i++) {
      if (used.has(i)) continue;
      const group = [approaches[i].segId];
      used.add(i);
      for (let j = i + 1; j < approaches.length; j++) {
        if (used.has(j)) continue;
        let diff = Math.abs(approaches[i].angle - approaches[j].angle);
        if (diff > Math.PI) diff = Math.PI * 2 - diff;
        if (Math.abs(diff - Math.PI) < 0.65) {
          group.push(approaches[j].segId);
          used.add(j);
        }
      }
      groups.push(group);
    }
    return groups;
  }

  updateTrafficLights(dt) {
    for (const node of this.nodes.values()) {
      const deg = this.getNodeDegree(node.id);
      if (deg < 3 || node.signalMode === 'priority' || node.roundaboutId) {
        node.signalState = 'green';
        continue;
      }
      const phases = this.getJunctionPhases(node.id);
      if (phases.length < 2) {
        node.signalState = 'green';
        continue;
      }
      node.signalPhase = node.signalPhase % phases.length;
      if (node.signalMode === 'manual') {
        node.signalState = 'green';
        continue;
      }
      node.signalTimer += dt;
      if (node.signalState === 'green' && node.signalTimer >= SIGNAL_GREEN_TIME) {
        node.signalState = 'yellow';
        node.signalTimer = 0;
      } else if (node.signalState === 'yellow' && node.signalTimer >= SIGNAL_YELLOW_TIME) {
        node.signalState = 'allred';
        node.signalTimer = 0;
      } else if (node.signalState === 'allred' && node.signalTimer >= SIGNAL_ALL_RED_TIME) {
        node.signalPhase = (node.signalPhase + 1) % phases.length;
        node.signalState = 'green';
        node.signalTimer = 0;
      }
    }
  }

  getApproachSignalColor(nodeId, segId) {
    const node = this.nodes.get(nodeId);
    if (!node) return 'green';
    if (node.signalMode === 'priority' || node.roundaboutId) return 'green';
    const phases = this.getJunctionPhases(nodeId);
    if (phases.length < 2) return 'green';
    const activeGroup = phases[node.signalPhase % phases.length];
    if (activeGroup && activeGroup.includes(segId)) {
      return node.signalState;
    }
    return 'red';
  }

  toJSON() {
    return {
      nextId: this._nextId,
      nodes: Array.from(this.nodes.values()),
      segments: Array.from(this.segments.values()),
      roundabouts: this.roundabouts,
    };
  }

  fromJSON(data) {
    this.nodes.clear();
    this.segments.clear();
    this.roundabouts = Array.isArray(data.roundabouts) ? data.roundabouts.map((r) => ({ ...r })) : [];
    for (const n of data.nodes || []) {
      this.nodes.set(n.id, { ...n });
    }
    for (const s of data.segments || []) {
      this.segments.set(s.id, {
        ...s,
        ctrl: { ...s.ctrl },
        laneDirs: [...(s.laneDirs || defaultLaneDirs(s.lanes || 2, s.direction || 'both'))],
      });
    }
    this._nextId = data.nextId || (this.nodes.size + this.segments.size + 10);
    this.version++;
  }
}
