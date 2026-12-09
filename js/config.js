// ---------------------------------------------------------------------------
// App configuration. Sync runs through Supabase (see SETUP.md). The URL and
// publishable key below are meant to be public — they only identify the
// project; Row Level Security on the snapshots table is what keeps each
// user's data private. NEVER put a Supabase secret / service_role key here.
// ---------------------------------------------------------------------------

export const CONFIG = {
  SUPABASE_URL: 'https://vzypklndtklvixzcpotu.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_BFLehwE3QRGkBs5x8JkdoA_183GbjoL',

  // Milliseconds to wait after the last data change before pushing a sync.
  BACKUP_DEBOUNCE_MS: 15000,

  // Milliseconds between background sync sweeps while the app is open and
  // signed in — a safety net alongside the event-driven sync
  // (on change, on reconnect, on regaining connectivity, on the app coming
  // back to the foreground) so two devices left open stay caught up with
  // each other even during a long idle stretch with no local edits.
  AUTO_SYNC_INTERVAL_MS: 5 * 60 * 1000,

  // App name shown in the UI.
  APP_NAME: 'GTD Flow',
};
