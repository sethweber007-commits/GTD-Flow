// Supabase cloud sync transport (replaces the old Google Drive module).
//
// Talks to Supabase's Auth (GoTrue) and Data (PostgREST) REST endpoints
// directly with fetch — no client library, so there's nothing cross-origin
// to precache and the app still boots fully offline.
//
// Auth: email + password. The session (access + refresh token) is kept in
// localStorage so a page reload or reopening the installed app stays signed
// in; the short-lived access token is renewed from the refresh token.
//
// Data: one row per user in public.snapshots (user_id, data jsonb,
// updated_at). Row Level Security restricts every request to the signed-in
// user's own row, so the publishable key in config.js is safe to ship.

import { CONFIG } from './config.js';

const SESSION_KEY = 'gtd-flow-supabase-session';
// Renew the access token this long before it actually expires.
const REFRESH_MARGIN_MS = 60 * 1000;

const statusListeners = new Set();
let status = { state: 'signed-out', message: 'Not signed in', email: null, needsReconnect: false };
let session = null; // { access_token, refresh_token, expires_at (ms), user: { id, email } }

function setStatus(patch) {
  status = { ...status, needsReconnect: false, ...patch };
  for (const fn of statusListeners) fn(status);
}

function saveSession(s) {
  session = s;
  try { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch (e) { /* storage full/blocked */ }
}

function clearSession() {
  session = null;
  try { localStorage.removeItem(SESSION_KEY); } catch (e) { /* ignore */ }
}

function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

// Normalizes a GoTrue token response into our stored session shape.
function sessionFromResponse(body) {
  return {
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_at: Date.now() + (body.expires_in || 3600) * 1000,
    user: { id: body.user?.id, email: body.user?.email },
  };
}

function baseHeaders(token) {
  return {
    apikey: CONFIG.SUPABASE_PUBLISHABLE_KEY,
    Authorization: 'Bearer ' + (token || CONFIG.SUPABASE_PUBLISHABLE_KEY),
    'Content-Type': 'application/json',
  };
}

async function authRequest(path, body) {
  const res = await fetch(CONFIG.SUPABASE_URL + '/auth/v1/' + path, {
    method: 'POST',
    headers: baseHeaders(),
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (e) { /* empty body */ }
  if (!res.ok) {
    const err = new Error(json?.msg || json?.error_description || json?.message || json?.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return json;
}

export const Cloud = {
  onStatus(fn) {
    statusListeners.add(fn);
    fn(status);
    return () => statusListeners.delete(fn);
  },

  getStatus() {
    return status;
  },

  isConfigured() {
    return !!CONFIG.SUPABASE_URL && !!CONFIG.SUPABASE_PUBLISHABLE_KEY
      && !CONFIG.SUPABASE_URL.startsWith('YOUR_');
  },

  // Boot-safe: only reads localStorage — never touches the network, so it
  // can't delay startup or fail offline. A stored session counts as signed
  // in; if its token has expired it's renewed lazily on the next sync.
  async init() {
    if (!this.isConfigured()) {
      setStatus({ state: 'unconfigured', message: 'Add your Supabase URL and key in js/config.js' });
      return;
    }
    const stored = loadSession();
    if (stored?.refresh_token) {
      session = stored;
      setStatus({ state: 'signed-in', message: 'Signed in', email: stored.user?.email || null });
    }
  },

  async signUp(email, password) {
    const body = await authRequest('signup', { email, password });
    // With "Confirm email" off Supabase returns a session straight away.
    // Without one, the account needs email confirmation first.
    if (!body.access_token) {
      throw new Error('Account created, but email confirmation is still turned on in Supabase. Turn off "Confirm email" (Authentication → Sign In / Providers), then sign in.');
    }
    this._adopt(body);
  },

  async signIn(email, password) {
    const body = await authRequest('token?grant_type=password', { email, password });
    this._adopt(body);
  },

  _adopt(body) {
    saveSession(sessionFromResponse(body));
    setStatus({ state: 'signed-in', message: 'Signed in', email: session.user.email || null });
  },

  async signOut() {
    const token = session?.access_token;
    clearSession();
    setStatus({ state: 'signed-out', message: 'Not signed in', email: null });
    if (token) {
      // Best effort: invalidate the refresh token server-side. A failure
      // (e.g. offline) doesn't matter — the local session is already gone.
      fetch(CONFIG.SUPABASE_URL + '/auth/v1/logout', { method: 'POST', headers: baseHeaders(token) }).catch(() => {});
    }
  },

  // Returns a valid access token, renewing it first if it's (nearly)
  // expired. If the refresh token itself is rejected the session is dropped
  // and the UI is told to ask for a sign-in; a network failure is rethrown
  // without signing out, so being offline never logs you out.
  async _ensureToken() {
    if (!session) throw new Error('Not signed in');
    if (session.expires_at - Date.now() > REFRESH_MARGIN_MS) return session.access_token;
    if (this._refreshing) return this._refreshing;
    this._refreshing = (async () => {
      try {
        const body = await authRequest('token?grant_type=refresh_token', { refresh_token: session.refresh_token });
        saveSession(sessionFromResponse(body));
        return session.access_token;
      } catch (e) {
        if (e.status === 400 || e.status === 401 || e.status === 403) {
          clearSession();
          setStatus({ state: 'signed-out', message: 'Session expired — sign in again', email: null, needsReconnect: true });
        }
        throw e;
      }
    })().finally(() => { this._refreshing = null; });
    return this._refreshing;
  },

  // Returns the stored snapshot object, or null if this account has none yet.
  async downloadSnapshot() {
    const token = await this._ensureToken();
    const url = `${CONFIG.SUPABASE_URL}/rest/v1/snapshots?select=data&user_id=eq.${encodeURIComponent(session.user.id)}`;
    const res = await fetch(url, { headers: baseHeaders(token) });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    const rows = await res.json();
    return rows[0]?.data || null;
  },

  // Upserts the snapshot object into this user's single row.
  async uploadSnapshot(data) {
    const token = await this._ensureToken();
    const res = await fetch(`${CONFIG.SUPABASE_URL}/rest/v1/snapshots?on_conflict=user_id`, {
      method: 'POST',
      headers: { ...baseHeaders(token), Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ user_id: session.user.id, data, updated_at: new Date().toISOString() }),
    });
    if (!res.ok) throw new Error(`Upload failed (${res.status})`);
  },

  // Re-runs the renewal check when the app comes back to the foreground or
  // regains connectivity, so a session that lapsed while backgrounded is
  // refreshed (or flagged for sign-in) right away.
  async reconnectIfNeeded() {
    if (!session) return;
    await this._ensureToken();
  },
};

// Mobile browsers freeze timers for backgrounded pages, so callbacks that
// need to run "when the user comes back" hang off visibilitychange.
const visibilityCallbacks = new Set();
let visibilityWired = false;
export function onAppVisible(fn) {
  visibilityCallbacks.add(fn);
  if (!visibilityWired) {
    visibilityWired = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      for (const cb of visibilityCallbacks) {
        try { cb(); } catch (e) { console.warn('onAppVisible callback failed:', e.message || e); }
      }
    });
  }
}
