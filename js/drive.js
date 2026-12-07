// Google Drive backup integration.
//
// Uses Google Identity Services (GIS) for OAuth (token client / implicit
// flow — appropriate for a client-only PWA with no backend) and talks to
// the Drive REST API directly with fetch. Scope is drive.file, which only
// grants access to files this app itself creates, never the user's whole
// Drive — this keeps the OAuth consent screen "unverified-app friendly".
//
// Everything here degrades gracefully: if CONFIG.GOOGLE_CLIENT_ID hasn't
// been set, or the network is unavailable, the rest of the app keeps
// working fully offline against IndexedDB.

import { CONFIG } from './config.js';
import { DB } from './db.js';

const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const DRIVE_TOKEN_CACHE_KEY = 'gtd-pwa-drive-token';

let tokenClient = null;
let accessToken = null;
let tokenExpiresAt = 0;
const statusListeners = new Set();
let status = { state: 'signed-out', message: 'Not connected', lastBackupAt: null };

function setStatus(patch) {
  // needsReconnect marks "was connected before, but a silent token renewal
  // failed" — the UI uses it to show a one-tap Reconnect button. It clears
  // itself as soon as anything else moves the state on.
  status = { needsReconnect: false, ...status, ...patch };
  if (patch.state && patch.needsReconnect === undefined) status.needsReconnect = false;
  for (const fn of statusListeners) fn(status);
}

export const Drive = {
  onStatus(fn) {
    statusListeners.add(fn);
    fn(status);
    return () => statusListeners.delete(fn);
  },

  getStatus() {
    return status;
  },

  isConfigured() {
    return !!CONFIG.GOOGLE_CLIENT_ID && !CONFIG.GOOGLE_CLIENT_ID.startsWith('YOUR_GOOGLE');
  },

  async init() {
    const lastBackupAt = await DB.getMeta('lastBackupAt');
    if (lastBackupAt) setStatus({ lastBackupAt });

    if (!this.isConfigured()) {
      setStatus({ state: 'unconfigured', message: 'Add a Google Client ID in js/config.js to enable backup' });
      return;
    }

    // Fast path: reuse a still-valid access token cached in localStorage
    // from earlier — possibly a much earlier browser session. This is what
    // makes both a plain page refresh AND fully closing/reopening the app
    // NOT require signing in again (as long as the token's own ~1 hour
    // validity hasn't actually elapsed) — it needs no network call at all
    // and doesn't depend on Google's silent-refresh machinery, which (even
    // with FedCM) isn't reliable enough to use as the ONLY mechanism for
    // "stay signed in." loadCachedToken() itself refuses anything past its
    // real expiry, so this can never hand back a stale/invalid token.
    const cached = loadCachedToken(DRIVE_TOKEN_CACHE_KEY);
    if (cached) {
      accessToken = cached.accessToken;
      tokenExpiresAt = cached.expiresAt;
      setStatus({ state: 'signed-in', message: 'Connected to Google Drive' });
      this._scheduleProactiveRefresh();
    } else {
      setStatus({ state: 'signed-out', message: 'Not connected' });
    }
    // Wired regardless of token state, so returning to the app can retry a
    // reconnect that failed (or never ran) at startup.
    this._wireVisibilityCheck();

    // Constructing the token client is local/offline — it never contacts
    // Google or shows anything to the user — so it's safe to do on every
    // app load regardless of page. Actually requesting a token (silent or
    // not) is the part that can surface a sign-in prompt, and that only
    // happens in reconnectIfNeeded() / signIn(), never from here.
    await waitForGis();
    tokenClient = initTokenClient(CONFIG.GOOGLE_DRIVE_SCOPE);

    // No valid cached token but the user had connected before: try a silent
    // reconnect right away rather than waiting for them to open Settings.
    // Failure is non-fatal — it flags needsReconnect, which surfaces a
    // Reconnect button in the top bar.
    if (!cached) this.reconnectIfNeeded().catch((e) => console.warn('Drive reconnect:', e.message || e));
  },

  // Attempts a silent (no-popup) reconnect for a user who previously
  // connected Drive backup but has no valid cached token right now (e.g.
  // the app was closed long enough for the ~1hr token to expire). This is
  // deliberately NOT called from init()/app startup — it's only called from
  // the Settings page (see views/settings.js), which is "the backup
  // section" — so the one kind of Google sign-in activity that can happen
  // without an explicit Connect click (a silent FedCM reconnect, which can
  // still flash a native browser account UI) only ever happens there, never
  // just from opening the app to Inbox/Clarify/etc.
  // Called at startup (end of init()), whenever the app returns to the
  // foreground, when connectivity returns, and from Settings. Concurrent
  // calls share one attempt. Retries once after a short pause because the
  // first silent request often fails just because Google's script or the
  // network wasn't quite ready.
  async reconnectIfNeeded() {
    if (!this.isConfigured() || status.state === 'signed-in' || status.state === 'connecting') return;
    if (this._reconnecting) return this._reconnecting;
    this._reconnecting = this._reconnect().finally(() => { this._reconnecting = null; });
    return this._reconnecting;
  },

  async _reconnect() {
    const previouslySignedIn = await DB.getMeta('driveSignedIn');
    if (!previouslySignedIn) return;
    try {
      await waitForGis();
    } catch (e) {
      return; // script didn't load (offline) — not a sign-in problem; try again later
    }
    if (!tokenClient) tokenClient = initTokenClient(CONFIG.GOOGLE_DRIVE_SCOPE);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this._requestToken({ prompt: '' });
        setStatus({ state: 'signed-in', message: 'Connected to Google Drive' });
        this._scheduleProactiveRefresh();
        return;
      } catch (e) {
        if (attempt === 0) await new Promise((r) => setTimeout(r, 1500));
      }
    }
    if (navigator.onLine === false) return; // offline isn't a sign-in failure
    setStatus({ state: 'signed-out', message: 'Sign in to resume Drive backup', needsReconnect: true });
  },

  _wireVisibilityCheck() {
    if (this._visibilityHooked) return;
    this._visibilityHooked = true;
    onAppVisible(() => this._checkOnVisible());
  },

  // Runs whenever the app/tab comes back to the foreground — catches a
  // token that quietly expired while backgrounded, and gives a failed or
  // not-yet-attempted reconnect another chance without a full reload.
  async _checkOnVisible() {
    if (!this.isConfigured() || !tokenClient) return;
    if (status.state === 'signed-in') {
      if (Date.now() < tokenExpiresAt) return; // still good
      try {
        await this._requestToken({ prompt: '' });
        this._scheduleProactiveRefresh();
      } catch (e) {
        // Had a token, couldn't silently renew it — drop to signed-out
        // rather than leave a stale "Connected" that fails the next call.
        setStatus({ state: 'signed-out', message: 'Sign in to resume Drive backup', needsReconnect: true });
      }
      return;
    }
    await this.reconnectIfNeeded();
  },

  async signIn() {
    if (!this.isConfigured()) {
      throw new Error('Set GOOGLE_CLIENT_ID in js/config.js first — see SETUP.md');
    }
    await waitForGis();
    if (!tokenClient) tokenClient = initTokenClient(CONFIG.GOOGLE_DRIVE_SCOPE);
    setStatus({ state: 'connecting', message: 'Waiting for Google sign-in…' });
    // If this browser has connected before and still has an active Google
    // session, a silent request usually succeeds with no dialog at all —
    // only fall back to the full account-chooser/consent screen when that's
    // not the case (first-ever connect, revoked access, or no session).
    // This is what makes tapping "Connect" after the cached token has
    // simply expired feel instant rather than like signing in from scratch.
    const wasNeedingReconnect = status.needsReconnect;
    const previouslySignedIn = await DB.getMeta('driveSignedIn');
    try {
      if (previouslySignedIn) {
        try {
          await this._requestToken({ prompt: '' });
        } catch (e) {
          await this._requestToken({ prompt: 'consent' });
        }
      } else {
        await this._requestToken({ prompt: 'consent' });
      }
    } catch (e) {
      // Popup closed/blocked: don't leave the status stuck on "connecting".
      setStatus({ state: 'signed-out', message: 'Not connected', needsReconnect: wasNeedingReconnect });
      throw e;
    }
    await DB.setMeta('driveSignedIn', true);
    setStatus({ state: 'signed-in', message: 'Connected to Google Drive' });
    this._scheduleProactiveRefresh();
    this._wireVisibilityCheck();
    // Deliberately no backupNow() here: js/sync.js listens for the
    // signed-in transition and runs a real pull-merge-push, so a
    // freshly-connected empty device pulls existing Drive data in instead
    // of a raw backupNow() overwriting it with nothing.
  },

  async signOut() {
    if (accessToken && google.accounts?.oauth2?.revoke) {
      google.accounts.oauth2.revoke(accessToken, () => {});
    }
    accessToken = null;
    tokenExpiresAt = 0;
    clearTimeout(this._refreshTimer);
    clearCachedToken(DRIVE_TOKEN_CACHE_KEY);
    await DB.setMeta('driveSignedIn', false);
    setStatus({ state: 'signed-out', message: 'Disconnected' });
  },

  _requestToken({ prompt }) {
    return requestTokenFrom(tokenClient, prompt, (resp) => {
      accessToken = resp.access_token;
      tokenExpiresAt = Date.now() + (resp.expires_in || 3600) * 1000 - 30000;
      saveCachedToken(DRIVE_TOKEN_CACHE_KEY, accessToken, tokenExpiresAt);
    });
  },

  async _ensureToken() {
    if (accessToken && Date.now() < tokenExpiresAt) return accessToken;
    try {
      await this._requestToken({ prompt: '' });
    } catch (e) {
      if (navigator.onLine !== false) {
        setStatus({ state: 'signed-out', message: 'Sign in to resume Drive backup', needsReconnect: true });
      }
      throw e;
    }
    return accessToken;
  },

  // Refreshes the token in the background a few minutes before it actually
  // expires, while the app is open, so an active session never hits a
  // suddenly-expired token mid-action and reopening the app shortly after
  // closing it finds a still-fresh token already in hand.
  _scheduleProactiveRefresh() {
    clearTimeout(this._refreshTimer);
    if (!tokenExpiresAt) return;
    const delay = Math.max(tokenExpiresAt - Date.now() - 5 * 60 * 1000, 30000);
    this._refreshTimer = setTimeout(async () => {
      try {
        await this._requestToken({ prompt: '' });
      } catch (e) {
        console.warn('Drive background token refresh failed:', e.message || e);
        // Don't loop on a token that can't be renewed; the visibility /
        // reconnect paths take over from here.
        if (Date.now() >= tokenExpiresAt) return;
      }
      this._scheduleProactiveRefresh();
    }, delay);
  },

  async _findOrCreateFolder(token) {
    let folderId = await DB.getMeta('driveFolderId');
    if (folderId) return folderId;

    const q = encodeURIComponent(`name='${CONFIG.DRIVE_BACKUP_FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const searchResp = await fetch(`${DRIVE_FILES_URL}?q=${q}&fields=files(id,name)`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const searchData = await searchResp.json();
    if (searchData.files && searchData.files.length) {
      folderId = searchData.files[0].id;
    } else {
      const createResp = await fetch(DRIVE_FILES_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: CONFIG.DRIVE_BACKUP_FOLDER, mimeType: 'application/vnd.google-apps.folder' }),
      });
      const created = await createResp.json();
      folderId = created.id;
    }
    await DB.setMeta('driveFolderId', folderId);
    return folderId;
  },

  async _findOrCreateFile(token, folderId) {
    let fileId = await DB.getMeta('driveFileId');
    if (fileId) return fileId;

    const q = encodeURIComponent(`name='${CONFIG.DRIVE_BACKUP_FILE}' and '${folderId}' in parents and trashed=false`);
    const searchResp = await fetch(`${DRIVE_FILES_URL}?q=${q}&fields=files(id,name)`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const searchData = await searchResp.json();
    if (searchData.files && searchData.files.length) {
      fileId = searchData.files[0].id;
      await DB.setMeta('driveFileId', fileId);
    }
    return fileId || null;
  },

  // Uploads a JSON body to the single canonical backup file, creating it if
  // it doesn't exist yet. Shared by backupNow() (raw overwrite, used by the
  // manual "Back up now" button) and js/sync.js's merge-aware sync flow.
  async _uploadSnapshot(token, folderId, body) {
    let fileId = await this._findOrCreateFile(token, folderId);

    if (fileId) {
      await fetch(`${DRIVE_UPLOAD_URL}/${fileId}?uploadType=media`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body,
      });
    } else {
      const boundary = 'gtdpwa' + Date.now();
      const metadata = { name: CONFIG.DRIVE_BACKUP_FILE, parents: [folderId] };
      const multipartBody =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
      const createResp = await fetch(`${DRIVE_UPLOAD_URL}?uploadType=multipart`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: multipartBody,
      });
      const created = await createResp.json();
      await DB.setMeta('driveFileId', created.id);
    }
  },

  // Downloads and parses the current canonical backup file, or null if none
  // exists in Drive yet. Shared by restoreLatest() and js/sync.js.
  async _downloadSnapshot(token, folderId) {
    const fileId = await this._findOrCreateFile(token, folderId);
    if (!fileId) return null;
    const resp = await fetch(`${DRIVE_FILES_URL}/${fileId}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) throw new Error('Could not download backup file.');
    return resp.json();
  },

  async backupNow() {
    if (!this.isConfigured()) return;
    try {
      setStatus({ state: 'backing-up', message: 'Backing up to Drive…' });
      const token = await this._ensureToken();
      const folderId = await this._findOrCreateFolder(token);
      const snapshot = await DB.exportAll();
      await this._uploadSnapshot(token, folderId, JSON.stringify(snapshot, null, 2));

      const now = new Date().toISOString();
      await DB.setMeta('lastBackupAt', now);
      setStatus({ state: 'signed-in', message: 'Connected to Google Drive', lastBackupAt: now });
    } catch (err) {
      console.error('Drive backup failed', err);
      setStatus({ state: 'error', message: 'Backup failed — will retry on next change' });
      throw err;
    }
  },

  // Writes an extra timestamped snapshot (used after each weekly review) so
  // there is always some history to fall back to, beyond the rolling file.
  async snapshotNow(label = 'weekly-review') {
    if (!this.isConfigured()) return;
    const token = await this._ensureToken();
    const folderId = await this._findOrCreateFolder(token);
    const snapshot = await DB.exportAll();
    const name = `gtd-snapshot-${label}-${new Date().toISOString().slice(0, 10)}.json`;
    const boundary = 'gtdpwa' + Date.now();
    const metadata = { name, parents: [folderId] };
    const body = JSON.stringify(snapshot, null, 2);
    const multipartBody =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
    await fetch(`${DRIVE_UPLOAD_URL}?uploadType=multipart`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: multipartBody,
    });
  },

  async restoreLatest() {
    const token = await this._ensureToken();
    const folderId = await this._findOrCreateFolder(token);
    const data = await this._downloadSnapshot(token, folderId);
    if (!data) throw new Error('No backup found in Drive yet.');
    await DB.importAll(data, { merge: false });
    return data;
  },
};

export function waitForGis() {
  return new Promise((resolve, reject) => {
    if (window.google && window.google.accounts && window.google.accounts.oauth2) return resolve();
    let tries = 0;
    const iv = setInterval(() => {
      tries += 1;
      if (window.google && window.google.accounts && window.google.accounts.oauth2) {
        clearInterval(iv);
        resolve();
      } else if (tries > 100) {
        clearInterval(iv);
        reject(new Error('Google Identity Services failed to load (are you offline?)'));
      }
    }, 100);
  });
}

// use_fedcm_for_prompt opts into the FedCM-based flow for silent
// (prompt: '') token requests. Without it, silent refresh depends on a
// hidden iframe reading a third-party cookie on accounts.google.com, which
// an increasing number of browsers (including recent Chrome, on desktop and
// Android) restrict or block by default — causing the "signed in" state to
// silently fail to resume on every reload even though the user never
// explicitly signed out. FedCM uses the browser's native account-chooser
// API instead, which keeps working under third-party-cookie restrictions.
export function initTokenClient(scope) {
  return google.accounts.oauth2.initTokenClient({
    client_id: CONFIG.GOOGLE_CLIENT_ID,
    scope,
    use_fedcm_for_prompt: true,
    callback: () => {}, // overridden per-call by requestTokenFrom()
  });
}

// Wraps tokenClient.requestAccessToken in a promise that is GUARANTEED to
// settle. Previously only the success/error `callback` was wired up; if
// Google instead invoked `error_callback` (which happens for FedCM-specific
// failures like the user having no Google session, or FedCM being disabled)
// neither callback fired and the returned promise hung forever — which,
// from init()'s try/catch, looked identical to "still signed in" because
// the surrounding await never resolved. A hung promise here was a likely
// contributor to the app appearing to need sign-in again on next reload:
// the silent refresh attempt never actually failed-fast into the
// "signed-out" fallback state. A hard timeout is a last-resort safety net
// in case a future GIS version adds yet another silent failure path.
export function requestTokenFrom(tokenClient, prompt, onSuccess) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(arg);
    };
    tokenClient.callback = (resp) => {
      if (resp.error) return settle(reject, resp);
      onSuccess(resp);
      settle(resolve, resp);
    };
    tokenClient.error_callback = (err) => settle(reject, err);
    const timer = setTimeout(() => settle(reject, new Error('Google sign-in timed out')), 12000);
    try {
      tokenClient.requestAccessToken({ prompt });
    } catch (err) {
      settle(reject, err);
    }
  });
}

// Shared localStorage cache for a live access token — see the comment in
// Drive.init() for why this exists: it's what makes reopening the app not
// require signing in again, independent of and more reliable than Google's
// own silent-refresh/FedCM mechanism.
//
// This used to use sessionStorage, on the theory that its lifetime (cleared
// when the tab/installed-app window is fully closed) was a good match for
// the token's own ~1 hour lifetime. In practice that was the actual bug:
// closing and reopening an installed PWA (or a fresh tab) starts a brand
// new browsing session, so sessionStorage was empty on essentially every
// open — the exact "prompted to sign in every time I open the app" report.
// localStorage persists across those opens, and loadCachedToken() below
// still refuses to hand back a token past its real expiresAt, so this
// doesn't extend how long a token is trusted — it just stops throwing away
// a still-valid one for no reason.
export function saveCachedToken(key, accessToken, expiresAt) {
  try {
    localStorage.setItem(key, JSON.stringify({ accessToken, expiresAt }));
  } catch (e) {
    // localStorage can throw (e.g. disabled in some private-browsing
    // configurations) — losing the cache just means falling back to the
    // normal silent-refresh path, so this is safe to ignore.
  }
}

export function loadCachedToken(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.accessToken || !parsed.expiresAt) return null;
    if (Date.now() >= parsed.expiresAt) return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

export function clearCachedToken(key) {
  try {
    localStorage.removeItem(key);
  } catch (e) {
    // ignore
  }
}

// The proactive-refresh setTimeout in Drive is only reliable while the
// tab/app stays in the foreground — mobile browsers (and installed PWAs
// especially) routinely freeze or heavily throttle timers for a backgrounded
// page, so a token due to expire while the app is sitting unused in the
// background often doesn't get refreshed until well after the fact. Rather
// than wait for that stale timer to eventually fire, every registered
// callback runs again immediately whenever the page becomes visible —
// catching an about-to-expire (or already-expired) token right at the
// moment the user actually reopens/resumes the app, which is exactly when
// it matters.
const visibilityCallbacks = new Set();
let visibilityWired = false;
export function onAppVisible(fn) {
  visibilityCallbacks.add(fn);
  if (!visibilityWired) {
    visibilityWired = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      for (const cb of visibilityCallbacks) {
        try {
          cb();
        } catch (e) {
          console.warn('onAppVisible callback failed:', e.message || e);
        }
      }
    });
  }
}
