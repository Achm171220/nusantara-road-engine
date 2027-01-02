// NUSANTARA ROAD ENGINE — Main Application Controller

import { ROAD_TYPES, ROAD_TYPE_ORDER, REGION_PRESETS, STARTING_BUDGET, TRAFFIC_LEVELS, formatRupiah } from './constants.js';
import { Camera } from './camera.js';
import { RoadGraph, computeRoadGeometrySpec, defaultLaneDirs } from './roadGraph.js';
import { computeRoundaboutSpec } from './roundaboutGeometry.js';
import { LaneGraph } from './laneGraph.js';
import { TrafficSimulation } from './simulation.js';
import { GameRenderer } from './renderer.js';
import { loadRegionTerrain, searchLocations, isPointInBoundary, isCurveInBoundary, isCircleInBoundary, isPointInWater } from './osm.js';
import { hasSavedGame, saveGame, loadGame, clearSavedGame } from './storage.js';
import {
  getSupabaseClient,
  onAuthChange,
  getCurrentUser,
  getUserDisplayName,
  signUpWithEmail,
  signInWithEmail,
  signOutCloud,
  saveCloudMap,
  loadCloudMap,
  getCloudMapMeta,
  deleteCloudMap,
} from './supabase.js';
import { dist, quadTangent, splitQuad, quadLength } from './geometry.js';
import { snapSlipAnchor, validateSlipRoadCandidate, findNearestSlipRoad, buildInterchangePreset } from './slipRoads.js';
import { ZoneManager, ZONE_TYPES, SERVICE_TYPES, FREE_NATURE_TYPES, LANDMARK_TYPES, ROAD_DECOR_TYPES, TERRAIN_BRUSH_TYPES, isServiceType, getBuildingSpec } from './zoning.js';

// ==================== App State ====================
const canvas = document.getElementById('game-canvas');
const camera = new Camera(2400, 2400);
const roadGraph = new RoadGraph();
const laneGraph = new LaneGraph();
const zoneManager = new ZoneManager();
const sim = new TrafficSimulation(roadGraph, laneGraph, zoneManager);
const renderer = new GameRenderer(canvas);

let currentTerrain = null;
let selectedRegion = { ...REGION_PRESETS[0] };
let isInGame = false;
let dpr = Math.min(window.devicePixelRatio || 1, 1.75);

const uiState = {
  tool: 'straight', // 'select' | 'straight' | 'curve' | 'roundabout' | 'slip' | 'decor' | 'terrain' | 'zone' | 'service' | 'upgrade' | 'delete' | 'pan'
  roadSubTool: 'straight', // 'straight' | 'curve' | 'slip'
  decorBrush: 'traffic_light', // 'traffic_light' | 'zebra_cross' | 'left_turn_direct' | 'straight_t' | 'jpo' | 'zoss' | 'no_stop' | 'yellow_box' | 'speed_bump' | 'rhk_motor' | 'street_lamp' | 'cctv_etle' | 'erase'
  terrainBrush: 'grass', // 'grass' | 'concrete' | 'paving_yard' | 'sand' | 'water' | 'red_soil' | 'yellow_soil' | 'gravel' | 'mud' | 'erase'
  terrainShape: 'brush', // 'brush' | 'circle' | 'rect'
  terrainBrushRadius: 28,
  isPaintingTerrain: false,
  zoneBrush: 'residential', // 'residential' | 'commercial' | 'industrial' | 'park' | 'nature' | 'landmark' | 'erase'
  natureBrush: 'tree_shade', // 'tree_shade' | 'tree_pine' | 'tree_palm' | 'flower' | 'bush' | 'rock' | 'bench' | 'lamp'
  landmarkBrush: 'tugu_jogja', // 'tugu_jogja' | 'jam_gadang' | 'tugu_pahlawan' | 'pancoran' | 'bundaran_hi' | 'gwk' | 'monas'
  serviceBrush: 'hospital', // 'hospital' | 'police' | 'fire' | 'school' | 'worship' | 'sports_small' | 'sports_large' | 'pln' | 'pdam' | 'cityhall' | 'erase'
  zoneShape: 'rect', // 'rect' | 'polygon'
  zoneDensity: 'low', // 'low' (Kecil default) | 'medium' | 'high'
  zoneDragStart: null,
  zonePolyPoints: [],
  selectedZoneId: null,
  parkPropBrush: 'move', // 'move' | 'tree' | 'bush' | 'flower' | 'bench' | 'lamp' | 'path' | 'pond' | 'gazebo' | 'erase'
  draggingZoneVertex: null,
  draggingZoneMove: null,
  draggingParkProp: null,
  buildConfig: {
    type: 'local',
    lanes: 2,
    direction: 'both',
    laneDirs: defaultLaneDirs(2, 'both'),
    median: false,
    medianStyle: 'trees', // 'trees' | 'lamps' | 'concrete'
    sidewalk: true,
    shoulder: false,
    barrier: false,
    elevation: 0,
    busway: false,
  },
  rbRadius: 26,
  rbLanes: 2,
  rbLaneWidth: 3.6,
  rbAspectRatio: 1.0,
  rbRotation: 0,
  rbKerbStyle: 'jakarta',
  rbMarkingMode: 'jakarta',
  rbShowZebra: true,
  buildStart: null,
  buildStartNode: null,
  curveStage: 0, // 0: pick start, 1: pick bend ctrl, 2: pick end
  curveCtrl: null,
  slipStartAnchor: null,
  slipHoverAnchor: null,
  slipValidation: null,
  slipLanes: 1,
  slipStyle: 'direct', // 'direct' | 'loop'
  slipPreset: 'free', // 'free' | 'cloverleaf' | 'parclo' | 'trumpet' | 'stack'
  interchangeRot: 0,
  pointerWorld: null,
  snapPoint: null,
  selectedSegId: null,
  selectedNodeId: null,
  selectedSlipId: null,
  selectedRoundaboutId: null,
  hoverSegId: null,
  hoverNodeId: null,
  hoverSlipId: null,
  draggingNodeId: null,
  isPanning: false,
  panStartScreen: null,
  showGrid: true,
  snappedAngleDeg: null,
  propsOpen: false,
  timeOfDay: 'day', // 'day' | 'dusk' | 'night'
  autoDayNight: true,
  clockHour: 9.0, // 0..24h continuous cycle (morning start)
  budget: STARTING_BUDGET,
  netIncome: 0,
  incomeTax: 0,
  maintenanceRoad: 0,
  maintenanceService: 0,
  trafficLevelPct: 100,
  econTimer: 0,
  hasStartedBuilding: false,
};

// Unified Global Undo/Redo History (covers roads, buildings, services, bus stops, street props, RTH, trees & budget)
const globalUndoStack = [];
const globalRedoStack = [];
const MAX_GLOBAL_HISTORY = 35;

function captureCitySnapshot() {
  const manualTrees = currentTerrain && currentTerrain._manualClearedTrees
    ? Array.from(currentTerrain._manualClearedTrees)
    : [];
  return {
    roadGraph: JSON.stringify(roadGraph.toJSON()),
    zones: JSON.stringify(zoneManager.toJSON()),
    manualTrees,
    budget: uiState.budget,
    hasStartedBuilding: uiState.hasStartedBuilding,
  };
}

function pushGlobalUndo() {
  try {
    globalUndoStack.push(captureCitySnapshot());
    if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
    globalRedoStack.length = 0;
    updateHistoryButtons();
  } catch (err) {
    console.warn('Undo snapshot skipped:', err);
  }
}

function applyCitySnapshot(snap) {
  if (!snap) return false;
  try {
    roadGraph.fromJSON(JSON.parse(snap.roadGraph));
    zoneManager.fromJSON(JSON.parse(snap.zones), roadGraph, currentTerrain);
    if (currentTerrain) {
      currentTerrain._manualClearedTrees = new Set(Array.isArray(snap.manualTrees) ? snap.manualTrees : []);
    }
    if (typeof snap.budget === 'number') uiState.budget = snap.budget;
    if (typeof snap.hasStartedBuilding === 'boolean') uiState.hasStartedBuilding = snap.hasStartedBuilding;
    clearSelection();
    rebuildLaneGraph();
    computeCityEconomy();
    updateEconomyHUD();
    updateHistoryButtons();
    return true;
  } catch (err) {
    console.warn('Restore snapshot failed:', err);
    return false;
  }
}

function performGlobalUndo() {
  if (globalUndoStack.length > 0) {
    const cur = captureCitySnapshot();
    const prev = globalUndoStack.pop();
    globalRedoStack.push(cur);
    if (applyCitySnapshot(prev)) {
      showToast('Undo berhasil');
      return true;
    }
  }
  if (roadGraph.undo()) {
    clearSelection();
    rebuildLaneGraph();
    updateHistoryButtons();
    showToast('Undo berhasil');
    return true;
  }
  return false;
}

function performGlobalRedo() {
  if (globalRedoStack.length > 0) {
    const cur = captureCitySnapshot();
    const next = globalRedoStack.pop();
    globalUndoStack.push(cur);
    if (applyCitySnapshot(next)) {
      showToast('Redo berhasil');
      return true;
    }
  }
  if (roadGraph.redo()) {
    clearSelection();
    rebuildLaneGraph();
    updateHistoryButtons();
    showToast('Redo berhasil');
    return true;
  }
  return false;
}

// Active touch points for simultaneous 2-finger pinch-to-zoom & pan
const activeTouches = new Map();
let lastPinchDist = null;
let lastPinchCenter = null;
let toastTimer = null;

// ==================== DOM References ====================
const el = {
  parallaxStage: document.getElementById('parallax-stage'),
  startModal: document.getElementById('start-modal'),
  startViewMenu: document.getElementById('start-view-menu'),
  startViewNew: document.getElementById('start-view-new'),
  startViewSettings: document.getElementById('start-view-settings'),
  startViewGuide: document.getElementById('start-view-guide'),
  startViewLoading: document.getElementById('start-view-loading'),
  bootBarWrap: document.getElementById('boot-bar-wrap'),
  bootBarFill: document.getElementById('boot-bar-fill'),
  bootBarText: document.getElementById('boot-bar-text'),
  menuActionsList: document.getElementById('menu-actions-list'),
  btnMenuNew: document.getElementById('btn-menu-new'),
  btnMenuSettings: document.getElementById('btn-menu-settings'),
  btnMenuGuide: document.getElementById('btn-menu-guide'),
  btnBackFromNew: document.getElementById('btn-back-from-new'),
  btnBackFromSettings: document.getElementById('btn-back-from-settings'),
  btnBackFromGuide: document.getElementById('btn-back-from-guide'),
  btnCloseRegionSub: document.getElementById('btn-close-region-sub'),
  loadGameMeta: document.getElementById('load-game-meta'),
  setGrid: document.getElementById('set-grid'),
  setContours: document.getElementById('set-contours'),
  setHeatmap: document.getElementById('set-heatmap'),
  setParallax: document.getElementById('set-parallax'),
  setSpeedGroup: document.getElementById('set-speed-group'),
  btnResetSave: document.getElementById('btn-reset-save'),

  splashSubtitle: document.getElementById('splash-subtitle'),
  splashProgressBar: document.getElementById('splash-progress-bar'),
  splashStatusText: document.getElementById('splash-status-text'),
  splashPct: document.getElementById('splash-pct'),
  splashTip: document.getElementById('splash-tip'),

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
  statPopulation: document.getElementById('stat-population'),
  statHappiness: document.getElementById('stat-happiness'),
  statBudget: document.getElementById('stat-budget'),
  statIncome: document.getElementById('stat-income'),
  trafficLevelGroup: document.getElementById('traffic-level-group'),
  rciBarR: document.getElementById('rci-bar-r'),
  rciBarC: document.getElementById('rci-bar-c'),
  rciBarI: document.getElementById('rci-bar-i'),
  statRoadLen: document.getElementById('stat-road-len'),
  statFps: document.getElementById('stat-fps'),
  btnUndo: document.getElementById('btn-undo'),
  btnRedo: document.getElementById('btn-redo'),
  btnSave: document.getElementById('btn-save'),
  btnLoad: document.getElementById('btn-load'),
  btnGrid: document.getElementById('btn-grid'),
  btnContours: document.getElementById('btn-contours'),
  btnContoursMobile: document.getElementById('btn-contours-mobile'),
  btnMoreMenu: document.getElementById('btn-more-menu'),
  moreMenuPop: document.getElementById('more-menu-pop'),
  btnClearRoads: document.getElementById('btn-clear-roads'),
  btnResetVehicles: document.getElementById('btn-reset-vehicles'),
  btnResetVehiclesHud: document.getElementById('btn-reset-vehicles-hud'),
  btnTimeOfDay: document.getElementById('btn-time-of-day'),

  toolDock: document.getElementById('tool-dock'),
  modeTools: document.getElementById('mode-tools'),
  roadTypeStrip: document.getElementById('road-type-strip'),
  zoneBrushStrip: document.getElementById('zone-brush-strip'),
  serviceBrushStrip: document.getElementById('service-brush-strip'),
  decorBrushStrip: document.getElementById('decor-brush-strip'),
  terrainBrushStrip: document.getElementById('terrain-brush-strip'),
  slipOptionsStrip: document.getElementById('slip-options-strip'),
  btnRotateInterchange: document.getElementById('btn-rotate-interchange'),
  btnFinishRoad: document.getElementById('btn-finish-road'),
  btnToggleProps: document.getElementById('btn-toggle-props'),
  btnHeatmap: document.getElementById('btn-heatmap'),
  btnParallel: document.getElementById('btn-parallel'),
  btnElevDown: document.getElementById('btn-elev-down'),
  btnElevUp: document.getElementById('btn-elev-up'),
  dockElevBadge: document.getElementById('dock-elev-badge'),

  propsPanel: document.getElementById('props-panel'),
  propsTitle: document.getElementById('props-title'),
  propsBody: document.getElementById('props-body'),
  btnPropsCollapse: document.getElementById('btn-props-collapse'),
  propsRoadSection: document.getElementById('props-road-section'),
  propsRoundaboutSection: document.getElementById('props-roundabout-section'),
  propsZoneSection: document.getElementById('props-zone-section'),
  propZoneTypeGroup: document.getElementById('prop-zone-type-group'),
  propZoneDensityRow: document.getElementById('prop-zone-density-row'),
  propZoneDensityGroup: document.getElementById('prop-zone-density-group'),
  parkBuilderBlock: document.getElementById('park-builder-block'),
  parkPropGrid: document.getElementById('park-prop-grid'),
  btnParkAutofill: document.getElementById('btn-park-autofill'),
  propZoneMeta: document.getElementById('prop-zone-meta'),
  btnDeleteZone: document.getElementById('btn-delete-zone'),
  propsNodeSection: document.getElementById('props-node-section'),
  propRoadType: document.getElementById('prop-road-type'),
  propLanesVal: document.getElementById('prop-lanes-val'),
  laneQuickChips: document.getElementById('lane-quick-chips'),
  propDirGroup: document.getElementById('prop-dir-group'),
  propElevGroup: document.getElementById('prop-elev-group'),
  propMedian: document.getElementById('prop-median'),
  propMedianStyleRow: document.getElementById('prop-median-style-row'),
  propMedianStyleGroup: document.getElementById('prop-median-style-group'),
  propSidewalk: document.getElementById('prop-sidewalk'),
  propShoulder: document.getElementById('prop-shoulder'),
  propBarrier: document.getElementById('prop-barrier'),
  laneDirEditor: document.getElementById('lane-dir-editor'),
  propWidthVal: document.getElementById('prop-width-val'),
  selectedSegActions: document.getElementById('selected-seg-actions'),
  btnFlipSeg: document.getElementById('btn-flip-seg'),
  btnDeleteSeg: document.getElementById('btn-delete-seg'),

  propRbRadius: document.getElementById('prop-rb-radius'),
  propRbIsland: document.getElementById('prop-rb-island'),
  propRbLanes: document.getElementById('prop-rb-lanes'),
  propRbLw: document.getElementById('prop-rb-lw'),
  propRbPresetGroup: document.getElementById('prop-rb-preset-group'),
  propRbShapeGroup: document.getElementById('prop-rb-shape-group'),
  rbOvalRow: document.getElementById('rb-oval-row'),
  propRbAr: document.getElementById('prop-rb-ar'),
  propRbKerbGroup: document.getElementById('prop-rb-kerb-group'),
  propRbMarkGroup: document.getElementById('prop-rb-mark-group'),
  propRbZebra: document.getElementById('prop-rb-zebra'),
  rbArmsBlock: document.getElementById('rb-arms-block'),
  rbArmsCount: document.getElementById('rb-arms-count'),
  rbArmsList: document.getElementById('rb-arms-list'),
  rbSelectedActions: document.getElementById('rb-selected-actions'),
  btnDeleteRb: document.getElementById('btn-delete-rb'),
  rbHelpText: document.getElementById('rb-help-text'),
  nodeDegreeVal: document.getElementById('node-degree-val'),
  propSignalModeGroup: document.getElementById('prop-signal-mode-group'),
  autoSignalRow: document.getElementById('auto-signal-row'),
  propGreenSec: document.getElementById('prop-green-sec'),
  manualPhaseRow: document.getElementById('manual-phase-row'),
  manualPhaseChips: document.getElementById('manual-phase-chips'),
  btnNextPhase: document.getElementById('btn-next-phase'),
  propNodeSignalToggle: document.getElementById('prop-node-signal-toggle'),
  propNodeYellowBox: document.getElementById('prop-node-yellowbox'),
  propNodeZebra: document.getElementById('prop-node-zebra'),
  propNodeLtor: document.getElementById('prop-node-ltor'),
  propNodeTurns: document.getElementById('prop-node-turns'),
  propNodeElev: document.getElementById('prop-node-elev'),
  btnDeleteNode: document.getElementById('btn-delete-node'),

  sideToolCapsule: document.getElementById('side-tool-capsule'),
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
  sim.rebuildRailCrossings();
  zoneManager.syncWithRoads(roadGraph, currentTerrain);
  updateHistoryButtons();
}

function syncDockElevation() {
  if (!el.dockElevBadge) return;
  const v = Math.round(uiState.buildConfig.elevation || 0);
  const meters = v * 5.5;
  el.dockElevBadge.textContent = v === 0 ? '0m' : `${v > 0 ? '+' : ''}${Number.isInteger(meters) ? meters : meters.toFixed(1)}m`;
  el.dockElevBadge.classList.toggle('elev-up', v > 0);
  el.dockElevBadge.classList.toggle('elev-down', v < 0);
  if (typeof updateRoadSettingsLabel === 'function') updateRoadSettingsLabel();
}

function updateHistoryButtons() {
  if (el.btnUndo) el.btnUndo.disabled = globalUndoStack.length === 0 && roadGraph.undoStack.length === 0;
  if (el.btnRedo) el.btnRedo.disabled = globalRedoStack.length === 0 && roadGraph.redoStack.length === 0;
}

function finishRoadChain() {
  if (uiState.tool === 'zone' && uiState.zonePolyPoints.length >= 3) {
    const res = zoneManager.addZone(
      {
        type: uiState.zoneBrush === 'erase' ? 'residential' : uiState.zoneBrush,
        shape: 'polygon',
        polygon: uiState.zonePolyPoints,
        density: uiState.zoneDensity,
      },
      roadGraph,
      currentTerrain
    );
    if (res.ok) {
      showToast(`Kawasan Poligon ${ZONE_TYPES[res.zone.type]?.name || 'Zona'} dibuat!`);
    } else if (res.reason) {
      showToast(`⚠ ${res.reason}`, 1900);
    }
  }
  uiState.buildStart = null;
  uiState.curveStage = 0;
  uiState.curveCtrl = null;
  uiState.slipCtrl = null;
  uiState.slipStartAnchor = null;
  uiState.slipValidation = null;
  uiState.zoneDragStart = null;
  uiState.zonePolyPoints = [];
  uiState.snappedAngleDeg = null;
  updateBuildHint();
}

function updateBuildHint() {
  if (el.btnFinishRoad) {
    el.btnFinishRoad.classList.toggle(
      'hidden',
      !(uiState.buildStart || uiState.slipStartAnchor || uiState.zonePolyPoints.length >= 3)
    );
  }
  const zoneNames = {
    residential: 'Penduduk',
    commercial: 'Komersil',
    industrial: 'Industri',
    park: 'Taman',
    parking_lot: 'Lahan Parkir',
    erase: 'Hapus Zona',
  };
  const hints = {
    select: uiState.selectedZoneId
      ? 'Edit Kawasan: Tarik sudut untuk ubah ukuran · Tarik badan untuk geser · Gunakan panel kanan'
      : 'Klik jalan, simpul, atau kawasan/taman untuk edit · Tarik untuk geser',
    straight: (() => {
      const rt = ROAD_TYPES[uiState.buildConfig.type];
      const costTxt = rt ? ` · ${formatRupiah(rt.buildCost)}/m (rawat ${formatRupiah(rt.maintenance)}/m)` : '';
      return uiState.buildStart
        ? `Klik tujuan jalan${uiState.parallelMode ? ' kembar' : ''}${costTxt} · Klik kanan / "Selesai"`
        : `Klik atau tarik untuk bangun jalan lurus${uiState.parallelMode ? ' (Paralel ×2)' : ''}${costTxt}`;
    })(),
    curve: (() => {
      const rt = ROAD_TYPES[uiState.buildConfig.type];
      const costTxt = rt ? ` · ${formatRupiah(rt.buildCost)}/m` : '';
      return uiState.curveStage === 0
        ? `Klik titik awal jalan lengkung${uiState.parallelMode ? ' (Paralel ×2)' : ''}${costTxt}`
        : uiState.curveStage === 1
          ? 'Klik titik lengkungan · Klik kanan / "Selesai" untuk batal'
          : 'Klik titik akhir jalan lengkung · Klik kanan / "Selesai" untuk batal';
    })(),
    slip: uiState.slipStartAnchor
      ? 'Pilih End Anchor pada lajur tujuan · Klik kanan / "Selesai" batal'
      : 'Slip Anchor: Klik lajur jalan untuk pasang Start Node (mendukung banyak slip road di 1 ruas!)',
    roundabout: 'Klik area peta untuk menempatkan bundaran',
    decor: (() => {
      if (uiState.decorBrush === 'erase') return 'Klik dekorasi jalan (atau simpang) yang ingin dihapus';
      const dSpec = ROAD_DECOR_TYPES[uiState.decorBrush] || ROAD_DECOR_TYPES.traffic_light;
      return `Dekorasi Jalan · ${dSpec.name}: Klik pada ruas jalan atau persimpangan untuk memasang`;
    })(),
    terrain: (() => {
      const r = uiState.terrainBrushRadius || 28;
      if (uiState.terrainBrush === 'erase') return `Reset Medan (${r}m): Klik atau seret untuk mengembalikan lahan asli`;
      const tSpec = TERRAIN_BRUSH_TYPES[uiState.terrainBrush] || TERRAIN_BRUSH_TYPES.grass;
      return `Medan · ${tSpec.name} (${r}m): Klik atau tahan & seret untuk mengubah permukaan tanah`;
    })(),
    zone: (() => {
      if (uiState.zoneBrush === 'erase') return 'Klik bangunan, taman, pohon RTH, atau halte yang ingin dihapus';
      if (uiState.zoneBrush === 'nature') {
        const nSpec = FREE_NATURE_TYPES[uiState.natureBrush] || FREE_NATURE_TYPES.tree_shade;
        return `RTH · ${nSpec.name}: Klik bebas di mana saja dalam peta untuk menambah ruang terbuka hijau`;
      }
      if (uiState.zoneBrush === 'landmark') {
        const lmSpec = LANDMARK_TYPES[uiState.landmarkBrush] || LANDMARK_TYPES.tugu_jogja;
        return `Landmark · ${lmSpec.name} (${lmSpec.sizeLabel}): Klik tengah bundaran (snap otomatis) atau lahan darat bebas`;
      }
      if (uiState.zoneBrush === 'busstop') return 'Halte Bus Sudirman (TransJabodetabek): Klik tepi jalan untuk pasang Halte & marka merah BUS STOP';
      if (uiState.zoneBrush === 'ojol') return 'Pangkalan Ojol: Klik tepi jalan untuk pasang Shelter & zona drop-off Ojek Online';
      if (uiState.zoneBrush === 'pakogah') return 'Pak Ogah: Klik pertigaan/perempatan tanpa lampu lalin untuk menugaskan pengatur simpang';
      if (uiState.zoneBrush === 'tollgate') return 'Gerbang Tol Otomatis (GTO): Klik pada ruas Jalan Tol (Elevasi 0) untuk pasang gerbang e-Toll';
      if (uiState.zoneBrush === 'polantas') return 'Pos Polantas: Klik tepi jalan (radius 75m menertibkan Angkot ngetem & optimalkan lampu lalin)';
      const bSpec = getBuildingSpec(uiState.zoneBrush, uiState.zoneDensity);
      const bLabel = bSpec ? `${bSpec.name} (${bSpec.sizeLabel} · ${bSpec.width}×${bSpec.depth}m)` : zoneNames[uiState.zoneBrush];
      return `${bLabel}: Klik di tepi jalan untuk menempatkan ${uiState.zoneBrush === 'park' ? 'taman' : 'bangunan'} terhubung jalan`;
    })(),
    service: (() => {
      if (uiState.serviceBrush === 'erase') return 'Klik bangunan layanan yang ingin dihapus';
      const srv = SERVICE_TYPES[uiState.serviceBrush] || SERVICE_TYPES.hospital;
      const rangeTxt = srv.mapWide ? 'Seluruh Peta' : `Jangkauan ${srv.radius}m`;
      return `${srv.name} (${rangeTxt}): Klik tepi jalan agar seluruh zona Penduduk tercakup & warga tidak protes!`;
    })(),
    upgrade: (() => {
      const rt = ROAD_TYPES[uiState.buildConfig.type];
      const costTxt = rt ? ` · rawat ${formatRupiah(rt.maintenance)}/m` : '';
      return `Klik ruas jalan untuk upgrade ke ${(rt?.name || 'Jalan')} (${uiState.buildConfig.lanes} lajur${costTxt})`;
    })(),
    delete: 'Klik ruas jalan, slip road, kawasan, atau simpul untuk menghapus',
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
  // Sumatra
  [[95.3, 5.5], [97.4, 5.2], [98.8, 3.6], [100.3, 2.2], [102.2, 1.4], [103.8, -0.4], [104.8, -1.9], [105.9, -3.5], [105.7, -5.8], [104.4, -5.8], [102.3, -3.8], [100.4, -1.2], [98.6, 1.5], [96.6, 3.6]],
  // Java
  [[105.3, -6.7], [106.8, -6.1], [108.6, -6.7], [110.4, -6.9], [112.7, -7.1], [114.4, -7.8], [114.3, -8.6], [112.4, -8.3], [110.2, -8.0], [107.8, -7.7], [105.8, -7.0]],
  // Madura
  [[112.7, -7.0], [114.0, -6.9], [114.1, -7.2], [112.8, -7.2]],
  // Bali
  [[114.5, -8.2], [115.2, -8.1], [115.7, -8.4], [115.4, -8.8], [114.6, -8.4]],
  // Lombok & Sumbawa
  [[115.9, -8.3], [116.7, -8.4], [116.5, -8.9], [115.9, -8.8]],
  [[116.8, -8.4], [118.2, -8.2], [119.1, -8.6], [118.8, -9.0], [117.1, -9.0]],
  // Flores & Sumba & Timor
  [[119.8, -8.5], [121.5, -8.4], [123.0, -8.3], [122.6, -8.8], [120.0, -8.9]],
  [[119.0, -9.4], [120.7, -9.6], [120.4, -10.2], [119.1, -9.7]],
  [[123.5, -10.2], [125.5, -9.0], [127.2, -8.4], [126.8, -8.9], [124.2, -10.3]],
  // Kalimantan
  [[109.0, 1.3], [110.6, 1.5], [113.0, 1.4], [115.6, 3.2], [117.8, 4.1], [118.8, 1.6], [117.7, -0.8], [116.5, -2.5], [116.0, -3.9], [114.6, -3.5], [112.0, -3.3], [110.2, -2.8], [109.0, -0.5]],
  // Sulawesi (distinctive K-shape)
  [[118.8, -5.5], [119.5, -3.6], [119.8, -1.2], [120.5, 0.8], [122.8, 1.1], [125.1, 1.6], [124.8, 0.8], [122.4, 0.3], [120.9, -0.8], [123.1, -0.7], [123.4, -1.3], [121.6, -1.8], [122.6, -3.8], [122.3, -4.9], [121.4, -4.4], [121.1, -2.6], [120.3, -3.3], [120.4, -5.6]],
  // Halmahera & Seram (Maluku)
  [[127.5, 1.6], [128.6, 1.4], [128.9, 0.3], [128.1, -0.9], [127.5, 0.3]],
  [[128.0, -3.0], [130.6, -3.3], [130.7, -3.8], [128.1, -3.5]],
  // Papua
  [[130.8, -1.2], [132.4, -0.8], [134.1, -1.6], [134.6, -2.8], [136.5, -2.0], [138.8, -2.4], [140.9, -2.6], [141.0, -8.9], [138.8, -8.3], [137.8, -5.9], [135.4, -4.5], [133.4, -3.7], [132.2, -2.4], [130.9, -1.8]],
];

function drawPickerMap() {
  const pc = el.pickerCanvas;
  const ctx = pc.getContext('2d');
  const w = pc.width;
  const h = pc.height;

  const lonToX = (lon) => ((lon - 94) / (142.5 - 94)) * w;
  const latToY = (lat) => ((7 - lat) / (7 - -11.5)) * h;

  // OSM-inspired sea gradient
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, '#8cc5de');
  grad.addColorStop(1, '#6faec9');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Subtle graticule lines
  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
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

  // Smooth Indonesian islands
  for (const poly of INDONESIA_ISLANDS) {
    const pts = poly.map(([lon, lat]) => ({ x: lonToX(lon), y: latToY(lat) }));
    const n = pts.length;
    ctx.beginPath();
    ctx.moveTo((pts[n - 1].x + pts[0].x) * 0.5, (pts[n - 1].y + pts[0].y) * 0.5);
    for (let i = 0; i < n; i++) {
      const cur = pts[i];
      const next = pts[(i + 1) % n];
      ctx.quadraticCurveTo(cur.x, cur.y, (cur.x + next.x) * 0.5, (cur.y + next.y) * 0.5);
    }
    ctx.closePath();
    ctx.fillStyle = '#cbe0b7';
    ctx.fill();
    ctx.strokeStyle = '#629ab5';
    ctx.lineWidth = 1.4;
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

  refreshLoadGameButton();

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
          osmQuery: item.osmQuery || item.fullName || item.name,
          lat: item.lat,
          lon: item.lon,
          biome: item.biome,
          geojson: item.geojson || null,
          boundingbox: item.boundingbox || null,
          size: Number(el.areaSizeSelect.value) || 3400,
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

  // Unified Start Modal navigation (New Game, Load Game, Settings, Guide)
  if (el.btnMenuNew) el.btnMenuNew.addEventListener('click', () => setStartView('new'));
  if (el.btnMenuSettings) el.btnMenuSettings.addEventListener('click', () => {
    syncSettingsControls();
    setStartView('settings');
  });
  if (el.btnMenuGuide) el.btnMenuGuide.addEventListener('click', () => setStartView('guide'));
  if (el.btnBackFromNew) el.btnBackFromNew.addEventListener('click', () => setStartView('menu'));
  if (el.btnBackFromSettings) el.btnBackFromSettings.addEventListener('click', () => setStartView('menu'));
  if (el.btnBackFromGuide) el.btnBackFromGuide.addEventListener('click', () => setStartView('menu'));

  const closeStartOverlay = () => {
    el.regionOverlay.classList.add('hidden');
    setParallaxActive(false);
  };
  el.btnCloseRegion.addEventListener('click', closeStartOverlay);
  if (el.btnCloseRegionSub) el.btnCloseRegionSub.addEventListener('click', closeStartOverlay);

  // Settings view live controls
  if (el.setGrid) {
    el.setGrid.addEventListener('change', () => {
      uiState.showGrid = el.setGrid.checked;
      el.btnGrid.classList.toggle('active', uiState.showGrid);
    });
  }
  if (el.setContours) {
    el.setContours.addEventListener('change', () => {
      renderer.showContours = el.setContours.checked;
      renderer.invalidateTerrain();
      el.btnContours.classList.toggle('active', renderer.showContours);
    });
  }
  if (el.setHeatmap) {
    el.setHeatmap.addEventListener('change', () => {
      uiState.showHeatmap = el.setHeatmap.checked;
      if (el.btnHeatmap) el.btnHeatmap.classList.toggle('active', uiState.showHeatmap);
    });
  }
  if (el.setParallax) {
    el.setParallax.addEventListener('change', () => {
      parallaxEnabledPref = el.setParallax.checked;
      setParallaxActive(parallaxEnabledPref && !el.regionOverlay.classList.contains('hidden'));
    });
  }
  if (el.setSpeedGroup) {
    el.setSpeedGroup.querySelectorAll('button[data-speed]').forEach((b) => {
      b.addEventListener('click', () => {
        const sp = Number(b.dataset.speed) || 1;
        sim.simSpeed = sp;
        el.setSpeedGroup.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
        const hudMap = { 0: 'btn-sim-pause', 1: 'btn-sim-1x', 2: 'btn-sim-2x', 4: 'btn-sim-4x' };
        Object.values(hudMap).forEach((id) => {
          const btn = document.getElementById(id);
          if (btn) btn.classList.toggle('active', id === hudMap[sp]);
        });
      });
    });
  }
  if (el.btnResetSave) {
    el.btnResetSave.addEventListener('click', async () => {
      const signedIn = Boolean(getCurrentUser());
      if (!hasSavedGame() && !signedIn) {
        showToast('Tidak ada data simpanan.');
        return;
      }
      if (window.confirm(signedIn ? 'Hapus data simpanan peta lokal & Cloud?' : 'Hapus data simpanan peta & jalan lokal?')) {
        clearSavedGame();
        if (signedIn) await deleteCloudMap();
        refreshLoadGameButton();
        showToast(signedIn ? 'Simpanan lokal & Cloud dihapus.' : 'Simpanan lokal dihapus.');
      }
    });
  }

  el.btnLoadRegion.addEventListener('click', () => enterGameWithRegion(selectedRegion));
  el.btnContinueSaved.addEventListener('click', () => {
    if (!hasSavedGame() && !getCurrentUser()) {
      showToast('Belum ada simpanan permainan. Pilih New Game untuk mulai.');
      return;
    }
    restoreSavedGame();
  });

  drawPickerMap();
}

// ==================== City Economy & Traffic Level ====================
const SERVICE_MAINT_COST = {
  worship: 250000,
  sports_small: 300000,
  school: 450000,
  police: 600000,
  fire: 650000,
  sports_large: 800000,
  hospital: 950000,
  pln: 900000,
  pdam: 850000,
  cityhall: 950000,
  spbu_pertamina: 400000,
  spbu_shell: 420000,
  spbu_vivo: 400000,
};

function computeCityEconomy() {
  const pop = zoneManager.stats.population || 0;
  const happiness = zoneManager.stats.happiness ?? 100;
  const moodFactor = 0.7 + 0.8 * (happiness / 100);

  let commCount = 0;
  let indCount = 0;
  let tollGateCount = 0;
  let spbuBaseIncome = 0;
  let spbuBaseRestock = 0;
  let serviceMaint = 0;
  if (zoneManager.zones) {
    for (const z of zoneManager.zones.values()) {
      if (z.type === 'commercial') commCount += Math.max(1, z.level || 1);
      else if (z.type === 'industrial') indCount += Math.max(1, z.level || 1);
      else if (z.type === 'tollgate') tollGateCount += 1;
      else if (z.type === 'spbu_pertamina' || z.type === 'spbu_shell' || z.type === 'spbu_vivo') {
        // Pemasukan penjualan BBM & pengeluaran stok ulang tangki BBM
        const isShell = z.type === 'spbu_shell';
        spbuBaseIncome += isShell ? 2950000 : 2650000;
        spbuBaseRestock += isShell ? 1320000 : 1150000;
        serviceMaint += SERVICE_MAINT_COST[z.type] ?? 400000;
      } else if (isServiceType(z.type)) {
        serviceMaint += SERVICE_MAINT_COST[z.type] ?? 500000;
      }
    }
  }

  const recentRefuels = Math.min(40, sim && sim.stats ? (sim.stats.spbuRefuels || 0) : 0);
  const spbuIncome = spbuBaseIncome > 0 ? Math.round(spbuBaseIncome + recentRefuels * 140000) : 0;
  const spbuRestockCost = spbuBaseRestock > 0 ? Math.round(spbuBaseRestock + recentRefuels * 62000) : 0;

  const taxIncome = Math.round((pop * 65000 + commCount * 2800000 + indCount * 3500000) * moodFactor);
  // Dana perimbangan awal ala SimCity 4 / TheoTown agar kota kecil tidak langsung minus
  const earlyGrant = pop < 500 ? Math.round(3000000 * (1 - pop / 500)) : 0;

  let roadMaint = 0;
  let tollLen = 0;
  for (const seg of roadGraph.segments.values()) {
    if (seg.isGateway) continue;
    const n0 = roadGraph.nodes.get(seg.n0);
    const n1 = roadGraph.nodes.get(seg.n1);
    if (!n0 || !n1) continue;
    const len = seg.ctrl ? quadLength(n0, seg.ctrl, n1) : dist(n0.x, n0.y, n1.x, n1.y);
    if (seg.type === 'toll') tollLen += len;
    if (uiState.hasStartedBuilding) {
      const rt = ROAD_TYPES[seg.type];
      const rate = rt && typeof rt.maintenance === 'number' ? rt.maintenance : 2400;
      roadMaint += len * rate;
    }
  }
  roadMaint = Math.round(roadMaint);

  const tollIncome = uiState.hasStartedBuilding
    ? Math.round(tollGateCount * 1500000 + tollLen * 22000)
    : 0;
  const totalServiceMaint = uiState.hasStartedBuilding ? Math.round(serviceMaint + spbuRestockCost) : 0;
  const totalIncome = taxIncome + earlyGrant + tollIncome + spbuIncome;
  const rawNet = totalIncome - roadMaint - totalServiceMaint;
  const netIncome = uiState.hasStartedBuilding ? rawNet : Math.max(0, rawNet);

  uiState.incomeTax = taxIncome;
  uiState.incomeOther = earlyGrant + tollIncome + spbuIncome;
  uiState.incomeSpbu = spbuIncome;
  uiState.costSpbuRestock = spbuRestockCost;
  uiState.maintenanceRoad = roadMaint;
  uiState.maintenanceService = totalServiceMaint;
  uiState.netIncome = netIncome;
  return { taxIncome, tollIncome, spbuIncome, spbuRestockCost, earlyGrant, roadMaint, serviceMaint: totalServiceMaint, netIncome };
}

function updateEconomyHUD() {
  if (el.statBudget) {
    el.statBudget.textContent = formatRupiah(uiState.budget);
    el.statBudget.style.color = uiState.budget < 0 ? '#dc2626' : '#0f766e';
  }
  if (el.statIncome) {
    const net = uiState.netIncome || 0;
    el.statIncome.textContent = `${net >= 0 ? '+' : '-'}${formatRupiah(Math.abs(net))}`;
    el.statIncome.classList.toggle('neg', net < 0);
  }
}

function updateRciStatsModal() {
  const modal = document.getElementById('rci-stats-modal');
  if (!modal || modal.classList.contains('hidden')) return;

  const counts = {
    residential: [0, 0, 0],
    commercial: [0, 0, 0],
    industrial: [0, 0, 0],
  };
  if (zoneManager.zones) {
    for (const z of zoneManager.zones.values()) {
      const arr = counts[z.type];
      if (!arr) continue;
      const lvlIdx = Math.max(0, Math.min(2, (z.level || 1) - 1));
      arr[lvlIdx]++;
    }
  }
  const rTotal = counts.residential[0] + counts.residential[1] + counts.residential[2];
  const cTotal = counts.commercial[0] + counts.commercial[1] + counts.commercial[2];
  const iTotal = counts.industrial[0] + counts.industrial[1] + counts.industrial[2];

  const d = zoneManager.stats.demand || { R: 0.4, C: 0, I: 0.1 };
  const pct = (v) => `${Math.round(Math.max(0, Math.min(100, (v + 1) * 50)))}%`;

  const setTxt = (id, val) => {
    const node = document.getElementById(id);
    if (node) node.textContent = val;
  };
  setTxt('rci-modal-dem-r', pct(d.R));
  setTxt('rci-modal-dem-c', pct(d.C));
  setTxt('rci-modal-dem-i', pct(d.I));
  setTxt('rci-modal-pop', `${(zoneManager.stats.population || 0).toLocaleString('id-ID')} jiwa`);
  setTxt('rci-modal-r-meta', `${rTotal} bangunan (Lv1: ${counts.residential[0]} · Lv2: ${counts.residential[1]} · Lv3: ${counts.residential[2]})`);
  setTxt('rci-modal-c-count', `${cTotal} unit`);
  setTxt('rci-modal-c-meta', `Lv1: ${counts.commercial[0]} · Lv2: ${counts.commercial[1]} · Lv3: ${counts.commercial[2]}`);
  setTxt('rci-modal-i-count', `${iTotal} unit`);
  setTxt('rci-modal-i-meta', `Lv1: ${counts.industrial[0]} · Lv2: ${counts.industrial[1]} · Lv3: ${counts.industrial[2]}`);

  const spbuIn = uiState.incomeSpbu || 0;
  const spbuOut = uiState.costSpbuRestock || 0;
  const otherExSpbu = Math.max(0, (uiState.incomeOther || 0) - spbuIn);
  const maintExSpbu = Math.max(0, (uiState.maintenanceRoad || 0) + (uiState.maintenanceService || 0) - spbuOut);
  setTxt('rci-modal-budget', formatRupiah(uiState.budget));
  setTxt('rci-modal-tax', `+${formatRupiah(uiState.incomeTax || 0)}`);
  setTxt('rci-modal-other', `+${formatRupiah(otherExSpbu)}`);
  setTxt('rci-modal-spbu-in', `+${formatRupiah(spbuIn)}`);
  setTxt('rci-modal-spbu-out', `-${formatRupiah(spbuOut)}`);
  setTxt('rci-modal-maint', `-${formatRupiah(maintExSpbu)}`);
  const netEl = document.getElementById('rci-modal-net');
  if (netEl) {
    const net = uiState.netIncome || 0;
    netEl.textContent = `${net >= 0 ? '+' : '-'}${formatRupiah(Math.abs(net))}`;
    netEl.className = net >= 0 ? 'pos' : 'neg';
  }
}

function trySpendRoadBuild(lengthMeters, roadTypeId) {
  const rt = ROAD_TYPES[roadTypeId] || ROAD_TYPES.local;
  const cost = Math.round(Math.max(8, lengthMeters) * (rt.buildCost || 400000));
  if (uiState.budget < cost) {
    showToast(`⚠ Anggaran tidak cukup! Butuh ${formatRupiah(cost)} (Sisa: ${formatRupiah(uiState.budget)})`, 2600);
    return false;
  }
  uiState.hasStartedBuilding = true;
  uiState.budget -= cost;
  computeCityEconomy();
  updateEconomyHUD();
  return cost;
}

function refundRoadSegment(seg) {
  if (!seg) return 0;
  const n0 = roadGraph.nodes.get(seg.n0);
  const n1 = roadGraph.nodes.get(seg.n1);
  if (!n0 || !n1) return 0;
  const len = seg.ctrl ? quadLength(n0, seg.ctrl, n1) : dist(n0.x, n0.y, n1.x, n1.y);
  const rt = ROAD_TYPES[seg.type] || ROAD_TYPES.local;
  const refund = Math.round(len * (rt.buildCost || 400000) * 0.5);
  uiState.budget += refund;
  computeCityEconomy();
  updateEconomyHUD();
  return refund;
}

function setTrafficLevel(pct) {
  const val = TRAFFIC_LEVELS.includes(Number(pct)) ? Number(pct) : 100;
  uiState.trafficLevelPct = val;
  sim.trafficLevelPct = val;
  if (el.trafficLevelGroup) {
    for (const btn of el.trafficLevelGroup.querySelectorAll('[data-tlevel]')) {
      btn.classList.toggle('active', Number(btn.dataset.tlevel) === val);
    }
  }
}

// ==================== Default Differentiated Region Gateway Roads ====================
const REGION_GATEWAYS = {
  jakarta: [
    { name: 'Jakpus', angleDeg: -82, arrow: '↑', type: 'arterial', lanes: 4, median: true, len: 185 },
    { name: 'Jakbar', angleDeg: -168, arrow: '←', type: 'collector', lanes: 2, median: false, len: 155 },
    { name: 'Jaktim', angleDeg: 14, arrow: '→', type: 'toll', lanes: 4, median: true, len: 205 },
    { name: 'Depok', angleDeg: 96, arrow: '↓', type: 'avenue', lanes: 6, median: true, len: 175 },
  ],
  bandung: [
    { name: 'Lembang', angleDeg: -95, arrow: '↑', type: 'collector', lanes: 2, median: false, len: 145 },
    { name: 'Cimahi', angleDeg: 176, arrow: '←', type: 'toll', lanes: 4, median: true, len: 195 },
    { name: 'Cileunyi', angleDeg: -8, arrow: '→', type: 'arterial', lanes: 4, median: true, len: 180 },
    { name: 'Soreang', angleDeg: 88, arrow: '↓', type: 'local', lanes: 2, median: false, len: 140 },
  ],
  yogyakarta: [
    { name: 'Sleman', angleDeg: -90, arrow: '↑', type: 'arterial', lanes: 4, median: true, len: 175 },
    { name: 'Kulonprogo', angleDeg: 172, arrow: '←', type: 'collector', lanes: 2, median: false, len: 150 },
    { name: 'Klaten', angleDeg: 6, arrow: '→', type: 'avenue', lanes: 4, median: true, len: 180 },
    { name: 'Bantul', angleDeg: 94, arrow: '↓', type: 'local', lanes: 2, median: false, len: 145 },
  ],
  ubud: [
    { name: 'Kintamani', angleDeg: -88, arrow: '↑', type: 'local', lanes: 2, median: false, len: 135 },
    { name: 'Mengwi', angleDeg: 165, arrow: '←', type: 'collector', lanes: 2, median: false, len: 150 },
    { name: 'Gianyar', angleDeg: 10, arrow: '→', type: 'arterial', lanes: 4, median: true, len: 165 },
    { name: 'Denpasar', angleDeg: 102, arrow: '↓', type: 'avenue', lanes: 4, median: true, len: 170 },
  ],
  surabaya: [
    { name: 'Gresik', angleDeg: -102, arrow: '↑', type: 'toll', lanes: 4, median: true, len: 195 },
    { name: 'Mojokerto', angleDeg: 174, arrow: '←', type: 'arterial', lanes: 4, median: true, len: 185 },
    { name: 'Madura', angleDeg: -16, arrow: '→', type: 'avenue', lanes: 4, median: true, len: 160 },
    { name: 'Sidoarjo', angleDeg: 92, arrow: '↓', type: 'collector', lanes: 2, median: false, len: 165 },
  ],
  semarang: [
    { name: 'Kendal', angleDeg: 175, arrow: '←', type: 'toll', lanes: 4, median: true, len: 190 },
    { name: 'Demak', angleDeg: 8, arrow: '→', type: 'arterial', lanes: 4, median: true, len: 175 },
    { name: 'Ungaran', angleDeg: 94, arrow: '↓', type: 'collector', lanes: 2, median: false, len: 155 },
    { name: 'Pelabuhan', angleDeg: -88, arrow: '↑', type: 'avenue', lanes: 4, median: true, len: 145 },
  ],
  makassar: [
    { name: 'Maros', angleDeg: -84, arrow: '↑', type: 'toll', lanes: 4, median: true, len: 185 },
    { name: 'Gowa', angleDeg: 100, arrow: '↓', type: 'arterial', lanes: 4, median: true, len: 175 },
    { name: 'Takalar', angleDeg: 148, arrow: '↙', type: 'collector', lanes: 2, median: false, len: 145 },
    { name: 'Pangkep', angleDeg: -14, arrow: '→', type: 'local', lanes: 2, median: false, len: 140 },
  ],
};

function intersectRayWithPolygon(ox, oy, dx, dy, poly) {
  let maxT = 0;
  if (!Array.isArray(poly) || poly.length < 3) return 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const denom = dx * vy - dy * vx;
    if (Math.abs(denom) < 1e-6) continue;
    const rx = a.x - ox;
    const ry = a.y - oy;
    const t = (rx * vy - ry * vx) / denom;
    const u = (rx * dy - ry * dx) / denom;
    if (t > 0 && u >= 0 && u <= 1 && t > maxT) {
      maxT = t;
    }
  }
  return maxT;
}

function generateRegionGatewayRoads(graph, terrain, region) {
  if (!graph || !terrain) return [];
  const halfSize = (terrain.size || 2400) * 0.5;
  const rid = (region && region.id) ? String(region.id).toLowerCase() : '';
  const nameLower = String(terrain.regionName || region?.name || '').toLowerCase();
  let key = rid;
  if (!REGION_GATEWAYS[key]) {
    if (nameLower.includes('jakarta')) key = 'jakarta';
    else if (nameLower.includes('bandung')) key = 'bandung';
    else if (nameLower.includes('yogya') || nameLower.includes('jogja')) key = 'yogyakarta';
    else if (nameLower.includes('ubud') || nameLower.includes('bali')) key = 'ubud';
    else if (nameLower.includes('surabaya')) key = 'surabaya';
    else if (nameLower.includes('semarang')) key = 'semarang';
    else if (nameLower.includes('makassar')) key = 'makassar';
  }
  const templates = REGION_GATEWAYS[key] || [
    { name: 'Utara', angleDeg: -86, arrow: '↑', type: 'arterial', lanes: 4, median: true, len: 165 },
    { name: 'Barat', angleDeg: 174, arrow: '←', type: 'collector', lanes: 2, median: false, len: 150 },
    { name: 'Timur', angleDeg: 6, arrow: '→', type: 'toll', lanes: 4, median: true, len: 180 },
    { name: 'Selatan', angleDeg: 94, arrow: '↓', type: 'avenue', lanes: 4, median: true, len: 160 },
  ];

  const polys = Array.isArray(terrain.boundaryPolygons) && terrain.boundaryPolygons.length > 0
    ? terrain.boundaryPolygons
    : null;

  const gatewayLabels = [];
  for (const gw of templates) {
    const rad = (gw.angleDeg * Math.PI) / 180;
    const dx = Math.cos(rad);
    const dy = Math.sin(rad);

    let maxT = 0;
    if (polys) {
      for (const poly of polys) {
        const t = intersectRayWithPolygon(0, 0, dx, dy, poly);
        if (t > maxT) maxT = t;
      }
    }
    if (maxT < 220) {
      // Fallback rectangular world edge distance
      const tx = Math.abs(dx) > 1e-4 ? (halfSize * 0.92) / Math.abs(dx) : Infinity;
      const ty = Math.abs(dy) > 1e-4 ? (halfSize * 0.92) / Math.abs(dy) : Infinity;
      maxT = Math.min(tx, ty);
    }

    const borderX = dx * maxT;
    const borderY = dy * maxT;
    const insideLen = Math.min(gw.len || 165, Math.max(110, maxT * 0.24));
    const maxOutsideR = halfSize * 0.985;
    const desiredOuterR = maxT + 56;
    const outerR = Math.max(maxT + 28, Math.min(desiredOuterR, maxOutsideR / Math.max(0.25, Math.max(Math.abs(dx), Math.abs(dy)))));
    let innerR = Math.max(140, maxT - insideLen);

    let ox = dx * outerR;
    let oy = dy * outerR;
    let ix = dx * innerR;
    let iy = dy * innerR;

    // Keep the playable inner end clear of deep water and inside the region boundary
    if (isPointInWater && isPointInWater(ix, iy, terrain)) {
      for (let shift = 28; shift <= 140; shift += 28) {
        const cx = dx * Math.max(120, innerR - shift);
        const cy = dy * Math.max(120, innerR - shift);
        if (!isPointInWater(cx, cy, terrain) && isPointInBoundary(cx, cy, terrain)) {
          ix = cx;
          iy = cy;
          innerR = Math.max(120, innerR - shift);
          break;
        }
      }
    }
    if (!isPointInBoundary(ix, iy, terrain)) {
      for (let shift = 24; shift <= 180; shift += 24) {
        const cx = dx * Math.max(100, innerR - shift);
        const cy = dy * Math.max(100, innerR - shift);
        if (isPointInBoundary(cx, cy, terrain)) {
          ix = cx;
          iy = cy;
          break;
        }
      }
    }
    if (!isPointInBoundary(ix, iy, terrain)) {
      continue;
    }

    const rt = ROAD_TYPES[gw.type] || ROAD_TYPES.arterial;
    const cfg = {
      type: gw.type,
      lanes: gw.lanes || rt.lanes || 2,
      direction: 'both',
      laneDirs: defaultLaneDirs(gw.lanes || rt.lanes || 2, 'both'),
      median: gw.median ?? rt.median ?? false,
      medianStyle: gw.type === 'toll' ? 'concrete' : 'trees',
      sidewalk: gw.type !== 'toll',
      shoulder: gw.type === 'toll',
      barrier: gw.type === 'toll',
      elevation: 0,
      busway: false,
    };
    const spec = computeRoadGeometrySpec(cfg);

    const nOut = graph.addNode(ox, oy, 0);
    const nIn = graph.addNode(ix, iy, 0);
    const gwSegs = graph.insertSegmentWithIntersections(nOut.id, nIn.id, cfg);
    for (const s of gwSegs || []) {
      s.isGateway = true;
    }

    // Place badge just outside the solid soft-red region border
    const labelR = maxT + 38;
    gatewayLabels.push({
      x: dx * labelR,
      y: dy * labelR,
      cutX: ox,
      cutY: oy,
      borderX,
      borderY,
      dx,
      dy,
      width: (spec && spec.totalW) || 14,
      name: gw.name,
      arrow: gw.arrow || '↗',
      roadType: gw.type,
      roadLabel: rt.name,
    });
  }
  terrain.gatewayLabels = gatewayLabels;
  return gatewayLabels;
}

async function enterGameWithRegion(region, existingGraph = null, savedCamera = null, existingZones = null, savedMeta = null) {
  el.loadingStatus.classList.remove('hidden');
  el.btnLoadRegion.disabled = true;
  showSplash(
    `Memuat ${region.name || 'Wilayah Pilihan'}`,
    'Mengunduh bentang alam asli OpenStreetMap (jalan penghubung sudut siap disambungkan)...',
    18
  );

  let fakePct = 22;
  const pctTimer = setInterval(() => {
    fakePct = Math.min(86, fakePct + 6);
    updateSplash(fakePct);
  }, 320);

  const terrain = await loadRegionTerrain(
    { ...region, size: Number(el.areaSizeSelect.value) || region.size || 2400 },
    (msg) => {
      el.loadingText.textContent = msg;
      fakePct = Math.min(90, Math.max(fakePct + 8, 45));
      updateSplash(fakePct, msg);
    }
  );
  clearInterval(pctTimer);
  updateSplash(95, 'Membangun kontur medan & vegetasi Nusantara...');

  currentTerrain = terrain;
  sim.setTerrain(terrain);
  renderer.invalidateTerrain();
  camera.setWorldSize(terrain.size, terrain.size);

  if (existingGraph) {
    roadGraph.fromJSON(existingGraph);
    uiState.budget = savedMeta && typeof savedMeta.budget === 'number' ? savedMeta.budget : STARTING_BUDGET;
    uiState.hasStartedBuilding = true;
    setTrafficLevel(savedMeta && savedMeta.trafficLevelPct ? savedMeta.trafficLevelPct : 100);
  } else {
    roadGraph.clear(false);
    sim.reset();
    uiState.budget = STARTING_BUDGET;
    uiState.hasStartedBuilding = false;
    setTrafficLevel(100);
    const gateways = generateRegionGatewayRoads(roadGraph, terrain, region);
    if (gateways.length > 0) {
      setTimeout(() => showToast(`🛣 ${gateways.length} jalan utama penghubung (${gateways.map((g) => g.name).join(', ')}) siap disambungkan!`, 4200), 600);
    }
  }
  if (existingZones) {
    zoneManager.fromJSON(existingZones, roadGraph, terrain);
  } else {
    zoneManager.clear();
  }
  rebuildLaneGraph();
  computeCityEconomy();
  updateEconomyHUD();

  if (savedCamera) camera.fromJSON(savedCamera);
  else camera.fitWorld(true);

  updateSplash(100, `Siap membangun di ${terrain.regionName}!`);

  el.hudRegionName.textContent = terrain.regionName;
  el.loadingStatus.classList.add('hidden');
  el.btnLoadRegion.disabled = false;
  el.btnCloseRegion.classList.remove('hidden');
  if (el.btnCloseRegionSub) el.btnCloseRegionSub.classList.remove('hidden');

  // Show compact iconic HUD (properties drawer stays closed by default to maximize map!)
  el.topHud.classList.remove('hidden');
  el.toolDock.classList.remove('hidden');
  if (el.sideToolCapsule) el.sideToolCapsule.classList.remove('hidden');
  el.cameraControls.classList.remove('hidden');
  el.buildHint.classList.remove('hidden');
  setPropsOpen(false);

  isInGame = true;
  syncPropsPanel();
  updateBuildHint();
  if (terrain.railways && terrain.railways.length > 0) {
    showToast(`🚂 ${terrain.railways.length} jalur rel kereta asli dimuat — jalan sebidang otomatis berpalang KRL`, 3600);
  }

  setTimeout(() => {
    el.regionOverlay.classList.add('hidden');
    setStartView('menu');
    setParallaxActive(false);
  }, 240);
  showToast(`Wilayah dimuat: ${terrain.regionName} (${terrain.source})`);
}

function setPropsOpen(open) {
  uiState.propsOpen = Boolean(open);
  el.propsPanel.classList.toggle('hidden', !uiState.propsOpen);
  if (el.btnToggleProps) el.btnToggleProps.classList.toggle('open', uiState.propsOpen);
}

async function restoreSavedGame() {
  let data = null;
  let sourceLabel = 'lokal';
  if (getCurrentUser()) {
    showToast('Mengunduh simpanan peta dari Cloud...', 1400);
    const cloudData = await loadCloudMap();
    if (cloudData && cloudData.region) {
      data = cloudData;
      sourceLabel = 'Supabase Cloud';
    }
  }
  if (!data) {
    data = loadGame();
  }
  if (!data || !data.region) {
    showToast('Belum ada simpanan peta yang tersedia.');
    return;
  }
  await enterGameWithRegion(data.region, data.roadGraph, data.camera, data.zones || null, {
    budget: data.budget,
    trafficLevelPct: data.trafficLevelPct,
  });
  showToast(`Simpanan peta berhasil dimuat (${sourceLabel}).`);
}

// ==================== Toolbar & Properties Panel ====================
const ROAD_CATEGORY_MAP = {
  dirt: 'local',
  paving: 'local',
  plain_asphalt: 'local',
  local: 'local',
  collector: 'collector',
  oneway: 'collector',
  arterial: 'arterial',
  avenue: 'arterial',
  toll: 'toll',
  ramp: 'toll',
  pedestrian: 'special',
  busway: 'special',
  flyover: 'special',
  underpass: 'special',
};

function buildRoadMiniPreviewSVG(id, rt) {
  const bg = rt.asphalt || '#3a4149';
  const edge = rt.edgeColor || '#cbd5e1';
  const lanes = rt.defaultLanes || 2;
  let inner = '';
  if (id === 'pedestrian') {
    inner = `
      <rect x="2" y="2" width="44" height="20" rx="3" fill="#ebe3d5"/>
      <rect x="2" y="5" width="44" height="14" fill="${bg}"/>
      <path d="M10 5v14M18 5v14M26 5v14M34 5v14M42 5v14" stroke="rgba(255,255,255,0.28)" stroke-width="0.9"/>`;
  } else if (id === 'dirt') {
    inner = `
      <rect x="2" y="3" width="44" height="18" rx="4" fill="rgba(154,124,83,0.42)"/>
      <rect x="2" y="6" width="44" height="12" rx="2" fill="${bg}"/>`;
  } else if (id === 'paving') {
    inner = `
      <rect x="2" y="3" width="44" height="18" rx="3" fill="#d6dcd8"/>
      <rect x="2" y="5.5" width="44" height="13" fill="${bg}"/>
      <path d="M8 5.5v13M16 5.5v13M24 5.5v13M32 5.5v13M40 5.5v13" stroke="rgba(255,255,255,0.18)" stroke-width="0.8"/>`;
  } else if (id === 'plain_asphalt') {
    inner = `
      <rect x="2" y="3" width="44" height="18" rx="3" fill="#c7ccc7"/>
      <rect x="2" y="5" width="44" height="14" fill="${bg}"/>`;
  } else if (id === 'busway') {
    inner = `
      <rect x="2" y="2" width="44" height="20" rx="3" fill="#cbd5e1"/>
      <rect x="2" y="4" width="44" height="16" fill="${bg}"/>
      <rect x="2" y="9" width="44" height="6" fill="#0d9488"/>
      <line x1="4" y1="12" x2="44" y2="12" stroke="#ffffff" stroke-width="0.9" stroke-dasharray="4 3"/>`;
  } else if (id === 'underpass') {
    inner = `
      <rect x="2" y="2" width="44" height="20" rx="3" fill="#334155"/>
      <rect x="2" y="5" width="44" height="14" fill="${bg}"/>
      <line x1="4" y1="12" x2="44" y2="12" stroke="#fbbf24" stroke-width="1.2" stroke-dasharray="4 3"/>
      <rect x="14" y="2" width="20" height="20" fill="rgba(15,23,42,0.45)"/>`;
  } else {
    const centerStroke = rt.median
      ? `<rect x="2" y="10.6" width="44" height="2.8" fill="${id === 'toll' ? '#94a3b8' : '#16a34a'}"/>`
      : id === 'oneway' || id === 'ramp'
        ? `<path d="M12 12h18m0 0l-4-3m4 3l-4 3" stroke="#ffffff" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`
        : `<line x1="4" y1="12" x2="44" y2="12" stroke="${id === 'collector' || id === 'arterial' ? '#fbbf24' : '#ffffff'}" stroke-width="1.2" stroke-dasharray="${lanes >= 4 ? 'none' : '4 3'}"/>`;
    const extraLanes = lanes >= 4
      ? `<line x1="4" y1="7.5" x2="44" y2="7.5" stroke="rgba(255,255,255,0.55)" stroke-width="0.7" stroke-dasharray="3 3"/>
         <line x1="4" y1="16.5" x2="44" y2="16.5" stroke="rgba(255,255,255,0.55)" stroke-width="0.7" stroke-dasharray="3 3"/>`
      : '';
    inner = `
      <rect x="2" y="2" width="44" height="20" rx="3" fill="${edge}"/>
      <rect x="2" y="4" width="44" height="16" fill="${bg}"/>
      ${extraLanes}
      ${centerStroke}`;
  }
  return `<svg class="road-mini-svg" viewBox="0 0 48 24" width="48" height="24" aria-hidden="true">${inner}</svg>`;
}

function updateRoadSettingsLabel() {
  const lbl = document.getElementById('road-settings-label');
  if (!lbl) return;
  const modeNames = { straight: 'Lurus', curve: 'Lengkung', slip: 'Slip', roundabout: 'Bundaran' };
  const m = modeNames[uiState.roadSubTool] || 'Lurus';
  const e = uiState.buildConfig.elevation || 0;
  const eTxt = e === 0 ? '0m' : `${e > 0 ? '+' : ''}${e}m`;
  const pTxt = uiState.parallelMode && (uiState.roadSubTool === 'straight' || uiState.roadSubTool === 'curve') ? ' · ×2' : '';
  lbl.textContent = uiState.roadSubTool === 'slip' || uiState.roadSubTool === 'roundabout' ? m : `${m} · ${eTxt}${pTxt}`;
}

function initGameUI() {
  // Road type miniature preview cards & dropdown
  el.roadTypeStrip.innerHTML = '';
  el.propRoadType.innerHTML = '';
  for (const id of ROAD_TYPE_ORDER) {
    const rt = ROAD_TYPES[id];
    const cat = ROAD_CATEGORY_MAP[id] || 'local';
    const laneTag = rt.pedestrianOnly ? 'Pejalan' : `${rt.defaultLanes}L`;
    const tipText = `${rt.fullName} · ${laneTag} · ${formatRupiah(rt.buildCost)}/m`;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'road-card road-chip' + (id === uiState.buildConfig.type ? ' active' : '');
    chip.dataset.type = id;
    chip.dataset.rcat = cat;
    chip.dataset.tip = tipText;
    chip.title = tipText;
    chip.setAttribute('aria-label', tipText);
    chip.innerHTML = buildRoadMiniPreviewSVG(id, rt);
    chip.addEventListener('click', () => applyRoadTypePreset(id));
    el.roadTypeStrip.appendChild(chip);

    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = rt.fullName;
    el.propRoadType.appendChild(opt);
  }

  // Shared floating tooltip for iconic capsule buttons (never clipped by scroll containers)
  const uiTip = document.getElementById('ui-tooltip');
  if (uiTip && !uiTip.dataset.bound) {
    uiTip.dataset.bound = '1';
    let tipTimer = null;
    const hideTip = () => {
      if (tipTimer) clearTimeout(tipTimer);
      uiTip.classList.add('hidden');
    };
    const showTipFor = (target) => {
      const elTip = target && target.closest ? target.closest('[data-tip]') : null;
      if (!elTip || !elTip.dataset.tip) {
        hideTip();
        return;
      }
      uiTip.textContent = elTip.dataset.tip;
      uiTip.classList.remove('hidden');
      const rect = elTip.getBoundingClientRect();
      const tipRect = uiTip.getBoundingClientRect();
      const cx = rect.left + rect.width * 0.5;
      const clampedX = Math.max(8, Math.min(window.innerWidth - tipRect.width - 8, cx - tipRect.width * 0.5));
      const isRightRail = elTip.closest('.map-control-rail');
      const dockEl = elTip.closest('#tool-dock');
      if (isRightRail) {
        uiTip.style.left = `${Math.max(8, rect.left - tipRect.width - 8)}px`;
        uiTip.style.top = `${Math.max(8, rect.top + (rect.height - tipRect.height) * 0.5)}px`;
      } else {
        const anchorTop = dockEl ? dockEl.getBoundingClientRect().top : rect.top;
        uiTip.style.left = `${clampedX}px`;
        uiTip.style.top = `${Math.max(8, anchorTop - tipRect.height - 8)}px`;
      }
    };
    document.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'touch') return;
      const hit = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (!hit) return;
      if (tipTimer) clearTimeout(tipTimer);
      tipTimer = setTimeout(() => showTipFor(hit), 120);
    }, true);
    document.addEventListener('pointerleave', (e) => {
      if (e.target && e.target.closest && e.target.closest('[data-tip]')) hideTip();
    }, true);
    document.addEventListener('focusin', (e) => {
      const hit = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (hit) showTipFor(hit);
    });
    document.addEventListener('focusout', hideTip);
    document.addEventListener('scroll', hideTip, true);
    document.addEventListener('pointerdown', hideTip, true);
  }

  // Road category tab filtering (Semua / Lokal / Kolektor / Arteri / Tol / Khusus)
  const roadCatTabs = document.getElementById('road-cat-tabs');
  if (roadCatTabs) {
    roadCatTabs.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-rcat]');
      if (!tab) return;
      const cat = tab.dataset.rcat || 'all';
      roadCatTabs.querySelectorAll('.cat-tab').forEach((t) => t.classList.toggle('active', t === tab));
      el.roadTypeStrip.querySelectorAll('.road-card').forEach((card) => {
        card.classList.toggle('hidden', cat !== 'all' && card.dataset.rcat !== cat);
      });
    });
  }

  // Progressive disclosure toggle for Road Settings bar (Lurus/Lengkung/Slip/Bundaran, Elevasi, Paralel, Lajur)
  const btnRoadSettingsToggle = document.getElementById('btn-road-settings-toggle');
  if (btnRoadSettingsToggle) {
    btnRoadSettingsToggle.addEventListener('click', () => {
      const bar = document.getElementById('dock-sub-bar');
      if (!bar) return;
      const isOpen = !bar.classList.toggle('hidden');
      btnRoadSettingsToggle.classList.toggle('active', isOpen);
      btnRoadSettingsToggle.setAttribute('aria-expanded', String(isOpen));
    });
  }

  // Edit tray quick manipulation buttons
  document.querySelectorAll('.edit-action-btn[data-edittool]').forEach((btn) => {
    btn.addEventListener('click', () => setTool(btn.dataset.edittool));
  });

  // Economy tray quick action buttons
  const btnOpenRciFromEcon = document.getElementById('btn-open-rci-from-econ');
  if (btnOpenRciFromEcon) {
    btnOpenRciFromEcon.addEventListener('click', () => {
      const trig = document.getElementById('btn-rci-stats');
      if (trig) trig.click();
    });
  }
  const btnEconHeatmap = document.getElementById('btn-econ-heatmap');
  if (btnEconHeatmap && el.btnHeatmap) {
    btnEconHeatmap.addEventListener('click', () => {
      el.btnHeatmap.click();
      btnEconHeatmap.classList.toggle('active', el.btnHeatmap.classList.contains('active'));
    });
  }
  const btnEconTime = document.getElementById('btn-econ-time');
  if (btnEconTime && el.btnTimeOfDay) {
    btnEconTime.addEventListener('click', () => el.btnTimeOfDay.click());
  }

  // Fullscreen toggle in Map Control vertical toolbar
  const btnFullscreen = document.getElementById('btn-fullscreen');
  if (btnFullscreen) {
    btnFullscreen.addEventListener('click', () => {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen?.().catch(() => {});
      } else {
        document.exitFullscreen?.().catch(() => {});
      }
    });
  }

  // Tool mode buttons (bottom nav + map control rail)
  document.querySelectorAll('.tool-btn[data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => setTool(btn.dataset.tool));
  });

  // Quick Finish Road button (ends current road chain cleanly without switching tools!)
  if (el.btnFinishRoad) {
    el.btnFinishRoad.addEventListener('click', () => finishRoadChain());
  }

  // Properties drawer toggle button in contextual road settings
  if (el.btnToggleProps) {
    el.btnToggleProps.addEventListener('click', () => setPropsOpen(!uiState.propsOpen));
  }

  // Top HUD actions
  el.btnOpenRegion.addEventListener('click', () => {
    el.moreMenuPop.classList.add('hidden');
    refreshLoadGameButton();
    setStartView('menu');
    setParallaxActive(parallaxEnabledPref);
    el.regionOverlay.classList.remove('hidden');
  });

  const simSpeedBtns = [
    { id: 'btn-sim-pause', speed: 0 },
    { id: 'btn-sim-1x', speed: 1 },
    { id: 'btn-sim-2x', speed: 2 },
    { id: 'btn-sim-4x', speed: 3 },
  ];
  for (const b of simSpeedBtns) {
    document.getElementById(b.id).addEventListener('click', () => {
      sim.simSpeed = b.speed;
      simSpeedBtns.forEach((x) => document.getElementById(x.id).classList.toggle('active', x.speed === b.speed));
    });
  }

  el.btnUndo.addEventListener('click', () => {
    performGlobalUndo();
  });
  el.btnRedo.addEventListener('click', () => {
    performGlobalRedo();
  });

  // Overflow menu toggle
  el.btnMoreMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    el.moreMenuPop.classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!el.moreMenuPop.classList.contains('hidden') && !el.moreMenuPop.contains(e.target) && e.target !== el.btnMoreMenu) {
      el.moreMenuPop.classList.add('hidden');
    }
  });

  el.btnSave.addEventListener('click', async () => {
    el.moreMenuPop.classList.add('hidden');
    if (!currentTerrain) return;
    const payload = {
      region: {
        name: currentTerrain.regionName,
        lat: currentTerrain.lat,
        lon: currentTerrain.lon,
        size: currentTerrain.size,
      },
      roadGraph: roadGraph.toJSON(),
      zones: zoneManager.toJSON(),
      camera: camera.toJSON(),
      budget: uiState.budget,
      trafficLevelPct: uiState.trafficLevelPct,
      timeOfDay: uiState.timeOfDay,
      autoDayNight: uiState.autoDayNight,
      clockHour: uiState.clockHour,
    };
    const res = saveGame(payload);
    const nowStr = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });

    if (getCurrentUser()) {
      showToast('Menyimpan peta ke Supabase Cloud...', 1400);
      const cloudRes = await saveCloudMap(payload);
      if (cloudRes.ok) {
        if (el.btnContinueSaved) {
          el.btnContinueSaved.classList.remove('hidden');
          el.btnContinueSaved.disabled = false;
        }
        if (el.loadGameMeta) {
          el.loadGameMeta.textContent = `Cloud: ${currentTerrain.regionName || 'Wilayah'} · ${nowStr}`;
        }
        showToast(`Tersimpan ke Cloud & Lokal (${cloudRes.sizeKB} KB)`);
      } else {
        showToast(res.ok ? `Tersimpan lokal (Cloud gagal: ${cloudRes.error || 'cek tabel user_maps'})` : 'Gagal menyimpan peta');
      }
      return;
    }

    if (res.ok) {
      el.btnContinueSaved.classList.remove('hidden');
      el.btnContinueSaved.disabled = false;
      if (el.loadGameMeta) {
        el.loadGameMeta.textContent = `Lokal: ${currentTerrain.regionName || 'Wilayah'} · ${nowStr}`;
      }
      showToast(`Tersimpan lokal (${res.sizeKB} KB · Masuk akun untuk simpan Cloud)`);
    } else {
      showToast('Gagal menyimpan');
    }
  });
  if (el.trafficLevelGroup) {
    el.trafficLevelGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tlevel]');
      if (!btn) return;
      const lvl = Number(btn.dataset.tlevel);
      setTrafficLevel(lvl);
      showToast(`Level kepadatan kendaraan: ${lvl}%`, 1600);
    });
  }
  const compactForwarders = [
    ['btn-grid-mobile', 'btn-grid'],
    ['btn-heatmap-mobile', 'btn-heatmap'],
    ['btn-time-mobile', 'btn-time-of-day'],
  ];
  for (const [mobileId, targetId] of compactForwarders) {
    const mBtn = document.getElementById(mobileId);
    const tBtn = document.getElementById(targetId);
    if (mBtn && tBtn) {
      mBtn.addEventListener('click', () => {
        el.moreMenuPop.classList.add('hidden');
        tBtn.click();
      });
    }
  }
  const btnRciStats = document.getElementById('btn-rci-stats');
  const rciModal = document.getElementById('rci-stats-modal');
  const btnCloseRci = document.getElementById('btn-close-rci-modal');
  if (btnRciStats && rciModal) {
    btnRciStats.addEventListener('click', () => {
      computeCityEconomy();
      rciModal.classList.remove('hidden');
      updateRciStatsModal();
    });
    if (btnCloseRci) {
      btnCloseRci.addEventListener('click', () => rciModal.classList.add('hidden'));
    }
    rciModal.addEventListener('click', (e) => {
      if (e.target === rciModal) rciModal.classList.add('hidden');
    });
  }
  el.btnLoad.addEventListener('click', () => {
    el.moreMenuPop.classList.add('hidden');
    restoreSavedGame();
  });
  const btnExportJson = document.getElementById('btn-export-json');
  const btnImportJson = document.getElementById('btn-import-json');
  const importJsonInput = document.getElementById('import-json-input');
  if (btnExportJson) {
    btnExportJson.addEventListener('click', () => {
      el.moreMenuPop.classList.add('hidden');
      if (!currentTerrain) return;
      const payload = {
        app: 'Nusantara Road Engine',
        version: 3,
        exportedAt: new Date().toISOString(),
        region: {
          name: currentTerrain.regionName,
          lat: currentTerrain.lat,
          lon: currentTerrain.lon,
          size: currentTerrain.size,
        },
        roadGraph: roadGraph.toJSON(),
        zones: zoneManager.toJSON(),
        camera: camera.toJSON(),
        budget: uiState.budget,
        trafficLevelPct: uiState.trafficLevelPct,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const slug = (currentTerrain.regionName || 'nusantara').toLowerCase().replace(/[^a-z0-9]+/g, '-');
      a.href = url;
      a.download = `nusantara-road-${slug}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('File kota (.json) berhasil diekspor!');
    });
  }
  if (btnImportJson && importJsonInput) {
    btnImportJson.addEventListener('click', () => {
      el.moreMenuPop.classList.add('hidden');
      importJsonInput.value = '';
      importJsonInput.click();
    });
    importJsonInput.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const data = JSON.parse(text);
        if (!data || !data.region || !data.roadGraph) {
          showToast('Format file JSON tidak valid.');
          return;
        }
        await enterGameWithRegion(data.region, data.roadGraph, data.camera || null, data.zones || null);
        showToast(`Kota "${data.region.name}" berhasil diimpor!`);
      } catch {
        showToast('Gagal membaca file JSON.');
      }
    });
  }
  if (el.zoneBrushStrip) {
    const sepLevel = document.getElementById('zone-sep-level');
    const sepNature = document.getElementById('zone-sep-nature');
    const sepLandmark = document.getElementById('zone-sep-landmark');
    const sepShape = document.getElementById('zone-sep-shape');
    const syncZoneBrushSubchips = () => {
      const isBuilding =
        uiState.zoneBrush === 'residential' ||
        uiState.zoneBrush === 'commercial' ||
        uiState.zoneBrush === 'industrial' ||
        uiState.zoneBrush === 'park' ||
        uiState.zoneBrush === 'parking_lot';
      const isNature = uiState.zoneBrush === 'nature';
      const isLandmark = uiState.zoneBrush === 'landmark';
      if (sepLevel) sepLevel.classList.toggle('hidden', !isBuilding);
      el.zoneBrushStrip.querySelectorAll('.zone-density-chip').forEach((b) => b.classList.toggle('hidden', !isBuilding));
      if (sepNature) sepNature.classList.toggle('hidden', !isNature);
      el.zoneBrushStrip.querySelectorAll('.nature-kind-chip').forEach((b) => b.classList.toggle('hidden', !isNature));
      if (sepLandmark) sepLandmark.classList.toggle('hidden', !isLandmark);
      el.zoneBrushStrip.querySelectorAll('.landmark-kind-chip').forEach((b) => b.classList.toggle('hidden', !isLandmark));
      if (sepShape) sepShape.classList.add('hidden');
      el.zoneBrushStrip.querySelectorAll('.zone-shape-chip').forEach((b) => b.classList.add('hidden'));
    };
    el.zoneBrushStrip.querySelectorAll('.zone-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.zoneBrush = btn.dataset.zone || 'residential';
        uiState.zonePolyPoints = [];
        uiState.zoneDragStart = null;
        el.zoneBrushStrip.querySelectorAll('.zone-chip').forEach((b) => b.classList.toggle('active', b === btn));
        syncZoneBrushSubchips();
        updateBuildHint();
      });
    });
    el.zoneBrushStrip.querySelectorAll('.nature-kind-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.natureBrush = btn.dataset.nature || 'tree_shade';
        el.zoneBrushStrip.querySelectorAll('.nature-kind-chip').forEach((b) => b.classList.toggle('active', b === btn));
        updateBuildHint();
      });
    });
    el.zoneBrushStrip.querySelectorAll('.landmark-kind-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.landmarkBrush = btn.dataset.landmark || 'tugu_jogja';
        el.zoneBrushStrip.querySelectorAll('.landmark-kind-chip').forEach((b) => b.classList.toggle('active', b === btn));
        updateBuildHint();
      });
    });
    el.zoneBrushStrip.querySelectorAll('.zone-shape-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.zoneShape = btn.dataset.zshape || 'rect';
        uiState.zonePolyPoints = [];
        el.zoneBrushStrip.querySelectorAll('.zone-shape-chip').forEach((b) => b.classList.toggle('active', b === btn));
        updateBuildHint();
      });
    });
    el.zoneBrushStrip.querySelectorAll('.zone-density-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.zoneDensity = btn.dataset.zdensity || 'medium';
        el.zoneBrushStrip.querySelectorAll('.zone-density-chip').forEach((b) => b.classList.toggle('active', b === btn));
        updateBuildHint();
      });
    });
    syncZoneBrushSubchips();
  }
  if (el.serviceBrushStrip) {
    el.serviceBrushStrip.querySelectorAll('.service-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.serviceBrush = btn.dataset.service || 'hospital';
        el.serviceBrushStrip.querySelectorAll('.service-chip').forEach((b) => b.classList.toggle('active', b === btn));
        updateBuildHint();
      });
    });
  }
  if (el.decorBrushStrip) {
    el.decorBrushStrip.querySelectorAll('.decor-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.decorBrush = btn.dataset.decor || 'traffic_light';
        el.decorBrushStrip.querySelectorAll('.decor-chip').forEach((b) => b.classList.toggle('active', b === btn));
        updateBuildHint();
      });
    });
  }
  if (el.terrainBrushStrip) {
    el.terrainBrushStrip.querySelectorAll('.terrain-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.terrainBrush = btn.dataset.terrain || 'grass';
        el.terrainBrushStrip.querySelectorAll('.terrain-chip').forEach((b) => b.classList.toggle('active', b === btn));
        updateBuildHint();
      });
    });
    el.terrainBrushStrip.querySelectorAll('.terrain-shape-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sh = btn.dataset.tshape;
        uiState.terrainShape = sh === 'rect' ? 'rect' : sh === 'circle' ? 'circle' : 'brush';
        el.terrainBrushStrip.querySelectorAll('.terrain-shape-chip').forEach((b) => b.classList.toggle('active', b === btn));
        updateBuildHint();
      });
    });
    el.terrainBrushStrip.querySelectorAll('.terrain-size-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.terrainBrushRadius = Math.max(12, Math.min(80, Number(btn.dataset.tsize) || 28));
        el.terrainBrushStrip.querySelectorAll('.terrain-size-chip').forEach((b) => b.classList.toggle('active', b === btn));
        updateBuildHint();
      });
    });
  }
  if (el.slipOptionsStrip) {
    el.slipOptionsStrip.querySelectorAll('.slip-lanes-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.slipLanes = Math.max(1, Math.min(2, Number(btn.dataset.sliplanes) || 1));
        el.slipOptionsStrip.querySelectorAll('.slip-lanes-chip').forEach((b) => b.classList.toggle('active', b === btn));
        updateBuildHint();
      });
    });
    el.slipOptionsStrip.querySelectorAll('.slip-style-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.slipStyle = btn.dataset.slipstyle === 'loop' ? 'loop' : 'direct';
        el.slipOptionsStrip.querySelectorAll('.slip-style-chip').forEach((b) => b.classList.toggle('active', b === btn));
        updateBuildHint();
      });
    });
    el.slipOptionsStrip.querySelectorAll('.slip-preset-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.slipPreset = btn.dataset.slippreset || 'free';
        uiState.slipStartAnchor = null;
        uiState.slipValidation = null;
        el.slipOptionsStrip.querySelectorAll('.slip-preset-chip').forEach((b) => b.classList.toggle('active', b === btn));
        if (el.btnRotateInterchange) {
          el.btnRotateInterchange.classList.toggle('hidden', uiState.slipPreset === 'free');
        }
        updateBuildHint();
      });
    });
    if (el.btnRotateInterchange) {
      el.btnRotateInterchange.addEventListener('click', () => {
        uiState.interchangeRot = (uiState.interchangeRot + Math.PI / 4) % (Math.PI * 2);
      });
    }
    window.addEventListener('keydown', (ev) => {
      if (ev.key.toLowerCase() === 'r' && uiState.tool === 'slip' && uiState.slipPreset !== 'free') {
        if (ev.target && (ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA')) return;
        uiState.interchangeRot = (uiState.interchangeRot + Math.PI / 4) % (Math.PI * 2);
      }
    });
  }
  if (el.propZoneTypeGroup) {
    el.propZoneTypeGroup.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!uiState.selectedZoneId) return;
        zoneManager.updateZoneProps(uiState.selectedZoneId, { type: btn.dataset.ztype }, roadGraph, currentTerrain);
        syncPropsPanel();
        showToast(`Kategori kawasan diubah → ${ZONE_TYPES[btn.dataset.ztype]?.name || 'Zona'}`, 1400);
      });
    });
  }
  if (el.propZoneDensityGroup) {
    el.propZoneDensityGroup.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!uiState.selectedZoneId) return;
        zoneManager.updateZoneProps(uiState.selectedZoneId, { density: btn.dataset.zdens }, roadGraph, currentTerrain);
        syncPropsPanel();
        const dNames = { low: 'Rendah', medium: 'Sedang', high: 'Tinggi' };
        showToast(`Kepadatan kawasan → ${dNames[btn.dataset.zdens] || ''}`, 1400);
      });
    });
  }
  if (el.parkPropGrid) {
    el.parkPropGrid.querySelectorAll('.park-prop-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        uiState.parkPropBrush = btn.dataset.pprop || 'move';
        el.parkPropGrid.querySelectorAll('.park-prop-btn').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });
  }
  if (el.btnParkAutofill) {
    el.btnParkAutofill.addEventListener('click', () => {
      if (!uiState.selectedZoneId) return;
      const n = zoneManager.autoPopulatePark(uiState.selectedZoneId, roadGraph, currentTerrain);
      syncPropsPanel();
      showToast(`Taman diisi otomatis (+${n} elemen dekoratif)!`, 1500);
    });
  }
  if (el.btnDeleteZone) {
    el.btnDeleteZone.addEventListener('click', () => {
      if (!uiState.selectedZoneId) return;
      zoneManager.deleteZone(uiState.selectedZoneId);
      clearSelection();
      showToast('Kawasan dihapus', 1300);
    });
  }
  el.btnGrid.addEventListener('click', () => {
    uiState.showGrid = !uiState.showGrid;
    el.btnGrid.classList.toggle('active', uiState.showGrid);
    if (!uiState.showGrid) uiState.snappedAngleDeg = null;
    showToast(uiState.showGrid ? 'Bantuan grid lurus aktif' : 'Mode bebas (grid nonaktif)');
  });
  const toggleContours = () => {
    renderer.showContours = !renderer.showContours;
    el.btnContours.classList.toggle('active', renderer.showContours);
    renderer.invalidateTerrain();
    el.moreMenuPop.classList.add('hidden');
  };
  el.btnContours.addEventListener('click', toggleContours);
  if (el.btnContoursMobile) el.btnContoursMobile.addEventListener('click', toggleContours);

  const resetAllVehicles = () => {
    el.moreMenuPop.classList.add('hidden');
    const prevCount = sim.vehicles.length;
    sim.reset();
    if (el.statVehicles) el.statVehicles.textContent = '0';
    if (el.statSpeed) el.statSpeed.textContent = '0';
    if (el.statCongestion) el.statCongestion.textContent = '0%';
    showToast(
      prevCount > 0
        ? `${prevCount} kendaraan dihapus — arus lalu lintas direset`
        : 'Tidak ada kendaraan aktif saat ini',
      1700
    );
  };
  if (el.btnResetVehicles) el.btnResetVehicles.addEventListener('click', resetAllVehicles);
  if (el.btnResetVehiclesHud) el.btnResetVehiclesHud.addEventListener('click', resetAllVehicles);

  el.btnClearRoads.addEventListener('click', () => {
    el.moreMenuPop.classList.add('hidden');
    if (roadGraph.segments.size === 0) return;
    roadGraph.clear(true);
    sim.reset();
    clearSelection();
    rebuildLaneGraph();
    showToast('Semua jalan dibersihkan');
  });

  // Properties Panel close button
  el.btnPropsCollapse.addEventListener('click', () => setPropsOpen(false));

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
  if (el.propMedianStyleGroup) {
    el.propMedianStyleGroup.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const style = btn.dataset.mstyle || 'trees';
        updateConfigField({ median: true, medianStyle: style });
        const names = { trees: 'Pepohonan', lamps: 'Lampu PJU', concrete: 'Beton Pembatas' };
        showToast(`Jenis Avenue: ${names[style] || style}`, 1400);
      });
    });
  }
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
    const seg = roadGraph.segments.get(uiState.selectedSegId);
    const refund = refundRoadSegment(seg);
    roadGraph.deleteSegment(uiState.selectedSegId, true);
    clearSelection();
    rebuildLaneGraph();
    showToast(refund > 0 ? `Ruas jalan dihapus (+${formatRupiah(refund)})` : 'Ruas jalan dihapus');
  });

  // Dynamic Roundabout Editor props (works BOTH before placement AND live on any selected roundabout!)
  const getActiveRoundaboutObj = () =>
    uiState.selectedRoundaboutId
      ? roadGraph.roundabouts.find((r) => r.id === uiState.selectedRoundaboutId) || null
      : null;

  const applyRoundaboutPatch = (patch, toastMsg = null) => {
    const selRb = getActiveRoundaboutObj();
    if (selRb) {
      roadGraph.updateRoundabout(selRb.id, patch, true);
      rebuildLaneGraph();
    } else {
      if (patch.radius !== undefined) uiState.rbRadius = patch.radius;
      if (patch.lanes !== undefined) uiState.rbLanes = patch.lanes;
      if (patch.laneWidth !== undefined) uiState.rbLaneWidth = patch.laneWidth;
      if (patch.aspectRatio !== undefined) uiState.rbAspectRatio = patch.aspectRatio;
      if (patch.rotation !== undefined) uiState.rbRotation = patch.rotation;
      if (patch.kerbStyle !== undefined) uiState.rbKerbStyle = patch.kerbStyle;
      if (patch.markingMode !== undefined) uiState.rbMarkingMode = patch.markingMode;
      if (patch.showZebraCross !== undefined) uiState.rbShowZebra = patch.showZebraCross;
    }
    syncPropsPanel();
    if (toastMsg) showToast(toastMsg, 1400);
  };

  const getCurRbSpec = () => {
    const selRb = getActiveRoundaboutObj();
    return computeRoundaboutSpec(
      selRb || {
        radius: uiState.rbRadius,
        lanes: uiState.rbLanes,
        laneWidth: uiState.rbLaneWidth,
        aspectRatio: uiState.rbAspectRatio,
        rotation: uiState.rbRotation,
        kerbStyle: uiState.rbKerbStyle,
        markingMode: uiState.rbMarkingMode,
        showZebraCross: uiState.rbShowZebra,
      }
    );
  };

  if (el.propRbPresetGroup) {
    const RB_PRESETS = {
      mini: { radius: 15, lanes: 1, laneWidth: 3.4, aspectRatio: 1.0, kerbStyle: 'mini', label: 'Mini-Bundaran (Ø 30m · 1L)' },
      medium: { radius: 26, lanes: 2, laneWidth: 3.6, aspectRatio: 1.0, kerbStyle: 'jakarta', label: 'Bundaran Sedang (Ø 52m · 2L)' },
      large: { radius: 42, lanes: 3, laneWidth: 3.6, aspectRatio: 1.0, kerbStyle: 'jakarta', label: 'Bundaran Besar (Ø 84m · 3L)' },
      mega: { radius: 58, lanes: 4, laneWidth: 3.8, aspectRatio: 1.0, kerbStyle: 'garden', label: 'Bundaran Mega (Ø 116m · 4L)' },
    };
    el.propRbPresetGroup.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = RB_PRESETS[btn.dataset.rbpreset];
        if (!p) return;
        applyRoundaboutPatch(
          { radius: p.radius, lanes: p.lanes, laneWidth: p.laneWidth, aspectRatio: p.aspectRatio, kerbStyle: p.kerbStyle },
          p.label
        );
      });
    });
  }

  document.getElementById('btn-rb-dec').addEventListener('click', () => {
    const cur = getCurRbSpec();
    applyRoundaboutPatch({ radius: Math.max(12, cur.radius - 3) });
  });
  document.getElementById('btn-rb-inc').addEventListener('click', () => {
    const cur = getCurRbSpec();
    applyRoundaboutPatch({ radius: Math.min(90, cur.radius + 3) });
  });
  document.getElementById('btn-rb-lane-dec').addEventListener('click', () => {
    const cur = getCurRbSpec();
    applyRoundaboutPatch({ lanes: Math.max(1, cur.lanes - 1) });
  });
  document.getElementById('btn-rb-lane-inc').addEventListener('click', () => {
    const cur = getCurRbSpec();
    applyRoundaboutPatch({ lanes: Math.min(6, cur.lanes + 1) });
  });
  const btnRbLwDec = document.getElementById('btn-rb-lw-dec');
  const btnRbLwInc = document.getElementById('btn-rb-lw-inc');
  if (btnRbLwDec) {
    btnRbLwDec.addEventListener('click', () => {
      const cur = getCurRbSpec();
      applyRoundaboutPatch({ laneWidth: Math.max(3.0, +(cur.laneWidth - 0.2).toFixed(1)) });
    });
  }
  if (btnRbLwInc) {
    btnRbLwInc.addEventListener('click', () => {
      const cur = getCurRbSpec();
      applyRoundaboutPatch({ laneWidth: Math.min(4.5, +(cur.laneWidth + 0.2).toFixed(1)) });
    });
  }
  if (el.propRbShapeGroup) {
    el.propRbShapeGroup.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const isOval = btn.dataset.rbshape === 'oval';
        const cur = getCurRbSpec();
        applyRoundaboutPatch(
          { aspectRatio: isOval ? Math.max(1.35, cur.aspectRatio > 1.05 ? cur.aspectRatio : 1.35) : 1.0 },
          isOval ? 'Bentuk Bundaran: Oval' : 'Bentuk Bundaran: Lingkaran'
        );
      });
    });
  }
  const btnRbArDec = document.getElementById('btn-rb-ar-dec');
  const btnRbArInc = document.getElementById('btn-rb-ar-inc');
  const btnRbRot = document.getElementById('btn-rb-rot');
  if (btnRbArDec) {
    btnRbArDec.addEventListener('click', () => {
      const cur = getCurRbSpec();
      applyRoundaboutPatch({ aspectRatio: Math.max(1.15, +(cur.aspectRatio - 0.1).toFixed(2)) });
    });
  }
  if (btnRbArInc) {
    btnRbArInc.addEventListener('click', () => {
      const cur = getCurRbSpec();
      applyRoundaboutPatch({ aspectRatio: Math.min(1.85, +(cur.aspectRatio + 0.1).toFixed(2)) });
    });
  }
  if (btnRbRot) {
    btnRbRot.addEventListener('click', () => {
      const cur = getCurRbSpec();
      const nextRot = (cur.rotation + Math.PI / 12) % Math.PI;
      applyRoundaboutPatch({ rotation: nextRot }, `Rotasi Oval: ${Math.round((nextRot * 180) / Math.PI)}°`);
    });
  }
  if (el.propRbKerbGroup) {
    el.propRbKerbGroup.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyRoundaboutPatch({ kerbStyle: btn.dataset.rbkerb }, `Tipe Kanstin: ${btn.textContent}`);
      });
    });
  }
  if (el.propRbMarkGroup) {
    el.propRbMarkGroup.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyRoundaboutPatch({ markingMode: btn.dataset.rbmark }, `Mode Marka Bundaran: ${btn.textContent}`);
      });
    });
  }
  if (el.propRbZebra) {
    el.propRbZebra.addEventListener('change', () => {
      applyRoundaboutPatch(
        { showZebraCross: el.propRbZebra.checked },
        el.propRbZebra.checked ? 'Zebra Cross akses bundaran aktif' : 'Zebra Cross akses bundaran disembunyikan'
      );
    });
  }
  if (el.btnDeleteRb) {
    el.btnDeleteRb.addEventListener('click', () => {
      if (!uiState.selectedRoundaboutId) return;
      roadGraph.deleteRoundabout(uiState.selectedRoundaboutId);
      clearSelection();
      rebuildLaneGraph();
      setPropsOpen(false);
      showToast('Bundaran dihapus');
    });
  }

  // Node / Junction props (Otomatis, Manual, Bebas)
  el.propSignalModeGroup.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const node = roadGraph.nodes.get(uiState.selectedNodeId);
      if (!node) return;
      node.signalMode = btn.dataset.mode;
      node._userConfiguredSignals = true;
      node.pendingPhase = null;
      node.signalTimer = 0;
      if (node.signalMode !== 'auto') node.signalState = 'green';
      roadGraph.version++;
      syncPropsPanel();
      showToast(
        node.signalMode === 'auto'
          ? 'Lampu lalu lintas: Otomatis'
          : node.signalMode === 'manual'
            ? 'Lampu lalu lintas: Manual (pilih fase)'
            : 'Persimpangan: Prioritas / Tanpa Lampu'
      );
    });
  });
  document.getElementById('btn-green-dec').addEventListener('click', () => {
    const node = roadGraph.nodes.get(uiState.selectedNodeId);
    if (!node) return;
    node.signalGreenSec = Math.max(5, (node.signalGreenSec || 9) - 1);
    syncPropsPanel();
  });
  document.getElementById('btn-green-inc').addEventListener('click', () => {
    const node = roadGraph.nodes.get(uiState.selectedNodeId);
    if (!node) return;
    node.signalGreenSec = Math.min(20, (node.signalGreenSec || 9) + 1);
    syncPropsPanel();
  });
  el.btnNextPhase.addEventListener('click', () => {
    const node = roadGraph.nodes.get(uiState.selectedNodeId);
    if (!node) return;
    const phases = roadGraph.getJunctionPhases(node.id);
    if (phases.length > 0) {
      const base = node.pendingPhase !== null && node.pendingPhase !== undefined ? node.pendingPhase : node.signalPhase;
      roadGraph.requestManualPhase(node.id, (base + 1) % phases.length);
      syncPropsPanel();
    }
  });
  const setBuildElevation = (nextElev) => {
    const clamped = Math.max(-2, Math.min(2, Math.round(nextElev)));
    if (uiState.selectedSegId) {
      updateConfigField({ elevation: clamped });
    } else {
      uiState.buildConfig.elevation = clamped;
      syncPropsPanel();
    }
    syncDockElevation();
    const label =
      clamped === 0
        ? 'Permukaan (0m)'
        : clamped > 0
          ? `Flyover Lv +${clamped} (+${(clamped * 5.5).toFixed(1)}m)`
          : `Underpass Lv ${clamped} (${(clamped * 5.5).toFixed(1)}m)`;
    showToast(`Elevasi: ${label}`, 1400);
  };
  el.btnElevDown.addEventListener('click', () => setBuildElevation((uiState.buildConfig.elevation || 0) - 1));
  el.btnElevUp.addEventListener('click', () => setBuildElevation((uiState.buildConfig.elevation || 0) + 1));

  if (el.btnHeatmap) {
    el.btnHeatmap.addEventListener('click', () => {
      uiState.showHeatmap = !uiState.showHeatmap;
      el.btnHeatmap.classList.toggle('active', uiState.showHeatmap);
      showToast(uiState.showHeatmap ? 'Peta Panas Kepadatan aktif (Hijau → Merah)' : 'Peta Panas Kepadatan nonaktif');
    });
  }
  const TOD_ICONS = {
    day: '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="10" cy="10" r="3.6" fill="currentColor" fill-opacity="0.16"/><path d="M10 2.4v2M10 15.6v2M2.4 10h2M15.6 10h2M4.6 4.6l1.4 1.4M14 14l1.4 1.4M15.4 4.6L14 6M6 14l-1.4 1.4"/></svg>',
    dusk: '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 14.2h15"/><path d="M5.5 14.2a4.5 4.5 0 019 0" fill="currentColor" fill-opacity="0.18"/><path d="M10 4.2v2.2M4.8 7.6l1.4 1.4M15.2 7.6l-1.4 1.4"/><path d="M5 16.8h10" stroke-opacity="0.6"/></svg>',
    night: '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15.8 11.9A6.2 6.2 0 018.1 4.2a6.4 6.4 0 107.7 7.7z" fill="currentColor" fill-opacity="0.18"/><circle cx="14.5" cy="5.2" r="0.9" fill="currentColor" stroke="none"/><circle cx="16.4" cy="7.6" r="0.65" fill="currentColor" stroke="none"/></svg>',
  };
  let lastRenderedTodKey = '';
  const syncTimeOfDayButtonUI = () => {
    if (!el.btnTimeOfDay) return;
    const tod = uiState.timeOfDay || 'day';
    const modeKey = `${tod}_${uiState.autoDayNight ? 'auto' : 'lock'}`;
    if (modeKey === lastRenderedTodKey) return;
    lastRenderedTodKey = modeKey;
    el.btnTimeOfDay.innerHTML = TOD_ICONS[tod] || TOD_ICONS.day;
    el.btnTimeOfDay.dataset.tod = tod;
    el.btnTimeOfDay.classList.toggle('tod-day', tod === 'day');
    el.btnTimeOfDay.classList.toggle('tod-dusk', tod === 'dusk');
    el.btnTimeOfDay.classList.toggle('tod-night', tod === 'night');
    const labels = { day: 'Pagi / Siang', dusk: 'Sore / Senja', night: 'Malam' };
    const modeTxt = uiState.autoDayNight ? `Otomatis · ${labels[tod]}` : `${labels[tod]} (Terkunci)`;
    el.btnTimeOfDay.title = `Waktu: ${modeTxt} (T)`;
    el.btnTimeOfDay.dataset.tip = `Waktu: ${modeTxt}`;
  };
  window.__syncTimeOfDayButtonUI = syncTimeOfDayButtonUI;

  if (el.btnTimeOfDay) {
    const todOrder = ['auto', 'day', 'dusk', 'night'];
    const todMeta = {
      auto: { label: 'Otomatis (Pagi → Sore → Malam)' },
      day: { label: 'Pagi / Siang Cerah (Terkunci)' },
      dusk: { label: 'Sore / Senja (Terkunci)' },
      night: { label: 'Malam (Terkunci)' },
    };
    syncTimeOfDayButtonUI();
    el.btnTimeOfDay.addEventListener('click', () => {
      const curMode = uiState.autoDayNight ? 'auto' : (uiState.timeOfDay || 'day');
      const idx = todOrder.indexOf(curMode);
      const next = todOrder[(idx + 1) % todOrder.length];
      if (next === 'auto') {
        uiState.autoDayNight = true;
      } else {
        uiState.autoDayNight = false;
        uiState.timeOfDay = next;
        uiState.clockHour = next === 'night' ? 22.0 : next === 'dusk' ? 17.6 : 10.0;
      }
      syncTimeOfDayButtonUI();
      showToast(`Waktu: ${todMeta[next].label}`, 1700);
    });
  }
  if (el.btnParallel) {
    el.btnParallel.addEventListener('click', () => {
      uiState.parallelMode = !uiState.parallelMode;
      el.btnParallel.classList.toggle('active', uiState.parallelMode);
      updateBuildHint();
      showToast(uiState.parallelMode ? 'Mode Jalan Kembar / Paralel ×2 aktif' : 'Mode Jalan Tunggal');
    });
  }
  if (el.propNodeSignalToggle) {
    el.propNodeSignalToggle.addEventListener('change', () => {
      const node = roadGraph.nodes.get(uiState.selectedNodeId);
      if (!node) return;
      node.signalMode = el.propNodeSignalToggle.checked ? 'auto' : 'priority';
      node._userConfiguredSignals = true;
      node.pendingPhase = null;
      node.signalTimer = 0;
      if (node.signalMode !== 'auto') node.signalState = 'green';
      roadGraph.version++;
      syncPropsPanel();
      showToast(el.propNodeSignalToggle.checked ? 'Lampu Lalu Lintas diaktifkan' : 'Lampu Lalu Lintas dinonaktifkan (Prioritas Bebas)');
    });
  }
  if (el.propNodeYellowBox) {
    el.propNodeYellowBox.addEventListener('change', () => {
      const node = roadGraph.nodes.get(uiState.selectedNodeId);
      if (!node) return;
      node.showYellowBox = el.propNodeYellowBox.checked;
      node._userConfiguredSignals = true;
      roadGraph.version++;
      syncPropsPanel();
      showToast(node.showYellowBox ? 'Yellow Box diaktifkan' : 'Yellow Box disembunyikan');
    });
  }
  if (el.propNodeZebra) {
    el.propNodeZebra.addEventListener('change', () => {
      const node = roadGraph.nodes.get(uiState.selectedNodeId);
      if (!node) return;
      node.showZebraCross = el.propNodeZebra.checked;
      node._userConfiguredSignals = true;
      roadGraph.version++;
      syncPropsPanel();
      showToast(node.showZebraCross ? 'Zebra Cross diaktifkan' : 'Zebra Cross disembunyikan');
    });
  }
  if (el.propNodeLtor) {
    el.propNodeLtor.addEventListener('change', () => {
      const node = roadGraph.nodes.get(uiState.selectedNodeId);
      if (!node) return;
      node.leftTurnOnRed = el.propNodeLtor.checked;
      showToast(node.leftTurnOnRed ? 'Belok Kiri Jalan Terus aktif' : 'Belok Kiri mengikuti lampu');
    });
  }
  if (el.propNodeTurns) {
    el.propNodeTurns.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const node = roadGraph.nodes.get(uiState.selectedNodeId);
        if (!node) return;
        if (!node.allowedTurns) node.allowedTurns = { left: true, straight: true, right: true };
        const key = btn.dataset.turn;
        node.allowedTurns[key] = !node.allowedTurns[key];
        // Ensure at least one direction remains open
        if (!node.allowedTurns.left && !node.allowedTurns.straight && !node.allowedTurns.right) {
          node.allowedTurns[key] = true;
          showToast('Minimal 1 arah belok harus aktif');
          return;
        }
        rebuildLaneGraph();
        syncPropsPanel();
      });
    });
  }

  el.propNodeElev.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const node = roadGraph.nodes.get(uiState.selectedNodeId);
      if (!node) return;
      roadGraph.pushHistory();
      node.elevation = Math.max(-2, Math.min(2, Number(btn.dataset.elev)));
      // Keep neighbor node elevations intact -> connected segments automatically become smooth sloped ramps!
      for (const s of roadGraph.getNodeSegments(node.id)) {
        const sn0 = roadGraph.nodes.get(s.n0);
        const sn1 = roadGraph.nodes.get(s.n1);
        if (sn0 && sn1) s.elevation = ((sn0.elevation || 0) + (sn1.elevation || 0)) * 0.5;
      }
      roadGraph.version++;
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
  document.querySelectorAll('.road-mode-btn[data-roadmode]').forEach((btn) => {
    btn.addEventListener('click', () => setTool(btn.dataset.roadmode));
  });
}

function setTool(tool) {
  if (tool === 'road') {
    tool = uiState.roadSubTool || 'straight';
  }
  const isRoadMode = tool === 'straight' || tool === 'curve' || tool === 'slip' || tool === 'roundabout';
  const isDrawRoad = tool === 'straight' || tool === 'curve';
  const isEditGroup = tool === 'select' || tool === 'upgrade' || tool === 'pan' || tool === 'delete';
  const isEconomy = tool === 'economy';
  if (isRoadMode) {
    uiState.roadSubTool = tool;
  }
  uiState.tool = tool;
  uiState.buildStart = null;
  uiState.buildStartNode = null;
  uiState.curveStage = 0;
  uiState.curveCtrl = null;
  uiState.slipCtrl = null;
  uiState.slipStartAnchor = null;
  uiState.slipHoverAnchor = null;
  uiState.slipValidation = null;
  uiState.zoneDragStart = null;
  uiState.zonePolyPoints = [];
  uiState.draggingZoneVertex = null;
  uiState.draggingZoneMove = null;
  uiState.draggingParkProp = null;
  uiState.snappedAngleDeg = null;
  uiState.isPanning = false;
  uiState.panStartScreen = null;
  uiState.draggingNodeId = null;
  uiState.pointerDownPos = null;
  activeTouches.clear();
  lastPinchDist = null;
  lastPinchCenter = null;
  if (tool !== 'select') clearSelection();

  // Bottom navigation + map control rail active states
  document.querySelectorAll('.tool-btn[data-tool]').forEach((b) => {
    const t = b.dataset.tool;
    if (b.classList.contains('bnav-btn')) {
      const active =
        (t === 'road' && isRoadMode) ||
        (t === 'select' && isEditGroup) ||
        (t === tool);
      b.classList.toggle('active', active);
    } else {
      b.classList.toggle('active', t === tool);
    }
  });
  document.querySelectorAll('.road-mode-btn[data-roadmode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.roadmode === tool);
  });
  document.querySelectorAll('.edit-action-btn[data-edittool]').forEach((b) => {
    b.classList.toggle('active', b.dataset.edittool === tool);
  });

  // Progressive disclosure: hide road settings popover when leaving Roads mode
  const dockSubBar = document.getElementById('dock-sub-bar');
  const btnRoadSettings = document.getElementById('btn-road-settings-toggle');
  if (dockSubBar && !isRoadMode) {
    dockSubBar.classList.add('hidden');
    if (btnRoadSettings) {
      btnRoadSettings.classList.remove('active');
      btnRoadSettings.setAttribute('aria-expanded', 'false');
    }
  }
  const elevPill = document.getElementById('elev-quick-pill');
  if (elevPill) elevPill.classList.toggle('hidden', !isDrawRoad);
  if (el.btnParallel) el.btnParallel.classList.toggle('hidden', !isDrawRoad);

  // Contextual Tool Panel visibility (only active category is visible)
  const roadCatBar = document.getElementById('road-cat-bar');
  const editStrip = document.getElementById('edit-actions-strip');
  const econStrip = document.getElementById('economy-panel-strip');
  const isZone = tool === 'zone';
  const isService = tool === 'service';
  const isDecor = tool === 'decor';
  const isTerrain = tool === 'terrain';
  const isSlip = tool === 'slip';
  uiState.isPaintingTerrain = false;
  const showRoadStrip = isDrawRoad || tool === 'upgrade';

  if (roadCatBar) {
    roadCatBar.classList.toggle('hidden', !(isRoadMode || tool === 'upgrade'));
  }
  if (btnRoadSettings) {
    btnRoadSettings.classList.toggle('hidden', !isRoadMode);
  }
  if (el.roadTypeStrip) el.roadTypeStrip.classList.toggle('hidden', !showRoadStrip);
  if (el.slipOptionsStrip) el.slipOptionsStrip.classList.toggle('hidden', !isSlip);
  if (el.decorBrushStrip) el.decorBrushStrip.classList.toggle('hidden', !isDecor);
  if (el.terrainBrushStrip) el.terrainBrushStrip.classList.toggle('hidden', !isTerrain);
  if (el.zoneBrushStrip) el.zoneBrushStrip.classList.toggle('hidden', !isZone);
  if (el.serviceBrushStrip) el.serviceBrushStrip.classList.toggle('hidden', !isService);
  if (editStrip) editStrip.classList.toggle('hidden', !isEditGroup);
  if (econStrip) econStrip.classList.toggle('hidden', !isEconomy);

  canvas.style.cursor = tool === 'pan' ? 'grab' : tool === 'select' || isEconomy ? 'default' : 'crosshair';
  updateRoadSettingsLabel();
  syncPropsPanel();
  updateBuildHint();
}

function clearSelection() {
  uiState.selectedSegId = null;
  uiState.selectedNodeId = null;
  uiState.selectedSlipId = null;
  uiState.selectedRoundaboutId = null;
  uiState.selectedZoneId = null;
  uiState.draggingZoneVertex = null;
  uiState.draggingZoneMove = null;
  uiState.draggingParkProp = null;
  syncPropsPanel();
}

function applyRoadTypePreset(typeId) {
  const preset = ROAD_TYPES[typeId];
  if (!preset) return;
  const defaultMedianStyle = preset.id === 'toll' ? 'concrete' : (uiState.buildConfig.medianStyle || 'trees');
  if (uiState.selectedSegId) {
    roadGraph.pushHistory();
    roadGraph.updateSegmentProps(uiState.selectedSegId, {
      type: preset.id,
      lanes: preset.defaultLanes,
      direction: preset.defaultDir,
      median: preset.median,
      medianStyle: defaultMedianStyle,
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
      medianStyle: defaultMedianStyle,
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
  const selZone = uiState.selectedZoneId ? zoneManager.zones.get(uiState.selectedZoneId) : null;
  if (uiState.selectedZoneId && !selZone) uiState.selectedZoneId = null;
  const selRb = uiState.selectedRoundaboutId
    ? roadGraph.roundabouts.find((r) => r.id === uiState.selectedRoundaboutId) || null
    : null;
  if (uiState.selectedRoundaboutId && !selRb) uiState.selectedRoundaboutId = null;
  const showZone = Boolean(selZone);
  const showRB = !showZone && (Boolean(selRb) || (uiState.tool === 'roundabout' && !uiState.selectedSegId && !uiState.selectedNodeId));
  const showNode = !showZone && !selRb && Boolean(uiState.selectedNodeId);

  el.propsRoadSection.classList.toggle('hidden', showRB || showNode || showZone);
  el.propsRoundaboutSection.classList.toggle('hidden', !showRB);
  el.propsNodeSection.classList.toggle('hidden', !showNode);
  if (el.propsZoneSection) el.propsZoneSection.classList.toggle('hidden', !showZone);

  if (showZone && selZone) {
    const zSpec = ZONE_TYPES[selZone.type] || ZONE_TYPES.residential;
    const isBld = selZone.kind === 'building';
    const isSrv = isServiceType(selZone.type);
    const srvSpec = isSrv ? SERVICE_TYPES[selZone.type] : null;
    const bSpec = isBld ? getBuildingSpec(selZone.type, selZone.density) : null;
    const isCustomPolyPark = selZone.type === 'park' && !isBld;
    el.propsTitle.textContent =
      isCustomPolyPark
        ? 'Custom Park Builder'
        : srvSpec
          ? srvSpec.name
          : bSpec
            ? `${bSpec.name} (${bSpec.sizeLabel})`
            : `Edit ${zSpec.name}`;
    if (el.propZoneTypeGroup) {
      el.propZoneTypeGroup.parentElement?.classList.toggle('hidden', isSrv);
      el.propZoneTypeGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.ztype === selZone.type));
    }
    if (el.propZoneDensityRow) {
      el.propZoneDensityRow.classList.toggle('hidden', isCustomPolyPark || isSrv);
    }
    if (el.propZoneDensityGroup) {
      el.propZoneDensityGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.zdens === selZone.density));
    }
    if (el.parkBuilderBlock) {
      el.parkBuilderBlock.classList.toggle('hidden', !isCustomPolyPark);
    }
    if (el.btnDeleteZone) {
      el.btnDeleteZone.textContent = selZone.type === 'park' ? 'Hapus Taman' : isSrv ? 'Hapus Layanan' : 'Hapus Bangunan';
    }
    if (el.propZoneMeta) {
      if (selZone.type === 'park' && isBld && bSpec) {
        el.propZoneMeta.textContent = `${bSpec.width}×${bSpec.depth}m · Radius Hijau ${bSpec.parkRadius || 118}m · Menyerap Polusi & +Nilai Lahan`;
      } else if (selZone.type === 'park') {
        el.propZoneMeta.textContent = `Luas: ${Math.round(selZone.areaSqM || 0)} m² · ${selZone.props.length} objek · Menyerap Polusi & +Nilai Lahan`;
      } else if (isSrv && srvSpec) {
        const served = selZone.servedCount || 0;
        const reqTag = srvSpec.required ? 'Layanan Wajib' : 'Bonus Kenyamanan';
        const rangeTxt = srvSpec.mapWide ? 'Jangkauan Seluruh Peta' : `Jangkauan ${srvSpec.radius}m`;
        el.propZoneMeta.textContent = `${reqTag} · ${rangeTxt} · Melayani ${served} Pemukiman · ${selZone.hasRoadAccess ? 'Aktif ✓' : 'Putus Jalan!'}`;
      } else if (isBld && bSpec) {
        const capTxt = bSpec.pop > 0 ? `Pop +${bSpec.pop}` : `Kerja +${bSpec.jobs}`;
        const happyTxt = `Nyaman ${selZone.happiness ?? 80}%`;
        const issueTxt = selZone.statusIssues && selZone.statusIssues.length > 0 ? ` · ${selZone.statusIssues.join(', ')}` : '';
        el.propZoneMeta.textContent = `${bSpec.width}×${bSpec.depth}m · ${capTxt} · ${happyTxt}${issueTxt}`;
      } else {
        const areaTxt = `${Math.round(selZone.areaSqM || 0)} m²`;
        el.propZoneMeta.textContent = `Luas: ${areaTxt} · ${selZone.buildings.length} bangunan · ${selZone.hasRoadAccess ? 'Akses Jalan ✓' : 'Butuh Jalan!'}`;
      }
    }
    return;
  }

  if (showRB) {
    const rbSpec = computeRoundaboutSpec(
      selRb || {
        radius: uiState.rbRadius,
        lanes: uiState.rbLanes,
        laneWidth: uiState.rbLaneWidth,
        aspectRatio: uiState.rbAspectRatio,
        rotation: uiState.rbRotation,
        kerbStyle: uiState.rbKerbStyle,
        markingMode: uiState.rbMarkingMode,
        showZebraCross: uiState.rbShowZebra,
      }
    );
    el.propsTitle.textContent = selRb ? 'Editor Bundaran (Live)' : 'Pengaturan Bundaran';
    el.propRbRadius.textContent = `${rbSpec.diameter} m`;
    if (el.propRbIsland) el.propRbIsland.textContent = `${rbSpec.islandRadius.toFixed(1)} m`;
    el.propRbLanes.textContent = `${rbSpec.lanes}`;
    if (el.propRbLw) el.propRbLw.textContent = `${rbSpec.laneWidth.toFixed(1)} m`;

    if (el.propRbPresetGroup) {
      const pKey = rbSpec.radius <= 18 ? 'mini' : rbSpec.radius <= 32 ? 'medium' : rbSpec.radius <= 48 ? 'large' : 'mega';
      el.propRbPresetGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.rbpreset === pKey));
    }
    if (el.propRbShapeGroup) {
      el.propRbShapeGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', (b.dataset.rbshape === 'oval') === rbSpec.isOval));
    }
    if (el.rbOvalRow) el.rbOvalRow.classList.toggle('hidden', !rbSpec.isOval);
    if (el.propRbAr) el.propRbAr.textContent = `${rbSpec.aspectRatio.toFixed(2)}×`;
    if (el.propRbKerbGroup) {
      el.propRbKerbGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.rbkerb === rbSpec.kerbStyle));
    }
    if (el.propRbMarkGroup) {
      el.propRbMarkGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.rbmark === rbSpec.markingMode));
    }
    if (el.propRbZebra) el.propRbZebra.checked = rbSpec.showZebraCross;

    // Connected arms editor (visible when editing an existing roundabout)
    if (el.rbArmsBlock && el.rbArmsList && el.rbArmsCount) {
      el.rbArmsBlock.classList.toggle('hidden', !selRb);
      if (selRb) {
        const arms = roadGraph.getRoundaboutArms(selRb.id);
        el.rbArmsCount.textContent = `${arms.length} lengan`;
        el.rbArmsList.innerHTML = '';
        arms.forEach((arm, idx) => {
          const row = document.createElement('div');
          row.className = 'prop-row';
          row.style.margin = '0';
          row.innerHTML = `<span class="prop-label" style="font-size:11px">Lengan ${idx + 1} · ${arm.angleDeg}°</span>`;
          const ctrl = document.createElement('div');
          ctrl.className = 'stepper';
          ctrl.style.gap = '3px';

          const btnRotL = document.createElement('button');
          btnRotL.type = 'button';
          btnRotL.className = 'step-btn';
          btnRotL.title = 'Geser sudut −10°';
          btnRotL.textContent = '↺';
          btnRotL.addEventListener('click', () => {
            if (roadGraph.rotateRoundaboutArm(selRb.id, arm.segId, -10)) {
              rebuildLaneGraph();
              syncPropsPanel();
            }
          });

          const btnRotR = document.createElement('button');
          btnRotR.type = 'button';
          btnRotR.className = 'step-btn';
          btnRotR.title = 'Geser sudut +10°';
          btnRotR.textContent = '↻';
          btnRotR.addEventListener('click', () => {
            if (roadGraph.rotateRoundaboutArm(selRb.id, arm.segId, 10)) {
              rebuildLaneGraph();
              syncPropsPanel();
            }
          });

          const btnLDec = document.createElement('button');
          btnLDec.type = 'button';
          btnLDec.className = 'step-btn';
          btnLDec.title = 'Kurangi lajur lengan';
          btnLDec.textContent = '−';
          btnLDec.addEventListener('click', () => {
            const nextL = Math.max(1, (arm.seg.lanes || 2) - 1);
            roadGraph.updateSegment(arm.segId, { lanes: nextL, laneDirs: defaultLaneDirs(nextL, arm.seg.direction || 'both') }, true);
            rebuildLaneGraph();
            syncPropsPanel();
          });

          const lblL = document.createElement('span');
          lblL.className = 'step-val';
          lblL.style.minWidth = '24px';
          lblL.textContent = `${arm.lanes}L`;

          const btnLInc = document.createElement('button');
          btnLInc.type = 'button';
          btnLInc.className = 'step-btn';
          btnLInc.title = 'Tambah lajur lengan';
          btnLInc.textContent = '+';
          btnLInc.addEventListener('click', () => {
            const nextL = Math.min(8, (arm.seg.lanes || 2) + 1);
            roadGraph.updateSegment(arm.segId, { lanes: nextL, laneDirs: defaultLaneDirs(nextL, arm.seg.direction || 'both') }, true);
            rebuildLaneGraph();
            syncPropsPanel();
          });

          ctrl.append(btnRotL, btnRotR, btnLDec, lblL, btnLInc);
          row.appendChild(ctrl);
          el.rbArmsList.appendChild(row);
        });
      }
    }
    if (el.rbSelectedActions) el.rbSelectedActions.classList.toggle('hidden', !selRb);
    if (el.rbHelpText) {
      el.rbHelpText.textContent = selRb
        ? 'Perubahan diameter, bentuk oval, lajur, kanstin & sudut lengan langsung diperbarui real-time.'
        : 'Ketuk peta untuk menempatkan bundaran. Bisa langsung di atas persimpangan atau jalan utama.';
    }
    return;
  }

  if (showNode) {
    const node = roadGraph.nodes.get(uiState.selectedNodeId);
    if (!node) return;
    const deg = roadGraph.getNodeDegree(node.id);
    const phases = roadGraph.getJunctionPhases(node.id);
    const mode = node.signalMode || 'auto';
    el.propsTitle.textContent = 'Properti Simpul / Lampu Lalin';
    el.nodeDegreeVal.textContent = phases.length >= 2 ? `${deg} ruas · ${phases.length} fase` : `${deg} ruas`;
    el.propSignalModeGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    el.autoSignalRow.classList.toggle('hidden', mode !== 'auto' || phases.length < 2);
    el.propGreenSec.textContent = `${node.signalGreenSec || 9} dtk`;
    el.manualPhaseRow.classList.toggle('hidden', mode !== 'manual' || phases.length < 2);

    if (mode === 'manual' && phases.length >= 2) {
      el.manualPhaseChips.innerHTML = '';
      const activeIdx = node.pendingPhase !== null && node.pendingPhase !== undefined ? node.pendingPhase : node.signalPhase % phases.length;
      phases.forEach((_, idx) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = `F${idx + 1}`;
        b.title = `Aktifkan Hijau Fase ${idx + 1}`;
        b.classList.toggle('active', idx === activeIdx);
        b.addEventListener('click', () => {
          roadGraph.requestManualPhase(node.id, idx);
          syncPropsPanel();
        });
        el.manualPhaseChips.appendChild(b);
      });
    }

    if (el.propNodeSignalToggle) {
      el.propNodeSignalToggle.checked = mode !== 'priority';
    }
    if (el.propNodeYellowBox) {
      el.propNodeYellowBox.checked = node.showYellowBox !== undefined ? Boolean(node.showYellowBox) : mode !== 'priority';
    }
    if (el.propNodeZebra) {
      el.propNodeZebra.checked = node.showZebraCross !== false;
    }
    if (el.propNodeLtor) {
      el.propNodeLtor.checked = node.leftTurnOnRed !== false;
    }
    if (el.propNodeTurns) {
      const at = node.allowedTurns || { left: true, straight: true, right: true };
      el.propNodeTurns.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('active', at[b.dataset.turn] !== false);
      });
    }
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
  el.propElevGroup.querySelectorAll('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.elev) === Math.round(cfg.elevation || 0)));
  syncDockElevation();
  el.propMedian.checked = Boolean(cfg.median);
  if (el.propMedianStyleRow) {
    el.propMedianStyleRow.classList.toggle('hidden', !cfg.median);
  }
  if (el.propMedianStyleGroup) {
    const activeStyle = cfg.medianStyle || (cfg.type === 'toll' ? 'concrete' : 'trees');
    el.propMedianStyleGroup.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset.mstyle === activeStyle);
    });
  }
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
  uiState.snappedAngleDeg = null;

  // Dedicated center-snap for Roundabout tool: snaps dead-center onto intersections or main road centerlines!
  if (uiState.tool === 'roundabout') {
    const nodeSnapR = Math.max(22, 28 / camera.zoom);
    let bestNode = null;
    let bestD = nodeSnapR;
    for (const n of roadGraph.nodes.values()) {
      if (n.roundaboutId || (n.elevation || 0) !== 0) continue;
      const deg = roadGraph.getNodeDegree(n.id);
      if (deg < 2) continue;
      const d = dist(n.x, n.y, wx, wy);
      if (d < bestD) {
        bestD = d;
        bestNode = n;
      }
    }
    if (bestNode) {
      return { type: 'rb-node', x: bestNode.x, y: bestNode.y, node: bestNode, label: 'PUSAT SIMPANG ✓' };
    }

    const segSnapR = Math.max(18, 24 / camera.zoom);
    const segHit = roadGraph.findNearestSegment(wx, wy, segSnapR, 0);
    if (segHit && !segHit.seg.isRoundabout) {
      return { type: 'rb-road', x: segHit.point.x, y: segHit.point.y, seg: segHit.seg, label: 'TENGAH JALAN ✓' };
    }

    if (uiState.showGrid) {
      const grid = camera.zoom > 0.85 ? 25 : 50;
      const gx = Math.round(wx / grid) * grid;
      const gy = Math.round(wy / grid) * grid;
      if (dist(wx, wy, gx, gy) < Math.max(8, 12 / camera.zoom)) {
        return { type: 'grid', x: gx, y: gy };
      }
    }
    return { type: 'free', x: wx, y: wy };
  }

  // Magnetic Roundabout Ring Snap for road tools (elev === 0): makes connecting ANY road type
  // (1-way, local, collector, arterial, avenue, ramp, busway) at any angle completely effortless!
  if ((uiState.tool === 'straight' || uiState.tool === 'curve') && elev === 0 && roadGraph.roundabouts.length > 0) {
    const rbMargin = Math.max(16, 22 / camera.zoom);
    for (const rb of roadGraph.roundabouts) {
      const dCenter = dist(wx, wy, rb.cx, rb.cy);
      if (dCenter <= rb.radius + rbMargin) {
        // Compute exact radial point on the roundabout ring toward cursor (or from buildStart if hovering center)
        let ang = Math.atan2(wy - rb.cy, wx - rb.cx);
        if (dCenter < rb.radius * 0.55 && uiState.buildStart) {
          ang = Math.atan2(uiState.buildStart.y - rb.cy, uiState.buildStart.x - rb.cx);
        }
        const rx = rb.cx + Math.cos(ang) * rb.radius;
        const ry = rb.cy + Math.sin(ang) * rb.radius;

        // Prefer existing ring node if close to keep ring clean
        let bestNode = null;
        let bestNodeD = 9.5;
        for (const n of roadGraph.nodes.values()) {
          if (n.roundaboutId !== rb.id) continue;
          const nd = dist(n.x, n.y, rx, ry);
          if (nd < bestNodeD) {
            bestNodeD = nd;
            bestNode = n;
          }
        }
        if (bestNode) {
          return { type: 'node', x: bestNode.x, y: bestNode.y, node: bestNode, label: 'SAMBUNG BUNDARAN ✓' };
        }

        // Otherwise snap directly onto the nearest roundabout ring segment at exact angle
        const segHit = roadGraph.findNearestSegment(rx, ry, 14, 0);
        if (segHit && segHit.seg.roundaboutId === rb.id) {
          return {
            type: 'segment',
            x: segHit.point.x,
            y: segHit.point.y,
            seg: segHit.seg,
            t: segHit.t,
            label: 'SAMBUNG BUNDARAN ✓',
          };
        }
      }
    }
  }

  const snapRadius = Math.max(14, 18 / camera.zoom);
  const isUnderpassBuild = (uiState.tool === 'straight' || uiState.tool === 'curve') && (uiState.buildConfig.type === 'underpass' || elev < 0);
  const snapTargetElev = isUnderpassBuild ? 0 : elev;
  let baseSnap = roadGraph.findSnapPoint(wx, wy, snapRadius, null, snapTargetElev);
  if (isUnderpassBuild && baseSnap.type === 'free') {
    const ugSnap = roadGraph.findSnapPoint(wx, wy, snapRadius, null, elev);
    if (ugSnap.type !== 'free') baseSnap = ugSnap;
  }

  // Priority 1 & 2: always snap cleanly to existing nodes/endpoints or mid-segments
  if (baseSnap.type !== 'free') {
    if (baseSnap.node && baseSnap.node.roundaboutId) {
      return { ...baseSnap, label: 'SAMBUNG BUNDARAN ✓' };
    }
    if (baseSnap.seg && baseSnap.seg.isRoundabout) {
      return { ...baseSnap, label: 'SAMBUNG BUNDARAN ✓' };
    }
    return baseSnap;
  }

  const isFreehandPed = uiState.buildConfig && uiState.buildConfig.type === 'pedestrian' && !shiftKey;

  // Priority 3: Magnetic straight/45° angle snap from active buildStart (or Shift forced snap)
  if (!isFreehandPed && (uiState.showGrid || shiftKey) && uiState.buildStart && (uiState.tool === 'straight' || uiState.tool === 'curve')) {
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
  if (!isFreehandPed && uiState.showGrid && (uiState.tool === 'straight' || uiState.tool === 'curve')) {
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
    // 1. If a Park is currently selected and user picked a Park Prop brush (add/erase), apply directly inside park!
    if (uiState.selectedZoneId) {
      const selZone = zoneManager.zones.get(uiState.selectedZoneId);
      if (selZone && selZone.type === 'park' && uiState.parkPropBrush !== 'move') {
        if (uiState.parkPropBrush === 'erase') {
          const hitProp = zoneManager.findParkPropAt(selZone.id, wx, wy, Math.max(6, 10 / camera.zoom));
          if (hitProp) {
            zoneManager.deleteParkProp(selZone.id, hitProp.id);
            syncPropsPanel();
            return;
          }
        } else if (zoneManager.findZoneAt(wx, wy)?.id === selZone.id) {
          const res = zoneManager.addParkProp(selZone.id, uiState.parkPropBrush, wx, wy, roadGraph, currentTerrain);
          if (res.ok) {
            syncPropsPanel();
          } else if (res.reason) {
            showToast(`⚠ ${res.reason}`, 1500);
          }
          return;
        }
      }
    }

    const nodeHit = roadGraph.findNearestNode(wx, wy, Math.max(16, 22 / camera.zoom));
    if (nodeHit) {
      if (nodeHit.roundaboutId) {
        uiState.selectedRoundaboutId = nodeHit.roundaboutId;
        uiState.selectedNodeId = null;
        uiState.selectedSegId = null;
        uiState.selectedZoneId = null;
      } else {
        uiState.selectedNodeId = nodeHit.id;
        uiState.selectedSegId = null;
        uiState.selectedZoneId = null;
        uiState.selectedRoundaboutId = null;
      }
      syncPropsPanel();
      setPropsOpen(true);
      return;
    }
    const segHit = roadGraph.findNearestSegment(wx, wy, Math.max(10, 14 / camera.zoom));
    if (segHit) {
      if (segHit.seg.isRoundabout && segHit.seg.roundaboutId) {
        uiState.selectedRoundaboutId = segHit.seg.roundaboutId;
        uiState.selectedSegId = null;
        uiState.selectedNodeId = null;
        uiState.selectedZoneId = null;
      } else {
        uiState.selectedSegId = segHit.seg.id;
        uiState.selectedNodeId = null;
        uiState.selectedZoneId = null;
        uiState.selectedRoundaboutId = null;
      }
      syncPropsPanel();
      setPropsOpen(true);
      return;
    }
    const rbHit = roadGraph.findRoundaboutAt ? roadGraph.findRoundaboutAt(wx, wy, 4) : null;
    if (rbHit) {
      uiState.selectedRoundaboutId = rbHit.id;
      uiState.selectedSegId = null;
      uiState.selectedNodeId = null;
      uiState.selectedZoneId = null;
      syncPropsPanel();
      setPropsOpen(true);
      return;
    }
    const zoneHit = zoneManager.findZoneAt(wx, wy);
    if (zoneHit) {
      uiState.selectedZoneId = zoneHit.id;
      uiState.selectedSegId = null;
      uiState.selectedNodeId = null;
      uiState.selectedRoundaboutId = null;
      syncPropsPanel();
      setPropsOpen(true);
      updateBuildHint();
      return;
    }
    clearSelection();
    setPropsOpen(false);
    return;
  }

  if (uiState.tool === 'decor') {
    const dKind = uiState.decorBrush || 'traffic_light';
    if (dKind === 'erase') {
      const preSnap = captureCitySnapshot();
      const removed = zoneManager.removeRoadDecorAt(wx, wy, Math.max(11, 15 / camera.zoom));
      if (removed) {
        globalUndoStack.push(preSnap);
        if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
        globalRedoStack.length = 0;
        updateHistoryButtons();
        const sp = ROAD_DECOR_TYPES[removed.kind];
        showToast(`${sp ? sp.name : 'Dekorasi jalan'} dihapus`, 1300);
        return;
      }
      // Also allow turning off junction signals / yellow box when clicking a junction with erase!
      const jNode = roadGraph.findNearestNode(wx, wy, Math.max(14, 18 / camera.zoom));
      if (jNode && roadGraph.getNodeDegree(jNode.id) >= 3 && (jNode.signalMode !== 'none' || jNode.showYellowBox)) {
        pushGlobalUndo();
        jNode.signalMode = 'none';
        jNode.showYellowBox = false;
        jNode._userConfiguredSignals = true;
        jNode._userConfiguredMarkings = true;
        roadGraph.version++;
        rebuildLaneGraph();
        showToast('Lampu lalin & Yellow Box persimpangan dinonaktifkan', 1500);
        return;
      }
      showToast('Tidak ada dekorasi jalan di titik ini', 1200);
      return;
    }

    const preSnap = captureCitySnapshot();
    const res = zoneManager.addRoadDecor(dKind, wx, wy, roadGraph);
    if (res.ok) {
      globalUndoStack.push(preSnap);
      if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
      globalRedoStack.length = 0;
      updateHistoryButtons();
      if (res.activatedJunction) rebuildLaneGraph();
      const sp = ROAD_DECOR_TYPES[dKind];
      showToast(
        res.activatedJunction
          ? `${sp ? sp.name : dKind} diaktifkan di persimpangan`
          : `${sp ? sp.name : dKind} terpasang`,
        1400
      );
    } else if (res.reason) {
      showToast(`⚠ ${res.reason}`, 1500);
    }
    return;
  }

  if (uiState.tool === 'zone') {
    if (uiState.zoneBrush === 'erase') {
      const hitSp = zoneManager.findStreetPropAt(wx, wy, Math.max(14, 18 / camera.zoom));
      if (hitSp) {
        pushGlobalUndo();
        const names = { ojol: 'Pangkalan Ojol', pakogah: 'Pak Ogah', tollgate: 'Gerbang Tol GTO', polantas: 'Pos Polantas' };
        zoneManager.deleteStreetProp(hitSp.id);
        showToast(`${names[hitSp.type] || 'Fasilitas'} dihapus`, 1300);
        return;
      }
      const hitBs = zoneManager.findBusStopAt(wx, wy, Math.max(14, 18 / camera.zoom));
      if (hitBs) {
        pushGlobalUndo();
        zoneManager.deleteBusStop(hitBs.id);
        showToast('Halte Bus dihapus', 1300);
        return;
      }
      const hitZ = zoneManager.findZoneAt(wx, wy);
      if (hitZ) {
        pushGlobalUndo();
        const lbl = hitZ.type === 'park' ? 'Taman' : hitZ.buildingName || 'Bangunan';
        zoneManager.deleteZone(hitZ.id);
        showToast(`${lbl} dihapus`, 1300);
        return;
      }
      const preLmSnap = captureCitySnapshot();
      const hitLm = zoneManager.removeLandmarkAt(wx, wy, Math.max(12, 16 / camera.zoom));
      if (hitLm) {
        globalUndoStack.push(preLmSnap);
        if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
        globalRedoStack.length = 0;
        updateHistoryButtons();
        const lmSpec = LANDMARK_TYPES[hitLm.kind];
        showToast(`${lmSpec ? lmSpec.name : 'Landmark'} dihapus`, 1300);
        return;
      }
      const hitNat = zoneManager.removeFreePropAt(wx, wy, Math.max(10, 14 / camera.zoom));
      if (hitNat) {
        pushGlobalUndo();
        const nSpec = FREE_NATURE_TYPES[hitNat.kind];
        showToast(`${nSpec ? nSpec.name : 'Dekorasi RTH'} dihapus`, 1100);
      }
      return;
    }

    if (uiState.zoneBrush === 'landmark') {
      const preSnap = captureCitySnapshot();
      const res = zoneManager.addLandmark(uiState.landmarkBrush, wx, wy, roadGraph, currentTerrain);
      if (res.ok) {
        globalUndoStack.push(preSnap);
        if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
        globalRedoStack.length = 0;
        updateHistoryButtons();
        const lmSpec = LANDMARK_TYPES[res.landmark.kind];
        const locTxt = res.inRoundabout ? 'di Pusat Bundaran' : 'di lahan kota';
        showToast(`${lmSpec ? lmSpec.name : 'Landmark'} terpasang ${locTxt}!`, 1900);
      } else if (res.reason) {
        showToast(`⚠ ${res.reason}`, 1800);
      }
      return;
    }

    if (uiState.zoneBrush === 'nature') {
      const preSnap = captureCitySnapshot();
      const added = zoneManager.addFreeProp(uiState.natureBrush, wx, wy, currentTerrain);
      if (added) {
        globalUndoStack.push(preSnap);
        if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
        globalRedoStack.length = 0;
        updateHistoryButtons();
      } else {
        showToast('⚠ Tempatkan di lahan darat dalam wilayah peta (tidak terlalu berdempetan)', 1500);
      }
      return;
    }

    if (uiState.zoneBrush === 'busstop') {
      const preSnap = captureCitySnapshot();
      const res = zoneManager.addBusStop(wx, wy, roadGraph, currentTerrain);
      if (res.ok) {
        globalUndoStack.push(preSnap);
        if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
        globalRedoStack.length = 0;
        updateHistoryButtons();
        showToast('Halte Bus Sudirman (TransJabodetabek) + Marka Merah BUS STOP terpasang!', 2000);
      } else if (res.reason) {
        showToast(`⚠ ${res.reason}`, 1800);
      }
      return;
    }

    if (
      uiState.zoneBrush === 'ojol' ||
      uiState.zoneBrush === 'pakogah' ||
      uiState.zoneBrush === 'tollgate' ||
      uiState.zoneBrush === 'polantas'
    ) {
      const preSnap = captureCitySnapshot();
      const res = zoneManager.addStreetProp(uiState.zoneBrush, wx, wy, roadGraph, currentTerrain);
      if (res.ok) {
        globalUndoStack.push(preSnap);
        if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
        globalRedoStack.length = 0;
        updateHistoryButtons();
        const msgs = {
          ojol: 'Pangkalan Ojol + Zona Drop-Off hijau terpasang!',
          pakogah: 'Pak Ogah bertugas mengatur lalu lintas simpang ini!',
          tollgate: `Gerbang Tol Otomatis (GTO ${res.prop.lanes}L e-Toll) terpasang!`,
          polantas: 'Pos Polantas aktif (Radius 75m tertibkan Angkot & bantu Lampu Lalin)!',
        };
        showToast(msgs[uiState.zoneBrush] || 'Fasilitas jalan terpasang!', 2100);
      } else if (res.reason) {
        showToast(`⚠ ${res.reason}`, 1800);
      }
      return;
    }

    // Penduduk / Komersil / Industri / Taman: direct 3-level road-connected building placement!
    if (
      uiState.zoneBrush === 'residential' ||
      uiState.zoneBrush === 'commercial' ||
      uiState.zoneBrush === 'industrial' ||
      uiState.zoneBrush === 'park'
    ) {
      const preSnap = captureCitySnapshot();
      const res = zoneManager.addBuilding(wx, wy, uiState.zoneBrush, uiState.zoneDensity, roadGraph, currentTerrain);
      if (res.ok) {
        globalUndoStack.push(preSnap);
        if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
        globalRedoStack.length = 0;
        updateHistoryButtons();
        const bSpec = getBuildingSpec(res.zone.type, res.zone.density);
        if (res.envWarning) {
          showToast(`⚠ ${res.envWarning}`, 2600);
        } else {
          showToast(`${bSpec ? `${bSpec.name} (${bSpec.sizeLabel})` : 'Bangunan'} terhubung ke jalan!`, 1600);
        }
      } else if (res.reason) {
        showToast(`⚠ ${res.reason}`, 1800);
      }
      return;
    }

    // Taman (Custom Park Builder): freeform Polygon or Drag-Rectangle
    if (uiState.zoneShape === 'polygon') {
      if (!isPointInBoundary(wx, wy, currentTerrain)) {
        showToast('⚠ Titik poligon harus berada di dalam batas wilayah!', 1600);
        return;
      }
      const pts = uiState.zonePolyPoints;
      if (pts.length >= 3 && dist(wx, wy, pts[0].x, pts[0].y) < Math.max(10, 16 / camera.zoom)) {
        finishRoadChain();
        return;
      }
      pts.push({ x: wx, y: wy });
      updateBuildHint();
      return;
    }
    // Single-tap rect park: create a neat 34x34m custom park centered at tap!
    const preSnap = captureCitySnapshot();
    const res = zoneManager.addRectZone(wx - 17, wy - 17, wx + 17, wy + 17, 'park', uiState.zoneDensity, roadGraph, currentTerrain);
    if (res.ok) {
      globalUndoStack.push(preSnap);
      if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
      globalRedoStack.length = 0;
      updateHistoryButtons();
      showToast('Taman Kustom dibuat! (Klik dengan Edit untuk desain isi taman)', 1700);
    } else if (res.reason) {
      showToast(`⚠ ${res.reason}`, 1800);
    }
    return;
  }

  if (uiState.tool === 'service') {
    if (uiState.serviceBrush === 'erase') {
      const hitZ = zoneManager.findZoneAt(wx, wy);
      if (hitZ) {
        pushGlobalUndo();
        const srv = SERVICE_TYPES[hitZ.type];
        const lbl = srv ? srv.name : hitZ.type === 'park' ? 'Taman' : hitZ.buildingName || 'Bangunan';
        zoneManager.deleteZone(hitZ.id);
        if (uiState.selectedZoneId === hitZ.id) clearSelection();
        showToast(`${lbl} dihapus`, 1300);
      }
      return;
    }
    const srv = SERVICE_TYPES[uiState.serviceBrush];
    if (srv) {
      const preSnap = captureCitySnapshot();
      const res = zoneManager.addBuilding(wx, wy, uiState.serviceBrush, 'medium', roadGraph, currentTerrain);
      if (res.ok) {
        globalUndoStack.push(preSnap);
        if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
        globalRedoStack.length = 0;
        updateHistoryButtons();
        const served = res.zone.servedCount || 0;
        const rangeTxt = srv.mapWide ? 'Seluruh Peta' : `Jangkauan ${srv.radius}m`;
        showToast(`${srv.name} terbangun (${rangeTxt} · Melayani ${served} Pemukiman)!`, 2000);
      } else if (res.reason) {
        showToast(`⚠ ${res.reason}`, 1800);
      }
    }
    return;
  }

  if (uiState.tool === 'upgrade') {
    const slipHit = findNearestSlipRoad(roadGraph, wx, wy, Math.max(9, 12 / camera.zoom));
    if (slipHit) {
      pushGlobalUndo();
      const nextLanes = (slipHit.slip.lanes || 1) === 1 ? 2 : 1;
      roadGraph.updateSlipRoad(slipHit.slip.id, { lanes: nextLanes }, true);
      rebuildLaneGraph();
      showToast(`Slip Road di-upgrade → ${nextLanes} Lajur`, 1600);
      return;
    }
    const segHit = roadGraph.findNearestSegment(wx, wy, Math.max(12, 16 / camera.zoom));
    if (segHit && !segHit.seg.isRoundabout) {
      pushGlobalUndo();
      roadGraph.upgradeSegment(segHit.seg.id, { ...uiState.buildConfig });
      rebuildLaneGraph();
      const tName = ROAD_TYPES[uiState.buildConfig.type]?.name || uiState.buildConfig.type;
      showToast(`Upgrade berhasil → ${tName} (${uiState.buildConfig.lanes} lajur)`);
    } else if (segHit && segHit.seg.isRoundabout) {
      showToast('Gunakan mode Edit untuk mengubah bundaran');
    }
    return;
  }

  if (uiState.tool === 'delete') {
    // Universal Bulldozer: deletes slip roads, street props, bus stops, roads, nodes, buildings, services, RTH props & map trees (EXCEPT native railways!)
    const hitR = Math.max(11, 16 / camera.zoom);
    const slipHit = findNearestSlipRoad(roadGraph, wx, wy, Math.max(9, 12 / camera.zoom));
    if (slipHit) {
      pushGlobalUndo();
      roadGraph.deleteSlipRoad(slipHit.slip.id, true);
      rebuildLaneGraph();
      showToast('Slip Road dihapus (jalan utama tetap utuh)', 1400);
      return;
    }
    const hitSp = zoneManager.findStreetPropAt(wx, wy, hitR);
    if (hitSp) {
      pushGlobalUndo();
      const names = { ojol: 'Pangkalan Ojol', pakogah: 'Pak Ogah', tollgate: 'Gerbang Tol GTO', polantas: 'Pos Polantas' };
      zoneManager.deleteStreetProp(hitSp.id);
      showToast(`${names[hitSp.type] || 'Fasilitas jalan'} dihapus`, 1300);
      return;
    }
    const hitBs = zoneManager.findBusStopAt(wx, wy, hitR);
    if (hitBs) {
      pushGlobalUndo();
      zoneManager.deleteBusStop(hitBs.id);
      showToast('Halte Bus dihapus', 1300);
      return;
    }
    const preLmSnap = captureCitySnapshot();
    const hitLm = zoneManager.removeLandmarkAt(wx, wy, Math.max(10, 14 / camera.zoom));
    if (hitLm) {
      globalUndoStack.push(preLmSnap);
      if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
      globalRedoStack.length = 0;
      updateHistoryButtons();
      const lmSpec = LANDMARK_TYPES[hitLm.kind];
      showToast(`${lmSpec ? lmSpec.name : 'Landmark'} dihapus`, 1300);
      return;
    }
    const preRdSnap = captureCitySnapshot();
    const hitRd = zoneManager.removeRoadDecorAt(wx, wy, Math.max(9, 13 / camera.zoom));
    if (hitRd) {
      globalUndoStack.push(preRdSnap);
      if (globalUndoStack.length > MAX_GLOBAL_HISTORY) globalUndoStack.shift();
      globalRedoStack.length = 0;
      updateHistoryButtons();
      const rdSpec = ROAD_DECOR_TYPES[hitRd.kind];
      showToast(`${rdSpec ? rdSpec.name : 'Dekorasi jalan'} dihapus`, 1300);
      return;
    }
    const segHit = roadGraph.findNearestSegment(wx, wy, Math.max(10, 14 / camera.zoom));
    if (segHit) {
      pushGlobalUndo();
      const refund = refundRoadSegment(segHit.seg);
      roadGraph.deleteSegment(segHit.seg.id, true);
      rebuildLaneGraph();
      if (refund > 0) showToast(`Ruas jalan dihapus (+${formatRupiah(refund)})`, 1400);
      return;
    }
    const nodeHit = roadGraph.findNearestNode(wx, wy, Math.max(10, 14 / camera.zoom));
    if (nodeHit) {
      pushGlobalUndo();
      roadGraph.deleteNode(nodeHit.id, true);
      rebuildLaneGraph();
      return;
    }
    const zoneHit = zoneManager.findZoneAt(wx, wy);
    if (zoneHit) {
      pushGlobalUndo();
      const srv = SERVICE_TYPES[zoneHit.type];
      const lbl = srv ? srv.name : zoneHit.type === 'park' ? 'Taman' : zoneHit.buildingName || 'Kawasan';
      zoneManager.deleteZone(zoneHit.id);
      if (uiState.selectedZoneId === zoneHit.id) clearSelection();
      showToast(`${lbl} dihapus`, 1300);
      return;
    }
    const hitNat = zoneManager.removeFreePropAt(wx, wy, Math.max(10, 14 / camera.zoom));
    if (hitNat) {
      pushGlobalUndo();
      const nSpec = FREE_NATURE_TYPES[hitNat.kind];
      showToast(`${nSpec ? nSpec.name : 'Aset RTH'} dihapus`, 1100);
      return;
    }
    // Delete native map trees (NEVER touches native railways!)
    if (currentTerrain && currentTerrain.trees && currentTerrain.trees.length > 0) {
      if (!currentTerrain._manualClearedTrees) currentTerrain._manualClearedTrees = new Set();
      let bestIdx = -1;
      let bestD = Math.max(8, 12 / camera.zoom);
      for (let i = 0; i < currentTerrain.trees.length; i++) {
        if (currentTerrain._manualClearedTrees.has(i)) continue;
        const tr = currentTerrain.trees[i];
        const d = dist(wx, wy, tr.x, tr.y);
        if (d < bestD + (tr.radius || 3) * 0.65) {
          bestD = d;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        pushGlobalUndo();
        const tr = currentTerrain.trees[bestIdx];
        currentTerrain._manualClearedTrees.add(bestIdx);
        if (renderer && renderer._spawnPoof) {
          renderer._spawnPoof(tr.x, tr.y, tr.radius || 4, tr.kind || 'tree');
        }
        showToast('Pohon dihapus', 1000);
      }
    }
    return;
  }

  if (uiState.tool === 'roundabout') {
    const cx = snap.x;
    const cy = snap.y;
    const rbOpts = {
      radius: uiState.rbRadius,
      lanes: uiState.rbLanes,
      laneWidth: uiState.rbLaneWidth,
      aspectRatio: uiState.rbAspectRatio,
      rotation: uiState.rbRotation,
      kerbStyle: uiState.rbKerbStyle,
      markingMode: uiState.rbMarkingMode,
      showZebraCross: uiState.rbShowZebra,
      type: uiState.buildConfig.type === 'local' ? 'collector' : 'arterial',
    };
    const rbSpec = computeRoundaboutSpec({ ...rbOpts, cx, cy });
    if (!isCircleInBoundary(cx, cy, Math.max(rbSpec.rx, rbSpec.ry) + rbSpec.halfP + 2, currentTerrain)) {
      showToast('⚠ Bundaran harus berada di dalam batas peta wilayah!', 1800);
      return;
    }
    const rbObstacle = zoneManager.findObstacleInCircle(cx, cy, Math.max(rbSpec.rx, rbSpec.ry) + rbSpec.halfP);
    if (rbObstacle) {
      showToast(`⚠ Tidak dapat membangun bundaran menimpa ${rbObstacle.name}!`, 1900);
      return;
    }
    roadGraph.addRoundabout(cx, cy, rbOpts);
    rebuildLaneGraph();
    showToast(
      snap.type === 'rb-node'
        ? `Bundaran Ø${rbSpec.diameter}m (${rbSpec.lanes}L) dipasang di pusat simpang!`
        : snap.type === 'rb-road'
          ? `Bundaran Ø${rbSpec.diameter}m (${rbSpec.lanes}L) dipasang di jalan utama!`
          : `Bundaran Ø${rbSpec.diameter}m (${rbSpec.lanes}L) dibuat — klik dengan Edit untuk ubah live`
    );
    return;
  }

  const getSnapElevation = (sObj, fallbackElev) => {
    if (!sObj) return fallbackElev;
    if (sObj.node) return sObj.node.elevation || 0;
    if (sObj.seg) return Math.round(roadGraph.getSegmentElevationAt(sObj.seg, sObj.t));
    return fallbackElev;
  };

  const commitParallelPair = (p0, ctrlPt, p1, startElev, endElev) => {
    const singleLanes = Math.max(1, Math.min(6, uiState.buildConfig.lanes));
    const baseCfg = {
      ...uiState.buildConfig,
      lanes: singleLanes,
      direction: 'forward',
      laneDirs: defaultLaneDirs(singleLanes, 'forward'),
      median: false,
    };
    const singleSpec = computeRoadGeometrySpec(baseCfg);
    const halfGap = singleSpec.totalW * 0.5 + 2.2;
    const t0 = quadTangent(p0, ctrlPt, p1, 0);
    const tM = quadTangent(p0, ctrlPt, p1, 0.5);
    const t1 = quadTangent(p0, ctrlPt, p1, 1);
    const n0 = { x: -t0.y, y: t0.x };
    const nM = { x: -tM.y, y: tM.x };
    const n1 = { x: -t1.y, y: t1.x };

    roadGraph.pushHistory();
    const pairLen = quadLength(p0, ctrlPt, p1) * 2;
    if (!trySpendRoadBuild(pairLen, baseCfg.type)) return;
    // Indonesia LHT: left side (-1 normal) goes forward, right side (+1 normal) goes reverse
    const leftStart = roadGraph.findSnapPoint(p0.x - n0.x * halfGap, p0.y - n0.y * halfGap, 10, null, startElev);
    const leftEnd = roadGraph.findSnapPoint(p1.x - n1.x * halfGap, p1.y - n1.y * halfGap, 10, null, endElev);
    const ln0 = resolveSnapNode(leftStart, startElev);
    const ln1 = resolveSnapNode(leftEnd, endElev);
    const lCtrl = { x: ctrlPt.x - nM.x * halfGap, y: ctrlPt.y - nM.y * halfGap };
    if (ln0 && ln1 && ln0.id !== ln1.id) {
      roadGraph.insertSegmentWithIntersections(ln0.id, ln1.id, baseCfg, lCtrl);
    }

    const rightStart = roadGraph.findSnapPoint(p0.x + n0.x * halfGap, p0.y + n0.y * halfGap, 10, null, startElev);
    const rightEnd = roadGraph.findSnapPoint(p1.x + n1.x * halfGap, p1.y + n1.y * halfGap, 10, null, endElev);
    const rn0 = resolveSnapNode(rightStart, startElev);
    const rn1 = resolveSnapNode(rightEnd, endElev);
    const rCtrl = { x: ctrlPt.x + nM.x * halfGap, y: ctrlPt.y + nM.y * halfGap };
    if (rn0 && rn1 && rn0.id !== rn1.id) {
      roadGraph.insertSegmentWithIntersections(rn1.id, rn0.id, baseCfg, rCtrl);
    }
    rebuildLaneGraph();
    showToast(`Jalan Kembar Paralel (${singleLanes}+${singleLanes} lajur) dibuat!`);
  };

  // Helper: compute automatic smooth Bezier control point for Trafficity-style Slip Road
  const computeSlipRoadControl = (startObj, endObj) => {
    const p0 = { x: startObj.x, y: startObj.y };
    const p2 = { x: endObj.x, y: endObj.y };
    const dx = p2.x - p0.x;
    const dy = p2.y - p0.y;
    const chord = Math.hypot(dx, dy);
    if (chord < 6) return { x: (p0.x + p2.x) * 0.5, y: (p0.y + p2.y) * 0.5 };

    const getRoadDirToward = (snapObj, otherPt) => {
      let tan = null;
      if (snapObj && snapObj.seg) {
        const s0 = roadGraph.nodes.get(snapObj.seg.n0);
        const s1 = roadGraph.nodes.get(snapObj.seg.n1);
        if (s0 && s1) tan = quadTangent(s0, snapObj.seg.ctrl, s1, snapObj.t ?? 0.5);
      } else if (snapObj && snapObj.node) {
        const segs = roadGraph.getNodeSegments(snapObj.node.id);
        if (segs.length > 0) {
          const s = segs[0];
          const s0 = roadGraph.nodes.get(s.n0);
          const s1 = roadGraph.nodes.get(s.n1);
          if (s0 && s1) tan = quadTangent(s0, s.ctrl, s1, s.n0 === snapObj.node.id ? 0.05 : 0.95);
        }
      }
      if (!tan) return null;
      const toOtherX = otherPt.x - snapObj.x;
      const toOtherY = otherPt.y - snapObj.y;
      const dot = tan.x * toOtherX + tan.y * toOtherY;
      return dot >= 0 ? tan : { x: -tan.x, y: -tan.y };
    };

    const d0 = getRoadDirToward(startObj.snap || startObj, p2);
    const d1 = getRoadDirToward(endObj, p0);

    // Intersect road tangents for a natural sweeping bypass curve around intersection corners!
    if (d0 && d1) {
      const denom = d0.x * d1.y - d0.y * d1.x;
      if (Math.abs(denom) > 0.14) {
        const t = (dx * d1.y - dy * d1.x) / denom;
        const u = (dx * d0.y - dy * d0.x) / denom;
        if (t > 2 && u > 2 && t < chord * 1.15 && u < chord * 1.15) {
          // Pull gently inward (0.76) so the quadratic Bezier hugs the corner smoothly
          const ix = p0.x + d0.x * t;
          const iy = p0.y + d0.y * t;
          const midX = (p0.x + p2.x) * 0.5;
          const midY = (p0.y + p2.y) * 0.5;
          return { x: midX * 0.22 + ix * 0.78, y: midY * 0.22 + iy * 0.78 };
        }
      }
    }

    // Gentle organic bow fallback when snapping to free terrain or parallel roads
    const nx = -dy / chord;
    const ny = dx / chord;
    const bow = Math.min(24, chord * 0.22);
    return {
      x: (p0.x + p2.x) * 0.5 + nx * bow,
      y: (p0.y + p2.y) * 0.5 + ny * bow,
    };
  };

  // Helper: commit a Trafficity-style engineered 1-lane Slip Road (auto-oriented for Indonesia LHT!)
  const commitSlipRoad = (startObj, endSnap) => {
    if (dist(startObj.x, startObj.y, endSnap.x, endSnap.y) < 16) {
      showToast('Slip Road terlalu pendek (min 16m)', 1600);
      finishRoadChain();
      return;
    }

    // Auto-orient (start -> end) so it always flows as a proper Left-Hand-Traffic (LHT) left-turn bypass!
    let sObj = startObj;
    let eSnap = endSnap;
    const getSegDir = (snapObj, towardPt) => {
      if (!snapObj || !snapObj.seg) return null;
      const a0 = roadGraph.nodes.get(snapObj.seg.n0);
      const a1 = roadGraph.nodes.get(snapObj.seg.n1);
      if (!a0 || !a1) return null;
      const tan = quadTangent(a0, snapObj.seg.ctrl, a1, snapObj.t ?? 0.5);
      const dot = tan.x * (towardPt.x - snapObj.x) + tan.y * (towardPt.y - snapObj.y);
      return dot >= 0 ? tan : { x: -tan.x, y: -tan.y };
    };
    const dA = getSegDir(sObj.snap || sObj, eSnap);
    const dB = getSegDir(eSnap, { x: eSnap.x + (eSnap.x - sObj.x), y: eSnap.y + (eSnap.y - sObj.y) });
    if (dA && dB) {
      // In Canvas y-down coords, left turn has cross(dA, dB) < 0. If player drew right-turn (> 0), flip smoothly!
      const cross = dA.x * dB.y - dA.y * dB.x;
      if (cross > 0.18) {
        const tmpStart = { x: eSnap.x, y: eSnap.y, snap: eSnap, elevation: getSnapElevation(eSnap, elev) };
        eSnap = sObj.snap || { type: 'free', x: sObj.x, y: sObj.y };
        sObj = tmpStart;
      }
    }

    const startElev = sObj.elevation ?? elev;
    const endElev = getSnapElevation(eSnap, elev);
    const ctrl = computeSlipRoadControl(sObj, eSnap);

    roadGraph.pushHistory();
    const n0 = resolveSnapNode(sObj.snap, startElev);
    const n1 = resolveSnapNode(eSnap, endElev);
    if (n0 && n1 && n0.id !== n1.id) {
      // Keep slip road branch/merge nodes in free-flow priority mode (NO extra traffic lights!)
      if (roadGraph.getNodeDegree(n0.id) <= 2) {
        n0.signalMode = 'priority';
        n0.isSlipNode = true;
      }
      if (roadGraph.getNodeDegree(n1.id) <= 2) {
        n1.signalMode = 'priority';
        n1.isSlipNode = true;
      }
      const slipLanes = 1;
      const matchRoadType =
        (sObj.snap && sObj.snap.seg && sObj.snap.seg.type) ||
        (eSnap && eSnap.seg && eSnap.seg.type) ||
        uiState.buildConfig.type ||
        'arterial';
      const slipCfg = {
        ...uiState.buildConfig,
        type: matchRoadType,
        lanes: slipLanes,
        direction: 'forward',
        laneDirs: [1],
        median: false,
        sidewalk: false,
        shoulder: false,
        barrier: false,
        speedLimit: Math.max(40, (ROAD_TYPES[matchRoadType]?.speedLimit || 45)),
        isSlipRoad: true,
      };
      roadGraph.insertSegmentWithIntersections(n0.id, n1.id, slipCfg, ctrl);
      rebuildLaneGraph();
      showToast(`Slip Road 1 lajur (${ROAD_TYPES[matchRoadType]?.name || 'Bypass'}) dibuat!`);
    }
    // Automatically finish so player can immediately place the next Slip Road on another corner!
    finishRoadChain();
  };

  if (uiState.tool === 'slip') {
    // Modular Multi-Level Interchange Preset Mode (Semanggi / Parclo / Trumpet / Stack 3L)
    if (uiState.slipPreset && uiState.slipPreset !== 'free') {
      const res = buildInterchangePreset(
        roadGraph,
        uiState.slipPreset,
        wx,
        wy,
        uiState.interchangeRot || 0,
        { lanes: uiState.slipLanes || 1 },
        currentTerrain
      );
      if (!res.ok) {
        showToast(`⚠ ${res.reason || 'Tidak dapat memasang Interchange di sini'}`, 2000);
        return;
      }
      rebuildLaneGraph();
      showToast(`${res.name} terpasang (${res.segments.length} ruas + ${res.slips.length} ramp independen)!`, 2400);
      return;
    }

    const snapR = Math.max(24, 30 / camera.zoom);
    const anc = snapSlipAnchor(roadGraph, wx, wy, elev, snapR);
    if (!uiState.slipStartAnchor) {
      if (!anc) {
        showToast('Klik pada lajur jalan untuk memasang Start Anchor Node', 1700);
        return;
      }
      if (!isPointInBoundary(anc.x, anc.y, currentTerrain)) {
        showToast('⚠ Slip Road hanya dapat dibangun di dalam batas wilayah!', 1800);
        return;
      }
      uiState.slipStartAnchor = anc;
      uiState.slipValidation = null;
      updateBuildHint();
      return;
    }

    if (!anc) {
      showToast('Klik pada lajur jalan tujuan untuk memasang End Anchor Node', 1700);
      return;
    }

    const slipOpts = { lanes: uiState.slipLanes || 1, rampStyle: uiState.slipStyle || 'direct' };
    const val = validateSlipRoadCandidate(roadGraph, uiState.slipStartAnchor, anc, null, currentTerrain, slipOpts);
    if (!val.valid) {
      uiState.slipValidation = val;
      showToast(`⚠ ${val.reason}`, 2000);
      return;
    }

    const sElev = uiState.slipStartAnchor.elevation ?? 0;
    const eElev = anc.elevation ?? 0;
    const created = roadGraph.addSlipRoad(
      uiState.slipStartAnchor,
      anc,
      {
        type: uiState.slipStartAnchor.type,
        lanes: slipOpts.lanes,
        rampStyle: slipOpts.rampStyle,
        startElev: sElev,
        endElev: eElev,
        elevation: Math.max(sElev, eElev),
      },
      true
    );
    if (created) {
      rebuildLaneGraph();
      const fromName = ROAD_TYPES[uiState.slipStartAnchor.type]?.name || 'Jalan';
      const toName = ROAD_TYPES[anc.type]?.name || 'Jalan';
      const fmtE = (e) => (e > 0 ? `+${e}` : `${e}`);
      const styleTag = slipOpts.rampStyle === 'loop' ? 'Loop 270° ' : '';
      const laneTag = `${slipOpts.lanes}L`;
      if (sElev !== eElev) {
        const gradeStr = val.gradePct ? ` · ${val.gradePct.toFixed(1)}%` : '';
        showToast(`${styleTag}Elevated Slip Road ${laneTag} (${fmtE(sElev)} → ${fmtE(eElev)}${gradeStr}) terpasang!`);
      } else {
        showToast(`${styleTag}Slip Road ${laneTag} (${fromName} → ${toName}) terpasang!`);
      }
    }
    finishRoadChain();
    return;
  }

  const isAutoUnderpassMode = uiState.buildConfig.type === 'underpass' || elev < 0;
  const commitAutoUnderpass = (startSnapObj, ctrlPt, endSnapObj, depthElev) => {
    const p0 = { x: startSnapObj.x, y: startSnapObj.y };
    const p2 = { x: endSnapObj.x, y: endSnapObj.y };
    const totalLen = quadLength(p0, ctrlPt, p2);
    const rampFrac = Math.min(0.28, Math.max(0.16, 24 / Math.max(1, totalLen)));

    // Split quadratic Bezier into 3 C1-continuous pieces: Entrance (0 -> -1), Tunnel (-1 -> -1), Exit (-1 -> 0)
    const [qEnter, qRest] = splitQuad(p0, ctrlPt, p2, rampFrac);
    const t2Rel = Math.max(0.15, Math.min(0.85, (1 - 2 * rampFrac) / Math.max(0.05, 1 - rampFrac)));
    const [qTunnel, qExit] = splitQuad(qRest.p0, qRest.p1, qRest.p2, t2Rel);

    roadGraph.pushHistory();
    if (!trySpendRoadBuild(totalLen, uiState.buildConfig.type)) return false;
    const n0 = resolveSnapNode(startSnapObj, 0);
    const n1 = resolveSnapNode(endSnapObj, 0);
    if (!n0 || !n1 || n0.id === n1.id) return false;

    const nIn = roadGraph.addNode(qEnter.p2.x, qEnter.p2.y, depthElev);
    const nOut = roadGraph.addNode(qTunnel.p2.x, qTunnel.p2.y, depthElev);
    const rampCfg = { ...uiState.buildConfig, elevation: depthElev };
    const tunnelCfg = { ...uiState.buildConfig, elevation: depthElev, sidewalk: false };

    roadGraph.insertSegmentWithIntersections(n0.id, nIn.id, rampCfg, qEnter.p1);
    roadGraph.insertSegmentWithIntersections(nIn.id, nOut.id, tunnelCfg, qTunnel.p1);
    roadGraph.insertSegmentWithIntersections(nOut.id, n1.id, rampCfg, qExit.p1);
    rebuildLaneGraph();
    finishRoadChain();
    showToast(`Underpass (0 → ${depthElev} → 0) selesai — jalur tertutup tanah (klik Edit untuk lihat lorong)`, 2800);
    return true;
  };

  if (uiState.tool === 'straight') {
    if (!uiState.buildStart) {
      if (!isPointInBoundary(snap.x, snap.y, currentTerrain)) {
        showToast('⚠ Jalan hanya dapat dibangun di dalam batas peta wilayah!', 1800);
        return;
      }
      const snappedElev = getSnapElevation(snap, isAutoUnderpassMode ? 0 : elev);
      const startElev = isAutoUnderpassMode && snappedElev >= 0 ? 0 : snappedElev;
      if (startElev >= 0) {
        const startObs = zoneManager.findObstacleAtPoint(snap.x, snap.y, 1.2);
        if (startObs) {
          showToast(`⚠ Jalan tidak dapat dibangun menimpa ${startObs.name}!`, 1900);
          return;
        }
      }
      uiState.buildStart = { x: snap.x, y: snap.y, snap, elevation: startElev };
      updateBuildHint();
    } else {
      if (dist(uiState.buildStart.x, uiState.buildStart.y, snap.x, snap.y) < 8) {
        finishRoadChain();
        return;
      }
      const midCtrl = { x: (uiState.buildStart.x + snap.x) * 0.5, y: (uiState.buildStart.y + snap.y) * 0.5 };
      if (!isCurveInBoundary(uiState.buildStart, midCtrl, snap, currentTerrain, 14)) {
        showToast('⚠ Jalan tidak boleh keluar dari batas peta wilayah!', 1800);
        return;
      }
      const connectedToExisting = snap.type === 'node' || snap.type === 'segment' || snap.type === 'roundabout';
      const startElev = uiState.buildStart.elevation ?? (isAutoUnderpassMode ? 0 : elev);
      const snappedEndElev = getSnapElevation(snap, isAutoUnderpassMode ? 0 : elev);
      const endElev = isAutoUnderpassMode && snappedEndElev >= 0 ? 0 : snappedEndElev;

      let effectiveCtrl = midCtrl;
      let bypassedObstacleName = null;
      if (!isAutoUnderpassMode && (startElev >= 0 || endElev >= 0)) {
        const rSpec = computeRoadGeometrySpec(uiState.buildConfig);
        const checkHW = (rSpec.pavedW || 6) * 0.5 + (uiState.parallelMode ? (rSpec.totalW || 10) * 0.65 : 0);
        const bypass = zoneManager.computeRoadBypassSuggestion(uiState.buildStart, midCtrl, snap, checkHW, currentTerrain);
        if (bypass.blocked) {
          if (bypass.hasBypass && bypass.bypassCtrl) {
            effectiveCtrl = bypass.bypassCtrl;
            bypassedObstacleName = bypass.obstacle ? bypass.obstacle.name : 'Bangunan';
          } else {
            showToast(`⚠ Jalan tidak dapat melewati/menimpa ${bypass.obstacle ? bypass.obstacle.name : 'Bangunan'}!`, 1900);
            return;
          }
        }
      }

      // Auto 0 -> -1 -> 0 Underpass (surface entrance -> buried tunnel -> surface exit)!
      if (
        isAutoUnderpassMode &&
        !uiState.parallelMode &&
        startElev === 0 &&
        endElev === 0 &&
        dist(uiState.buildStart.x, uiState.buildStart.y, snap.x, snap.y) >= 42
      ) {
        commitAutoUnderpass(uiState.buildStart.snap, midCtrl, snap, Math.min(-1, elev || -1));
        return;
      }

      if (uiState.parallelMode) {
        commitParallelPair(uiState.buildStart, effectiveCtrl, snap, startElev, endElev);
        uiState.buildConfig.elevation = endElev;
        syncDockElevation();
        if (bypassedObstacleName) {
          showToast(`↪ Jalan paralel otomatis berbelok mengikuti bentuk ${bypassedObstacleName}!`, 2100);
        }
        if (connectedToExisting) {
          finishRoadChain();
        } else {
          uiState.buildStart = { x: snap.x, y: snap.y, snap: { type: 'free', x: snap.x, y: snap.y }, elevation: endElev };
          updateBuildHint();
        }
        return;
      }
      roadGraph.pushHistory();
      const straightLen = bypassedObstacleName
        ? quadLength(uiState.buildStart, effectiveCtrl, snap)
        : dist(uiState.buildStart.x, uiState.buildStart.y, snap.x, snap.y);
      if (!trySpendRoadBuild(straightLen, uiState.buildConfig.type)) return;
      const n0 = resolveSnapNode(uiState.buildStart.snap, startElev);
      const n1 = resolveSnapNode(snap, endElev);
      if (n0 && n1 && n0.id !== n1.id) {
        const added = roadGraph.insertSegmentWithIntersections(
          n0.id,
          n1.id,
          { ...uiState.buildConfig },
          bypassedObstacleName ? effectiveCtrl : null
        );
        rebuildLaneGraph();
        if (bypassedObstacleName) {
          showToast(`↪ Jalan otomatis berbelok mengikuti bentuk ${bypassedObstacleName}!`, 2100);
        } else if (n0.elevation !== n1.elevation) {
          showToast(`Ramp miring Lv ${n0.elevation > 0 ? '+' : ''}${n0.elevation} → ${n1.elevation > 0 ? '+' : ''}${n1.elevation} terbentuk!`);
        } else if (added.length > 1) {
          showToast(`+${added.length - 1} persimpangan terbentuk otomatis`);
        }
      }
      uiState.buildConfig.elevation = n1.elevation || 0;
      syncDockElevation();
      // Auto-finish cleanly when connecting into an existing road/node/roundabout (no need to switch tools!)
      if (connectedToExisting) {
        finishRoadChain();
      } else {
        uiState.buildStart = { x: n1.x, y: n1.y, snap: { type: 'node', x: n1.x, y: n1.y, node: n1 }, elevation: n1.elevation || 0 };
        updateBuildHint();
      }
    }
    return;
  }

  if (uiState.tool === 'curve') {
    if (uiState.curveStage === 0) {
      if (!isPointInBoundary(snap.x, snap.y, currentTerrain)) {
        showToast('⚠ Jalan hanya dapat dibangun di dalam batas peta wilayah!', 1800);
        return;
      }
      const snappedElev = getSnapElevation(snap, isAutoUnderpassMode ? 0 : elev);
      const startElev = isAutoUnderpassMode && snappedElev >= 0 ? 0 : snappedElev;
      if (startElev >= 0) {
        const startObs = zoneManager.findObstacleAtPoint(snap.x, snap.y, 1.2);
        if (startObs) {
          showToast(`⚠ Jalan tidak dapat dibangun menimpa ${startObs.name}!`, 1900);
          return;
        }
      }
      uiState.buildStart = { x: snap.x, y: snap.y, snap, elevation: startElev };
      uiState.curveCtrl = null;
      uiState.curveStage = 1;
    } else if (uiState.curveStage === 1) {
      if (!isPointInBoundary(wx, wy, currentTerrain)) {
        showToast('⚠ Titik lengkungan harus di dalam batas peta wilayah!', 1800);
        return;
      }
      uiState.curveCtrl = { x: wx, y: wy };
      uiState.curveStage = 2;
    } else {
      if (dist(uiState.buildStart.x, uiState.buildStart.y, snap.x, snap.y) >= 8) {
        if (!isCurveInBoundary(uiState.buildStart, uiState.curveCtrl, snap, currentTerrain, 16)) {
          showToast('⚠ Jalan lengkung tidak boleh keluar dari batas peta wilayah!', 1800);
          return;
        }
        const connectedToExisting = snap.type === 'node' || snap.type === 'segment' || snap.type === 'roundabout';
        const startElev = uiState.buildStart.elevation ?? (isAutoUnderpassMode ? 0 : elev);
        const snappedEndElev = getSnapElevation(snap, isAutoUnderpassMode ? 0 : elev);
        const endElev = isAutoUnderpassMode && snappedEndElev >= 0 ? 0 : snappedEndElev;

        let effectiveCurveCtrl = uiState.curveCtrl;
        let curveBypassName = null;
        if (!isAutoUnderpassMode && (startElev >= 0 || endElev >= 0)) {
          const rSpec = computeRoadGeometrySpec(uiState.buildConfig);
          const checkHW = (rSpec.pavedW || 6) * 0.5 + (uiState.parallelMode ? (rSpec.totalW || 10) * 0.65 : 0);
          const bypass = zoneManager.computeRoadBypassSuggestion(uiState.buildStart, uiState.curveCtrl, snap, checkHW, currentTerrain);
          if (bypass.blocked) {
            if (bypass.hasBypass && bypass.bypassCtrl) {
              effectiveCurveCtrl = bypass.bypassCtrl;
              curveBypassName = bypass.obstacle ? bypass.obstacle.name : 'Bangunan';
            } else {
              showToast(`⚠ Jalan lengkung tidak dapat melewati/menimpa ${bypass.obstacle ? bypass.obstacle.name : 'Bangunan'}!`, 1900);
              return;
            }
          }
        }
        uiState.curveCtrl = effectiveCurveCtrl;
        if (curveBypassName) {
          showToast(`↪ Jalan lengkung otomatis berbelok mengikuti bentuk ${curveBypassName}!`, 2100);
        }

        // Auto 0 -> -1 -> 0 Curved Underpass!
        if (
          isAutoUnderpassMode &&
          !uiState.parallelMode &&
          startElev === 0 &&
          endElev === 0 &&
          quadLength(uiState.buildStart, uiState.curveCtrl, snap) >= 42
        ) {
          commitAutoUnderpass(uiState.buildStart.snap, uiState.curveCtrl, snap, Math.min(-1, elev || -1));
          return;
        }

        if (uiState.parallelMode) {
          commitParallelPair(uiState.buildStart, uiState.curveCtrl, snap, startElev, endElev);
          uiState.buildConfig.elevation = endElev;
          syncDockElevation();
          if (connectedToExisting) {
            finishRoadChain();
            return;
          }
          uiState.buildStart = { x: snap.x, y: snap.y, snap: { type: 'free', x: snap.x, y: snap.y }, elevation: endElev };
        } else {
          roadGraph.pushHistory();
          const curveLen = quadLength(uiState.buildStart, uiState.curveCtrl, snap);
          if (!trySpendRoadBuild(curveLen, uiState.buildConfig.type)) return;
          const n0 = resolveSnapNode(uiState.buildStart.snap, startElev);
          const n1 = resolveSnapNode(snap, endElev);
          if (n0 && n1 && n0.id !== n1.id) {
            const added = roadGraph.insertSegmentWithIntersections(n0.id, n1.id, { ...uiState.buildConfig }, uiState.curveCtrl);
            rebuildLaneGraph();
            if (n0.elevation !== n1.elevation) {
              showToast(`Ramp lengkung Lv ${n0.elevation > 0 ? '+' : ''}${n0.elevation} → ${n1.elevation > 0 ? '+' : ''}${n1.elevation} terbentuk!`);
            } else if (added.length > 1) {
              showToast(`+${added.length - 1} persimpangan terbentuk otomatis`);
            }
          }
          uiState.buildConfig.elevation = n1.elevation || 0;
          syncDockElevation();
          if (connectedToExisting) {
            finishRoadChain();
            return;
          }
          uiState.buildStart = { x: n1.x, y: n1.y, snap: { type: 'node', x: n1.x, y: n1.y, node: n1 }, elevation: n1.elevation || 0 };
        }
      } else {
        finishRoadChain();
        return;
      }
      uiState.curveCtrl = null;
      uiState.curveStage = uiState.buildStart ? 1 : 0;
    }
    updateBuildHint();
  }
}

function computeSlipPreviewCtrl(startObj, endObj) {
  const p0 = { x: startObj.x, y: startObj.y };
  const p2 = { x: endObj.x, y: endObj.y };
  const dx = p2.x - p0.x;
  const dy = p2.y - p0.y;
  const chord = Math.hypot(dx, dy);
  if (chord < 6) return { x: (p0.x + p2.x) * 0.5, y: (p0.y + p2.y) * 0.5 };
  const getDir = (snapObj, otherPt) => {
    let tan = null;
    if (snapObj && snapObj.seg) {
      const s0 = roadGraph.nodes.get(snapObj.seg.n0);
      const s1 = roadGraph.nodes.get(snapObj.seg.n1);
      if (s0 && s1) tan = quadTangent(s0, snapObj.seg.ctrl, s1, snapObj.t ?? 0.5);
    } else if (snapObj && snapObj.node) {
      const segs = roadGraph.getNodeSegments(snapObj.node.id);
      if (segs.length > 0) {
        const s = segs[0];
        const s0 = roadGraph.nodes.get(s.n0);
        const s1 = roadGraph.nodes.get(s.n1);
        if (s0 && s1) tan = quadTangent(s0, s.ctrl, s1, s.n0 === snapObj.node.id ? 0.05 : 0.95);
      }
    }
    if (!tan) return null;
    const dot = tan.x * (otherPt.x - snapObj.x) + tan.y * (otherPt.y - snapObj.y);
    return dot >= 0 ? tan : { x: -tan.x, y: -tan.y };
  };
  const d0 = getDir(startObj.snap || startObj, p2);
  const d1 = getDir(endObj, p0);
  if (d0 && d1) {
    const denom = d0.x * d1.y - d0.y * d1.x;
    if (Math.abs(denom) > 0.14) {
      const t = (dx * d1.y - dy * d1.x) / denom;
      const u = (dx * d0.y - dy * d0.x) / denom;
      if (t > 2 && u > 2 && t < chord * 1.15 && u < chord * 1.15) {
        const ix = p0.x + d0.x * t;
        const iy = p0.y + d0.y * t;
        return { x: (p0.x + p2.x) * 0.11 + ix * 0.78, y: (p0.y + p2.y) * 0.11 + iy * 0.78 };
      }
    }
  }
  const nx = -dy / chord;
  const ny = dx / chord;
  const bow = Math.min(24, chord * 0.22);
  return { x: (p0.x + p2.x) * 0.5 + nx * bow, y: (p0.y + p2.y) * 0.5 + ny * bow };
}

function initInput() {
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('wheel', (e) => {
    if (!isInGame) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
    camera.zoomAt(e.clientX, e.clientY, factor);
  }, { passive: false });

  let rightPanStart = null;
  let dragBuildOrigin = null;

  canvas.addEventListener('pointerdown', (e) => {
    if (!isInGame) return;
    canvas.setPointerCapture(e.pointerId);
    activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activeTouches.size === 2) {
      const pts = Array.from(activeTouches.values());
      lastPinchDist = dist(pts[0].x, pts[0].y, pts[1].x, pts[1].y);
      lastPinchCenter = { x: (pts[0].x + pts[1].x) * 0.5, y: (pts[0].y + pts[1].y) * 0.5 };
      uiState.pointerDownPos = null;
      dragBuildOrigin = null;
      return;
    }

    // Middle mouse, right mouse, or Pan tool drags camera (quick right-click tap finishes active road!)
    if (e.button === 1 || e.button === 2 || uiState.tool === 'pan') {
      uiState.isPanning = true;
      uiState.panStartScreen = { x: e.clientX, y: e.clientY };
      uiState.pointerDownPos = e.button === 0 && uiState.tool === 'pan' ? { x: e.clientX, y: e.clientY } : null;
      rightPanStart = e.button === 2 ? { x: e.clientX, y: e.clientY } : null;
      canvas.style.cursor = 'grabbing';
      return;
    }

    const world = camera.screenToWorld(e.clientX, e.clientY);
    if (uiState.tool === 'select') {
      // 1. Check selected Zone vertex handle (resize/reshape) or Park prop drag or Zone move
      if (uiState.selectedZoneId) {
        const vIdx = zoneManager.findVertexHit(uiState.selectedZoneId, world.x, world.y, Math.max(8, 12 / camera.zoom));
        if (vIdx >= 0) {
          uiState.draggingZoneVertex = { zoneId: uiState.selectedZoneId, vertexIdx: vIdx };
          return;
        }
        const selZ = zoneManager.zones.get(uiState.selectedZoneId);
        if (selZ && selZ.type === 'park' && uiState.parkPropBrush === 'move') {
          const prHit = zoneManager.findParkPropAt(selZ.id, world.x, world.y, Math.max(6, 10 / camera.zoom));
          if (prHit) {
            uiState.draggingParkProp = { zoneId: selZ.id, propId: prHit.id };
            return;
          }
        }
      }
      const nodeHit = roadGraph.findNearestNode(world.x, world.y, Math.max(10, 14 / camera.zoom));
      if (nodeHit) {
        uiState.draggingNodeId = nodeHit.id;
        uiState.draggingNodeMoved = false;
      } else if (uiState.selectedZoneId) {
        const zHit = zoneManager.findZoneAt(world.x, world.y);
        if (zHit && zHit.id === uiState.selectedZoneId && (zHit.type !== 'park' || zHit.kind === 'building' || uiState.parkPropBrush === 'move')) {
          uiState.draggingZoneMove = { zoneId: zHit.id, lastX: world.x, lastY: world.y, moved: false };
        }
      }
    } else if (uiState.tool === 'terrain' && e.button === 0) {
      const sh = uiState.terrainShape || 'brush';
      uiState.isPaintingTerrain = sh === 'brush' || uiState.terrainBrush === 'erase';
      pushGlobalUndo();
      const r = uiState.terrainBrushRadius || 28;
      if (uiState.terrainBrush === 'erase') {
        zoneManager.eraseTerrainPatch(world.x, world.y, r);
      } else {
        const res = zoneManager.paintTerrainPatch(uiState.terrainBrush || 'grass', world.x, world.y, r, currentTerrain, sh);
        if (!res.ok && res.reason) showToast(`⚠ ${res.reason}`, 1300);
      }
      return;
    } else if ((uiState.tool === 'straight' || uiState.tool === 'slip') && !uiState.buildStart && !uiState.slipStartAnchor) {
      // Allow optional fluid drag-to-build (press, drag > 22px, release) alongside normal click-click!
      dragBuildOrigin = { screenX: e.clientX, screenY: e.clientY, worldX: world.x, worldY: world.y, startedDrag: false };
    }
    uiState.pointerDownPos = { x: e.clientX, y: e.clientY };
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!isInGame) return;

    if (activeTouches.has(e.pointerId)) {
      activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    // Simultaneous 2-finger pinch zoom + 2-finger pan (super smooth on HP & tablet!)
    if (activeTouches.size === 2) {
      const pts = Array.from(activeTouches.values());
      const d = dist(pts[0].x, pts[0].y, pts[1].x, pts[1].y);
      const cx = (pts[0].x + pts[1].x) * 0.5;
      const cy = (pts[0].y + pts[1].y) * 0.5;
      if (lastPinchCenter) {
        camera.panByScreen(cx - lastPinchCenter.x, cy - lastPinchCenter.y);
      }
      if (lastPinchDist && d > 10) {
        camera.zoomAt(cx, cy, d / lastPinchDist, true);
      }
      lastPinchDist = d;
      lastPinchCenter = { x: cx, y: cy };
      return;
    }

    if (uiState.isPanning && uiState.panStartScreen) {
      // Strictly isolate Pan mode: if user switched away from Pan (and isn't right/middle-dragging), cancel pan immediately!
      if (uiState.tool !== 'pan' && !rightPanStart && (e.buttons & 6) === 0) {
        uiState.isPanning = false;
        uiState.panStartScreen = null;
        canvas.style.cursor = uiState.tool === 'select' ? 'default' : 'crosshair';
      } else {
        const dx = e.clientX - uiState.panStartScreen.x;
        const dy = e.clientY - uiState.panStartScreen.y;
        camera.panByScreen(dx, dy);
        uiState.panStartScreen = { x: e.clientX, y: e.clientY };
        return;
      }
    }

    const world = camera.screenToWorld(e.clientX, e.clientY);
    uiState.pointerWorld = world;

    if (uiState.isPaintingTerrain && uiState.tool === 'terrain') {
      const r = uiState.terrainBrushRadius || 28;
      if (uiState.terrainBrush === 'erase') {
        zoneManager.eraseTerrainPatch(world.x, world.y, r);
      } else if ((uiState.terrainShape || 'brush') === 'brush') {
        zoneManager.paintTerrainPatch(uiState.terrainBrush || 'grass', world.x, world.y, r, currentTerrain, 'brush');
      }
      return;
    }

    if (uiState.draggingZoneVertex) {
      zoneManager.moveZoneVertex(
        uiState.draggingZoneVertex.zoneId,
        uiState.draggingZoneVertex.vertexIdx,
        world.x,
        world.y,
        roadGraph,
        currentTerrain
      );
      syncPropsPanel();
      return;
    }

    if (uiState.draggingParkProp) {
      zoneManager.moveParkProp(
        uiState.draggingParkProp.zoneId,
        uiState.draggingParkProp.propId,
        world.x,
        world.y,
        roadGraph,
        currentTerrain
      );
      return;
    }

    if (uiState.draggingZoneMove) {
      const dx = world.x - uiState.draggingZoneMove.lastX;
      const dy = world.y - uiState.draggingZoneMove.lastY;
      if (Math.hypot(dx, dy) > 1.2) {
        if (zoneManager.moveZone(uiState.draggingZoneMove.zoneId, dx, dy, roadGraph, currentTerrain)) {
          uiState.draggingZoneMove.lastX = world.x;
          uiState.draggingZoneMove.lastY = world.y;
          uiState.draggingZoneMove.moved = true;
        }
      }
      return;
    }

    if (uiState.draggingNodeId) {
      if (!uiState.draggingNodeMoved) {
        if (!uiState.pointerDownPos || dist(uiState.pointerDownPos.x, uiState.pointerDownPos.y, e.clientX, e.clientY) <= 6) {
          return;
        }
        roadGraph.pushHistory();
        uiState.draggingNodeMoved = true;
      }
      if (isPointInBoundary(world.x, world.y, currentTerrain)) {
        roadGraph.moveNode(uiState.draggingNodeId, world.x, world.y);
      }
      return;
    }

    const elev = uiState.buildConfig.elevation || 0;
    // Engage drag-to-build seamlessly if user pulls > 22px on Straight or Slip tool (strictly inside boundary!)
    if (dragBuildOrigin && !dragBuildOrigin.startedDrag && dist(dragBuildOrigin.screenX, dragBuildOrigin.screenY, e.clientX, e.clientY) > 22) {
      dragBuildOrigin.startedDrag = true;
      if (uiState.tool === 'slip') {
        const startAnc = snapSlipAnchor(roadGraph, dragBuildOrigin.worldX, dragBuildOrigin.worldY, elev, Math.max(24, 30 / camera.zoom));
        if (startAnc && isPointInBoundary(startAnc.x, startAnc.y, currentTerrain)) {
          uiState.slipStartAnchor = startAnc;
          uiState.slipValidation = null;
          updateBuildHint();
        }
      } else {
        const startSnap = computeSmartSnap(dragBuildOrigin.worldX, dragBuildOrigin.worldY, elev, e.shiftKey);
        if (isPointInBoundary(startSnap.x, startSnap.y, currentTerrain)) {
          const sElev = startSnap.node ? (startSnap.node.elevation || 0) : startSnap.seg ? Math.round(roadGraph.getSegmentElevationAt(startSnap.seg, startSnap.t)) : elev;
          uiState.buildStart = { x: startSnap.x, y: startSnap.y, snap: startSnap, elevation: sElev };
          updateBuildHint();
        } else {
          showToast('⚠ Jalan hanya dapat dibangun di dalam batas peta wilayah!', 1600);
        }
      }
    }

    if (uiState.tool === 'slip') {
      if (uiState.slipPreset && uiState.slipPreset !== 'free') {
        uiState.slipHoverAnchor = null;
        uiState.slipValidation = null;
      } else {
        const anc = snapSlipAnchor(roadGraph, world.x, world.y, elev, Math.max(24, 30 / camera.zoom));
        uiState.slipHoverAnchor = anc;
        uiState.slipValidation = uiState.slipStartAnchor
          ? validateSlipRoadCandidate(roadGraph, uiState.slipStartAnchor, anc, null, currentTerrain, {
              lanes: uiState.slipLanes || 1,
              rampStyle: uiState.slipStyle || 'direct',
            })
          : null;
      }
      uiState.snapPoint = null;
    } else {
      uiState.slipHoverAnchor = null;
      uiState.slipValidation = null;
      uiState.snapPoint = computeSmartSnap(world.x, world.y, elev, e.shiftKey);
    }

    const nHit = roadGraph.findNearestNode(world.x, world.y, Math.max(10, 14 / camera.zoom));
    uiState.hoverNodeId = nHit ? nHit.id : null;
    const sHit = roadGraph.findNearestSegment(world.x, world.y, Math.max(10, 14 / camera.zoom));
    uiState.hoverSegId = sHit ? sHit.seg.id : null;
    const slHit = uiState.tool === 'delete' || uiState.tool === 'select'
      ? findNearestSlipRoad(roadGraph, world.x, world.y, Math.max(9, 12 / camera.zoom))
      : null;
    uiState.hoverSlipId = slHit ? slHit.slip.id : null;
  });

  canvas.addEventListener('pointerup', (e) => {
    activeTouches.delete(e.pointerId);
    if (activeTouches.size < 2) {
      lastPinchDist = null;
      lastPinchCenter = null;
    }

    if (uiState.isPaintingTerrain) {
      uiState.isPaintingTerrain = false;
      uiState.pointerDownPos = null;
      return;
    }

    if (uiState.isPanning) {
      uiState.isPanning = false;
      uiState.panStartScreen = null;
      canvas.style.cursor = uiState.tool === 'pan' ? 'grab' : 'crosshair';
      // Quick right-click tap (< 7px movement) cleanly finishes active road chain, slip anchor, or polygon zone!
      if (rightPanStart && dist(rightPanStart.x, rightPanStart.y, e.clientX, e.clientY) < 7 && (uiState.buildStart || uiState.slipStartAnchor || uiState.zonePolyPoints.length >= 3)) {
        finishRoadChain();
        showToast('Selesai · Siap mulai baru', 1300);
      } else if (
        uiState.tool === 'pan' &&
        uiState.pointerDownPos &&
        dist(uiState.pointerDownPos.x, uiState.pointerDownPos.y, e.clientX, e.clientY) < 6
      ) {
        const world = camera.screenToWorld(e.clientX, e.clientY);
        const node = roadGraph.findNearestNode(world.x, world.y, Math.max(14, 18 / camera.zoom));
        if (node && !node.roundaboutId && roadGraph.getNodeDegree(node.id) >= 3) {
          clearSelection();
          uiState.selectedNodeId = node.id;
          syncPropsPanel();
          setPropsOpen(true);
        }
      }
      uiState.pointerDownPos = null;
      rightPanStart = null;
      return;
    }

    if (uiState.draggingZoneVertex) {
      uiState.draggingZoneVertex = null;
      syncPropsPanel();
      return;
    }
    if (uiState.draggingParkProp) {
      uiState.draggingParkProp = null;
      return;
    }
    if (uiState.draggingZoneMove) {
      const wasMoved = uiState.draggingZoneMove.moved;
      uiState.draggingZoneMove = null;
      if (wasMoved) {
        syncPropsPanel();
        uiState.pointerDownPos = null;
        return;
      }
    }

    if (uiState.draggingNodeId) {
      const wasDragged = Boolean(uiState.draggingNodeMoved);
      uiState.draggingNodeId = null;
      uiState.draggingNodeMoved = false;
      if (wasDragged) {
        rebuildLaneGraph();
        uiState.pointerDownPos = null;
        return;
      }
    }

    // Complete Flexible Rect Zone drag-box on release (if dragged > 12m; small tap falls through to handleWorldClick)
    if (uiState.tool === 'zone' && uiState.zoneDragStart) {
      const world = camera.screenToWorld(e.clientX, e.clientY);
      const start = uiState.zoneDragStart;
      uiState.zoneDragStart = null;
      if (Math.abs(world.x - start.x) >= 12 && Math.abs(world.y - start.y) >= 12) {
        uiState.pointerDownPos = null;
        const res = zoneManager.addRectZone(start.x, start.y, world.x, world.y, uiState.zoneBrush, uiState.zoneDensity, roadGraph, currentTerrain);
        if (res.ok) {
          const zName = ZONE_TYPES[res.zone.type]?.name || 'Zona';
          showToast(`Kawasan ${zName} (${Math.round(res.zone.areaSqM)} m²) dibuat!`, 1600);
        } else if (res.reason) {
          showToast(`⚠ ${res.reason}`, 1800);
        }
        return;
      }
    }

    // Complete fluid drag-to-build on release!
    if (dragBuildOrigin && dragBuildOrigin.startedDrag && (uiState.buildStart || uiState.slipStartAnchor)) {
      const world = camera.screenToWorld(e.clientX, e.clientY);
      dragBuildOrigin = null;
      uiState.pointerDownPos = null;
      handleWorldClick(world.x, world.y, e.shiftKey);
      if (uiState.buildStart) finishRoadChain();
      return;
    }
    dragBuildOrigin = null;

    if (uiState.pointerDownPos && dist(uiState.pointerDownPos.x, uiState.pointerDownPos.y, e.clientX, e.clientY) < 10) {
      const world = camera.screenToWorld(e.clientX, e.clientY);
      handleWorldClick(world.x, world.y, e.shiftKey);
    }
    uiState.pointerDownPos = null;
  });

  canvas.addEventListener('pointercancel', (e) => {
    activeTouches.delete(e.pointerId);
    if (activeTouches.size < 2) {
      lastPinchDist = null;
      lastPinchCenter = null;
    }
    uiState.isPanning = false;
    uiState.panStartScreen = null;
    uiState.draggingNodeId = null;
    uiState.draggingNodeMoved = false;
    uiState.zoneDragStart = null;
    uiState.pointerDownPos = null;
    rightPanStart = null;
    dragBuildOrigin = null;
    canvas.style.cursor = uiState.tool === 'pan' ? 'grab' : uiState.tool === 'select' ? 'default' : 'crosshair';
  });

  window.addEventListener('keydown', (e) => {
    if (!isInGame || document.activeElement === el.regionSearch) return;
    if (e.key === 'Escape') {
      finishRoadChain();
      el.moreMenuPop.classList.add('hidden');
      clearSelection();
    } else if (e.key === 'PageUp' || e.key === ']') {
      e.preventDefault();
      const next = Math.min(2, (uiState.buildConfig.elevation || 0) + 1);
      uiState.buildConfig.elevation = next;
      syncPropsPanel();
      showToast(`Elevasi: ${next === 0 ? 'Permukaan (0m)' : next > 0 ? `Flyover Lv +${next}` : `Underpass Lv ${next}`}`, 1200);
    } else if (e.key === 'PageDown' || e.key === '[') {
      e.preventDefault();
      const next = Math.max(-2, (uiState.buildConfig.elevation || 0) - 1);
      uiState.buildConfig.elevation = next;
      syncPropsPanel();
      showToast(`Elevasi: ${next === 0 ? 'Permukaan (0m)' : next > 0 ? `Flyover Lv +${next}` : `Underpass Lv ${next}`}`, 1200);
    } else if (e.key === '1') setTool('straight');
    else if (e.key === '2') setTool('curve');
    else if (e.key === '3') setTool('roundabout');
    else if (e.key === '4') setTool('slip');
    else if (e.key.toLowerCase() === 'z' && !e.ctrlKey && !e.metaKey) setTool('zone');
    else if (e.key.toLowerCase() === 'd' && !e.ctrlKey && !e.metaKey) setTool('decor');
    else if (e.key.toLowerCase() === 'f' && !e.ctrlKey && !e.metaKey) setTool('terrain');
    else if (e.key.toLowerCase() === 'l' && !e.ctrlKey && !e.metaKey) setTool('service');
    else if (e.key.toLowerCase() === 't' && !e.ctrlKey && !e.metaKey && el.btnTimeOfDay) el.btnTimeOfDay.click();
    else if (e.key.toLowerCase() === 'u') setTool('upgrade');
    else if (e.key.toLowerCase() === 'k') {
      uiState.parallelMode = !uiState.parallelMode;
      if (el.btnParallel) el.btnParallel.classList.toggle('active', uiState.parallelMode);
      updateBuildHint();
      showToast(uiState.parallelMode ? 'Mode Jalan Kembar / Paralel ×2 aktif' : 'Mode Jalan Tunggal');
    } else if (e.key.toLowerCase() === 'm') {
      uiState.showHeatmap = !uiState.showHeatmap;
      if (el.btnHeatmap) el.btnHeatmap.classList.toggle('active', uiState.showHeatmap);
      showToast(uiState.showHeatmap ? 'Peta Panas Kepadatan aktif' : 'Peta Panas Kepadatan nonaktif');
    } else if (e.key.toLowerCase() === 'v') setTool('select');
    else if (e.key.toLowerCase() === 'x') setTool('delete');
    else if (e.key.toLowerCase() === 'h') setTool('pan');
    else if (e.key.toLowerCase() === 'p') setPropsOpen(!uiState.propsOpen);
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
      if (e.shiftKey) performGlobalRedo();
      else performGlobalUndo();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      performGlobalRedo();
    }
  });
}

// ==================== Resize & Main Loop ====================
function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 1.75);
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
let econHudTick = 0;

function loop(now) {
  requestAnimationFrame(loop);
  try {
    const dt = Math.min(0.05, (now - lastTime) / 1000);
    lastTime = now;

    camera.update(dt);

    if (isInGame) {
      accumulator += dt;
      let steps = 0;
      while (accumulator >= FIXED_DT && steps < 4) {
        sim.step(FIXED_DT);
        if (sim.stats && sim.stats.spbuEarnedBuffer > 0) {
          uiState.budget += sim.stats.spbuEarnedBuffer;
          sim.stats.spbuEarnedBuffer = 0;
          updateEconomyHUD();
        }
        if (sim.simSpeed > 0) {
          zoneManager.update(FIXED_DT * sim.simSpeed, roadGraph, sim);
          uiState.econTimer += FIXED_DT * sim.simSpeed;
          if (uiState.autoDayNight) {
            // 1 full 24h day-night cycle takes 180s at 1x speed (speeds up cleanly at 2x / 3x)
            uiState.clockHour = (uiState.clockHour + (FIXED_DT * sim.simSpeed * 24) / 180) % 24;
            const h = uiState.clockHour;
            if (h >= 19.0 || h < 5.2) uiState.timeOfDay = 'night';
            else if ((h >= 16.8 && h < 19.0) || (h >= 5.2 && h < 6.8)) uiState.timeOfDay = 'dusk';
            else uiState.timeOfDay = 'day';
            if (window.__syncTimeOfDayButtonUI) window.__syncTimeOfDayButtonUI();
          }
          if (uiState.econTimer >= 5.0) {
            uiState.econTimer -= 5.0;
            computeCityEconomy();
            uiState.budget += uiState.netIncome;
            if (sim && sim.stats) sim.stats.spbuRefuels = 0;
            updateEconomyHUD();
          }
        }
        accumulator -= FIXED_DT;
        steps++;
      }
      renderer.render({ camera, terrain: currentTerrain, roadGraph, sim, zoneManager, uiState, dpr });

      // Update UI readouts gently
      fpsFrames++;
      fpsTimer += dt;
      statsTimer += dt;
      if (fpsTimer >= 0.5) {
        el.statFps.textContent = `${Math.round(fpsFrames / fpsTimer)} fps`;
        fpsFrames = 0;
        fpsTimer = 0;
      }
      if (statsTimer >= 0.25) {
        el.statVehicles.textContent = sim.stats.count;
        el.statSpeed.textContent = `${sim.stats.avgSpeedKmh} km/j`;
        el.statCongestion.textContent = `${sim.stats.congestionPct}%`;
        if (el.statPopulation) el.statPopulation.textContent = zoneManager.stats.population;
        if (el.statHappiness) {
          const h = zoneManager.stats.happiness ?? 100;
          el.statHappiness.textContent = `${h}%`;
          el.statHappiness.style.color = h >= 75 ? '#34d399' : h >= 52 ? '#fbbf24' : '#f87171';
        }
        const mssPop = document.getElementById('mss-pop');
        if (mssPop) mssPop.textContent = zoneManager.stats.population;
        const mssHappy = document.getElementById('mss-happy');
        if (mssHappy) mssHappy.textContent = `${zoneManager.stats.happiness ?? 100}%`;
        const mssVeh = document.getElementById('mss-veh');
        if (mssVeh) mssVeh.textContent = sim.stats.count;
        const mssCong = document.getElementById('mss-cong');
        if (mssCong) mssCong.textContent = `${sim.stats.congestionPct}%`;
        econHudTick = (econHudTick + 1) % 3;
        if (econHudTick === 0) {
          computeCityEconomy();
          updateEconomyHUD();
          const rciModal = document.getElementById('rci-stats-modal');
          if (rciModal && !rciModal.classList.contains('hidden')) {
            updateRciStatsModal();
          }
        }
        const d = zoneManager.stats.demand;
        if (el.rciBarR) el.rciBarR.style.height = `${Math.round(Math.max(12, Math.min(100, (d.R + 1) * 50)))}%`;
        if (el.rciBarC) el.rciBarC.style.height = `${Math.round(Math.max(12, Math.min(100, (d.C + 1) * 50)))}%`;
        if (el.rciBarI) el.rciBarI.style.height = `${Math.round(Math.max(12, Math.min(100, (d.I + 1) * 50)))}%`;
        el.statRoadLen.textContent = `${(roadGraph.getTotalRoadLengthMeters() / 1000).toFixed(2)} km`;
        el.zoomReadout.textContent = `${Math.round(camera.zoom * 100)}%`;
        statsTimer = 0;
      }
    }
  } catch (err) {
    console.error('Frame loop error recovered:', err);
  }
}

// ==================== Smooth Intro Parallax & Modern Splash Loader ====================
// Note: Parallax runs ONLY on Loading & Region Selection screens; 2D gameplay map has 0% parallax.
const SPLASH_TIPS = [
  'Tip: Gunakan lajur paling kiri untuk Belok Kiri Langsung tanpa terhambat lampu merah.',
  'Tip: Tekan tombol Paralel (K) untuk membangun jalan kembar atau jalan tol 2 arah sekaligus.',
  'Tip: Atur elevasi (-2 s/d +2) untuk membuat flyover, simpang susun, dan underpass mulus.',
  'Tip: Klik persimpangan dengan tool Edit untuk mengatur lampu lalu lintas otomatis atau manual.',
  'Tip: Aktifkan Peta Panas (M) untuk memantau titik kemacetan secara real-time.',
];

let parallaxEnabledPref = true;
let parallaxActive = true;
let parallaxRafId = null;
const pxState = { targetX: 0, targetY: 0, curX: 0, curY: 0 };
const pxLayers = el.parallaxStage ? Array.from(el.parallaxStage.querySelectorAll('[data-depth]')) : [];

function onParallaxPointer(e) {
  if (!parallaxActive) return;
  const cx = (e.clientX / Math.max(1, window.innerWidth)) * 2 - 1;
  const cy = (e.clientY / Math.max(1, window.innerHeight)) * 2 - 1;
  pxState.targetX = cx;
  pxState.targetY = cy;
}

window.addEventListener('pointermove', onParallaxPointer, { passive: true });

function tickParallax(now) {
  if (!parallaxActive) {
    parallaxRafId = null;
    return;
  }
  const t = now * 0.00045;
  // Gentle autonomous breathing drift so mobile/touch devices also enjoy silky smooth parallax
  const driftX = Math.sin(t) * 0.28 + Math.cos(t * 0.6) * 0.14;
  const driftY = Math.cos(t * 0.85) * 0.22;
  const goalX = pxState.targetX * 0.85 + driftX;
  const goalY = pxState.targetY * 0.85 + driftY;

  pxState.curX += (goalX - pxState.curX) * 0.06;
  pxState.curY += (goalY - pxState.curY) * 0.06;

  for (let i = 0; i < pxLayers.length; i++) {
    const layer = pxLayers[i];
    const depth = parseFloat(layer.dataset.depth || '0.2');
    const tx = (-pxState.curX * depth * 36).toFixed(2);
    const ty = (-pxState.curY * depth * 22).toFixed(2);
    layer.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
  }

  parallaxRafId = requestAnimationFrame(tickParallax);
}

function setParallaxActive(active) {
  parallaxActive = Boolean(active) && parallaxEnabledPref;
  if (el.parallaxStage) {
    el.parallaxStage.classList.toggle('hidden-stage', !parallaxActive);
  }
  if (parallaxActive && !parallaxRafId) {
    parallaxRafId = requestAnimationFrame(tickParallax);
  }
}

function setStartView(view) {
  if (!el.startModal) return;
  el.startModal.className = `start-modal view-${view}`;
  if (el.startViewMenu) el.startViewMenu.classList.toggle('hidden', view !== 'menu');
  if (el.startViewNew) el.startViewNew.classList.toggle('hidden', view !== 'new');
  if (el.startViewSettings) el.startViewSettings.classList.toggle('hidden', view !== 'settings');
  if (el.startViewGuide) el.startViewGuide.classList.toggle('hidden', view !== 'guide');
  if (el.startViewLoading) el.startViewLoading.classList.toggle('hidden', view !== 'loading');
  if (view === 'new') {
    requestAnimationFrame(() => drawPickerMap());
  }
}

async function refreshLoadGameButton() {
  if (!el.btnContinueSaved) return;
  const localSaved = hasSavedGame() ? loadGame() : null;
  const user = getCurrentUser();

  if (user) {
    const cloudMeta = await getCloudMapMeta();
    if (cloudMeta && cloudMeta.region_name) {
      el.btnContinueSaved.disabled = false;
      if (el.loadGameMeta) {
        const ts = cloudMeta.updated_at
          ? new Date(cloudMeta.updated_at).toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
          : '';
        el.loadGameMeta.textContent = ts
          ? `Cloud: ${cloudMeta.region_name} · ${ts}`
          : `Cloud: ${cloudMeta.region_name}`;
      }
      return;
    }
  }

  if (localSaved && localSaved.region) {
    el.btnContinueSaved.disabled = false;
    if (el.loadGameMeta) {
      const ts = localSaved.savedAt
        ? new Date(localSaved.savedAt).toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
        : '';
      el.loadGameMeta.textContent = ts
        ? `Lokal: ${localSaved.region.name || 'Wilayah'} · ${ts}`
        : `Lokal: ${localSaved.region.name || 'Wilayah Tersimpan'}`;
    }
  } else {
    el.btnContinueSaved.disabled = true;
    if (el.loadGameMeta) {
      el.loadGameMeta.textContent = user ? 'Belum ada simpanan Cloud' : 'Belum ada simpanan';
    }
  }
}

function initCloudAuthUI() {
  const authModal = document.getElementById('auth-modal');
  const btnClose = document.getElementById('btn-close-auth-modal');
  const btnMenuAuth = document.getElementById('btn-cloud-auth-menu');
  const btnHudAuth = document.getElementById('btn-cloud-auth-hud');
  const hudCloudLabel = document.getElementById('hud-cloud-label');
  const accDot = document.getElementById('cloud-acc-dot');
  const accTitle = document.getElementById('cloud-acc-title');
  const accSub = document.getElementById('cloud-acc-sub');

  const signedInView = document.getElementById('auth-signed-in-view');
  const profileName = document.getElementById('auth-profile-name');
  const profileEmail = document.getElementById('auth-profile-email');
  const btnLogout = document.getElementById('btn-auth-logout');

  const authForm = document.getElementById('auth-form');
  const tabLogin = document.getElementById('tab-auth-login');
  const tabRegister = document.getElementById('tab-auth-register');
  const nameGroup = document.getElementById('auth-name-group');
  const nameInput = document.getElementById('auth-name-input');
  const emailInput = document.getElementById('auth-email-input');
  const passInput = document.getElementById('auth-pass-input');
  const feedback = document.getElementById('auth-feedback');
  const btnSubmit = document.getElementById('btn-auth-submit');

  if (!authModal || !authForm) return;
  let authMode = 'login';

  const setFeedback = (msg, isOk = false) => {
    if (!feedback) return;
    if (!msg) {
      feedback.classList.add('hidden');
      feedback.textContent = '';
      return;
    }
    feedback.textContent = msg;
    feedback.classList.remove('hidden', 'err', 'ok');
    feedback.classList.add(isOk ? 'ok' : 'err');
  };

  const setAuthMode = (mode) => {
    authMode = mode === 'register' ? 'register' : 'login';
    if (tabLogin) tabLogin.classList.toggle('active', authMode === 'login');
    if (tabRegister) tabRegister.classList.toggle('active', authMode === 'register');
    if (nameGroup) nameGroup.classList.toggle('hidden', authMode !== 'register');
    if (passInput) passInput.autocomplete = authMode === 'register' ? 'new-password' : 'current-password';
    if (btnSubmit) btnSubmit.textContent = authMode === 'register' ? 'Daftar Akun Cloud' : 'Masuk ke Cloud';
    setFeedback('');
  };

  const syncAuthViews = (user) => {
    const signedIn = Boolean(user);
    const dispName = getUserDisplayName(user);
    if (accDot) {
      accDot.classList.toggle('online', signedIn);
      accDot.classList.toggle('offline', !signedIn);
    }
    if (accTitle) accTitle.textContent = signedIn ? `${dispName} · Cloud Aktif` : 'Simpan Cloud (Tamu)';
    if (accSub) accSub.textContent = signedIn ? (user.email || 'Tersinkronisasi ke Supabase') : 'Masuk agar peta tersimpan online di semua perangkat';
    if (btnMenuAuth) btnMenuAuth.textContent = signedIn ? 'Akun' : 'Masuk';
    if (hudCloudLabel) hudCloudLabel.textContent = signedIn ? `Akun: ${dispName}` : 'Masuk Akun Cloud';

    if (signedInView) signedInView.classList.toggle('hidden', !signedIn);
    if (authForm) authForm.classList.toggle('hidden', signedIn);
    if (signedIn) {
      if (profileName) profileName.textContent = dispName;
      if (profileEmail) profileEmail.textContent = user.email || '';
    }
    refreshLoadGameButton();
  };

  const openModal = () => {
    setFeedback('');
    syncAuthViews(getCurrentUser());
    authModal.classList.remove('hidden');
  };
  const closeModal = () => authModal.classList.add('hidden');

  if (btnMenuAuth) btnMenuAuth.addEventListener('click', openModal);
  if (btnHudAuth) {
    btnHudAuth.addEventListener('click', () => {
      if (el.moreMenuPop) el.moreMenuPop.classList.add('hidden');
      openModal();
    });
  }
  if (btnClose) btnClose.addEventListener('click', closeModal);
  authModal.addEventListener('click', (e) => {
    if (e.target === authModal) closeModal();
  });

  if (tabLogin) tabLogin.addEventListener('click', () => setAuthMode('login'));
  if (tabRegister) tabRegister.addEventListener('click', () => setAuthMode('register'));

  authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = (emailInput ? emailInput.value : '').trim();
    const pass = passInput ? passInput.value : '';
    const dName = nameInput ? nameInput.value.trim() : '';
    if (!email || pass.length < 6) {
      setFeedback('Masukkan email valid & password minimal 6 karakter.');
      return;
    }
    if (btnSubmit) btnSubmit.disabled = true;
    setFeedback('');
    const res = authMode === 'register'
      ? await signUpWithEmail(email, pass, dName)
      : await signInWithEmail(email, pass);
    if (btnSubmit) btnSubmit.disabled = false;

    if (!res.ok) {
      setFeedback(res.error || 'Gagal masuk. Coba lagi.');
      return;
    }
    if (res.needsConfirm) {
      setFeedback('Pendaftaran berhasil! Cek inbox email untuk verifikasi, lalu masuk.', true);
      setAuthMode('login');
      return;
    }
    if (passInput) passInput.value = '';
    closeModal();
    showToast(`Selamat datang, ${getUserDisplayName()}! Cloud Save aktif.`);
  });

  if (btnLogout) {
    btnLogout.addEventListener('click', async () => {
      btnLogout.disabled = true;
      await signOutCloud();
      btnLogout.disabled = false;
      closeModal();
      showToast('Berhasil keluar dari akun Cloud.');
    });
  }

  onAuthChange(syncAuthViews);
  // Kick off Supabase session restore asynchronously in background (never blocks game boot!)
  getSupabaseClient();
}

function syncSettingsControls() {
  if (el.setGrid) el.setGrid.checked = Boolean(uiState.showGrid);
  if (el.setContours) el.setContours.checked = Boolean(renderer.showContours);
  if (el.setHeatmap) el.setHeatmap.checked = Boolean(uiState.showHeatmap);
  if (el.setParallax) el.setParallax.checked = Boolean(parallaxEnabledPref);
  if (el.setSpeedGroup) {
    el.setSpeedGroup.querySelectorAll('button[data-speed]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.speed) === (sim.simSpeed || 1));
    });
  }
}

function showSplash(titleMsg, statusMsg, pct = 15) {
  setStartView('loading');
  el.regionOverlay.classList.remove('hidden');
  setParallaxActive(parallaxEnabledPref);
  if (el.splashSubtitle && titleMsg) el.splashSubtitle.textContent = titleMsg;
  if (el.splashTip) {
    const tipText = SPLASH_TIPS[Math.floor(Math.random() * SPLASH_TIPS.length)];
    const span = el.splashTip.querySelector('span:last-child');
    if (span) span.textContent = tipText;
  }
  updateSplash(pct, statusMsg);
}

function updateSplash(pct, statusMsg = null) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  if (el.splashProgressBar) el.splashProgressBar.style.width = `${clamped}%`;
  if (el.splashPct) el.splashPct.textContent = `${clamped}%`;
  if (statusMsg && el.splashStatusText) el.splashStatusText.textContent = statusMsg;
}

function runBootSplash() {
  setParallaxActive(true);
  setStartView('menu');
  if (el.bootBarFill) el.bootBarFill.style.width = '24%';
  if (el.bootBarText) el.bootBarText.textContent = 'Menyiapkan mesin geometri & lalu lintas...';

  setTimeout(() => {
    if (el.bootBarFill) el.bootBarFill.style.width = '68%';
    if (el.bootBarText) el.bootBarText.textContent = 'Menyiapkan peta geografis Nusantara...';
  }, 220);

  setTimeout(() => {
    if (el.bootBarFill) el.bootBarFill.style.width = '100%';
    if (el.bootBarText) el.bootBarText.textContent = 'Siap bermain!';
  }, 480);

  setTimeout(() => {
    if (el.bootBarWrap) el.bootBarWrap.classList.add('hidden');
    if (el.menuActionsList) el.menuActionsList.classList.remove('hidden');
    refreshLoadGameButton();
  }, 680);
}

// ==================== Boot ====================
resize();
initRegionUI();
initGameUI();
initCloudAuthUI();
initInput();
// Ensure every roadGraph mutation (straight/curve/parallel/slip/underpass/roundabout) records a unified full-city Undo snapshot
const _origRoadPushUndo = roadGraph.pushUndo ? roadGraph.pushUndo.bind(roadGraph) : null;
if (_origRoadPushUndo) {
  let _lastRoadSnapTs = 0;
  roadGraph.pushUndo = function () {
    const now = Date.now();
    if (now - _lastRoadSnapTs > 60) {
      _lastRoadSnapTs = now;
      pushGlobalUndo();
    }
    return _origRoadPushUndo();
  };
}
runBootSplash();
requestAnimationFrame(loop);
