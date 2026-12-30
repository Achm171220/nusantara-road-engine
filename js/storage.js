// IndexedDB / LocalStorage persistence for Nusantara Road Engine

const STORAGE_KEY = 'nusantara_road_engine_save_v1';

export function hasSavedGame() {
  try {
    return Boolean(localStorage.getItem(STORAGE_KEY));
  } catch {
    return false;
  }
}

function purgeOldSaves(keepKey = null) {
  try {
    const toDelete = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || k === keepKey) continue;
      if (k.startsWith('nusantara_road_engine_') || k.startsWith('baja_save_')) {
        toDelete.push(k);
      }
    }
    for (const k of toDelete) localStorage.removeItem(k);
  } catch {
    // ignore storage access errors
  }
}

export function saveGame(payload) {
  const json = JSON.stringify({
    version: 1,
    savedAt: Date.now(),
    ...payload,
  });
  try {
    purgeOldSaves(STORAGE_KEY);
    localStorage.setItem(STORAGE_KEY, json);
    return { ok: true, sizeKB: Math.round((json.length / 1024) * 10) / 10 };
  } catch (err) {
    try {
      purgeOldSaves(null);
      localStorage.removeItem(STORAGE_KEY);
      localStorage.setItem(STORAGE_KEY, json);
      return { ok: true, sizeKB: Math.round((json.length / 1024) * 10) / 10 };
    } catch (retryErr) {
      console.warn('Save failed:', retryErr || err);
      return { ok: false, error: (retryErr || err).message };
    }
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
