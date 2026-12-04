import { DB } from '../db.js';
import { el, toast, formatDate, isPast, isToday, downloadTextFile, mdEscape, projectPicker } from '../utils.js';
import { openItemForm, openProjectForm, openSectionForm, confirmModal, pickSomedaySection, openModal, closeModal } from '../modal.js';
import { navigate } from '../router.js';
import { Drive } from '../drive.js';
import { Calendar } from '../calendar.js';
import { GTasks } from '../gtasks.js';
import { iconSvg } from '../icons.js';

function root() {
  return document.getElementById('view-root');
}

// Which Next Actions context groups (and the Completed group) are collapsed.
// Kept at module scope, not just outside draw(), because completing/editing/
// deleting an item calls refresh(renderNextActions), which reruns the whole
// function — a variable declared inside it would be recreated and lose the
// user's open/closed choices. Undefined until the page's first render, then
// seeded to "everything collapsed" so opening the page shows just the
// context list, not every action at once.
let nextActionsCollapsed;

// Same problem, same fix, for the Someday/Maybe page's section groups:
// refresh(renderSomeday) after Reactivate/Activate/Delete/etc. reruns the
// whole function, so this has to live at module scope to survive it.
// Undefined until the page's first render, then seeded to "everything
// collapsed".
let somedayCollapsed;

function pageHeader(title, subtitle, actions = []) {
  return el('div', { class: 'page-header' }, [
    el('div', {}, [el('h1', {}, title), subtitle ? el('p', { class: 'subtitle' }, subtitle) : null].filter(Boolean)),
    el('div', { class: 'page-actions' }, actions),
  ]);
}

function emptyState(msg) {
  return el('div', { class: 'empty-state' }, msg);
}

function iconLabel(icon, text, size = 15) {
  return [el('span', { html: iconSvg(icon, size) }), ' ' + text];
}

function itemRow(item, { onComplete, onEdit, onDelete, onSomeday, onImportant, meta, projectLabel } = {}) {
  return el('div', { class: 'item-row' + (item.completed ? ' completed' : '') + (item.important ? ' important' : '') }, [
    onComplete
      ? el('input', { type: 'checkbox', checked: item.completed || false, onchange: () => onComplete(item) })
      : null,
    el('div', { class: 'item-main' }, [
      // Shown above the title, at the same font size/weight, so which
      // project an action belongs to is immediately clear rather than
      // buried in the small meta line below.
      // Links to that project's detail page.
      projectLabel ? el('a', { class: 'item-project-label', href: '#/projects/' + encodeURIComponent(projectLabel.id), title: 'Open project' }, [el('span', { html: iconSvg('folder', 14) }), ' ' + projectLabel.title]) : null,
      el('div', { class: 'item-title' }, item.title),
      item.notes ? el('div', { class: 'item-notes' }, item.notes) : null,
      meta ? el('div', { class: 'item-meta' }, meta) : null,
    ].filter(Boolean)),
    el('div', { class: 'item-actions' }, [
      onImportant
        ? el('button', {
            class: 'icon-btn' + (item.important ? ' important-active' : ''),
            title: item.important ? 'Unmark as important' : 'Mark as important',
            html: iconSvg('star', 16, item.important ? 'icon-filled' : ''),
            onclick: () => onImportant(item),
          })
        : null,
      onSomeday ? el('button', { class: 'icon-btn', title: 'Send to Someday/Maybe', html: iconSvg('moon', 16), onclick: () => onSomeday(item) }) : null,
      onEdit ? el('button', { class: 'icon-btn', title: 'Edit', html: iconSvg('edit', 16), onclick: () => onEdit(item) }) : null,
      onDelete ? el('button', { class: 'icon-btn', title: 'Delete', html: iconSvg('trash', 16), onclick: () => onDelete(item) }) : null,
    ].filter(Boolean)),
  ].filter(Boolean));
}

// Sends a Next Action straight to Someday/Maybe — no full editor, just a
// quick "which section?" prompt (Cancel backs out with nothing changed).
async function sendItemToSomeday(item, onDone) {
  const sectionId = await pickSomedaySection(item.title);
  if (sectionId === undefined) return; // cancelled
  await DB.put('items', { ...item, type: 'someday', sectionId: sectionId || null });
  toast('Sent to Someday/Maybe');
  onDone();
}

// Toggles the "important" flag on a Next Action. Important items float to
// the top of their context group and get a highlighted star + left border
// so they're easy to spot at a glance.
async function toggleImportant(item, onDone) {
  await DB.put('items', { ...item, important: !item.important });
  onDone();
}

async function refresh(renderFn) {
  await renderFn();
}

// ---------------------------------------------------------------- INBOX ---
// Read-only card at the top of the Inbox listing this week's priorities from
// the Flywheel (flywheel store, list === 'priorities'). Links to the Flywheel.
async function prioritiesSummary() {
  const items = (await DB.getAll('flywheel'))
    .filter((i) => i.list === 'priorities')
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt || '').localeCompare(b.createdAt || ''));
  const card = el('a', { class: 'goal-summary', href: '#/flywheel', title: 'Open flywheel' });
  card.appendChild(el('div', { class: 'goal-summary-head' }, [el('span', { html: iconSvg('flag', 15) }), ' Priorities for the Week']));
  if (!items.length) {
    card.appendChild(el('div', { class: 'goal-summary-empty' }, 'Add this week’s priorities in the Flywheel to see them here'));
    return card;
  }
  items.forEach((it) => card.appendChild(el('div', { class: 'priority-summary-row' + (it.checked ? ' done' : '') }, [el('span', { class: 'priority-summary-mark' }, it.checked ? '✓' : '•'), el('span', {}, it.text)])));
  return card;
}

// Interactive "Today" card between the weekly priorities and the capture box.
// Records live in the 'flywheel' store ({ list: 'today', text, order, checked,
// checkedOn }) so they sync like the other flywheel lines. Auto-clear: a
// checked item is deleted the first time the Inbox renders on a later local
// day than the one it was checked on; unchecked items carry over.
function localDay() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Read-only Google Tasks block inside the Today card: tasks due today or
// overdue. Fills itself asynchronously; never opens a sign-in popup on render.
function gtasksBlock() {
  if (!GTasks.isConfigured()) return null;
  const box = el('div', { class: 'gtasks-block' });
  const today = localDay();
  const fmtTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  const paintTasks = (data, { stale, error } = {}) => {
    box.innerHTML = '';
    const tasks = (data?.tasks || []).filter((t) => t.due <= today);
    const bar = el('div', { class: 'gtasks-head' }, [
      el('span', {}, 'Google Tasks'),
      el('span', { class: 'calendar-actions' }, [
        el('button', { type: 'button', class: 'btn btn-ghost btn-small', onclick: () => load(true) }, stale ? 'Reconnect' : 'Refresh'),
        el('button', { type: 'button', class: 'btn btn-ghost btn-small', onclick: () => { GTasks.disconnect(); refresh(renderInbox); } }, 'Disconnect'),
      ]),
    ]);
    box.appendChild(bar);
    if (error) box.appendChild(el('div', { class: 'goal-summary-empty' }, error));
    if (stale && data) box.appendChild(el('div', { class: 'goal-summary-empty' }, `Showing tasks from ${fmtTime(data.fetchedAt)} — tap Reconnect to update`));
    if (data && !tasks.length) box.appendChild(el('div', { class: 'goal-summary-empty' }, 'No Google Tasks due today'));
    tasks.forEach((t) => {
      const title = t.link ? el('a', { href: t.link, target: '_blank', rel: 'noopener', class: 'calendar-title' }, t.title) : el('span', { class: 'calendar-title' }, t.title);
      box.appendChild(el('div', { class: 'today-row gtask-row' }, [
        el('span', { class: 'priority-summary-mark' }, '•'),
        el('span', { class: 'today-text' }, [title, t.list ? el('span', { class: 'calendar-loc' }, ` ${t.list}`) : null]),
        t.due < today ? el('span', { class: 'gtask-overdue' }, 'overdue') : null,
      ]));
    });
  };

  const paintConnect = (msg) => {
    box.innerHTML = '';
    box.appendChild(el('div', { class: 'gtasks-head' }, [el('span', {}, 'Google Tasks')]));
    box.appendChild(el('div', { class: 'goal-summary-empty' }, msg || 'Show tasks due today (read-only)'));
    box.appendChild(el('button', {
      type: 'button', class: 'btn btn-ghost btn-small calendar-connect',
      onclick: async () => {
        try { await GTasks.connect(); await load(false); }
        catch (e) { toast('Could not connect Google Tasks', 'error'); }
      },
    }, 'Connect Google Tasks'));
  };

  async function load(userInitiated) {
    const cached = GTasks.cached();
    if (!GTasks.isConnected()) { paintConnect(); return; }
    if (!GTasks.hasLiveToken()) {
      if (userInitiated) {
        try { await GTasks.connect(); } catch (e) { paintTasks(cached, { stale: true, error: 'Could not reconnect to Google Tasks' }); return; }
      } else {
        if (cached) paintTasks(cached, { stale: true }); else paintConnect('Tap to reconnect Google Tasks');
        return;
      }
    }
    if (cached) paintTasks(cached);
    else { box.innerHTML = ''; box.appendChild(el('div', { class: 'goal-summary-empty' }, 'Loading Google Tasks…')); }
    try {
      paintTasks(await GTasks.fetchDue());
    } catch (e) {
      if (e.code === 401) paintTasks(cached, { stale: true, error: 'Google Tasks sign-in expired' });
      else paintTasks(cached, { stale: !!cached, error: navigator.onLine ? 'Could not load Google Tasks' : 'Offline — showing last loaded tasks' });
    }
  }

  load(false);
  return box;
}

async function todaySummary() {
  const day = localDay();
  let items = (await DB.getAll('flywheel')).filter((i) => i.list === 'today');
  const stale = items.filter((i) => i.checked && i.checkedOn !== day);
  for (const it of stale) await DB.remove('flywheel', it.id);
  items = items
    .filter((i) => !stale.includes(i))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt || '').localeCompare(b.createdAt || ''));

  const card = el('div', { class: 'goal-summary today-card' });
  card.appendChild(el('div', { class: 'goal-summary-head' }, [el('span', { html: iconSvg('flag', 15) }), ' Today']));
  if (!items.length) card.appendChild(el('div', { class: 'goal-summary-empty' }, 'Nothing on your list for today yet'));
  items.forEach((it) => {
    card.appendChild(el('div', { class: 'today-row' + (it.checked ? ' done' : '') }, [
      el('input', {
        type: 'checkbox',
        checked: !!it.checked,
        onchange: async (e) => {
          await DB.put('flywheel', { ...it, checked: e.target.checked, checkedOn: e.target.checked ? localDay() : null });
          refresh(renderInbox);
        },
      }),
      el('span', { class: 'today-text' }, it.text),
      el('button', {
        type: 'button', class: 'icon-btn', title: 'Remove', 'aria-label': 'Remove',
        html: iconSvg('trash', 14),
        onclick: async () => { await DB.remove('flywheel', it.id); refresh(renderInbox); },
      }),
    ]));
  });

  const gt = gtasksBlock();
  if (gt) card.appendChild(gt);

  const form = el('form', { class: 'today-add' }, [
    el('input', { type: 'text', name: 'today', placeholder: 'Add to today… (press Enter)' }),
    el('button', { type: 'submit', class: 'btn btn-ghost btn-small' }, 'Add'),
  ]);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = new FormData(form).get('today')?.toString().trim();
    if (!text) return;
    await DB.add('flywheel', { list: 'today', text, order: items.length, checked: false });
    refresh(renderInbox);
  });
  card.appendChild(form);
  return card;
}

// Read-only Google Calendar card (today's events). Returns immediately and
// fills itself in asynchronously so the Inbox never waits on the network.
// It never triggers a sign-in popup on its own — only the Connect/Refresh
// buttons do.
function calendarCard() {
  if (!Calendar.isConfigured()) return null;
  const card = el('div', { class: 'goal-summary calendar-card' });
  const body = el('div', {});
  const fmtTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  const head = (extra) => el('div', { class: 'goal-summary-head' }, [el('span', { html: iconSvg('calendar', 15) }), ' Calendar — Today', extra].filter(Boolean));

  const paint = ({ data, stale, error }) => {
    card.innerHTML = '';
    const actions = el('span', { class: 'calendar-actions' }, [
      el('button', { type: 'button', class: 'btn btn-ghost btn-small', onclick: () => load(true) }, stale ? 'Reconnect' : 'Refresh'),
      el('button', { type: 'button', class: 'btn btn-ghost btn-small', onclick: () => { Calendar.disconnect(); renderInbox(); } }, 'Disconnect'),
    ]);
    card.appendChild(head(actions));
    if (error) card.appendChild(el('div', { class: 'goal-summary-empty' }, error));
    if (stale && data) card.appendChild(el('div', { class: 'goal-summary-empty' }, `Showing events from ${fmtTime(data.fetchedAt)} — tap Reconnect to update`));
    if (!data) return;
    if (!data.events.length) card.appendChild(el('div', { class: 'goal-summary-empty' }, 'No events today'));
    data.events.forEach((ev) => {
      const when = ev.allDay ? 'All day' : fmtTime(ev.start);
      const title = ev.link
        ? el('a', { href: ev.link, target: '_blank', rel: 'noopener', class: 'calendar-title' }, ev.title)
        : el('span', { class: 'calendar-title' }, ev.title);
      card.appendChild(el('div', { class: 'calendar-row' }, [
        el('span', { class: 'calendar-time' }, when),
        el('span', { class: 'calendar-main' }, [title, ev.location ? el('span', { class: 'calendar-loc' }, ev.location) : null]),
      ]));
    });
  };

  const paintConnect = (msg) => {
    card.innerHTML = '';
    card.appendChild(head());
    card.appendChild(el('div', { class: 'goal-summary-empty' }, msg || 'See today’s events here (read-only)'));
    card.appendChild(el('button', {
      type: 'button', class: 'btn btn-ghost btn-small calendar-connect',
      onclick: async () => {
        try { await Calendar.connect(); await load(false); }
        catch (e) { toast('Could not connect Google Calendar', 'error'); }
      },
    }, 'Connect Google Calendar'));
  };

  async function load(userInitiated) {
    const cached = Calendar.cachedToday();
    if (!Calendar.isConnected()) { paintConnect(); return; }
    if (!Calendar.hasLiveToken()) {
      if (userInitiated) {
        try { await Calendar.connect(); } catch (e) { paint({ data: cached, stale: true, error: 'Could not reconnect to Google Calendar' }); return; }
      } else {
        // No popups on render: show cached (stale) data and let the user reconnect.
        if (cached) paint({ data: cached, stale: true }); else paintConnect('Tap to reconnect Google Calendar');
        return;
      }
    }
    if (cached) paint({ data: cached });
    else { card.innerHTML = ''; card.appendChild(head()); card.appendChild(el('div', { class: 'goal-summary-empty' }, 'Loading…')); }
    try {
      paint({ data: await Calendar.fetchToday() });
    } catch (e) {
      if (e.code === 401) paint({ data: cached, stale: true, error: 'Calendar sign-in expired' });
      else paint({ data: cached, stale: !!cached, error: navigator.onLine ? 'Could not load calendar' : 'Offline — showing last loaded events' });
    }
  }

  load(false);
  return card;
}

export async function renderInbox() {
  const items = (await DB.getByIndex('items', 'type', 'inbox')).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const r = root();
  r.innerHTML = '';

  const quickForm = el('form', { class: 'quick-capture' }, [
    el('input', { type: 'text', name: 'quick', placeholder: 'Capture anything on your mind… (press Enter)', autofocus: true }),
    el('button', { type: 'submit', class: 'btn btn-primary' }, 'Add'),
  ]);
  quickForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(quickForm);
    const title = fd.get('quick')?.toString().trim();
    if (!title) return;
    await DB.add('items', { type: 'inbox', title, notes: '', completed: false });
    quickForm.reset();
    toast('Captured');
    refresh(renderInbox);
  });

  r.appendChild(
    pageHeader('Inbox', 'Capture first, decide later. Nothing here is organized yet.')
  );
  r.appendChild(await prioritiesSummary());
  r.appendChild(await todaySummary());
  const calCard = calendarCard();
  if (calCard) r.appendChild(calCard);
  if (items.length) r.appendChild(el('button', { class: 'btn btn-primary clarify-btn', onclick: () => navigate('/clarify') }, iconLabel('compass', `Clarify (${items.length})`)));
  r.appendChild(quickForm);

  const list = el('div', { class: 'list' });
  if (!items.length) list.appendChild(emptyState('Inbox zero! Capture whatever is on your mind above.'));
  items.forEach((item) => {
    list.appendChild(
      itemRow(item, {
        onEdit: (it) => openItemForm({ item: it, type: 'inbox', onSaved: () => refresh(renderInbox) }),
        onDelete: async (it) => {
          if (await confirmModal(`Delete "${it.title}"?`)) {
            await DB.remove('items', it.id);
            refresh(renderInbox);
          }
        },
      })
    );
  });
  r.appendChild(list);
}

// -------------------------------------------------------------- CLARIFY ---
// Distinct Reference categories, most-recently-used first — powers the
// Clarify menu's one-tap "recently used" shortcuts. Not the same list as
// modal.js's distinctCategories(), which sorts alphabetically for the item
// editor's <datalist>; this one is recency-ordered and capped, since it's
// meant to surface a short "what you just filed" set rather than every
// category that's ever existed. Capped at 7 to match the 1–7 keyboard shortcuts.
async function recentReferenceCategories(limit = 7) {
  const refItems = (await DB.getByIndex('items', 'type', 'reference')).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const seen = [];
  for (const item of refItems) {
    if (item.category && !seen.includes(item.category)) seen.push(item.category);
    if (seen.length >= limit) break;
  }
  return seen;
}

// The document-level keydown listener for Clarify's keyboard shortcuts.
// Module scope so each re-render (refresh(renderClarify)) can remove the
// previous listener before adding a new one, instead of stacking them.
let clarifyKeyHandler = null;

export async function renderClarify() {
  const items = (await DB.getByIndex('items', 'type', 'inbox')).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const projects = (await DB.getAll('projects')).filter((p) => p.status !== 'completed');
  const recentCategories = await recentReferenceCategories();
  const r = root();
  r.innerHTML = '';
  r.appendChild(pageHeader('Clarify', 'Process your inbox one item at a time.'));

  if (!items.length) {
    r.appendChild(emptyState('Nothing to clarify. Your inbox is empty — nice work.'));
    return;
  }

  const current = items[0];
  const card = el('div', { class: 'clarify-card' });
  const state = { step: 'menu', projectId: null };

  // Keyboard shortcuts for whichever step is showing. Rebuilt on every
  // renderStep(): buttons register themselves via choiceBtn()/bindKey() as
  // they're created, so the badge shown and the key that fires can't drift.
  let keymap = {};
  function bindKey(key, fn) { keymap[key.toLowerCase()] = fn; }
  function hint(key) {
    return el('kbd', { class: 'key-hint', 'aria-hidden': 'true' }, key.length === 1 ? key.toUpperCase() : key);
  }
  function choiceBtn(cls, content, key, fn) {
    bindKey(key, fn);
    return el('button', { class: cls, onclick: fn, 'aria-keyshortcuts': key }, [
      el('span', { class: 'choice-text' }, content),
      hint(key),
    ]);
  }

  if (clarifyKeyHandler) document.removeEventListener('keydown', clarifyKeyHandler);
  clarifyKeyHandler = (e) => {
    // Left over from a previous visit to this page — the card is gone.
    if (!card.isConnected) {
      document.removeEventListener('keydown', clarifyKeyHandler);
      clarifyKeyHandler = null;
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    // An item editor opened on top of Clarify owns the keyboard.
    if (document.querySelector('.modal-backdrop')) return;
    const t = e.target;
    if (t && t.matches && t.matches('input, textarea, select, [contenteditable="true"]')) {
      // Typing in a field: letters are text. Escape just leaves the field so
      // the shortcuts work again (a second Escape then goes Back).
      if (e.key === 'Escape') t.blur();
      return;
    }
    const fn = keymap[e.key.toLowerCase()];
    if (fn) { e.preventDefault(); fn(); }
  };
  document.addEventListener('keydown', clarifyKeyHandler);

  function projectTitle(id) {
    return projects.find((p) => p.id === id)?.title || '';
  }

  async function createProjectFromCurrent() {
    const project = await DB.add('projects', { title: current.title, outcome: current.notes || '', status: 'active', notes: '' });
    await DB.remove('items', current.id);
    toast('Project created');
    refresh(renderClarify);
    return project;
  }

  function projectSelect() {
    return projectPicker({ projects, selectedId: null, allowEmpty: false, className: 'clarify-input' });
  }

  function waitingInlineForm(projectId) {
    const waitingForm = el('form', { class: 'clarify-inline-form' });
    const waitingInput = el('input', { type: 'text', class: 'clarify-input', placeholder: 'e.g. Sam, the plumber, a reply email…', required: true, autofocus: true });
    waitingForm.appendChild(waitingInput);
    waitingForm.appendChild(el('button', { type: 'submit', class: 'btn btn-primary' }, iconLabel('clock', 'Save as Waiting On', 16)));
    waitingForm.addEventListener('submit', (e) => {
      e.preventDefault();
      finish(async () => {
        await DB.put('items', { ...current, type: 'waiting-for', waitingOn: waitingInput.value.trim(), projectId });
      });
    });
    return waitingForm;
  }

  async function discardCurrent() {
    if (await confirmModal(`Discard "${current.title}"? This can't be undone.`)) {
      await DB.remove('items', current.id);
      toast('Discarded');
      refresh(renderClarify);
    }
  }

  // Already-done items don't need to become a live next action just to be
  // marked done — file it straight into Next Actions' completed history.
  // No confirmModal here (unlike discardCurrent): this is reversible from
  // the Next Actions list by unchecking it, so it doesn't warrant a
  // destructive-style confirmation.
  async function completeCurrent() {
    await DB.put('items', { ...current, type: 'next-action', completed: true, completedAt: new Date().toISOString() });
    toast('Marked as completed');
    refresh(renderClarify);
  }

  function renderStep() {
    card.innerHTML = '';
    keymap = {};
    card.appendChild(el('div', { class: 'clarify-item' }, [
      el('div', { class: 'clarify-item-toprow' }, [
        el('div', { class: 'clarify-count' }, `Item 1 of ${items.length}`),
        el('button', { class: 'icon-btn', title: 'Already done — mark completed', html: iconSvg('checkCircle', 16), onclick: completeCurrent }),
        el('button', { class: 'icon-btn', title: 'Discard this item', html: iconSvg('trash', 16), onclick: discardCurrent }),
      ]),
      el('h2', {}, current.title),
      current.notes ? el('p', { class: 'item-notes' }, current.notes) : null,
      state.projectId ? el('div', { class: 'clarify-project-pill' }, [el('span', { html: iconSvg('folder', 13) }), ' Project: ' + projectTitle(state.projectId)]) : null,
    ].filter(Boolean)));

    if (state.step === 'menu') {
      card.classList.toggle('clarify-card--wide', recentCategories.length > 0);
      card.appendChild(el('div', { class: 'clarify-menu-row' }, [
        question('What is this?', [
          [['plus', 'New item'], () => { state.step = 'new-item-menu'; renderStep(); }, 'n'],
          [['folder', 'Add to project'], () => { state.step = projects.length ? 'project-menu' : 'no-projects'; renderStep(); }, 'a'],
          [['book', 'Reference'], () => finish(async () => { await DB.put('items', { ...current, type: 'reference' }); }, true, true), 'r'],
          [['moon', 'Someday/Maybe'], () => finish(async () => { await DB.put('items', { ...current, type: 'someday' }); }, true, true), 's'],
          [['calendar', 'Calendar'], () => finish(async () => { await DB.put('items', { ...current, type: 'calendar' }); }, true), 'c'],
        ]),
        recentCategories.length ? recentReferencePanel() : null,
      ].filter(Boolean)));
    } else if (state.step === 'new-item-menu') {
      card.appendChild(question('What kind of new item?', [
        [['checkCircle', 'Action'], () => finish(async () => { await DB.put('items', { ...current, type: 'next-action' }); }, true), 'a'],
        [['folder', 'Project'], () => { state.step = 'new-project'; renderStep(); }, 'p'],
        [['clock', 'Waiting on'], () => { state.step = 'new-waiting'; renderStep(); }, 'w'],
      ]));
      card.appendChild(backBtn(() => { state.step = 'menu'; renderStep(); }));
    } else if (state.step === 'new-project') {
      card.appendChild(el('p', {}, `This becomes a new project called "${current.title}". Add its first next action now, or do that later from Projects.`));
      card.appendChild(el('div', { class: 'clarify-options' }, [
        choiceBtn('btn btn-choice btn-choice-primary', iconLabel('plus', 'Create project & add next action', 16), 'c', async () => {
          const project = await createProjectFromCurrent();
          openItemForm({ type: 'next-action', defaults: { projectId: project.id }, onSaved: () => refresh(renderClarify) });
        }),
        choiceBtn('btn btn-choice', 'Create project only — I’ll add tasks later', 'o', () => createProjectFromCurrent()),
      ]));
      card.appendChild(backBtn(() => { state.step = 'new-item-menu'; renderStep(); }));
    } else if (state.step === 'new-waiting') {
      card.appendChild(el('p', {}, 'Who or what are you waiting on?'));
      card.appendChild(waitingInlineForm(null));
      card.appendChild(backBtn(() => { state.step = 'new-item-menu'; renderStep(); }));
    } else if (state.step === 'no-projects') {
      card.appendChild(el('p', {}, `You don't have any projects yet.`));
      card.appendChild(el('div', { class: 'clarify-options' }, [
        choiceBtn('btn btn-choice btn-choice-primary', iconLabel('plus', 'Create a project from this item', 16), 'c', () => { state.step = 'new-project'; renderStep(); }),
      ]));
      card.appendChild(backBtn(() => { state.step = 'menu'; renderStep(); }));
    } else if (state.step === 'project-menu') {
      card.appendChild(el('p', {}, 'Which project, and what kind of item?'));
      const select = projectSelect();
      card.appendChild(select);
      // Ready to type into immediately — no need to click into the field
      // first. requestAnimationFrame so it runs after `select` is actually
      // attached to the document (card is already live in the DOM by the
      // time this step is reached — see renderClarify()'s initial render).
      requestAnimationFrame(() => select.focus());
      // The search box swallows letter keys while focused. Once Enter has
      // confirmed a project, hand the keyboard back so A / W / I work.
      // (The picker's own Enter handler has already run by this point.)
      const searchInput = select.querySelector('input[type="text"]');
      searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && select.value) searchInput.blur();
      });

      // Requires an actual project pick before proceeding — the field now
      // starts blank instead of defaulting to the first project, so this
      // guards against the buttons below silently saving with no project
      // linked if someone clicks one before searching/selecting.
      function withProject(fn) {
        return () => {
          if (!select.value) {
            toast('Search and pick a project first', 'error');
            select.focus();
            return;
          }
          fn();
        };
      }

      card.appendChild(el('div', { class: 'clarify-options' }, [
        choiceBtn('btn btn-choice', iconLabel('checkCircle', 'Action', 16), 'a', withProject(() => finish(async () => {
          await DB.put('items', { ...current, type: 'next-action', projectId: select.value });
        }, true))),
        choiceBtn('btn btn-choice', iconLabel('clock', 'Waiting on', 16), 'w', withProject(() => { state.projectId = select.value; state.step = 'project-waiting'; renderStep(); })),
        choiceBtn('btn btn-choice', iconLabel('info', 'Info', 16), 'i', withProject(() => finish(async () => {
          await DB.put('items', { ...current, type: 'project-note', projectId: select.value });
        }, true))),
      ]));
      card.appendChild(backBtn(() => { state.step = 'menu'; renderStep(); }));
    } else if (state.step === 'project-waiting') {
      card.appendChild(el('p', {}, `Who or what are you waiting on for "${projectTitle(state.projectId)}"?`));
      card.appendChild(waitingInlineForm(state.projectId));
      card.appendChild(backBtn(() => { state.step = 'project-menu'; renderStep(); }));
    }
  }

  async function finish(action, openEditorAfter = false, focusSection = false) {
    await action();
    toast('Processed');
    if (openEditorAfter) {
      const updated = await DB.get('items', current.id);
      openItemForm({ item: updated, type: updated.type, onSaved: () => refresh(renderClarify), focusSection, focusContext: updated.type === 'next-action' });
    } else {
      refresh(renderClarify);
    }
  }

  // One-tap shortcuts for filing straight into a recently-used Reference
  // category — skips the follow-up editor entirely (no openEditorAfter),
  // unlike the "Reference" choice in the main menu above, which still opens
  // it so you can pick a category. This is for the common case of filing
  // several similar things in a row (e.g. a batch of recipes or receipts)
  // without re-picking the category each time.
  function recentReferencePanel() {
    return el('div', { class: 'clarify-recent-panel' }, [
      el('p', { class: 'clarify-recent-heading' }, 'File as Reference — recent categories'),
      el('div', { class: 'clarify-options clarify-options-compact' }, recentCategories.map((cat, i) => {
        const key = String(i + 1);
        const fn = () => finish(async () => { await DB.put('items', { ...current, type: 'reference', category: cat }); });
        if (key) bindKey(key, fn);
        return el('button', {
          class: 'btn btn-choice btn-choice-compact',
          title: `File as Reference in "${cat}"` + (key ? ` (${key})` : ""),
          'aria-keyshortcuts': key || undefined,
          onclick: fn,
        }, [
          el('span', { class: 'choice-text' }, [el('span', { class: 'choice-icon', html: iconSvg('book', 16) }), ' ' + cat]),
          key ? hint(key) : null,
        ]);
      })),
    ]);
  }

  function question(text, options) {
    return el('div', { class: 'clarify-question' }, [
      el('p', {}, text),
      el('div', { class: 'clarify-options' }, options.map(([label, fn, key]) => {
        bindKey(key, fn);
        return el('button', { class: 'btn btn-choice', onclick: fn, 'aria-keyshortcuts': key }, [
          el('span', {
            class: 'choice-text',
            html: `<span class="choice-icon">${iconSvg(label[0], 16)}</span> ${label[1]}`,
          }),
          hint(key),
        ]);
      })),
    ]);
  }
  function backBtn(fn) {
    bindKey('escape', fn);
    bindKey('b', fn);
    return el('button', { class: 'btn btn-ghost btn-back', onclick: fn, 'aria-keyshortcuts': 'Escape b' }, ['← Back ', hint('Esc')]);
  }

  renderStep();
  r.appendChild(card);
  r.appendChild(el('button', { class: 'btn btn-ghost', onclick: async () => {
    // Skip: move to bottom by touching createdAt
    await DB.put('items', { ...current, createdAt: new Date().toISOString() });
    refresh(renderClarify);
  } }, 'Skip for now'));
}

// --------------------------------------------------------- NEXT ACTIONS ---
export async function renderNextActions() {
  const allItems = await DB.getByIndex('items', 'type', 'next-action');
  const items = allItems.filter((i) => !i.completed);
  const completedItems = allItems
    .filter((i) => i.completed)
    .sort((a, b) => new Date(b.completedAt || b.createdAt) - new Date(a.completedAt || a.createdAt));
  const projects = await DB.getAll('projects');
  const r = root();
  r.innerHTML = '';
  r.appendChild(
    pageHeader('Next Actions', 'Everything you could do right now, organized by context.', [
      el('button', { class: 'btn btn-primary', onclick: () => openItemForm({ type: 'next-action', onSaved: () => refresh(renderNextActions) }) }, iconLabel('plus', 'Add action')),
    ])
  );

  if (!items.length && !completedItems.length) {
    r.appendChild(emptyState('No next actions yet. Add one above, or clarify your inbox.'));
    return;
  }

  // Groups by context, ordered alphabetically with "No context" always last.
  function groupByContext(groupItems) {
    const byContext = new Map();
    groupItems.forEach((i) => {
      const key = i.context || 'No context';
      if (!byContext.has(key)) byContext.set(key, []);
      byContext.get(key).push(i);
    });
    const order = [...byContext.keys()].filter((c) => c !== 'No context').sort((a, b) => a.localeCompare(b));
    if (byContext.has('No context')) order.push('No context');
    return { byContext, order };
  }

  const listWrap = el('div', { id: 'next-actions-list' });
  r.appendChild(listWrap);

  const COMPLETED_KEY = '__completed__';
  const IMPORTANT_KEY = '__important__';
  // See nextActionsCollapsed's declaration above for why this lives at
  // module scope instead of being a plain local Set. IMPORTANT_KEY is
  // deliberately left out of the initial set — unlike context groups and
  // Completed, the Important section starts expanded since surfacing
  // important actions immediately is the point of the feature.
  if (!nextActionsCollapsed) {
    const { order: contextOrder } = groupByContext(items);
    nextActionsCollapsed = new Set([...contextOrder, COMPLETED_KEY]);
  }
  const collapsed = nextActionsCollapsed;

  function draw() {
    listWrap.innerHTML = '';

    // Important actions get their own group at the very top of the page,
    // above any context, so they're visible without hunting through every
    // context group. They also stay in their own context group below (see
    // the sort in the loop further down) — this section doesn't remove them
    // from anywhere, it just adds a second, higher-visibility place to see
    // them.
    const importantItems = items.filter((i) => i.important).sort((a, b) => a.title.localeCompare(b.title));
    if (importantItems.length) {
      const isCollapsed = collapsed.has(IMPORTANT_KEY);
      const importantList = el('div', { class: 'list' + (isCollapsed ? ' collapsed' : '') });
      listWrap.appendChild(
        el('h3', {
          class: 'group-heading group-heading-collapsible important-group-heading' + (isCollapsed ? ' collapsed' : ''),
          onclick: () => { if (collapsed.has(IMPORTANT_KEY)) collapsed.delete(IMPORTANT_KEY); else collapsed.add(IMPORTANT_KEY); draw(); },
        }, [
          el('span', { class: 'group-heading-chevron', html: iconSvg('chevronDown', 16) }),
          el('span', { html: iconSvg('star', 15, 'icon-filled') }),
          el('span', {}, ` Important (${importantItems.length})`),
        ])
      );
      importantItems.forEach((item) => {
        const proj = projects.find((p) => p.id === item.projectId);
        importantList.appendChild(
          itemRow(item, {
            meta: item.context || null,
            projectLabel: proj || null,
            onComplete: async (it) => {
              await DB.put('items', { ...it, completed: !it.completed, completedAt: !it.completed ? new Date().toISOString() : null });
              refresh(renderNextActions);
            },
            onImportant: (it) => toggleImportant(it, () => refresh(renderNextActions)),
            onSomeday: (it) => sendItemToSomeday(it, () => refresh(renderNextActions)),
            onEdit: (it) => openItemForm({ item: it, type: 'next-action', onSaved: () => refresh(renderNextActions) }),
            onDelete: async (it) => { if (await confirmModal(`Delete "${it.title}"?`)) { await DB.remove('items', it.id); refresh(renderNextActions); } },
          })
        );
      });
      listWrap.appendChild(importantList);
    }

    const { byContext, order } = groupByContext(items);
    order.forEach((ctx) => {
      const group = byContext.get(ctx);
      if (!group || !group.length) return;
      // Important actions float to the top of their context group so
      // they're easy to spot at a glance, without leaving their context.
      group.sort((a, b) => (b.important ? 1 : 0) - (a.important ? 1 : 0));

      const isCollapsed = collapsed.has(ctx);
      const list = el('div', { class: 'list' + (isCollapsed ? ' collapsed' : '') });
      listWrap.appendChild(
        el('h3', {
          class: 'group-heading group-heading-collapsible' + (isCollapsed ? ' collapsed' : ''),
          onclick: () => { if (collapsed.has(ctx)) collapsed.delete(ctx); else collapsed.add(ctx); draw(); },
        }, [
          el('span', { class: 'group-heading-chevron', html: iconSvg('chevronDown', 16) }),
          el('span', {}, `${ctx} (${group.length})`),
        ])
      );
      group.forEach((item) => {
        const proj = projects.find((p) => p.id === item.projectId);
        list.appendChild(
          itemRow(item, {
            projectLabel: proj || null,
            onComplete: async (it) => {
              await DB.put('items', { ...it, completed: !it.completed, completedAt: !it.completed ? new Date().toISOString() : null });
              refresh(renderNextActions);
            },
            onImportant: (it) => toggleImportant(it, () => refresh(renderNextActions)),
            onSomeday: (it) => sendItemToSomeday(it, () => refresh(renderNextActions)),
            onEdit: (it) => openItemForm({ item: it, type: 'next-action', onSaved: () => refresh(renderNextActions) }),
            onDelete: async (it) => { if (await confirmModal(`Delete "${it.title}"?`)) { await DB.remove('items', it.id); refresh(renderNextActions); } },
          })
        );
      });
      listWrap.appendChild(list);
    });

    if (completedItems.length) {
      // Done work shouldn't compete for attention with what's still open,
      // but it should still be one tap away, with a way to undo a
      // completion straight from here (unchecking its checkbox).
      const isCollapsed = collapsed.has(COMPLETED_KEY);
      const completedList = el('div', { class: 'list' + (isCollapsed ? ' collapsed' : '') });
      completedItems.forEach((item) => {
        const proj = projects.find((p) => p.id === item.projectId);
        completedList.appendChild(
          itemRow(item, {
            meta: item.completedAt ? `Completed ${formatDate(item.completedAt)}` : '',
            projectLabel: proj || null,
            onComplete: async (it) => {
              await DB.put('items', { ...it, completed: !it.completed, completedAt: !it.completed ? new Date().toISOString() : null });
              refresh(renderNextActions);
            },
            onEdit: (it) => openItemForm({ item: it, type: 'next-action', onSaved: () => refresh(renderNextActions) }),
            onDelete: async (it) => { if (await confirmModal(`Delete "${it.title}"?`)) { await DB.remove('items', it.id); refresh(renderNextActions); } },
          })
        );
      });
      listWrap.appendChild(
        el('h3', {
          class: 'group-heading group-heading-collapsible' + (isCollapsed ? ' collapsed' : ''),
          onclick: () => { if (collapsed.has(COMPLETED_KEY)) collapsed.delete(COMPLETED_KEY); else collapsed.add(COMPLETED_KEY); draw(); },
        }, [
          el('span', { class: 'group-heading-chevron', html: iconSvg('chevronDown', 16) }),
          el('span', {}, `Completed in the last month (${completedItems.length})`),
        ])
      );
      listWrap.appendChild(completedList);
    }
  }

  draw();
}

// -------------------------------------------------------------- PROJECTS --
export async function renderProjects() {
  const projects = await DB.getAll('projects');
  const items = await DB.getAll('items');
  const r = root();
  r.innerHTML = '';
  r.appendChild(
    pageHeader('Projects', 'Any outcome that needs more than one action.', [
      el('button', { class: 'btn btn-primary', onclick: () => openProjectForm({ onSaved: () => refresh(renderProjects) }) }, iconLabel('plus', 'New project')),
    ])
  );

  // Parked (someday-status) projects no longer live on this page at all —
  // they show up on the Someday/Maybe page instead, alongside idea items.
  const visibleProjects = projects.filter((p) => p.status !== 'someday');
  if (!visibleProjects.length) {
    r.appendChild(emptyState(projects.length ? 'All your projects are parked on Someday/Maybe right now.' : 'No projects yet.'));
    return;
  }

  const searchBox = el('input', { type: 'search', placeholder: 'Search projects…', class: 'search-box' });
  r.appendChild(searchBox);

  const listWrap = el('div', { id: 'projects-list' });
  r.appendChild(listWrap);

  const openActionCount = (p) => items.filter((i) => i.projectId === p.id && !i.completed && (i.type === 'next-action' || i.type === 'waiting-for')).length;

  function draw(filterText = '') {
    listWrap.innerHTML = '';
    const filtered = visibleProjects.filter((p) =>
      !filterText || (p.title + ' ' + (p.outcome || '') + ' ' + (p.notes || '')).toLowerCase().includes(filterText.toLowerCase())
    );
    if (!filtered.length) {
      listWrap.appendChild(emptyState('No projects found.'));
      return;
    }

    ['active', 'on-hold', 'completed'].forEach((status) => {
      // Projects with no open next action (or waiting-on item) — the ones
      // most needing attention — float to the top of their status group.
      const group = filtered.filter((p) => p.status === status).sort((a, b) => openActionCount(a) - openActionCount(b));
      if (!group.length) return;
      // Completed projects are collapsed by default — done work shouldn't
      // compete for attention with what's still active, but stays one tap
      // away, same pattern as Next Actions' Completed section.
      const isCompletedGroup = status === 'completed';
      // Anything completed over a month ago gets auto-purged (see
      // js/cleanup.js), so this heading is never stale — say so rather than
      // just "Completed", which would imply this is the full history.
      const groupLabel = isCompletedGroup ? 'Completed in the last month' : statusLabel(status);
      const list = el('div', { class: 'list' + (isCompletedGroup ? ' collapsed' : '') });
      listWrap.appendChild(
        isCompletedGroup
          ? el('h3', {
              class: 'group-heading group-heading-collapsible collapsed',
              onclick: (e) => {
                e.currentTarget.classList.toggle('collapsed');
                list.classList.toggle('collapsed');
              },
            }, [
              el('span', { class: 'group-heading-chevron', html: iconSvg('chevronDown', 16) }),
              el('span', {}, `${groupLabel} (${group.length})`),
            ])
          : el('h3', { class: 'group-heading' }, `${groupLabel} (${group.length})`)
      );
      group.forEach((p) => {
        const linked = items.filter((i) => i.projectId === p.id && !i.completed && (i.type === 'next-action' || i.type === 'waiting-for'));
        const stalled = status === 'active' && linked.length === 0;
        // Stop the row's own onclick (navigate to detail) from firing when a
        // quick-action button inside it is clicked.
        const stopNav = (fn) => (e) => { e.stopPropagation(); fn(); };
        list.appendChild(
          el('div', { class: 'item-row project-row' + (stalled ? ' stalled' : ''), onclick: () => navigate(`/projects/${p.id}`) }, [
            el('div', { class: 'item-main' }, [
              el('div', { class: 'item-title' }, [
                p.title,
                stalled ? el('span', { class: 'stalled-badge', html: iconSvg('alertTriangle', 13) + ' stalled' }) : null,
              ].filter(Boolean)),
              p.outcome ? el('div', { class: 'item-notes' }, p.outcome) : null,
              el('div', { class: 'item-meta' }, `${linked.length} open action${linked.length === 1 ? '' : 's'}`),
            ].filter(Boolean)),
            el('div', { class: 'item-actions' }, [
              status !== 'completed'
                ? el('button', { class: 'icon-btn', title: 'Send to Someday/Maybe', html: iconSvg('moon', 16), onclick: stopNav(() => sendProjectToSomeday(p, () => refresh(renderProjects))) })
                : null,
            ].filter(Boolean)),
          ])
        );
      });
      listWrap.appendChild(list);
    });
  }

  searchBox.addEventListener('input', () => draw(searchBox.value));
  draw();
}

// Parks an active/on-hold project on Someday/Maybe: it keeps all its Next
// Actions, Waiting On, and Project Info intact (nothing is deleted or
// unlinked), asks which Someday/Maybe section to file it under (Cancel
// backs out with nothing changed), and moves it off the Projects page
// entirely — it now lives on the Someday/Maybe page instead, mixed in with
// idea items in whichever section you chose. Reactivate undoes this.
async function sendProjectToSomeday(project, onDone) {
  const sectionId = await pickSomedaySection(project.title);
  if (sectionId === undefined) return; // cancelled
  await DB.put('projects', { ...project, status: 'someday', sectionId: sectionId || null });
  toast('Project sent to Someday/Maybe');
  onDone();
}

async function reactivateProject(project, onDone) {
  await DB.put('projects', { ...project, status: 'active', sectionId: null, completedAt: null });
  toast('Project reactivated');
  onDone();
}

// Marks a project complete without touching its linked items — any still-open
// Next Actions or Waiting On items stay open and linked, just no longer
// pushed for attention since the project itself has moved off the active
// groups on the Projects page. completedAt records when this happened (as
// opposed to updatedAt, which a later unrelated edit would bump) — cleanup.js
// uses it to auto-purge projects completed over a month ago.
async function completeProject(project, onDone = () => navigate('/projects')) {
  await DB.put('projects', { ...project, status: 'completed', completedAt: new Date().toISOString() });
  toast('Project marked complete');
  onDone();
}

export async function renderProjectDetail(id) {
  const project = await DB.get('projects', id);
  const r = root();
  r.innerHTML = '';
  if (!project) {
    r.appendChild(emptyState('Project not found.'));
    return;
  }
  const items = (await DB.getByIndex('items', 'projectId', id));
  const refreshMe = () => refresh(() => renderProjectDetail(id));

  r.appendChild(
    pageHeader(project.title, project.outcome, [
      project.status !== 'someday' && project.status !== 'completed'
        ? el('button', { class: 'btn btn-ghost', onclick: () => sendProjectToSomeday(project, refreshMe) }, iconLabel('moon', 'Send to Someday/Maybe', 14))
        : null,
      project.status !== 'someday' && project.status !== 'completed'
        ? el('button', { class: 'btn btn-ghost', onclick: () => completeProject(project) }, iconLabel('checkCircle', 'Mark complete', 14))
        : null,
      project.status === 'someday' || project.status === 'completed'
        ? el('button', { class: 'btn btn-ghost', onclick: () => reactivateProject(project, refreshMe) }, iconLabel('checkCircle', 'Reactivate', 14))
        : null,
      el('button', { class: 'btn btn-ghost', onclick: () => openProjectForm({ project, onSaved: refreshMe }) }, iconLabel('edit', 'Edit', 14)),
    ].filter(Boolean))
  );
  r.appendChild(
    project.status === 'someday'
      ? el('a', { href: '#/someday', class: 'back-link' }, '← Someday/Maybe')
      : el('a', { href: '#/projects', class: 'back-link' }, '← All projects')
  );
  r.appendChild(el('p', { class: 'badge' }, statusLabel(project.status)));
  if (project.notes) r.appendChild(el('p', { class: 'item-notes' }, project.notes));

  const nextActions = items.filter((i) => i.type === 'next-action').sort((a, b) => (a.completed === b.completed ? 0 : a.completed ? 1 : -1));
  const waitingFor = items.filter((i) => i.type === 'waiting-for').sort((a, b) => (a.completed === b.completed ? 0 : a.completed ? 1 : -1));
  const projectInfo = items.filter((i) => i.type === 'project-note');

  function subsection(title, icon, itemsInSection, emptyMsg, addLabel, addFn, rowOpts) {
    r.appendChild(
      el('div', { class: 'section-group-heading project-subsection-heading' }, [
        el('h3', {}, iconLabel(icon, title, 15)),
        el('button', { class: 'btn btn-ghost btn-small', onclick: addFn }, iconLabel('plus', addLabel, 13)),
      ])
    );
    const list = el('div', { class: 'list' });
    if (!itemsInSection.length) list.appendChild(el('div', { class: 'empty-state-small' }, emptyMsg));
    itemsInSection.forEach((item) => list.appendChild(itemRow(item, rowOpts(item))));
    r.appendChild(list);
  }

  subsection(
    'Next Actions',
    'checkCircle',
    nextActions,
    'No actions linked yet — add the next physical action for this project.',
    'Add action',
    () => openItemForm({ type: 'next-action', defaults: { projectId: id }, onSaved: refreshMe }),
    (item) => ({
      meta: item.context || '',
      onComplete: async (it) => {
        await DB.put('items', { ...it, completed: !it.completed, completedAt: !it.completed ? new Date().toISOString() : null });
        refreshMe();
      },
      onImportant: (it) => toggleImportant(it, refreshMe),
      onSomeday: (it) => sendItemToSomeday(it, refreshMe),
      onEdit: (it) => openItemForm({ item: it, type: it.type, onSaved: refreshMe }),
      onDelete: async (it) => { if (await confirmModal(`Delete "${it.title}"?`)) { await DB.remove('items', it.id); refreshMe(); } },
    })
  );

  subsection(
    'Waiting On',
    'clock',
    waitingFor,
    'Nothing being waited on for this project.',
    'Add waiting on',
    () => openItemForm({ type: 'waiting-for', defaults: { projectId: id }, onSaved: refreshMe }),
    (item) => ({
      meta: item.waitingOn ? `Waiting on: ${item.waitingOn}` : '',
      onComplete: async (it) => {
        await DB.put('items', { ...it, completed: !it.completed, completedAt: !it.completed ? new Date().toISOString() : null });
        refreshMe();
      },
      onEdit: (it) => openItemForm({ item: it, type: it.type, onSaved: refreshMe }),
      onDelete: async (it) => { if (await confirmModal(`Delete "${it.title}"?`)) { await DB.remove('items', it.id); refreshMe(); } },
    })
  );

  subsection(
    'Project Info',
    'info',
    projectInfo,
    'No reference info attached to this project yet. File non-actionable notes here.',
    'Add info',
    () => openItemForm({ type: 'project-note', defaults: { projectId: id }, onSaved: refreshMe }),
    (item) => ({
      onEdit: (it) => openItemForm({ item: it, type: it.type, onSaved: refreshMe }),
      onDelete: async (it) => { if (await confirmModal(`Delete "${it.title}"?`)) { await DB.remove('items', it.id); refreshMe(); } },
    })
  );

  r.appendChild(el('button', { class: 'btn btn-danger btn-small', onclick: async () => {
    if (await confirmModal(`Delete project "${project.title}"? Linked actions will remain but lose their project link.`)) {
      for (const it of items) await DB.put('items', { ...it, projectId: null });
      await DB.remove('projects', project.id);
      // Parked (someday-status) projects never show on the Projects page —
      // they live on Someday/Maybe — so send the user back to wherever this
      // project actually lived instead of always to Projects.
      navigate(project.status === 'someday' ? '/someday' : '/projects');
    }
  } }, iconLabel('trash', 'Delete project', 14)));
}

function statusLabel(s) {
  return { active: 'Active', 'on-hold': 'On Hold', someday: 'Someday', completed: 'Completed' }[s] || s;
}

// ------------------------------------------------------------ WAITING FOR -
export async function renderWaitingFor() {
  const items = (await DB.getByIndex('items', 'type', 'waiting-for')).filter((i) => !i.completed);
  const r = root();
  r.innerHTML = '';
  r.appendChild(
    pageHeader('Waiting For', 'Things you’re expecting from other people.', [
      el('button', { class: 'btn btn-primary', onclick: () => openItemForm({ type: 'waiting-for', onSaved: () => refresh(renderWaitingFor) }) }, iconLabel('plus', 'Add')),
    ])
  );
  const listEl = el('div', { class: 'list' });
  if (!items.length) listEl.appendChild(emptyState('Nothing pending from others.'));
  items.forEach((item) => {
    listEl.appendChild(
      itemRow(item, {
        meta: [item.waitingOn ? `Waiting on: ${item.waitingOn}` : null, `Since ${formatDate(item.createdAt)}`].filter(Boolean).join(' · '),
        onComplete: async (it) => { await DB.put('items', { ...it, completed: true, completedAt: new Date().toISOString() }); refresh(renderWaitingFor); },
        onEdit: (it) => openItemForm({ item: it, type: 'waiting-for', onSaved: () => refresh(renderWaitingFor) }),
        onDelete: async (it) => { if (await confirmModal(`Delete "${it.title}"?`)) { await DB.remove('items', it.id); refresh(renderWaitingFor); } },
      })
    );
  });
  r.appendChild(listEl);
}

// -------------------------------------------------------------- SOMEDAY --
function somedayCard(item, onDone) {
  return el('div', { class: 'item-row' }, [
    el('div', { class: 'item-main' }, [
      el('div', { class: 'item-title' }, item.title),
      item.notes ? el('div', { class: 'item-notes' }, item.notes) : null,
      item.tickleDate ? el('div', { class: 'item-meta' }, `Revisit: ${formatDate(item.tickleDate)}`) : null,
    ].filter(Boolean)),
    el('div', { class: 'item-actions' }, [
      el('button', { class: 'btn btn-small', onclick: async () => {
        await DB.put('items', { ...item, type: 'next-action' });
        toast('Activated as a next action');
        onDone();
      } }, 'Activate'),
      el('button', { class: 'icon-btn', title: 'Edit', html: iconSvg('edit', 16), onclick: () => openItemForm({ item, type: 'someday', onSaved: onDone }) }),
      el('button', { class: 'icon-btn', title: 'Delete', html: iconSvg('trash', 16), onclick: async () => { if (await confirmModal(`Delete "${item.title}"?`)) { await DB.remove('items', item.id); onDone(); } } }),
    ]),
  ]);
}

// A parked project's row on the Someday/Maybe page — same idea as a
// Projects-page project row (open-action count, tap to open the full
// project), but with a "Project" label so it reads clearly as a project
// rather than an idea when it's mixed into a section with plain items, and
// a Reactivate button (instead of a someday/edit/delete trio) to send it
// back to your active Projects list.
function somedayProjectRow(project, allItems, onDone) {
  const linked = allItems.filter((i) => i.projectId === project.id && !i.completed && (i.type === 'next-action' || i.type === 'waiting-for'));
  return el('div', { class: 'item-row project-row', onclick: () => navigate(`/projects/${project.id}`) }, [
    el('div', { class: 'item-main' }, [
      el('div', { class: 'item-project-label' }, [el('span', { html: iconSvg('folder', 14) }), ' Project']),
      el('div', { class: 'item-title' }, project.title),
      project.outcome ? el('div', { class: 'item-notes' }, project.outcome) : null,
      el('div', { class: 'item-meta' }, `${linked.length} open action${linked.length === 1 ? '' : 's'}`),
    ].filter(Boolean)),
    el('div', { class: 'item-actions' }, [
      el('button', {
        class: 'icon-btn',
        title: 'Reactivate',
        html: iconSvg('checkCircle', 16),
        onclick: (e) => { e.stopPropagation(); reactivateProject(project, onDone); },
      }),
    ]),
  ]);
}

function somedayToMarkdown(items, projects, sections) {
  let md = `# Someday / Maybe\n\n_Exported ${new Date().toLocaleString()}_\n\n`;
  const bySection = new Map(sections.map((s) => [s.id, { items: [], projects: [] }]));
  const unsorted = { items: [], projects: [] };
  items.forEach((i) => {
    const bucket = i.sectionId && bySection.has(i.sectionId) ? bySection.get(i.sectionId) : unsorted;
    bucket.items.push(i);
  });
  projects.forEach((p) => {
    const bucket = p.sectionId && bySection.has(p.sectionId) ? bySection.get(p.sectionId) : unsorted;
    bucket.projects.push(p);
  });
  const renderBucket = (bucket) => {
    const projectLines = bucket.projects.map((p) => `- **${p.title}** _(project)_${p.outcome ? `\n  ${mdEscape(p.outcome)}` : ''}`);
    const itemLines = bucket.items.map((item) => `- **${item.title}**${item.tickleDate ? ` _(revisit ${formatDate(item.tickleDate)})_` : ''}${item.notes ? `\n  ${mdEscape(item.notes)}` : ''}`);
    return [...projectLines, ...itemLines].join('\n');
  };
  sections.forEach((s) => {
    const bucket = bySection.get(s.id);
    if (!bucket.items.length && !bucket.projects.length) return;
    md += `## ${s.name}\n\n${renderBucket(bucket)}\n\n`;
  });
  if (unsorted.items.length || unsorted.projects.length) md += `## Unsorted\n\n${renderBucket(unsorted)}\n\n`;
  if (!items.length && !projects.length) md += '_No someday/maybe ideas yet._\n';
  return md;
}

export async function renderSomeday() {
  const items = await DB.getByIndex('items', 'type', 'someday');
  const allItems = await DB.getAll('items'); // for parked projects' open-action counts
  const projects = (await DB.getAll('projects')).filter((p) => p.status === 'someday');
  const sections = await DB.getByIndex('sections', 'view', 'someday');
  const r = root();
  r.innerHTML = '';
  const doRefresh = () => refresh(renderSomeday);
  r.appendChild(
    pageHeader('Someday / Maybe', 'Ideas — and parked projects — you might want to act on later. Review these regularly.', [
      el('button', { class: 'btn btn-ghost', onclick: () => downloadTextFile('gtd-someday-maybe.md', somedayToMarkdown(items, projects, sections)) }, iconLabel('download', 'Export .md')),
      el('button', { class: 'btn btn-ghost', onclick: () => openSectionForm({ view: 'someday', onSaved: doRefresh }) }, iconLabel('section', 'Add section')),
      el('button', { class: 'btn btn-primary', onclick: () => openItemForm({ type: 'someday', onSaved: doRefresh }) }, iconLabel('plus', 'Add idea')),
    ])
  );

  if (!items.length && !projects.length && !sections.length) {
    r.appendChild(emptyState('No someday/maybe ideas yet.'));
    return;
  }

  const listWrap = el('div', { id: 'someday-list' });
  r.appendChild(listWrap);

  // Which sections are collapsed. See somedayCollapsed's declaration above
  // for why this lives at module scope instead of being a plain local Set —
  // refresh(renderSomeday) after Reactivate/Activate/Delete reruns this
  // whole function, and a local Set would be recreated and lose the user's
  // open/closed choices. Starts with every section collapsed so opening the
  // page shows just the section list, not every idea and parked project at
  // once.
  const UNSORTED_KEY = '__unsorted__';
  if (!somedayCollapsed) {
    somedayCollapsed = new Set([...sections.map((s) => s.id), UNSORTED_KEY]);
  }
  const collapsed = somedayCollapsed;

  function draw() {
    listWrap.innerHTML = '';

    if (!sections.length) {
      // No sections defined yet — a single flat list, nothing to label or
      // collapse (same as before this feature existed).
      const list = el('div', { class: 'list' });
      projects.forEach((p) => list.appendChild(somedayProjectRow(p, allItems, doRefresh)));
      items.forEach((item) => list.appendChild(somedayCard(item, doRefresh)));
      listWrap.appendChild(list);
      return;
    }

    const groups = sections.map((s) => ({ key: s.id, section: s, label: s.name })).concat([{ key: UNSORTED_KEY, section: null, label: 'Unsorted' }]);

    groups.forEach((g) => {
      const inGroup = (sectionId) => (g.key === UNSORTED_KEY ? !sectionId || !sections.find((s) => s.id === sectionId) : sectionId === g.key);
      const groupItems = items.filter((i) => inGroup(i.sectionId));
      const groupProjects = projects.filter((p) => inGroup(p.sectionId));
      const count = groupItems.length + groupProjects.length;
      if (g.key === UNSORTED_KEY && count === 0) return; // nothing unsorted — skip the heading entirely

      const isCollapsed = collapsed.has(g.key);
      const wrap = el('div', { class: 'section-group' });
      wrap.appendChild(
        el('h3', {
          class: 'section-group-heading' + (isCollapsed ? ' collapsed' : ''),
          onclick: () => { if (collapsed.has(g.key)) collapsed.delete(g.key); else collapsed.add(g.key); draw(); },
        }, [
          el('span', { class: 'group-heading-chevron', html: iconSvg('chevronDown', 16) }),
          g.section ? el('span', { html: iconSvg('section', 16) }) : null,
          el('span', {}, `${g.label} (${count})`),
          g.section
            ? el('span', { class: 'section-controls', onclick: (e) => e.stopPropagation() }, [
                el('button', { class: 'icon-btn', title: 'Rename section', html: iconSvg('edit', 14), onclick: () => openSectionForm({ view: 'someday', section: g.section, onSaved: doRefresh }) }),
                el('button', { class: 'icon-btn', title: 'Delete section', html: iconSvg('trash', 14), onclick: async () => {
                  if (await confirmModal(`Delete section "${g.section.name}"? Its ideas and projects move to "Unsorted".`)) {
                    for (const it of groupItems) await DB.put('items', { ...it, sectionId: null });
                    for (const p of groupProjects) await DB.put('projects', { ...p, sectionId: null });
                    await DB.remove('sections', g.section.id);
                    doRefresh();
                  }
                } }),
              ])
            : null,
        ].filter(Boolean))
      );
      if (!isCollapsed) {
        if (count) {
          const list = el('div', { class: 'list' });
          groupProjects.forEach((p) => list.appendChild(somedayProjectRow(p, allItems, doRefresh)));
          groupItems.forEach((item) => list.appendChild(somedayCard(item, doRefresh)));
          wrap.appendChild(list);
        } else {
          wrap.appendChild(el('div', { class: 'empty-state empty-state-small' }, 'Nothing in this section yet.'));
        }
      }
      listWrap.appendChild(wrap);
    });
  }

  draw();
}

// -------------------------------------------------------------- CALENDAR --
// A flat checklist of things you intend to put on your own Google Calendar.
// This app never talks to the Google Calendar API — there's no OAuth
// connection and nothing is pushed anywhere automatically. You add the
// event to Google Calendar yourself, then check it off here as your record
// that it's been scheduled. Only standalone type:'calendar' items appear
// here (created from this page, or from Clarify's "Calendar" step) — Next
// Actions are a separate list and never show up here automatically; put one
// on the calendar yourself by adding it here if you want a reminder to
// schedule it.

function scheduleToMarkdown(items, somedayTickled) {
  const pending = items.filter((i) => !i.scheduled);
  const scheduled = items.filter((i) => i.scheduled);
  let md = `# Calendar\n\n_Exported ${new Date().toLocaleString()}_\n\n## To schedule\n\n`;
  md += pending.length
    ? pending.map((item) => `- **${item.title}**${item.notes ? `\n  ${mdEscape(item.notes)}` : ''}`).join('\n')
    : '_Nothing waiting to be scheduled._';
  md += `\n\n## Scheduled\n\n`;
  md += scheduled.length
    ? scheduled.map((item) => `- **${item.title}**${item.notes ? `\n  ${mdEscape(item.notes)}` : ''}`).join('\n')
    : '_Nothing scheduled yet._';
  md += `\n\n## Someday/Maybe Tickler Reviews\n\n`;
  const ticklerLines = somedayTickled.map((item) => `- **${item.title}** — revisit ${formatDate(item.tickleDate)}${item.notes ? `\n  ${mdEscape(item.notes)}` : ''}`);
  md += ticklerLines.length ? ticklerLines.join('\n') : '_Nothing tickled._';
  return md + '\n';
}

function scheduleRow(item, projects) {
  const proj = projects.find((p) => p.id === item.projectId);
  return el('div', { class: 'item-row' + (item.scheduled ? ' completed' : '') }, [
    el('input', {
      type: 'checkbox',
      checked: item.scheduled || false,
      title: item.scheduled ? 'Mark as not yet scheduled' : "Check off once you've added this to Google Calendar",
      onchange: async () => {
        await DB.put('items', { ...item, scheduled: !item.scheduled, scheduledAt: !item.scheduled ? new Date().toISOString() : null });
        refresh(renderSchedule);
      },
    }),
    el('div', { class: 'item-main' }, [
      proj ? el('div', { class: 'item-project-label' }, [el('span', { html: iconSvg('folder', 14) }), ' ' + proj.title]) : null,
      el('div', { class: 'item-title' }, item.title),
      item.notes ? el('div', { class: 'item-notes' }, item.notes) : null,
    ].filter(Boolean)),
    el('div', { class: 'item-actions' }, [
      el('button', { class: 'icon-btn', title: 'Edit', html: iconSvg('edit', 16), onclick: () => openItemForm({ item, type: 'calendar', onSaved: () => refresh(renderSchedule) }) }),
      el('button', {
        class: 'icon-btn',
        title: 'Delete',
        html: iconSvg('trash', 16),
        onclick: async () => {
          if (await confirmModal(`Delete "${item.title}"?`)) {
            await DB.remove('items', item.id);
            refresh(renderSchedule);
          }
        },
      }),
    ]),
  ]);
}

// Someday/Maybe items whose tickler date has arrived (or is still ahead) —
// unrelated to Google Calendar, this is purely an in-app reminder to revisit
// a parked idea, so it stays on this page as a plain review list.
function ticklerReviewPanel(somedayTickled) {
  const wrap = el('div', { class: 'card' });
  wrap.appendChild(el('h3', {}, 'Someday/Maybe Tickler Reviews'));
  const ready = somedayTickled.filter((i) => isPast(i.tickleDate) || isToday(i.tickleDate));
  const upcoming = somedayTickled.filter((i) => !isPast(i.tickleDate) && !isToday(i.tickleDate)).sort((a, b) => new Date(a.tickleDate) - new Date(b.tickleDate));
  if (!ready.length && !upcoming.length) {
    wrap.appendChild(el('div', { class: 'empty-state empty-state-small' }, 'No Someday/Maybe items set to resurface.'));
    return wrap;
  }
  ready.forEach((item) => {
    wrap.appendChild(
      el('div', { class: 'item-row' }, [
        el('div', { class: 'item-main' }, [
          el('div', { class: 'item-title' }, `${item.title} · ready to review`),
          el('div', { class: 'item-meta' }, `Was set for ${formatDate(item.tickleDate)}`),
        ]),
        el('button', { class: 'btn btn-small', onclick: () => navigate('/someday') }, 'Review'),
      ])
    );
  });
  upcoming.slice(0, 10).forEach((item) => {
    wrap.appendChild(el('div', { class: 'item-row muted' }, [
      el('div', { class: 'item-main' }, [el('div', { class: 'item-title' }, item.title), el('div', { class: 'item-meta' }, `Resurfaces ${formatDate(item.tickleDate)}`)]),
    ]));
  });
  return wrap;
}

export async function renderSchedule() {
  const allItems = await DB.getAll('items');
  const projects = await DB.getAll('projects');

  // Only standalone type:'calendar' items live on this checklist — Next
  // Actions no longer show up here automatically (see the CALENDAR comment
  // above).
  const items = allItems.filter((i) => i.type === 'calendar');
  const pending = items.filter((i) => !i.scheduled).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const scheduled = items
    .filter((i) => i.scheduled)
    .sort((a, b) => new Date(b.scheduledAt || b.createdAt) - new Date(a.scheduledAt || a.createdAt));
  const somedayTickled = allItems.filter((i) => i.tickleDate && !i.completed);

  const r = root();
  r.innerHTML = '';

  r.appendChild(
    pageHeader('Calendar', "Things to add to your Google Calendar — check them off once you've scheduled them there.", [
      el('button', { class: 'btn btn-ghost', onclick: () => downloadTextFile('gtd-calendar.md', scheduleToMarkdown(items, somedayTickled)) }, iconLabel('download', 'Export .md')),
      el('button', { class: 'btn btn-primary', onclick: () => openItemForm({ type: 'calendar', onSaved: () => refresh(renderSchedule) }) }, iconLabel('plus', 'Add')),
    ])
  );

  if (!pending.length && !scheduled.length) {
    r.appendChild(emptyState('Nothing to schedule yet. Add something above.'));
  } else {
    const list = el('div', { class: 'list' });
    if (!pending.length) list.appendChild(emptyState('Nothing left to schedule — nice work.'));
    pending.forEach((item) => list.appendChild(scheduleRow(item, projects)));
    r.appendChild(list);

    if (scheduled.length) {
      const doneList = el('div', { class: 'list collapsed' });
      scheduled.forEach((item) => doneList.appendChild(scheduleRow(item, projects)));
      r.appendChild(
        el('h3', {
          class: 'group-heading group-heading-collapsible collapsed',
          onclick: (e) => {
            e.currentTarget.classList.toggle('collapsed');
            doneList.classList.toggle('collapsed');
          },
        }, [
          el('span', { class: 'group-heading-chevron', html: iconSvg('chevronDown', 16) }),
          el('span', {}, `Scheduled (${scheduled.length})`),
        ])
      );
      r.appendChild(doneList);
    }
  }

  r.appendChild(ticklerReviewPanel(somedayTickled));
}

// ------------------------------------------------------------- REFERENCE --
function referenceToMarkdown(items) {
  const byCat = new Map();
  items.forEach((i) => {
    const key = i.category || 'Uncategorized';
    if (!byCat.has(key)) byCat.set(key, []);
    byCat.get(key).push(i);
  });
  let md = `# Reference\n\n_Exported ${new Date().toLocaleString()}_\n\n`;
  if (!items.length) return md + '_No reference material yet._\n';
  [...byCat.keys()].sort().forEach((cat) => {
    md += `## ${cat}\n\n`;
    byCat.get(cat).forEach((item) => {
      md += `- **${item.title}**${item.notes ? `\n  ${mdEscape(item.notes)}` : ''}\n`;
    });
    md += '\n';
  });
  return md;
}

async function restoreReference(it) {
  const { clearedAt, ...rest } = it;
  await DB.put('items', { ...rest, type: 'reference' });
}

function openClearedReferenceModal(cleared) {
  const DAY = 24 * 60 * 60 * 1000;
  const daysLeft = (it) => Math.max(0, Math.ceil(30 - (Date.now() - new Date(it.clearedAt || it.updatedAt).getTime()) / DAY));
  const sorted = [...cleared].sort((a, b) => (a.category || '').localeCompare(b.category || '') || a.title.localeCompare(b.title));
  const wrap = el('div', { class: 'form' }, [
    el('h3', {}, `Recently cleared (${sorted.length})`),
    el('p', {}, 'Restorable for 30 days after clearing, then deleted for good.'),
    el('div', { class: 'list', style: 'max-height:50vh;overflow:auto' }, sorted.map((it) =>
      el('div', { class: 'card' }, [
        el('div', {}, [
          el('strong', {}, it.title),
          el('div', { class: 'muted' }, `${it.category || 'Uncategorized'} · ${daysLeft(it)} day${daysLeft(it) === 1 ? '' : 's'} left`),
        ]),
        el('button', { class: 'btn btn-ghost', onclick: async () => { await restoreReference(it); closeModal(); toast('Restored'); refresh(renderReference); } }, 'Restore'),
      ])
    )),
    el('div', { class: 'form-actions' }, [
      el('button', { class: 'btn btn-ghost', onclick: closeModal }, 'Close'),
      el('button', { class: 'btn btn-primary', onclick: async () => {
        for (const it of sorted) await restoreReference(it);
        closeModal();
        toast(`Restored ${sorted.length}`);
        refresh(renderReference);
      } }, 'Restore all'),
    ]),
  ]);
  openModal(wrap);
}

export async function renderReference() {
  const items = await DB.getByIndex('items', 'type', 'reference');
  const cleared = await DB.getByIndex('items', 'type', 'cleared-reference');
  const r = root();
  r.innerHTML = '';
  r.appendChild(
    pageHeader('Reference', 'Non-actionable material worth keeping, filed by topic.', [
      el('button', { class: 'btn btn-ghost', onclick: () => downloadTextFile('gtd-reference.md', referenceToMarkdown(items)) }, iconLabel('download', 'Export .md')),
      cleared.length ? el('button', {
        class: 'btn btn-ghost',
        onclick: () => openClearedReferenceModal(cleared),
      }, iconLabel('refresh', `Recently cleared (${cleared.length})`)) : null,
      items.length ? el('button', {
        class: 'btn btn-ghost',
        onclick: async () => {
          const msg = `Clear all ${items.length} reference item${items.length === 1 ? '' : 's'}? They stay restorable from "Recently cleared" for 30 days, then are deleted for good.`;
          if (!(await confirmModal(msg))) return;
          // Soft-clear: changing type hides them from every view and syncs
          // as an ordinary edit. Cleanup.pruneOldCompleted hard-deletes them
          // (with a tombstone) once clearedAt is 30 days old.
          const clearedAt = new Date().toISOString();
          for (const it of items) await DB.put('items', { ...it, type: 'cleared-reference', clearedAt });
          toast('Reference cleared — restorable for 30 days');
          refresh(renderReference);
        },
      }, iconLabel('trash', 'Clear all')) : null,
      el('button', { class: 'btn btn-primary', onclick: () => openItemForm({ type: 'reference', onSaved: () => refresh(renderReference) }) }, iconLabel('plus', 'File something')),
    ].filter(Boolean))
  );

  const searchBox = el('input', { type: 'search', placeholder: 'Search reference material…', class: 'search-box' });
  r.appendChild(searchBox);

  const listWrap = el('div', { id: 'reference-list' });
  r.appendChild(listWrap);

  // Which categories are collapsed — kept outside draw() so it survives
  // re-draws while searching. Starts with every category collapsed so
  // opening Reference shows just the topic list, not every item at once.
  const collapsed = new Set(items.map((i) => i.category || 'Uncategorized'));

  function draw(filterText = '') {
    listWrap.innerHTML = '';
    const filtered = items.filter((i) =>
      !filterText || (i.title + ' ' + (i.notes || '') + ' ' + (i.category || '')).toLowerCase().includes(filterText.toLowerCase())
    );
    if (!filtered.length) {
      listWrap.appendChild(emptyState('No reference material found.'));
      return;
    }
    const byCategory = new Map();
    filtered.forEach((i) => {
      const key = i.category || 'Uncategorized';
      if (!byCategory.has(key)) byCategory.set(key, []);
      byCategory.get(key).push(i);
    });
    [...byCategory.keys()].sort().forEach((cat) => {
      const isCollapsed = collapsed.has(cat);
      const list = el('div', { class: 'list' + (isCollapsed ? ' collapsed' : '') });
      const heading = el('h3', { class: 'group-heading group-heading-collapsible' + (isCollapsed ? ' collapsed' : ''), onclick: () => {
        if (collapsed.has(cat)) collapsed.delete(cat); else collapsed.add(cat);
        draw(searchBox.value);
      } }, [
        el('span', { class: 'group-heading-chevron', html: iconSvg('chevronDown', 16) }),
        el('span', {}, `${cat} (${byCategory.get(cat).length})`),
      ]);
      listWrap.appendChild(heading);
      byCategory.get(cat).forEach((item) => {
        list.appendChild(
          itemRow(item, {
            onEdit: (it) => openItemForm({ item: it, type: 'reference', onSaved: () => refresh(renderReference) }),
            onDelete: async (it) => { if (await confirmModal(`Delete "${it.title}"?`)) { await DB.remove('items', it.id); refresh(renderReference); } },
          })
        );
      });
      listWrap.appendChild(list);
    });
  }
  searchBox.addEventListener('input', () => draw(searchBox.value));
  draw();
}

// ------------------------------------------------------------- FLYWHEEL --
// Two user-editable checklists (Weekly and Daily). Each line is its own
// record in the 'flywheel' store ({ list, text, order, checked }) so edits
// made on two devices merge item by item during sync. Checks never reset on
// their own — each list has a manual Reset button.
// Order here is display order: this week's priorities at the top, then
// Daily, then Weekly. 'priorities'
// uses the same record shape/store as the others, so it syncs the same way.
const FLYWHEEL_LISTS = [
  { key: 'priorities', title: 'Priorities / Actions for the Week', noun: 'priority', addLabel: 'Add priority', placeholder: 'Priority or action for this week…', empty: 'No priorities yet. Add what you want to get done this week.' },
  { key: 'daily', title: 'Daily Flywheel', noun: 'daily', empty: 'No daily items yet. Add the steps you want to run through every day.' },
  { key: 'weekly', title: 'Weekly Flywheel', noun: 'weekly', empty: 'No weekly items yet. Add the steps you want to run through every week.' },
];

// Priorities' Reset clears the whole list (it's a fresh week), but keeps a
// snapshot of what was cleared so it can be restored with "Undo reset" until
// a new priority is added. Kept in localStorage so it survives a reload; it's
// per-device (not synced). Restoring re-saves the original records, whose
// fresh updatedAt beats the delete tombstones, so it also holds up in sync.
const PRIORITIES_UNDO_KEY = 'gtd-flywheel-priorities-undo';
function loadPrioritiesUndo() {
  try {
    const v = JSON.parse(localStorage.getItem(PRIORITIES_UNDO_KEY) || 'null');
    return Array.isArray(v) && v.length ? v : null;
  } catch { return null; }
}
function savePrioritiesUndo(records) {
  try {
    if (records && records.length) localStorage.setItem(PRIORITIES_UNDO_KEY, JSON.stringify(records));
    else localStorage.removeItem(PRIORITIES_UNDO_KEY);
  } catch { /* storage unavailable — undo just won't be offered */ }
}

export async function renderFlywheel() {
  const r = root();
  // Load data BEFORE clearing, and remember the scroll position: clearing the
  // page across an await collapses its height and the browser jumps to the top
  // when a checkbox re-render happens.
  const all = await DB.getAll('flywheel');
  const scrollY = window.scrollY;
  r.innerHTML = '';
  const again = () => refresh(renderFlywheel);
  const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt || '').localeCompare(b.createdAt || '');

  r.appendChild(pageHeader('Flywheel', 'This week’s priorities, plus your recurring daily and weekly checklists. Edit the items any time; Reset clears the checks (or, for priorities, the whole list — with Undo).'));

  FLYWHEEL_LISTS.forEach(({ key, title, noun, addLabel, placeholder, empty }) => {
    const items = all.filter((i) => i.list === key).sort(byOrder);
    const done = items.filter((i) => i.checked).length;

    const isPriorities = key === 'priorities';
    const undoRecords = isPriorities ? loadPrioritiesUndo() : null;
    const heading = el('div', { class: 'flywheel-head' }, [
      el('h3', { class: 'group-heading' }, `${title}${items.length ? ` (${done}/${items.length})` : ''}`),
      isPriorities && undoRecords && !items.length
        ? el('button', {
            class: 'btn btn-ghost btn-small',
            onclick: async () => {
              for (const rec of undoRecords) await DB.put('flywheel', rec);
              savePrioritiesUndo(null);
              toast('Priorities restored');
              again();
            },
          }, iconLabel('refresh', 'Undo reset', 13))
        : null,
      items.length
        ? el('button', {
            class: 'btn btn-ghost btn-small',
            disabled: !isPriorities && !done,
            title: isPriorities ? 'Clear all priorities for a new week (can be undone)' : undefined,
            onclick: async () => {
              if (isPriorities) {
                savePrioritiesUndo(items.map((it) => ({ ...it })));
                for (const it of items) await DB.remove('flywheel', it.id);
              } else {
                for (const it of items) if (it.checked) await DB.put('flywheel', { ...it, checked: false });
              }
              again();
            },
          }, iconLabel('refresh', 'Reset', 13))
        : null,
    ].filter(Boolean));
    r.appendChild(heading);

    const list = el('div', { class: 'list' });
    if (!items.length) list.appendChild(el('div', { class: 'empty-state-small' }, empty));
    items.forEach((it, idx) => {
      const swap = async (dir) => {
        const other = items[idx + dir];
        if (!other) return;
        const next = [...items];
        [next[idx], next[idx + dir]] = [next[idx + dir], next[idx]];
        for (let k = 0; k < next.length; k++) {
          if (next[k].order !== k) await DB.put('flywheel', { ...next[k], order: k });
        }
        again();
      };
      list.appendChild(el('div', { class: 'item-row' + (it.checked ? ' completed' : '') }, [
        el('input', { type: 'checkbox', checked: !!it.checked, onchange: async (e) => { await DB.put('flywheel', { ...it, checked: e.target.checked }); again(); } }),
        el('div', { class: 'item-main' }, [el('div', { class: 'item-title' }, it.text)]),
        el('div', { class: 'item-actions' }, [
          items.length > 1 ? el('button', { class: 'icon-btn move-btn', title: 'Move up', 'aria-label': 'Move up', disabled: idx === 0, html: iconSvg('chevronUp', 16), onclick: () => swap(-1) }) : null,
          items.length > 1 ? el('button', { class: 'icon-btn move-btn', title: 'Move down', 'aria-label': 'Move down', disabled: idx === items.length - 1, html: iconSvg('chevronDown', 16), onclick: () => swap(1) }) : null,
          el('button', { class: 'icon-btn', title: 'Edit', html: iconSvg('edit', 16), onclick: () => openFlywheelForm({ list: noun, item: it, placeholder, onSaved: again }) }),
          el('button', { class: 'icon-btn', title: 'Delete', html: iconSvg('trash', 16), onclick: async () => { if (await confirmModal(`Delete "${it.text}"?`)) { await DB.remove('flywheel', it.id); again(); } } }),
        ].filter(Boolean)),
      ]));
    });
    r.appendChild(list);
    r.appendChild(el('button', { class: 'btn btn-ghost btn-small flywheel-add', onclick: () => openFlywheelForm({ list: noun, storeList: key, nextOrder: items.length, placeholder, onSaved: () => { if (isPriorities) savePrioritiesUndo(null); again(); } }) }, iconLabel('plus', addLabel || 'Add item', 13)));
  });
  window.scrollTo(0, scrollY);
}

// `list` is only the label shown in the modal title; `storeList` is the
// record's real list key (only needed when adding).
function openFlywheelForm({ list, storeList = list, item = null, nextOrder = 0, placeholder = 'Checklist item…', onSaved }) {
  const input = el('input', { type: 'text', name: 'text', required: true, value: item ? item.text : '', placeholder, autofocus: true });
  const form = el('form', { class: 'form' }, [
    el('h3', {}, `${item ? 'Edit' : 'Add'} ${list} item`),
    input,
    el('div', { class: 'form-actions' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', onclick: closeModal }, 'Cancel'),
      el('button', { type: 'submit', class: 'btn btn-primary' }, 'Save'),
    ]),
  ]);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    if (item) await DB.put('flywheel', { ...item, text });
    else await DB.add('flywheel', { list: storeList, text, order: nextOrder, checked: false });
    closeModal();
    onSaved();
  });
  openModal(form);
  setTimeout(() => input.focus(), 0);
}
