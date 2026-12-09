import { DB } from '../db.js';
import { el, toast, formatDateTime } from '../utils.js';
import { Cloud } from '../cloud.js';
import { Sync } from '../sync.js';
import { confirmModal } from '../modal.js';
import { CONFIG } from '../config.js';
import { iconSvg } from '../icons.js';

function cardTitle(icon, text) {
  return el('h3', {}, [el('span', { html: iconSvg(icon, 18) }), el('span', {}, text)]);
}
function iconLabel(icon, text, size = 15) {
  return [el('span', { html: iconSvg(icon, size) }), ' ' + text];
}

function root() {
  return document.getElementById('view-root');
}

// The router has no view-unmount hook, and Cloud.onStatus subscriptions
// live for as long as the tab does — so without unsubscribing the previous
// render's listener here, every visit to Settings would pile on another
// listener still holding onto that render's (by then detached) DOM nodes,
// forever, for the life of the session.
let unsubCloud = null;

export async function renderSettings() {
  if (unsubCloud) { unsubCloud(); unsubCloud = null; }

  const r = root();
  r.innerHTML = '';
  r.appendChild(el('div', { class: 'page-header' }, [el('h1', {}, 'Settings')]));

  // --- Cloud sync (Supabase) ---
  const cloudCard = el('div', { class: 'card' }, [cardTitle('cloud', 'Cloud sync')]);
  const statusRow = el('p', { class: 'item-notes' });
  const btnRow = el('div', { class: 'form-actions form-actions-left' });
  cloudCard.appendChild(statusRow);
  cloudCard.appendChild(el('p', { class: 'hint' }, 'Once signed in, this syncs automatically in the background — after every change, whenever you reopen the app, and every few minutes while it’s open. "Sync now" is only there for an immediate on-demand sync. Use the same email and password on each device.'));
  r.appendChild(cloudCard);

  const emailInput = el('input', { type: 'email', autocomplete: 'username', placeholder: 'you@example.com', required: 'required' });
  const passwordInput = el('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Password (8+ characters)', required: 'required', minlength: '8' });
  const authForm = el('form', {}, [
    el('label', { class: 'field' }, ['Email', emailInput]),
    el('label', { class: 'field' }, ['Password', passwordInput]),
  ]);
  const signInBtn = el('button', { class: 'btn btn-primary', type: 'submit' }, 'Sign in');
  const signUpBtn = el('button', { class: 'btn btn-ghost', type: 'button' }, 'Create account');
  authForm.appendChild(el('div', { class: 'form-actions form-actions-left' }, [signInBtn, signUpBtn]));

  async function runAuth(fn, okMessage) {
    if (!authForm.reportValidity()) return;
    signInBtn.disabled = signUpBtn.disabled = true;
    try {
      await fn(emailInput.value.trim(), passwordInput.value);
      passwordInput.value = '';
      toast(okMessage);
    } catch (e) {
      toast(e.message || 'Sign-in failed', 'error');
    }
    signInBtn.disabled = signUpBtn.disabled = false;
  }
  authForm.addEventListener('submit', (e) => { e.preventDefault(); runAuth((em, pw) => Cloud.signIn(em, pw), 'Signed in'); });
  signUpBtn.addEventListener('click', () => runAuth((em, pw) => Cloud.signUp(em, pw), 'Account created'));

  async function paintCloudUI(status) {
    const lastSyncAt = await DB.getMeta('lastSyncAt');
    statusRow.textContent = status.message
      + (status.email ? ` as ${status.email}` : '')
      + (lastSyncAt ? ` · Last synced ${formatDateTime(lastSyncAt)}` : '');
    btnRow.innerHTML = '';
    authForm.remove();
    btnRow.remove();
    if (!Cloud.isConfigured()) {
      cloudCard.appendChild(el('p', { class: 'hint' }, 'Add your Supabase URL and publishable key in js/config.js to enable this — see SETUP.md.'));
      return;
    }
    if (status.state === 'signed-in') {
      btnRow.appendChild(el('button', { class: 'btn btn-primary', onclick: () => Sync.syncNow().then(() => { toast('Synced'); paintCloudUI(Cloud.getStatus()); }).catch((e) => toast(e?.message || 'Sync failed', 'error')) }, 'Sync now'));
      btnRow.appendChild(el('button', { class: 'btn btn-ghost', onclick: () => Cloud.signOut().then(() => toast('Signed out')) }, 'Sign out'));
      cloudCard.appendChild(btnRow);
    } else {
      cloudCard.appendChild(authForm);
    }
  }

  unsubCloud = Cloud.onStatus(paintCloudUI);

  // Renew a lapsed session right away when Settings opens, so the card
  // shows the true state (or the sign-in form) instead of a stale one.
  Cloud.reconnectIfNeeded().catch((e) => console.warn('Cloud reconnect:', e.message));

  // --- Local backup (belt & suspenders alongside cloud sync) ---
  const localCard = el('div', { class: 'card' }, [
    cardTitle('save', 'Local backup file'),
    el('p', { class: 'item-notes' }, 'Works with or without cloud sync — a good extra safety net.'),
    el('div', { class: 'form-actions form-actions-left' }, [
      el('button', { class: 'btn btn-ghost', onclick: exportLocal }, iconLabel('download', 'Download backup (.json)')),
      el('label', { class: 'btn btn-ghost file-btn' }, ['Restore from file…', el('input', { type: 'file', accept: 'application/json', style: 'display:none', onchange: importLocal })]),
    ]),
  ]);
  r.appendChild(localCard);

  // --- Danger zone ---
  const dangerCard = el('div', { class: 'card card-danger' }, [
    cardTitle('alertTriangle', 'Danger zone'),
    el('button', { class: 'btn btn-danger', onclick: async () => {
      if (await confirmModal('This permanently deletes ALL local data (inbox, actions, projects, everything). This cannot be undone unless you have a backup.')) {
        await DB.wipeAll();
        toast('All data cleared');
        location.reload();
      }
    } }, iconLabel('trash', 'Erase all local data')),
  ]);
  r.appendChild(dangerCard);

  // --- About ---
  r.appendChild(
    el('div', { class: 'card about-card' }, [
      cardTitle('info', `About ${CONFIG.APP_NAME}`),
      el('p', { class: 'item-notes' }, [
        'An implementation of the Getting Things Done® (GTD®) workflow: Capture, Clarify, Organize, Reflect, Engage — plus the Horizons of Focus for connecting daily actions to bigger-picture goals and purpose. GTD® and Getting Things Done® are registered trademarks of the David Allen Company; this app is an independent, unofficial implementation of the publicly described methodology and is not affiliated with or endorsed by David Allen or the David Allen Company. See ',
        el('strong', {}, 'Reference'),
        ' in the nav for the in-app filing system this app is modeled on.',
      ]),
      el('p', { class: 'item-notes' }, 'All your data lives on this device (IndexedDB) and, if you sign in, is also synced to your account on Supabase. Nothing is sent anywhere else.'),
    ])
  );
}

async function exportLocal() {
  const data = await DB.exportAll();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `gtd-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

async function importLocal(e) {
  const file = e.target.files[0];
  if (!file) return;
  if (!(await confirmModal(`Replace all local data with the contents of "${file.name}"?`))) return;
  const text = await file.text();
  try {
    const data = JSON.parse(text);
    await DB.importAll(data, { merge: false });
    toast('Restored from file');
    location.reload();
  } catch (err) {
    toast('Could not read that file', 'error');
  }
}
