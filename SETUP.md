# GTD Flow — Setup Guide

This app is a set of plain HTML/CSS/JS files — there's no build step, no
server, and no database to install. Everything runs in your browser and
your data lives on your device (IndexedDB), with an optional automatic
copy synced through your own Supabase project.

There are two things to do before it's fully ready:

1. **Host it somewhere with HTTPS** (required for installability).
2. **Set up a free Supabase project** (required only if you want
   multi-device sync — the app works fully offline without it).

---

## 1. Hosting it (pick one)

"Add to Home Screen" and secure sign-in both require the app to be served
over `https://` (or `http://localhost` while testing). Opening `index.html`
directly from disk (`file://`) will run the core GTD workflow fine, but
skip installability and cloud sync.

### Quick local test (no account needed)
From inside the `gtd-pwa` folder:
```bash
python3 -m http.server 8080
```
Then open `http://localhost:8080` in your browser. `localhost` counts as a
secure origin, so install + sync both work here for testing.

### Free permanent hosting — GitHub Pages
1. Create a new **public** GitHub repo and push the contents of this folder
   to it.
2. Repo Settings → Pages → Source: deploy from the `main` branch, `/root`.
3. GitHub gives you a URL like `https://yourname.github.io/your-repo/`.
   That's your app's permanent address.

### Free permanent hosting — Netlify (drag & drop)
1. Go to [app.netlify.com/drop](https://app.netlify.com/drop).
2. Drag the whole `gtd-pwa` folder onto the page.
3. Netlify gives you a `https://random-name.netlify.app` URL instantly. You
   can rename it or add a custom domain later, for free.

Either way, once it's live, open it, and your browser will offer to
**install** it (or use the "⬇ Install app" button in the top bar / your
browser's "Add to Home Screen").

---

## 2. Cloud sync with Supabase (optional)

The app works fully offline without this. To keep several devices in sync,
it uses a free [Supabase](https://supabase.com) project as the meeting
point: one row per user holding your data snapshot, protected by Row Level
Security so only you can read or write it.

One-time setup (~10 minutes):

1. Create a project at supabase.com (free tier is fine).
2. **SQL Editor → New query**, paste and run:
   ```sql
   create table public.snapshots (
     user_id uuid primary key references auth.users(id) on delete cascade,
     data jsonb not null,
     updated_at timestamptz not null default now()
   );
   alter table public.snapshots enable row level security;
   create policy "own row" on public.snapshots
     for all to authenticated
     using (auth.uid() = user_id)
     with check (auth.uid() = user_id);
   ```
3. **Authentication → Sign In / Providers**: make sure **Email** is enabled
   and turn **Confirm email** off (so signing up logs you straight in
   without needing a confirmation email). Leave other providers off.
4. **Authentication → URL Configuration**: set **Site URL** to where you
   host the app.
5. Get your **Project URL** and **publishable key** (Connect button in the
   dashboard's top bar, or Project Settings → API Keys) and put them in
   `js/config.js`:
   ```js
   SUPABASE_URL: 'https://YOUR-PROJECT-ID.supabase.co',
   SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_...',
   ```
   The publishable key is designed to be public. **Never** put the
   `secret` / `service_role` key in this app.
6. Open the app → **Settings → Cloud sync**, enter an email and password,
   and tap **Create account**. On your other devices use **Sign in** with
   the same credentials.
7. Once you've created your account, you can turn off **Allow new users to
   sign up** (Authentication → Sign In / Providers) so nobody else can
   register.

From then on every change syncs in the background. Existing data on a
device is merged into your account the first time you sign in there.

> **Moving from Google Drive:** Drive sync has been removed. Your data is
> still on each device and uploads on first sign-in. Old Drive backups
> stay in your Drive; download one and use **Settings → Restore from
> file…** if you ever need it.

---

## Updating the app later

Just edit the files and re-deploy (re-push to GitHub / re-drag to
Netlify). Bump `CACHE_VERSION` at the top of `service-worker.js` any time
you change a file, so installed copies pick up the update.

---

## Troubleshooting

**"Something went wrong starting the app: the requested version (N) is less
than the existing version (M)"** — this means the browser already has local
data for this app (on this device/origin) stored at a newer version than the
app code expects, which can happen after testing an intermediate build or
redeploying an older copy over a newer one. The app now detects and
self-heals this automatically on load — you shouldn't see it anymore. If you
still hit a startup error of any kind, the error screen has two buttons:
**Reload** (try again — fixes it if another open tab was briefly holding the
database open) and **Erase local data & start fresh** (deletes this app's
local data on this device only; your cloud copy, if you were signed in, is
untouched — sign in again to sync your data back).
