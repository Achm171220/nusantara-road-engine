// Supabase Cloud Auth & JSON Map Persistence for Bangun Jalan (BaJa)
// Uses public client-side publishable key secured by PostgreSQL Row Level Security (RLS).

const SUPABASE_URL = 'https://kjpebyoyvxdiygteyzgm.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_PtjqiIPLktcJ0sfvRM3BTA_-dFln3ps';
const TABLE_NAME = 'user_maps';

let _client = null;
let _initPromise = null;
let _currentUser = null;
const _authListeners = new Set();

function notifyAuthListeners(user) {
  _currentUser = user || null;
  for (const cb of _authListeners) {
    try {
      cb(_currentUser);
    } catch (err) {
      console.warn('Auth listener error:', err);
    }
  }
}

export async function getSupabaseClient() {
  if (_client) return _client;
  if (_initPromise) return _initPromise;

  _initPromise = (async () => {
    try {
      const mod = await import('https://esm.sh/@supabase/supabase-js@2');
      if (!mod || typeof mod.createClient !== 'function') return null;
      _client = mod.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
        },
      });
      const { data } = await _client.auth.getSession();
      notifyAuthListeners(data && data.session ? data.session.user : null);

      _client.auth.onAuthStateChange((_event, session) => {
        notifyAuthListeners(session ? session.user : null);
      });
      return _client;
    } catch (err) {
      console.warn('Supabase client unavailable (offline fallback active):', err);
      return null;
    }
  })();

  return _initPromise;
}

export function onAuthChange(cb) {
  if (typeof cb === 'function') {
    _authListeners.add(cb);
    cb(_currentUser);
  }
  return () => _authListeners.delete(cb);
}

export function getCurrentUser() {
  return _currentUser;
}

export function getUserDisplayName(user = _currentUser) {
  if (!user) return '';
  const metaName = user.user_metadata && (user.user_metadata.display_name || user.user_metadata.name);
  if (metaName) return String(metaName);
  if (user.email) return user.email.split('@')[0];
  return 'Wali Kota';
}

function formatAuthError(err) {
  const msg = (err && err.message ? err.message : String(err || '')).toLowerCase();
  if (msg.includes('invalid login credentials')) return 'Email atau password salah.';
  if (msg.includes('email not confirmed')) return 'Email belum dikonfirmasi. Cek inbox email Anda.';
  if (msg.includes('user already registered')) return 'Email sudah terdaftar. Silakan masuk.';
  if (msg.includes('password should be at least')) return 'Password minimal 6 karakter.';
  if (msg.includes('unable to validate email')) return 'Format email tidak valid.';
  if (msg.includes('rate limit')) return 'Terlalu banyak percobaan. Tunggu sebentar lalu coba lagi.';
  return (err && err.message) || 'Gagal terhubung ke server Supabase.';
}

export async function signUpWithEmail(email, password, displayName = '') {
  const sb = await getSupabaseClient();
  if (!sb) return { ok: false, error: 'Koneksi Supabase tidak tersedia (periksa internet).' };
  try {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanName = String(displayName || '').trim() || cleanEmail.split('@')[0];
    const { data, error } = await sb.auth.signUp({
      email: cleanEmail,
      password: String(password || ''),
      options: {
        data: { display_name: cleanName },
      },
    });
    if (error) return { ok: false, error: formatAuthError(error) };
    const needsConfirm = Boolean(data && data.user && !data.session);
    if (data && data.session && data.session.user) {
      notifyAuthListeners(data.session.user);
    }
    return {
      ok: true,
      user: data ? data.user : null,
      needsConfirm,
    };
  } catch (err) {
    return { ok: false, error: formatAuthError(err) };
  }
}

export async function signInWithEmail(email, password) {
  const sb = await getSupabaseClient();
  if (!sb) return { ok: false, error: 'Koneksi Supabase tidak tersedia (periksa internet).' };
  try {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const { data, error } = await sb.auth.signInWithPassword({
      email: cleanEmail,
      password: String(password || ''),
    });
    if (error) return { ok: false, error: formatAuthError(error) };
    if (data && data.user) notifyAuthListeners(data.user);
    return { ok: true, user: data ? data.user : null };
  } catch (err) {
    return { ok: false, error: formatAuthError(err) };
  }
}

export async function signOutCloud() {
  const sb = await getSupabaseClient();
  if (!sb) return { ok: false };
  try {
    await sb.auth.signOut();
    notifyAuthListeners(null);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

/**
 * Save (upsert) the latest JSON map snapshot for the currently signed-in user.
 * Replaces the previous save slot cleanly (1 latest slot per user).
 */
export async function saveCloudMap(payload) {
  const sb = await getSupabaseClient();
  if (!sb || !_currentUser) return { ok: false, reason: 'not_signed_in' };
  try {
    const snapshot = {
      version: 1,
      savedAt: Date.now(),
      ...payload,
    };
    const regionName = (payload && payload.region && payload.region.name) || 'Wilayah Nusantara';
    const { error } = await sb
      .from(TABLE_NAME)
      .upsert(
        {
          user_id: _currentUser.id,
          region_name: regionName,
          data: snapshot,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      );
    if (error) {
      console.warn('Supabase save error:', error);
      return { ok: false, error: error.message };
    }
    const sizeKB = Math.round((JSON.stringify(snapshot).length / 1024) * 10) / 10;
    return { ok: true, sizeKB };
  } catch (err) {
    console.warn('Supabase save exception:', err);
    return { ok: false, error: err.message };
  }
}

/**
 * Fetch lightweight metadata (region_name, updated_at) of the user's cloud save for the Start Menu.
 */
export async function getCloudMapMeta() {
  const sb = await getSupabaseClient();
  if (!sb || !_currentUser) return null;
  try {
    const { data, error } = await sb
      .from(TABLE_NAME)
      .select('region_name, updated_at')
      .eq('user_id', _currentUser.id)
      .maybeSingle();
    if (error || !data) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * Load the latest JSON map snapshot for the currently signed-in user.
 */
export async function loadCloudMap() {
  const sb = await getSupabaseClient();
  if (!sb || !_currentUser) return null;
  try {
    const { data, error } = await sb
      .from(TABLE_NAME)
      .select('region_name, data, updated_at')
      .eq('user_id', _currentUser.id)
      .maybeSingle();
    if (error || !data || !data.data) return null;
    return data.data;
  } catch (err) {
    console.warn('Supabase load exception:', err);
    return null;
  }
}

export async function deleteCloudMap() {
  const sb = await getSupabaseClient();
  if (!sb || !_currentUser) return false;
  try {
    const { error } = await sb
      .from(TABLE_NAME)
      .delete()
      .eq('user_id', _currentUser.id);
    return !error;
  } catch {
    return false;
  }
}
