// IndexedDB / LocalStorage persistence for Nusantara Road Engine

const STORAGE_KEY = 'nusantara_road_engine_save_v1';

export function hasSavedGame() {
  try {
    return Boolean(localStorage.getItem(STORAGE_KEY));
  } catch {
    return false;
  }
}

export function saveGame(payload) {
  try {
    const json = JSON.stringify({
      version: 1,
      savedAt: Date.now(),
      ...payload,
    });
    localStorage.setItem(STORAGE_KEY, json);
    return { ok: true, sizeKB: Math.round((json.length / 1024) * 10) / 10 };
  } catch (err) {
    console.warn('Save failed:', err);
    return { ok: false, error: err.message };
  }
}

export function loadGame() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (err) {
    console.warn('Load failed:', err);
    return null;
  }
}

export function clearSavedGame() {
  try {
    localStorage.removeItem(STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
