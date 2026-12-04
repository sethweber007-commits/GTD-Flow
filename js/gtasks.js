// Read-only Google Tasks integration (tasks due today or overdue, all lists).
//
// Mirrors js/calendar.js: reuses the Google Identity Services helpers from
// drive.js, but keeps its own token client, token cache and "connected" flag
// so Drive, Calendar and Tasks can be connected independently. Scope is
// tasks.readonly. Nothing here prompts on render — only connect() does, and
// it is only called from a button click.

import { CONFIG } from './config.js';
import { Drive, waitForGis, initTokenClient, requestTokenFrom, saveCachedToken, loadCachedToken, clearCachedToken } from './drive.js';

const API = 'https://tasks.googleapis.com/tasks/v1';
const TOKEN_KEY = 'gtd-pwa-gtasks-token';
const CONNECTED_KEY = 'gtd-pwa-gtasks-connected';
const CACHE_KEY = 'gtd-pwa-gtasks-items';

let tokenClient = null;
let accessToken = null;
let tokenExpiresAt = 0;

function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } }
function lsDel(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } }

function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const GTasks = {
  isConfigured() { return Drive.isConfigured(); },
  isConnected() { return lsGet(CONNECTED_KEY) === '1'; },

  hasLiveToken() {
    if (accessToken && Date.now() < tokenExpiresAt) return true;
    const cached = loadCachedToken(TOKEN_KEY);
    if (cached) {
      accessToken = cached.accessToken;
      tokenExpiresAt = cached.expiresAt;
      return true;
    }
    return false;
  },

  async _requestToken(prompt) {
    await waitForGis();
    if (!tokenClient) tokenClient = initTokenClient(CONFIG.GOOGLE_TASKS_SCOPE);
    return requestTokenFrom(tokenClient, prompt, (resp) => {
      accessToken = resp.access_token;
      tokenExpiresAt = Date.now() + (resp.expires_in || 3600) * 1000 - 30000;
      saveCachedToken(TOKEN_KEY, accessToken, tokenExpiresAt);
    });
  },

  async connect() {
    if (!this.isConfigured()) throw new Error('Set GOOGLE_CLIENT_ID in js/config.js first — see SETUP.md');
    if (this.isConnected()) {
      try { await this._requestToken(''); }
      catch { await this._requestToken('consent'); }
    } else {
      await this._requestToken('consent');
    }
    lsSet(CONNECTED_KEY, '1');
  },

  disconnect() {
    if (accessToken && window.google?.accounts?.oauth2?.revoke) {
      window.google.accounts.oauth2.revoke(accessToken, () => {});
    }
    accessToken = null;
    tokenExpiresAt = 0;
    clearCachedToken(TOKEN_KEY);
    lsDel(CONNECTED_KEY);
    lsDel(CACHE_KEY);
  },

  // Last successful fetch (any day — overdue-ness is recomputed on display).
  cached() {
    try { return JSON.parse(lsGet(CACHE_KEY) || 'null'); } catch { return null; }
  },

  async _get(path, params) {
    const resp = await fetch(`${API}${path}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (resp.status === 401) {
      accessToken = null; tokenExpiresAt = 0; clearCachedToken(TOKEN_KEY);
      const err = new Error('Tasks sign-in expired'); err.code = 401; throw err;
    }
    if (!resp.ok) throw new Error(`Tasks request failed (${resp.status})`);
    return resp.json();
  },

  // Incomplete tasks due today or earlier, across all task lists. Google Tasks
  // due dates are date-only: the API returns midnight UTC, and the DATE part
  // is the intended calendar day, so compare on that and ignore the time.
  async fetchDue() {
    const lists = (await this._get('/users/@me/lists', { maxResults: '100' })).items || [];
    const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
    const dueMax = `${localDay(tomorrow)}T00:00:00.000Z`;
    const perList = await Promise.all(lists.map(async (l) => {
      const data = await this._get(`/lists/${encodeURIComponent(l.id)}/tasks`, {
        showCompleted: 'false', showHidden: 'false', maxResults: '100', dueMax,
      });
      return (data.items || []).map((t) => ({ id: t.id, title: (t.title || '').trim(), due: (t.due || '').slice(0, 10), list: l.title, link: t.webViewLink || '' }));
    }));
    const today = localDay();
    const tasks = perList.flat()
      .filter((t) => t.due && t.due <= today && t.title)
      .sort((a, b) => a.due.localeCompare(b.due) || a.title.localeCompare(b.title));
    const out = { fetchedAt: new Date().toISOString(), tasks };
    lsSet(CACHE_KEY, JSON.stringify(out));
    return out;
  },
};
