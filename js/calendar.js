// Read-only Google Calendar integration (today's events, primary calendar).
//
// Reuses the Google Identity Services helpers from drive.js but keeps its own
// token client, token cache and "connected" flag, so Drive backup and Calendar
// can be connected/disconnected independently. Scope is calendar.readonly.
//
// Like Drive, nothing here prompts on app load or Inbox render: a cached,
// still-valid token is used if there is one; otherwise the Inbox card shows
// the last fetched events (marked stale) and the user taps to (re)connect.

import { CONFIG } from './config.js';
import { Drive, waitForGis, initTokenClient, requestTokenFrom, saveCachedToken, loadCachedToken, clearCachedToken } from './drive.js';

const EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const TOKEN_KEY = 'gtd-pwa-cal-token';
const CONNECTED_KEY = 'gtd-pwa-cal-connected';
const EVENTS_CACHE_KEY = 'gtd-pwa-cal-events';

let tokenClient = null;
let accessToken = null;
let tokenExpiresAt = 0;

function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } }
function lsDel(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } }

function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const Calendar = {
  isConfigured() {
    return Drive.isConfigured();
  },

  isConnected() {
    return lsGet(CONNECTED_KEY) === '1';
  },

  // True when a still-valid token is available without contacting Google.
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
    if (!tokenClient) tokenClient = initTokenClient(CONFIG.GOOGLE_CALENDAR_SCOPE);
    return requestTokenFrom(tokenClient, prompt, (resp) => {
      accessToken = resp.access_token;
      tokenExpiresAt = Date.now() + (resp.expires_in || 3600) * 1000 - 30000;
      saveCachedToken(TOKEN_KEY, accessToken, tokenExpiresAt);
    });
  },

  // Called only from a user click. Silent first if connected before, else
  // full consent.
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
    lsDel(EVENTS_CACHE_KEY);
  },

  // Last successfully fetched events for today, or null (none / other day).
  cachedToday() {
    try {
      const v = JSON.parse(lsGet(EVENTS_CACHE_KEY) || 'null');
      if (v && v.day === localDay()) return v;
    } catch { /* ignore */ }
    return null;
  },

  // Fetches today's events. Requires a live token (see hasLiveToken/connect).
  async fetchToday() {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const end = new Date(start); end.setDate(end.getDate() + 1);
    const params = new URLSearchParams({
      timeMin: start.toISOString(),
      timeMax: end.toISOString(),
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '50',
      fields: 'items(id,summary,status,htmlLink,location,start,end,attendees(self,responseStatus))',
    });
    const resp = await fetch(`${EVENTS_URL}?${params}`, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (resp.status === 401) {
      // Token revoked/expired early: drop it so the UI asks to reconnect.
      accessToken = null; tokenExpiresAt = 0; clearCachedToken(TOKEN_KEY);
      const err = new Error('Calendar sign-in expired'); err.code = 401; throw err;
    }
    if (!resp.ok) throw new Error(`Calendar request failed (${resp.status})`);
    const data = await resp.json();
    const events = (data.items || [])
      .filter((e) => e.status !== 'cancelled')
      .filter((e) => !(e.attendees || []).some((a) => a.self && a.responseStatus === 'declined'))
      .map((e) => ({
        id: e.id,
        title: e.summary || '(No title)',
        allDay: !!e.start?.date,
        start: e.start?.dateTime || e.start?.date,
        end: e.end?.dateTime || e.end?.date,
        location: e.location || '',
        link: e.htmlLink || '',
      }));
    const out = { day: localDay(), fetchedAt: new Date().toISOString(), events };
    lsSet(EVENTS_CACHE_KEY, JSON.stringify(out));
    return out;
  },
};
