// NUSANTARA ROAD ENGINE — Main Application Controller

import { ROAD_TYPES, ROAD_TYPE_ORDER, REGION_PRESETS } from './constants.js';
import { Camera } from './camera.js';
import { RoadGraph, computeRoadGeometrySpec, defaultLaneDirs } from './roadGraph.js';
import { LaneGraph } from './laneGraph.js';
import { TrafficSimulation } from './simulation.js';
import { GameRenderer } from './renderer.js';
import { loadRegionTerrain, searchLocations } from './osm.js';
import { hasSavedGame, saveGame, loadGame } from './storage.js';
import { dist } from './geometry.js';

// ==================== App State ====================
const canvas = document.getElementById('game-canvas');
const camera = new Camera(2400, 2400);
const roadGraph = new RoadGraph();
const laneGraph = new LaneGraph();
const sim = new TrafficSimulation(roadGraph, laneGraph);
const renderer = new GameRenderer(canvas);

let currentTerrain = null;
let selectedRegion = { ...REGION_PRESETS[0] };
let isInGame = false;
let dpr = Math.min(window.devicePixelRatio || 1, 2);

const uiState = {
  tool: 'straight', // 'select' | 'straight' | 'curve' | 'roundabout' | 'delete' | 'pan'
  buildConfig: {
    type: 'local',
    lanes: 2,
    direction: 'both',
    laneDirs: defaultLaneDirs(2, 'both'),
    median: false,
    sidewalk: true,
    shoulder: false,
    barrier: false,
    elevation: 0,
    busway: false,
  },
  rbRadius: 24,
  rbLanes: 2,
  buildStart: null,
  buildStartNode: null,
  curveStage: 0, // 0: pick start, 1: pick bend ctrl, 2: pick end
  curveCtrl: null,
  pointerWorld: null,
  snapPoint: null,
  selectedSegId: null,
  selectedNodeId: null,
  hoverSegId: null,
  hoverNodeId: null,
  draggingNodeId: null,
  isPanning: false,
  panStartScreen: null,
  showGrid: true,
  snappedAngleDeg: null,
};

// Active touch points for pinch-to-zoom
const activeTouches = new Map();
let lastPinchDist = null;
let toastTimer = null;

// ==================== DOM References ====================
const el = {
  regionOverlay: document.getElementById('region-overlay'),
  btnCloseRegion: document.getElementById('btn-close-region'),
  regionSearch: document.getElementById('region-search'),
  btnSearchRegion: document.getElementById('btn-search-region'),
  searchResults: document.getElementById('search-results'),
  presetChips: document.getElementById('preset-chips'),
  areaSizeSelect: document.getElementById('area-size-select'),
  selectedCoords: document.getElementById('selected-coords'),
  btnLoadRegion: document.getElementById('btn-load-region'),
  btnContinueSaved: document.getElementById('btn-continue-saved'),
  loadingStatus: document.getElementById('loading-status'),
  loadingText: document.getElementById('loading-text'),
  pickerCanvas: document.getElementById('picker-canvas'),
  pickerBadge: document.getElementById('picker-badge'),

  topHud: document.getElementById('top-hud'),
  btnOpenRegion: document.getElementById('btn-open-region'),
  hudRegionName: document.getElementById('hud-region-name'),
  statVehicles: document.getElementById('stat-vehicles'),
  statSpeed: document.getElementById('stat-speed'),
  statCongestion: document.getElementById('stat-congestion'),
  statRoadLen: document.getElementById('stat-road-len'),
  statFps: document.getElementById('stat-fps'),
  btnUndo: document.getElementById('btn-undo'),
  btnRedo: document.getElementById('btn-redo'),
  btnSave: document.getElementById('btn-save'),
  btnLoad: document.getElementById('btn-load'),
  btnGrid: document.getElementById('btn-grid'),
  btnContours: document.getElementById('btn-contours'),
  btnClearRoads: document.getElementById('btn-clear-roads'),

  toolDock: document.getElementById('tool-dock'),
  modeTools: document.getElementById('mode-tools'),
  roadTypeStrip: document.getElementById('road-type-strip'),

  propsPanel: document.getElementById('props-panel'),
  propsTitle: document.getElementById('props-title'),
  propsBody: document.getElementById('props-body'),
  btnPropsCollapse: document.getElementById('btn-props-collapse'),
  propsRoadSection: document.getElementById('props-road-section'),
  propsRoundaboutSection: document.getElementById('props-roundabout-section'),
  propsNodeSection: document.getElementById('props-node-section'),
  propRoadType: document.getElementById('prop-road-type'),
  propLanesVal: document.getElementById('prop-lanes-val'),
  laneQuickChips: document.getElementById('lane-quick-chips'),
  propDirGroup: document.getElementById('prop-dir-group'),
  propElevGroup: document.getElementById('prop-elev-group'),
  propMedian: document.getElementById('prop-median'),
  propSidewalk: document.getElementById('prop-sidewalk'),
  propShoulder: document.getElementById('prop-shoulder'),
  propBarrier: document.getElementById('prop-barrier'),
  laneDirEditor: document.getElementById('lane-dir-editor'),
  propWidthVal: document.getElementById('prop-width-val'),
  selectedSegActions: document.getElementById('selected-seg-actions'),
  btnFlipSeg: document.getElementById('btn-flip-seg'),
  btnDeleteSeg: document.getElementById('btn-delete-seg'),

  propRbRadius: document.getElementById('prop-rb-radius'),
  propRbLanes: document.getElementById('prop-rb-lanes'),
  nodeDegreeVal: document.getElementById('node-degree-val'),
  propSignalMode: document.getElementById('prop-signal-mode'),
  manualPhaseRow: document.getElementById('manual-phase-row'),
  btnNextPhase: document.getElementById('btn-next-phase'),
  propNodeElev: document.getElementById('prop-node-elev'),
  btnDeleteNode: document.getElementById('btn-delete-node'),

  cameraControls: document.getElementById('camera-controls'),
  zoomReadout: document.getElementById('zoom-readout'),
  toast: document.getElementById('toast'),
  buildHint: document.getElementById('build-hint'),
};

// ==================== Helpers ====================
function showToast(msg, ms = 2200) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add('hidden'), ms);
}

function rebuildLaneGraph() {
  laneGraph.rebuild(roadGraph);
  sim.syncWithLaneGraph();
  updateHistoryButtons();
}

function updateHistoryButtons() {
  el.btnUndo.disabled = roadGraph.undoStack.length === 0;
  el.btnRedo.disabled = roadGraph.redoStack.length === 0;
}

function updateBuildHint() {
  const hints = {
    select: 'Klik jalan/simpul untuk edit · Tarik simpul untuk geser',
    straight: uiState.buildStart ? 'Klik titik tujuan untuk membuat jalan · Esc batal' : 'Klik titik awal untuk menarik jalan lurus',
    curve: uiState.curveStage === 0 ? 'Klik titik awal jalan lengkung' : uiState.curveStage === 1 ? 'Klik titik lengkungan (kontrol Bezier)' : 'Klik titik akhir jalan lengkung',
    roundabout: 'Klik area peta untuk menempatkan bundaran',
    delete: 'Klik ruas jalan atau simpul untuk menghapus',
    pan: 'Tarik peta untuk menggeser kamera · Scroll untuk zoom',
  };
  el.buildHint.textContent = hints[uiState.tool] || '';
}

function getActiveEditableConfig() {
  if (uiState.selectedSegId) {
    return roadGraph.segments.get(uiState.selectedSegId) || uiState.buildConfig;
  }
  return uiState.buildConfig;
}

// ==================== Indonesia Region Picker Map ====================
const INDONESIA_ISLANDS = [
  // Simplified recognizable archipelago outlines (lon, lat)
  [[95.3, 5.5], [98.6, 3.8], [100.8, 1.5], [103.8, -1.2], [105.9, -5.8], [104.2, -5.6], [100.3, -1.0], [97.0, 2.6]], // Sumatra
  [[105.8, -6.1], [108.5, -6.6], [111.5, -6.8], [114.5, -7.8], [114.4, -8.5], [111.0, -8.1], [107.6, -7.5], [105.6, -6.8]], // Java
  [[114.5, -8.1], [115.6, -8.3], [115.5, -8.8], [114.5, -8.4]], // Bali
  [[116.0, -8.3], [119.5, -8.5], [122.8, -8.3], [124.2, -9.8], [119.5, -9.2], [116.0, -8.8]], // Nusa Tenggara
  [[109.2, 1.2], [113.8, 1.8], [117.6, 3.6], [118.4, 1.1], [116.2, -3.5], [111.5, -3.1], [109.4, -1.2]], // Kalimantan
  [[118.8, -5.2], [120.2, -3.2], [122.8, 1.1], [125.0, 1.4], [123.5, 0.2], [120.8, -1.2], [122.4, -4.4], [120.2, -5.4]], // Sulawesi
  [[130.8, -1.8], [134.8, -1.6], [138.8, -3.2], [140.9, -2.7], [140.9, -8.4], [136.5, -5.8], [133.5, -3.5]], // Papua
];

function drawPickerMap() {
  const pc = el.pickerCanvas;
  const ctx = pc.getContext('2d');
  const w = pc.width;
  const h = pc.height;

  const lonToX = (lon) => ((lon - 94) / (142.5 - 94)) * w;
  const latToY = (lat) => ((7 - lat) / (7 - -11.5)) * h;

  // Sea gradient
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, '#5a9fc2');
  grad.addColorStop(1, '#3f80a6');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Subtle graticule lines
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.lineWidth = 1;
  for (let lon = 95; lon <= 140; lon += 5) {
    const x = lonToX(lon);
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
  }
  for (let lat = -10; lat <= 5; lat += 5) {
    const y = latToY(lat);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  // Islands
  for (const poly of INDONESIA_ISLANDS) {
    ctx.beginPath();
    poly.forEach(([lon, lat], i) => {
      const x = lonToX(lon);
      const y = latToY(lat);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.fillStyle = '#8ec274';
    ctx.fill();
    ctx.strokeStyle = '#e5dba9';
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }

  // Preset markers
  for (const p of REGION_PRESETS) {
    const x = lonToX(p.lon);
    const y = latToY(p.lat);
    ctx.beginPath();
    ctx.arc(x, y, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fill();
  }

  // Selected pin
  const sx = lonToX(selectedRegion.lon);
  const sy = latToY(selectedRegion.lat);
  ctx.beginPath();
  ctx.arc(sx, sy, 12, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(29, 107, 76, 0.25)';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(sx, sy, 5.5, 0, Math.PI * 2);
  ctx.fillStyle = '#d64541';
  ctx.fill();
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 2;
  ctx.stroke();

  el.selectedCoords.textContent = `${selectedRegion.lat.toFixed(4)}°, ${selectedRegion.lon.toFixed(4)}°`;
  el.pickerBadge.textContent = selectedRegion.name;
}

el.pickerCanvas.addEventListener('click', (e) => {
  const rect = el.pickerCanvas.getBoundingClientRect();
  const px = (e.clientX - rect.left) / rect.width;
  const py = (e.clientY - rect.top) / rect.height;
  const lon = 94 + px * (142.5 - 94);
  const lat = 7 - py * (7 - -11.5);
  selectedRegion = {
    id: 'custom',
    name: `Kawasan (${lat.toFixed(2)}°, ${lon.toFixed(2)}°)`,
    lat,
    lon,
    size: Number(el.areaSizeSelect.value) || 2400,
  };
  document.querySelectorAll('.preset-chip').forEach((b) => b.classList.remove('active'));
  drawPickerMap();
});

// ==================== Region Screen Setup ====================
function initRegionUI() {
  el.presetChips.innerHTML = '';
  for (const preset of REGION_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'preset-chip' + (preset.id === selectedRegion.id ? ' active' : '');
    btn.textContent = preset.name;
    btn.addEventListener('click', () => {
      selectedRegion = { ...preset, size: Number(el.areaSizeSelect.value) || preset.size };
      document.querySelectorAll('.preset-chip').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      el.searchResults.classList.add('hidden');
      drawPickerMap();
    });
    el.presetChips.appendChild(btn);
  }

  if (hasSavedGame()) {
    el.btnContinueSaved.classList.remove('hidden');
  }

  el.areaSizeSelect.addEventListener('change', () => {
    selectedRegion.size = Number(el.areaSizeSelect.value) || 2400;
  });

  const doSearch = async () => {
    const q = el.regionSearch.value.trim();
    if (!q) return;
    el.searchResults.innerHTML = '<div class="search-result-item">Mencari di OpenStreetMap...</div>';
    el.searchResults.classList.remove('hidden');
    const results = await searchLocations(q);
    if (results.length === 0) {
      // Check local preset match
      const localMatches = REGION_PRESETS.filter((p) => p.name.toLowerCase().includes(q.toLowerCase()));
      if (localMatches.length > 0) {
        renderSearchResults(localMatches);
      } else {
        el.searchResults.innerHTML = '<div class="search-result-item">Lokasi tidak ditemukan atau pencarian sedang offline.</div>';
      }
      return;
    }
    renderSearchResults(results);
  };

  function renderSearchResults(list) {
    el.searchResults.innerHTML = '';
    for (const item of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'search-result-item';
      btn.textContent = item.name;
      btn.addEventListener('click', () => {
        selectedRegion = {
          id: item.id || 'search',
          name: item.name,
          lat: item.lat,
          lon: item.lon,
          biome: item.biome,
          size: Number(el.areaSizeSelect.value) || 2400,
        };
        el.regionSearch.value = item.name;
        el.searchResults.classList.add('hidden');
        drawPickerMap();
      });
      el.searchResults.appendChild(btn);
    }
  }

  el.btnSearchRegion.addEventListener('click', doSearch);
  el.regionSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doSearch();
  });

  el.btnLoadRegion.addEventListener('click', () => enterGameWithRegion(selectedRegion));
  el.btnContinueSaved.addEventListener('click', () => restoreSavedGame());
  el.btnCloseRegion.addEventListener('click', () => {
    el.regionOverlay.classList.add('hidden');
  });

  drawPickerMap();
}

async function enterGameWithRegion(region, existingGraph = null, savedCamera = null) {
  el.loadingStatus.classList.remove('hidden');
  el.btnLoadRegion.disabled = true;

  const terrain = await loadRegionTerrain(
    { ...region, size: Number(el.areaSizeSelect.value) || region.size || 2400 },
    (msg) => {
      el.loadingText.textContent = msg;
    }
  );

  currentTerrain = terrain;
  renderer.invalidateTerrain();
  camera.setWorldSize(terrain.size, terrain.size);

  if (existingGraph) {
    roadGraph.fromJSON(existingGraph);
  } else {
    roadGraph.clear(false);
    sim.reset();
  }
  rebuildLaneGraph();

  if (savedCamera) camera.fromJSON(savedCamera);
  else camera.fitWorld(true);

  el.hudRegionName.textContent = terrain.regionName;
  el.regionOverlay.classList.add('hidden');
  el.loadingStatus.classList.add('hidden');
  el.btnLoadRegion.disabled = false;
  el.btnCloseRegion.classList.remove('hidden');

  // Show game HUD
  el.topHud.classList.remove('hidden');
  el.toolDock.classList.remove('hidden');
  el.propsPanel.classList.remove('hidden');
  el.cameraControls.classList.remove('hidden');
  el.buildHint.classList.remove('hidden');

  isInGame = true;
  syncPropsPanel();
  updateBuildHint();
  showToast(`Wilayah dimuat: ${terrain.regionName} (${terrain.source})`);
}

async function restoreSavedGame() {
  const data = loadGame();
  if (!data || !data.region) {
    showToast('Tidak ada simpanan yang valid.');
    return;
  }
  await enterGameWithRegion(data.region, data.roadGraph, data.camera);
  showToast('Simpanan jaringan jalan berhasil dimuat.');
}

// ==================== Toolbar & Properties Panel ====================
function initGameUI() {
  // Road type chips & dropdown
  el.roadTypeStrip.innerHTML = '';
  el.propRoadType.innerHTML = '';
  for (const id of ROAD_TYPE_ORDER) {
    const rt = ROAD_TYPES[id];
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'road-chip' + (id === uiState.buildConfig.type ? ' active' : '');
    chip.dataset.type = id;
    chip.innerHTML = `<span class="road-swatch" style="background:${rt.asphalt}"></span>${rt.name}`;
    chip.addEventListener('click', () => applyRoadTypePreset(id));
    el.roadTypeStrip.appendChild(chip);

    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = rt.fullName;
    el.propRoadType.appendChild(opt);
  }

  // Tool mode buttons
  el.modeTools.querySelectorAll('.tool-btn').forEach((btn) => {
    btn.addEventListener('click', () => setTool(btn.dataset.tool));
  });

  // Top HUD actions
  el.btnOpenRegion.addEventListener('click', () => {
    el.regionOverlay.classList.remove('hidden');
    drawPickerMap();
  });

  const simSpeedBtns = [
    { id: 'btn-sim-pause', speed: 0 },
    { id: 'btn-sim-1x', speed: 1 },
    { id: 'btn-sim-2x', speed: 2 },
    { id: 'btn-sim-4x', speed: 4 },
  ];
  for (const b of simSpeedBtns) {
    document.getElementById(b.id).addEventListener('click', () => {
      sim.simSpeed = b.speed;
      simSpeedBtns.forEach((x) => document.getElementById(x.id).classList.toggle('active', x.speed === b.speed));
    });
  }

  el.btnUndo.addEventListener('click', () => {
    if (roadGraph.undo()) {
      clearSelection();
      rebuildLaneGraph();
      showToast('Undo berhasil');
    }
  });
  el.btnRedo.addEventListener('click', () => {
    if (roadGraph.redo()) {
      clearSelection();
      rebuildLaneGraph();
      showToast('Redo berhasil');
    }
  });
  el.btnSave.addEventListener('click', () => {
    if (!currentTerrain) return;
    const res = saveGame({
      region: {
        name: currentTerrain.regionName,
        lat: currentTerrain.lat,
        lon: currentTerrain.lon,
        size: currentTerrain.size,
      },
      roadGraph: roadGraph.toJSON(),
      camera: camera.toJSON(),
    });
    if (res.ok) {
      el.btnContinueSaved.classList.remove('hidden');
      showToast(`Tersimpan (${res.sizeKB} KB)`);
    } else {
      showToast('Gagal menyimpan');
    }
  });
  el.btnLoad.addEventListener('click', () => restoreSavedGame());
  el.btnGrid.addEventListener('click', () => {
    uiState.showGrid = !uiState.showGrid;
    el.btnGrid.classList.toggle('active', uiState.showGrid);
    if (!uiState.showGrid) uiState.snappedAngleDeg = null;
    showToast(uiState.showGrid ? 'Bantuan grid lurus aktif' : 'Mode bebas (grid nonaktif)');
  });
  el.btnContours.addEventListener('click', () => {
    renderer.showContours = !renderer.showContours;
    el.btnContours.classList.toggle('active', renderer.showContours);
    renderer.invalidateTerrain();
  });
  el.btnClearRoads.addEventListener('click', () => {
    if (roadGraph.segments.size === 0) return;
    roadGraph.clear(true);
    sim.reset();
    clearSelection();
    rebuildLaneGraph();
    showToast('Semua jalan dibersihkan');
  });

  // Properties Panel bindings
  el.btnPropsCollapse.addEventListener('click', () => {
    const collapsed = el.propsBody.classList.toggle('hidden');
    el.btnPropsCollapse.textContent = collapsed ? '+' : '−';
  });

  el.propRoadType.addEventListener('change', () => applyRoadTypePreset(el.propRoadType.value));

  document.getElementById('btn-lanes-dec').addEventListener('click', () => {
    const cfg = getActiveEditableConfig();
    if (cfg.lanes > 1) updateConfigField({ lanes: cfg.lanes - 1 });
  });
  document.getElementById('btn-lanes-inc').addEventListener('click', () => {
    const cfg = getActiveEditableConfig();
    if (cfg.lanes < 12) updateConfigField({ lanes: cfg.lanes + 1 });
  });

  el.laneQuickChips.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => updateConfigField({ lanes: Number(btn.dataset.lanes) }));
  });

  el.propDirGroup.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => updateConfigField({ direction: btn.dataset.dir }));
  });
  el.propElevGroup.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => updateConfigField({ elevation: Number(btn.dataset.elev) }));
  });

  el.propMedian.addEventListener('change', () => updateConfigField({ median: el.propMedian.checked }));
  el.propSidewalk.addEventListener('change', () => updateConfigField({ sidewalk: el.propSidewalk.checked }));
  el.propShoulder.addEventListener('change', () => updateConfigField({ shoulder: el.propShoulder.checked }));
  el.propBarrier.addEventListener('change', () => updateConfigField({ barrier: el.propBarrier.checked }));

  el.btnFlipSeg.addEventListener('click', () => {
    if (!uiState.selectedSegId) return;
    roadGraph.flipSegmentDirection(uiState.selectedSegId);
    rebuildLaneGraph();
    syncPropsPanel();
  });
  el.btnDeleteSeg.addEventListener('click', () => {
    if (!uiState.selectedSegId) return;
    roadGraph.deleteSegment(uiState.selectedSegId, true);
    clearSelection();
    rebuildLaneGraph();
    showToast('Ruas jalan dihapus');
  });

  // Roundabout props
  document.getElementById('btn-rb-dec').addEventListener('click', () => {
    uiState.rbRadius = Math.max(16, uiState.rbRadius - 4);
    syncPropsPanel();
  });
  document.getElementById('btn-rb-inc').addEventListener('click', () => {
    uiState.rbRadius = Math.min(64, uiState.rbRadius + 4);
    syncPropsPanel();
  });
  document.getElementById('btn-rb-lane-dec').addEventListener('click', () => {
    uiState.rbLanes = Math.max(1, uiState.rbLanes - 1);
    syncPropsPanel();
  });
  document.getElementById('btn-rb-lane-inc').addEventListener('click', () => {
    uiState.rbLanes = Math.min(4, uiState.rbLanes + 1);
    syncPropsPanel();
  });

  // Node / Junction props
  el.propSignalMode.addEventListener('change', () => {
    const node = roadGraph.nodes.get(uiState.selectedNodeId);
    if (!node) return;
    node.signalMode = el.propSignalMode.value;
    syncPropsPanel();
  });
  el.btnNextPhase.addEventListener('click', () => {
    const node = roadGraph.nodes.get(uiState.selectedNodeId);
    if (!node) return;
    const phases = roadGraph.getJunctionPhases(node.id);
    if (phases.length > 0) {
      node.signalPhase = (node.signalPhase + 1) % phases.length;
      node.signalState = 'green';
    }
  });
  el.propNodeElev.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const node = roadGraph.nodes.get(uiState.selectedNodeId);
      if (!node) return;
      roadGraph.pushHistory();
      node.elevation = Number(btn.dataset.elev);
      for (const s of roadGraph.getNodeSegments(node.id)) {
        s.elevation = node.elevation;
      }
      rebuildLaneGraph();
      syncPropsPanel();
    });
  });
  el.btnDeleteNode.addEventListener('click', () => {
    if (!uiState.selectedNodeId) return;
    roadGraph.deleteNode(uiState.selectedNodeId, true);
    clearSelection();
    rebuildLaneGraph();
    showToast('Simpul dihapus');
  });

  // Camera buttons
  document.getElementById('btn-zoom-in').addEventListener('click', () => {
    camera.zoomAt(camera.viewWidth * 0.5, camera.viewHeight * 0.5, 1.3);
  });
  document.getElementById('btn-zoom-out').addEventListener('click', () => {
    camera.zoomAt(camera.viewWidth * 0.5, camera.viewHeight * 0.5, 1 / 1.3);
  });
  document.getElementById('btn-zoom-fit').addEventListener('click', () => {
    camera.fitWorld(false);
  });
}

function setTool(tool) {
  uiState.tool = tool;
  uiState.buildStart = null;
  uiState.buildStartNode = null;
  uiState.curveStage = 0;
  uiState.curveCtrl = null;
  if (tool !== 'select') clearSelection();
  el.modeTools.querySelectorAll('.tool-btn').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  canvas.style.cursor = tool === 'pan' ? 'grab' : tool === 'select' ? 'default' : 'crosshair';
  syncPropsPanel();
  updateBuildHint();
}

function clearSelection() {
  uiState.selectedSegId = null;
  uiState.selectedNodeId = null;
  syncPropsPanel();
}

function applyRoadTypePreset(typeId) {
  const preset = ROAD_TYPES[typeId];
  if (!preset) return;
  if (uiState.selectedSegId) {
    roadGraph.pushHistory();
    roadGraph.updateSegmentProps(uiState.selectedSegId, {
      type: preset.id,
      lanes: preset.defaultLanes,
      direction: preset.defaultDir,
      median: preset.median,
      sidewalk: preset.sidewalk,
      shoulder: preset.shoulder,
      barrier: preset.barrier,
      busway: preset.busway,
      elevation: preset.elevation,
    });
    rebuildLaneGraph();
  } else {
    uiState.buildConfig = {
      type: preset.id,
      lanes: preset.defaultLanes,
      direction: preset.defaultDir,
      laneDirs: defaultLaneDirs(preset.defaultLanes, preset.defaultDir),
      median: preset.median,
      sidewalk: preset.sidewalk,
      shoulder: preset.shoulder,
      barrier: preset.barrier,
      elevation: preset.elevation,
      busway: preset.busway,
    };
  }
  el.roadTypeStrip.querySelectorAll('.road-chip').forEach((c) => c.classList.toggle('active', c.dataset.type === typeId));
  syncPropsPanel();
}

function updateConfigField(patch) {
  if (uiState.selectedSegId) {
    roadGraph.pushHistory();
    roadGraph.updateSegmentProps(uiState.selectedSegId, patch);
    rebuildLaneGraph();
  } else {
    Object.assign(uiState.buildConfig, patch);
    if (patch.lanes !== undefined && !patch.laneDirs) {
      uiState.buildConfig.laneDirs = defaultLaneDirs(patch.lanes, uiState.buildConfig.direction);
    }
    if (patch.direction !== undefined && !patch.laneDirs) {
      uiState.buildConfig.laneDirs = defaultLaneDirs(uiState.buildConfig.lanes, patch.direction);
    }
  }
  syncPropsPanel();
}

function syncPropsPanel() {
  const showRB = uiState.tool === 'roundabout' && !uiState.selectedSegId && !uiState.selectedNodeId;
  const showNode = Boolean(uiState.selectedNodeId);

  el.propsRoadSection.classList.toggle('hidden', showRB || showNode);
  el.propsRoundaboutSection.classList.toggle('hidden', !showRB);
  el.propsNodeSection.classList.toggle('hidden', !showNode);

  if (showRB) {
    el.propsTitle.textContent = 'Pengaturan Bundaran';
    el.propRbRadius.textContent = `${uiState.rbRadius} m`;
    el.propRbLanes.textContent = `${uiState.rbLanes}`;
    return;
  }

  if (showNode) {
    const node = roadGraph.nodes.get(uiState.selectedNodeId);
    if (!node) return;
    el.propsTitle.textContent = 'Properti Simpul / Persimpangan';
    el.nodeDegreeVal.textContent = `${roadGraph.getNodeDegree(node.id)} ruas`;
    el.propSignalMode.value = node.signalMode || 'auto';
    el.manualPhaseRow.classList.toggle('hidden', node.signalMode !== 'manual');
    el.propNodeElev.querySelectorAll('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.elev) === (node.elevation || 0)));
    return;
  }

  const cfg = getActiveEditableConfig();
  el.propsTitle.textContent = uiState.selectedSegId ? 'Edit Ruas Jalan Terpilih' : 'Konfigurasi Jalan Baru';
  el.selectedSegActions.classList.toggle('hidden', !uiState.selectedSegId);
  el.propRoadType.value = cfg.type;
  el.propLanesVal.textContent = cfg.lanes;
  el.laneQuickChips.querySelectorAll('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.lanes) === cfg.lanes));
  el.propDirGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.dir === cfg.direction));
  el.propElevGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.elev) === (cfg.elevation || 0)));
  el.propMedian.checked = Boolean(cfg.median);
  el.propSidewalk.checked = Boolean(cfg.sidewalk);
  el.propShoulder.checked = Boolean(cfg.shoulder);
  el.propBarrier.checked = Boolean(cfg.barrier);

  const spec = computeRoadGeometrySpec(cfg);
  el.propWidthVal.textContent = `${spec.totalW.toFixed(1)} m`;

  // Per-lane direction toggle buttons
  el.laneDirEditor.innerHTML = '';
  cfg.laneDirs.forEach((d, idx) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lane-dir-btn' + (cfg.busway ? ' busway' : '');
    b.title = `Lajur ${idx + 1}: klik untuk balik arah`;
    b.textContent = d > 0 ? '↑' : '↓';
    b.addEventListener('click', () => {
      const next = [...cfg.laneDirs];
      next[idx] = -next[idx];
      const hasFwd = next.includes(1);
      const hasRev = next.includes(-1);
      const nextDir = hasFwd && hasRev ? 'both' : hasFwd ? 'forward' : 'reverse';
      updateConfigField({ laneDirs: next, direction: nextDir });
    });
    el.laneDirEditor.appendChild(b);
  });
}

// ==================== Pointer / Touch / Keyboard Input ====================
function resolveSnapNode(snap, elev) {
  if (!snap) return null;
  if (snap.type === 'node') return snap.node;
  if (snap.type === 'segment') {
    return roadGraph.splitSegment(snap.seg.id, snap.t);
  }
  return roadGraph.addNode(snap.x, snap.y, elev);
}

function computeSmartSnap(wx, wy, elev, shiftKey = false) {
  const snapRadius = Math.max(14, 18 / camera.zoom);
  const baseSnap = roadGraph.findSnapPoint(wx, wy, snapRadius, null, elev);
  uiState.snappedAngleDeg = null;

  // Priority 1 & 2: always snap cleanly to existing nodes/endpoints or mid-segments
  if (baseSnap.type !== 'free') {
    return baseSnap;
  }

  // Priority 3: Magnetic straight/45° angle snap from active buildStart (or Shift forced snap)
  if ((uiState.showGrid || shiftKey) && uiState.buildStart && (uiState.tool === 'straight' || uiState.tool === 'curve')) {
    const dx = wx - uiState.buildStart.x;
    const dy = wy - uiState.buildStart.y;
    const len = Math.hypot(dx, dy);
    if (len > 6) {
      const angRad = Math.atan2(dy, dx);
      const angDeg = (angRad * 180) / Math.PI;
      const stepDeg = 45;
      const nearestDeg = Math.round(angDeg / stepDeg) * stepDeg;
      const diff = Math.abs(angDeg - nearestDeg);
      if (shiftKey || diff <= 7.5) {
        const snapRad = (nearestDeg * Math.PI) / 180;
        const snappedLen = uiState.showGrid ? Math.round(len / 25) * 25 : len;
        const finalLen = snappedLen >= 25 ? snappedLen : len;
        uiState.snappedAngleDeg = nearestDeg === -180 ? 180 : nearestDeg;
        return {
          type: 'angle',
          x: uiState.buildStart.x + Math.cos(snapRad) * finalLen,
          y: uiState.buildStart.y + Math.sin(snapRad) * finalLen,
        };
      }
    }
  }

  // Priority 4: Gentle 25m world alignment grid snap when grid helper is enabled
  if (uiState.showGrid && (uiState.tool === 'straight' || uiState.tool === 'curve' || uiState.tool === 'roundabout')) {
    const grid = camera.zoom > 0.85 ? 25 : 50;
    const gx = Math.round(wx / grid) * grid;
    const gy = Math.round(wy / grid) * grid;
    if (dist(wx, wy, gx, gy) < Math.max(8, 12 / camera.zoom)) {
      return { type: 'grid', x: gx, y: gy };
    }
  }

  return baseSnap;
}

function handleWorldClick(wx, wy, shiftKey = false) {
  const elev = uiState.buildConfig.elevation || 0;
  const snap = computeSmartSnap(wx, wy, elev, shiftKey);

  if (uiState.tool === 'select') {
    const nodeHit = roadGraph.findNearestNode(wx, wy, Math.max(10, 14 / camera.zoom));
    if (nodeHit) {
      uiState.selectedNodeId = nodeHit.id;
      uiState.selectedSegId = null;
      syncPropsPanel();
      return;
    }
    const segHit = roadGraph.findNearestSegment(wx, wy, Math.max(10, 14 / camera.zoom));
    if (segHit) {
      uiState.selectedSegId = segHit.seg.id;
      uiState.selectedNodeId = null;
      syncPropsPanel();
      return;
    }
    clearSelection();
    return;
  }

  if (uiState.tool === 'delete') {
    const segHit = roadGraph.findNearestSegment(wx, wy, Math.max(10, 14 / camera.zoom));
    if (segHit) {
      roadGraph.deleteSegment(segHit.seg.id, true);
      rebuildLaneGraph();
      return;
    }
    const nodeHit = roadGraph.findNearestNode(wx, wy, Math.max(10, 14 / camera.zoom));
    if (nodeHit) {
      roadGraph.deleteNode(nodeHit.id, true);
      rebuildLaneGraph();
    }
    return;
  }

  if (uiState.tool === 'roundabout') {
    roadGraph.addRoundabout(wx, wy, uiState.rbRadius, uiState.rbLanes, uiState.buildConfig.type === 'local' ? 'collector' : 'arterial');
    rebuildLaneGraph();
    showToast('Bundaran dibuat — sambungkan jalan ke tepinya');
    return;
  }

  if (uiState.tool === 'straight') {
    if (!uiState.buildStart) {
      uiState.buildStart = { x: snap.x, y: snap.y, snap };
      updateBuildHint();
    } else {
      if (dist(uiState.buildStart.x, uiState.buildStart.y, snap.x, snap.y) < 8) {
        uiState.buildStart = null;
        updateBuildHint();
        return;
      }
      roadGraph.pushHistory();
      const n0 = resolveSnapNode(uiState.buildStart.snap, elev);
      const n1 = resolveSnapNode(snap, elev);
      if (n0 && n1 && n0.id !== n1.id) {
        const added = roadGraph.insertSegmentWithIntersections(n0.id, n1.id, { ...uiState.buildConfig });
        rebuildLaneGraph();
        if (added.length > 1) {
          showToast(`+${added.length - 1} persimpangan terbentuk otomatis`);
        }
      }
      // Continue chaining cleanly from the new node (like TheoTown / CS2!)
      uiState.buildStart = { x: n1.x, y: n1.y, snap: { type: 'node', x: n1.x, y: n1.y, node: n1 } };
      updateBuildHint();
    }
    return;
  }

  if (uiState.tool === 'curve') {
    if (uiState.curveStage === 0) {
      uiState.buildStart = { x: snap.x, y: snap.y, snap };
      uiState.curveCtrl = null;
      uiState.curveStage = 1;
    } else if (uiState.curveStage === 1) {
      uiState.curveCtrl = { x: wx, y: wy };
      uiState.curveStage = 2;
    } else {
      if (dist(uiState.buildStart.x, uiState.buildStart.y, snap.x, snap.y) >= 8) {
        roadGraph.pushHistory();
        const n0 = resolveSnapNode(uiState.buildStart.snap, elev);
        const n1 = resolveSnapNode(snap, elev);
        if (n0 && n1 && n0.id !== n1.id) {
          const added = roadGraph.insertSegmentWithIntersections(n0.id, n1.id, { ...uiState.buildConfig }, uiState.curveCtrl);
          rebuildLaneGraph();
          if (added.length > 1) {
            showToast(`+${added.length - 1} persimpangan terbentuk otomatis`);
          }
        }
        uiState.buildStart = { x: n1.x, y: n1.y, snap: { type: 'node', x: n1.x, y: n1.y, node: n1 } };
      } else {
        uiState.buildStart = null;
      }
      uiState.curveCtrl = null;
      uiState.curveStage = uiState.buildStart ? 1 : 0;
    }
    updateBuildHint();
  }
}

function initInput() {
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('wheel', (e) => {
    if (!isInGame) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
    camera.zoomAt(e.clientX, e.clientY, factor);
  }, { passive: false });

  canvas.addEventListener('pointerdown', (e) => {
    if (!isInGame) return;
    canvas.setPointerCapture(e.pointerId);
    activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activeTouches.size === 2) {
      const pts = Array.from(activeTouches.values());
      lastPinchDist = dist(pts[0].x, pts[0].y, pts[1].x, pts[1].y);
      return;
    }

    // Middle mouse, right mouse, or Pan tool drags camera
    if (e.button === 1 || e.button === 2 || uiState.tool === 'pan') {
      uiState.isPanning = true;
      uiState.panStartScreen = { x: e.clientX, y: e.clientY };
      canvas.style.cursor = 'grabbing';
      return;
    }

    const world = camera.screenToWorld(e.clientX, e.clientY);
    if (uiState.tool === 'select') {
      const nodeHit = roadGraph.findNearestNode(world.x, world.y, Math.max(10, 14 / camera.zoom));
      if (nodeHit) {
        uiState.draggingNodeId = nodeHit.id;
        roadGraph.pushHistory();
      }
    }
    uiState.pointerDownPos = { x: e.clientX, y: e.clientY };
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!isInGame) return;

    if (activeTouches.has(e.pointerId)) {
      activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    // Two-finger pinch zoom
    if (activeTouches.size === 2) {
      const pts = Array.from(activeTouches.values());
      const d = dist(pts[0].x, pts[0].y, pts[1].x, pts[1].y);
      if (lastPinchDist && d > 10) {
        const cx = (pts[0].x + pts[1].x) * 0.5;
        const cy = (pts[0].y + pts[1].y) * 0.5;
        camera.zoomAt(cx, cy, d / lastPinchDist);
      }
      lastPinchDist = d;
      return;
    }

    if (uiState.isPanning && uiState.panStartScreen) {
      const dx = e.clientX - uiState.panStartScreen.x;
      const dy = e.clientY - uiState.panStartScreen.y;
      camera.panByScreen(dx, dy);
      uiState.panStartScreen = { x: e.clientX, y: e.clientY };
      return;
    }

    const world = camera.screenToWorld(e.clientX, e.clientY);
    uiState.pointerWorld = world;

    if (uiState.draggingNodeId) {
      roadGraph.moveNode(uiState.draggingNodeId, world.x, world.y);
      return;
    }

    const elev = uiState.buildConfig.elevation || 0;
    uiState.snapPoint = computeSmartSnap(world.x, world.y, elev, e.shiftKey);

    const nHit = roadGraph.findNearestNode(world.x, world.y, Math.max(10, 14 / camera.zoom));
    uiState.hoverNodeId = nHit ? nHit.id : null;
    const sHit = roadGraph.findNearestSegment(world.x, world.y, Math.max(10, 14 / camera.zoom));
    uiState.hoverSegId = sHit ? sHit.seg.id : null;
  });

  canvas.addEventListener('pointerup', (e) => {
    activeTouches.delete(e.pointerId);
    if (activeTouches.size < 2) lastPinchDist = null;

    if (uiState.isPanning) {
      uiState.isPanning = false;
      uiState.panStartScreen = null;
      canvas.style.cursor = uiState.tool === 'pan' ? 'grab' : 'crosshair';
      return;
    }

    if (uiState.draggingNodeId) {
      uiState.draggingNodeId = null;
      rebuildLaneGraph();
      return;
    }

    if (uiState.pointerDownPos && dist(uiState.pointerDownPos.x, uiState.pointerDownPos.y, e.clientX, e.clientY) < 8) {
      const world = camera.screenToWorld(e.clientX, e.clientY);
      handleWorldClick(world.x, world.y, e.shiftKey);
    }
    uiState.pointerDownPos = null;
  });

  window.addEventListener('keydown', (e) => {
    if (!isInGame || document.activeElement === el.regionSearch) return;
    if (e.key === 'Escape') {
      uiState.buildStart = null;
      uiState.curveStage = 0;
      uiState.curveCtrl = null;
      uiState.snappedAngleDeg = null;
      clearSelection();
      updateBuildHint();
    } else if (e.key === '1') setTool('straight');
    else if (e.key === '2') setTool('curve');
    else if (e.key === '3') setTool('roundabout');
    else if (e.key.toLowerCase() === 'v') setTool('select');
    else if (e.key.toLowerCase() === 'x') setTool('delete');
    else if (e.key.toLowerCase() === 'h') setTool('pan');
    else if (e.key.toLowerCase() === 'g') {
      uiState.showGrid = !uiState.showGrid;
      el.btnGrid.classList.toggle('active', uiState.showGrid);
      if (!uiState.showGrid) uiState.snappedAngleDeg = null;
      showToast(uiState.showGrid ? 'Bantuan grid lurus aktif' : 'Mode bebas (grid nonaktif)');
    } else if (e.key.toLowerCase() === 'f') camera.fitWorld(false);
    else if (e.key === ' ') {
      e.preventDefault();
      sim.simSpeed = sim.simSpeed === 0 ? 1 : 0;
      document.getElementById('btn-sim-pause').classList.toggle('active', sim.simSpeed === 0);
      document.getElementById('btn-sim-1x').classList.toggle('active', sim.simSpeed === 1);
      document.getElementById('btn-sim-2x').classList.toggle('active', sim.simSpeed === 2);
      document.getElementById('btn-sim-4x').classList.toggle('active', sim.simSpeed === 4);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (roadGraph.undo()) {
        clearSelection();
        rebuildLaneGraph();
      }
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      if (roadGraph.redo()) {
        clearSelection();
        rebuildLaneGraph();
      }
    }
  });
}

// ==================== Resize & Main Loop ====================
function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = window.innerWidth;
  const h = window.innerHeight;
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  camera.setViewport(w, h);
}

window.addEventListener('resize', resize);

let lastTime = performance.now();
let accumulator = 0;
const FIXED_DT = 1 / 60;
let fpsFrames = 0;
let fpsTimer = 0;
let statsTimer = 0;

function loop(now) {
  const dt = Math.min(0.05, (now - lastTime) / 1000);
  lastTime = now;

  camera.update(dt);

  if (isInGame) {
    accumulator += dt;
    let steps = 0;
    while (accumulator >= FIXED_DT && steps < 4) {
      sim.step(FIXED_DT);
      accumulator -= FIXED_DT;
      steps++;
    }
    renderer.render({ camera, terrain: currentTerrain, roadGraph, sim, uiState, dpr });

    // Update UI readouts gently
    fpsFrames++;
    fpsTimer += dt;
    statsTimer += dt;
    if (fpsTimer >= 0.5) {
      el.statFps.textContent = Math.round(fpsFrames / fpsTimer);
      fpsFrames = 0;
      fpsTimer = 0;
    }
    if (statsTimer >= 0.25) {
      el.statVehicles.textContent = sim.stats.count;
      el.statSpeed.textContent = `${sim.stats.avgSpeedKmh} km/j`;
      el.statCongestion.textContent = `${sim.stats.congestionPct}%`;
      el.statRoadLen.textContent = `${(roadGraph.getTotalRoadLengthMeters() / 1000).toFixed(2)} km`;
      el.zoomReadout.textContent = `${Math.round(camera.zoom * 100)}%`;
      statsTimer = 0;
    }
  }

  requestAnimationFrame(loop);
}

// ==================== Boot ====================
resize();
initRegionUI();
initGameUI();
initInput();
requestAnimationFrame(loop);
