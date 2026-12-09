// Calendar page (Day / Week / Month) backed by the 'events' store, plus the
// helpers the Inbox "Today" card uses to surface today's events.
//
// Event record: { id, title, date:'YYYY-MM-DD', allDay, startTime:'HH:MM',
// endTime, color, notes, recur: null | { freq:'daily'|'weekly'|'monthly'|
// 'yearly', interval, days:[0-6] (weekly), until:'YYYY-MM-DD'|'' },
// completions: { 'YYYY-MM-DD': true } }. Completion is per occurrence.
import { DB } from '../db.js';
import { el, toast } from '../utils.js';
import { openModal, closeModal, confirmModal } from '../modal.js';
import { iconSvg } from '../icons.js';

export const EVENT_COLORS = [
  ['#1b6f6f', 'Teal'], ['#3b6fd4', 'Blue'], ['#1f3a7a', 'Navy'], ['#2a9bc4', 'Sky'],
  ['#7c4dbd', 'Purple'], ['#b58ad6', 'Lavender'], ['#c2417a', 'Pink'], ['#c94a4a', 'Red'],
  ['#d9772b', 'Orange'], ['#f2c200', 'Yellow'], ['#b8860b', 'Gold'], ['#8a5a2b', 'Brown'],
  ['#4c8c3a', 'Green'], ['#9acd32', 'Lime'], ['#6b7770', 'Gray'], ['#1a1a1a', 'Black'],
];
// Dark text on light event colors (yellow, lime, lavender) so chips stay readable.
function inkFor(hex) {
  const n = parseInt(hex.slice(1), 16);
  const lum = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
  return lum > 150 ? '#1f2723' : '#fff';
}
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// Recurring events that were missed roll into the Inbox only this far back,
// so a daily event ignored for months can't bury the Today card.
const RECURRING_ROLLOVER_DAYS = 30;

// ---- date helpers (all local time, noon-anchored to dodge DST edges) ----
export function dayStr(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function parseDay(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d, 12); }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function daysBetween(a, b) { return Math.round((parseDay(b) - parseDay(a)) / 86400000); }
function daysInMonth(y, m) { return new Date(y, m + 1, 0).getDate(); }
export function formatTime(t) {
  if (!t) return '';
  const [h, m] = t.split(':').map(Number);
  return `${((h + 11) % 12) + 1}${m ? ':' + String(m).padStart(2, '0') : ''}${h < 12 ? 'a' : 'p'}`;
}
export function timeLabel(ev) {
  if (ev.allDay || !ev.startTime) return '';
  return formatTime(ev.startTime) + (ev.endTime ? '–' + formatTime(ev.endTime) : '');
}

// Does event `ev` have an occurrence on day string `day`?
export function occursOn(ev, day) {
  if (day < ev.date) return false;
  const r = ev.recur;
  if (!r) return day === ev.date;
  if (r.until && day > r.until) return false;
  const n = Math.max(1, r.interval || 1);
  const diff = daysBetween(ev.date, day);
  const start = parseDay(ev.date), d = parseDay(day);
  switch (r.freq) {
    // Daily events are shown only on their start date — they don't repeat
    // onto every following day (or pile up in the Inbox).
    case 'daily': return diff === 0;
    case 'weekly': {
      const days = r.days?.length ? r.days : [start.getDay()];
      const weekIdx = Math.floor((diff + start.getDay()) / 7);
      return weekIdx % n === 0 && days.includes(d.getDay());
    }
    case 'monthly': {
      const months = (d.getFullYear() - start.getFullYear()) * 12 + d.getMonth() - start.getMonth();
      return months % n === 0 && d.getDate() === Math.min(start.getDate(), daysInMonth(d.getFullYear(), d.getMonth()));
    }
    case 'yearly': {
      const years = d.getFullYear() - start.getFullYear();
      return years % n === 0 && d.getMonth() === start.getMonth() && d.getDate() === Math.min(start.getDate(), daysInMonth(d.getFullYear(), d.getMonth()));
    }
    default: return false;
  }
}

// Length of an event in days beyond its first (0 = single-day). Every repeat
// keeps the same length.
export function spanDays(ev) { return ev.endDate && ev.endDate > ev.date ? daysBetween(ev.date, ev.endDate) : 0; }

// Occurrences (identified by their start day `s`) that cover each day in
// [from, to]. Completion is keyed by `s`.
export function occurrencesBetween(events, from, to) {
  const out = [];
  for (const ev of events) {
    const L = spanDays(ev);
    for (let d = addDays(parseDay(from), -L); dayStr(d) <= to; d = addDays(d, 1)) {
      const st = dayStr(d);
      if (occursOn(ev, st)) out.push({ ev, s: st, e: dayStr(addDays(d, L)) });
    }
  }
  return out;
}

function byTime(a, b) {
  const ka = a.allDay || !a.startTime ? '' : a.startTime, kb = b.allDay || !b.startTime ? '' : b.startTime;
  return ka.localeCompare(kb) || (a.title || '').localeCompare(b.title || '');
}
function occurrencesOn(events, day) { return occurrencesBetween(events, day, day).sort((a, b) => byTime(a.ev, b.ev)); }

async function toggleComplete(ev, day, done) {
  const completions = { ...(ev.completions || {}) };
  if (done) completions[day] = true; else delete completions[day];
  await DB.put('events', { ...ev, completions });
  // An event made from a Next Action ("Add to Calendar") completes that
  // action when the event is completed, and reopens it when un-completed.
  if (ev.actionId) {
    const item = await DB.get('items', ev.actionId);
    if (item && !!item.completed !== !!done) {
      await DB.put('items', { ...item, completed: !!done, completedAt: done ? new Date().toISOString() : null });
    }
  }
}

// ---- Inbox integration ----
// Occurrences due today plus uncompleted ones from earlier days (rollover).
// Today's already-completed ones are included (flagged) so they can be
// unchecked; completed past ones disappear.
export async function eventsForToday() {
  const events = await DB.getAll('events');
  const today = dayStr(new Date());
  const floor = dayStr(addDays(new Date(), -RECURRING_ROLLOVER_DAYS));
  const short = (ds) => parseDay(ds).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const out = [];
  for (const ev of events) {
    const from = ev.recur && ev.date < floor ? floor : ev.date;
    for (const o of occurrencesBetween([ev], from, today)) {
      if (o.s > today) continue;
      const done = !!ev.completions?.[o.s];
      // A finished occurrence only stays (struck through, so it can be
      // unchecked) while today is still inside its span.
      if (done && o.e < today) continue;
      const label = o.e > o.s ? `${short(o.s)} – ${short(o.e)}` : o.s < today ? `from ${short(o.s)}` : '';
      out.push({ ev, date: o.s, done, label });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || byTime(a.ev, b.ev));
}
export async function setOccurrenceDone(ev, day, done) { await toggleComplete(ev, day, done); }

// ---- event form ----
export function openEventForm({ event = null, date, title = '', notes = '', actionId = null, onSaved }) {
  const isEdit = !!event;
  const data = event || { title, date: date || dayStr(new Date()), allDay: true, startTime: '09:00', endTime: '10:00', color: EVENT_COLORS[0][0], notes, recur: null, ...(actionId ? { actionId } : {}) };
  const r = data.recur || { freq: 'weekly', interval: 1, days: [], until: '' };
  const field = (label, ...kids) => el('label', { class: 'field' }, [el('span', {}, label), ...kids]);

  const dateIn = el('input', { type: 'date', name: 'date', required: true, value: data.date });
  const endIn = el('input', { type: 'date', name: 'endDate', required: true, value: data.endDate || data.date });
  dateIn.addEventListener('change', () => { if (endIn.value < dateIn.value) endIn.value = dateIn.value; });
  endIn.addEventListener('change', () => { if (endIn.value < dateIn.value) dateIn.value = endIn.value; });
  const allDay = el('input', { type: 'checkbox', name: 'allDay', checked: !!data.allDay });
  const start = el('input', { type: 'time', name: 'startTime', value: data.startTime || '09:00' });
  const end = el('input', { type: 'time', name: 'endTime', value: data.endTime || '' });
  const timeRow = el('div', { class: 'cal-form-row' }, [field('Start', start), field('End', end)]);
  const syncTime = () => { timeRow.style.display = allDay.checked ? 'none' : ''; };
  allDay.addEventListener('change', syncTime); syncTime();

  const freq = el('select', { name: 'freq' }, [['', 'Does not repeat'], ['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly'], ['yearly', 'Yearly']]
    .map(([v, l]) => el('option', { value: v, selected: (data.recur ? r.freq : '') === v }, l)));
  const interval = el('input', { type: 'number', name: 'interval', min: 1, max: 99, value: r.interval || 1 });
  const until = el('input', { type: 'date', name: 'until', value: r.until || '' });
  const dayBoxes = DAY_NAMES.map((n, i) => el('label', { class: 'cal-day-chip' }, [
    el('input', { type: 'checkbox', name: 'dow', value: String(i), checked: (r.days || []).includes(i) }), el('span', {}, n[0]),
  ]));
  const dowRow = el('div', { class: 'cal-dow-row' }, dayBoxes);
  const repeatBox = el('div', { class: 'cal-repeat-box' }, [
    el('div', { class: 'cal-form-row' }, [field('Every', interval), field('Until (optional)', until)]),
    field('On days (weekly; blank = same day as start)', dowRow),
  ]);
  const syncRepeat = () => {
    repeatBox.style.display = freq.value ? '' : 'none';
    dowRow.parentElement.style.display = freq.value === 'weekly' ? '' : 'none';
  };
  freq.addEventListener('change', syncRepeat);

  const swatches = el('div', { class: 'cal-swatches' }, EVENT_COLORS.map(([c, n]) => el('label', { class: 'cal-swatch', title: n, style: `background:${c}` }, [
    el('input', { type: 'radio', name: 'color', value: c, checked: (data.color || EVENT_COLORS[0][0]) === c }), el('span', {}, '✓'),
  ])));

  const form = el('form', { class: 'form' }, [
    el('h3', {}, isEdit ? 'Edit event' : 'New event'),
    field('Title', el('input', { type: 'text', name: 'title', required: true, value: data.title || '', placeholder: 'Event title' })),
    el('div', { class: 'cal-form-row' }, [field('Start date', dateIn), field('End date', endIn)]),
    el('label', { class: 'cal-check' }, [allDay, ' All day']),
    timeRow,
    field('Repeat', freq),
    repeatBox,
    field('Color', swatches),
    field('Notes', el('textarea', { name: 'notes', rows: 2 }, data.notes || '')),
    el('div', { class: 'form-actions' }, [
      isEdit ? el('button', { type: 'button', class: 'btn btn-ghost', style: 'margin-right:auto;color:var(--danger)', onclick: async () => {
        if (!(await confirmModal(`Delete "${data.title}"${data.recur ? ' and all its repeats' : ''}?`))) return;
        await DB.remove('events', data.id); closeModal(); onSaved && onSaved();
      } }, 'Delete') : null,
      el('button', { type: 'button', class: 'btn btn-ghost', onclick: closeModal }, 'Cancel'),
      el('button', { type: 'submit', class: 'btn btn-primary' }, isEdit ? 'Save' : 'Add'),
    ].filter(Boolean)),
  ]);
  syncRepeat();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const t = fd.get('title')?.toString().trim();
    if (!t) return;
    const f = fd.get('freq');
    const rec = {
      ...data, title: t, date: fd.get('date'), endDate: fd.get('endDate') >= fd.get('date') ? fd.get('endDate') : fd.get('date'), allDay: allDay.checked,
      startTime: allDay.checked ? '' : fd.get('startTime') || '', endTime: allDay.checked ? '' : fd.get('endTime') || '',
      color: fd.get('color') || EVENT_COLORS[0][0], notes: fd.get('notes')?.toString().trim() || '',
      recur: f ? { freq: f, interval: Math.max(1, parseInt(fd.get('interval'), 10) || 1), days: f === 'weekly' ? fd.getAll('dow').map(Number) : [], until: fd.get('until') || '' } : null,
    };
    try {
      if (isEdit) await DB.put('events', rec); else await DB.add('events', { ...rec, completions: {} });
      toast(isEdit ? 'Saved' : 'Event added');
      closeModal(); onSaved && onSaved();
    } catch (err) { console.error(err); toast('Could not save — please try again', 'error'); }
  });
  openModal(form);
}

// ---- page ----
const state = { view: 'month', cursor: new Date() };

function title(view, c) {
  if (view === 'month') return c.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  if (view === 'week') {
    const s = addDays(c, -c.getDay()), e = addDays(s, 6);
    return `${s.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${e.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
  }
  return c.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

// One 7-day row: day cells as backgrounds, events as continuous bars that
// span their days (clipped at the row's edges), packed into lanes.
function weekRow(events, weekStart, { month = null, today, maxLanes, header = false, rerender, goDay }) {
  const ws = dayStr(weekStart), we = dayStr(addDays(weekStart, 6));
  const occ = occurrencesBetween(events, ws, we).map((o) => ({
    ...o, a: Math.max(0, daysBetween(ws, o.s)), b: Math.min(6, daysBetween(ws, o.e)),
  }));
  occ.sort((x, y) => x.a - y.a || (y.b - y.a) - (x.b - x.a) || byTime(x.ev, y.ev));
  const laneEnds = [];
  occ.forEach((o) => {
    let l = laneEnds.findIndex((end) => end < o.a);
    if (l < 0) l = laneEnds.push(-1) - 1;
    laneEnds[l] = o.b; o.lane = l;
  });
  const shownLanes = Math.min(laneEnds.length, maxLanes);
  const hidden = Array(7).fill(0);
  occ.forEach((o) => { if (o.lane >= maxLanes) for (let i = o.a; i <= o.b; i++) hidden[i]++; });
  const moreRow = hidden.some(Boolean);
  const rows = 1 + shownLanes + (moreRow ? 1 : 0);
  const row = el('div', { class: 'cal-weekrow' + (header ? ' cal-weekrow-tall' : ''), style: `grid-template-rows: ${header ? '44px' : '26px'} repeat(${rows - 1}, auto)` });
  for (let i = 0; i < 7; i++) {
    const d = addDays(weekStart, i), ds = dayStr(d);
    row.appendChild(el('div', {
      class: 'cal-cell' + (month != null && d.getMonth() !== month ? ' other' : '') + (ds === today ? ' today' : ''),
      style: `grid-column:${i + 1};grid-row:1 / span ${rows}`, onclick: () => goDay(d),
    }, header
      ? [el('div', { class: 'cal-whead' }, [el('span', {}, DAY_NAMES[i]), el('strong', {}, String(d.getDate()))])]
      : [el('div', { class: 'cal-daynum' }, String(d.getDate()))]));
  }
  occ.filter((o) => o.lane < maxLanes).forEach((o) => {
    const ev = o.ev, color = ev.color || EVENT_COLORS[0][0], t = timeLabel(ev);
    row.appendChild(el('button', {
      type: 'button',
      class: 'cal-bar' + (ev.completions?.[o.s] ? ' done' : '') + (o.s < ws ? ' cont-l' : '') + (o.e > we ? ' cont-r' : ''),
      style: `--ev:${color};--ev-ink:${inkFor(color)};grid-column:${o.a + 1} / ${o.b + 2};grid-row:${o.lane + 2}`,
      title: ev.title, onclick: (e) => { e.stopPropagation(); openEventForm({ event: ev, onSaved: rerender }); },
    }, [t && o.s >= ws ? el('span', { class: 'cal-chip-time' }, t + ' ') : null, ev.title].filter(Boolean)));
  });
  if (moreRow) hidden.forEach((n, i) => { if (n) row.appendChild(el('div', { class: 'cal-more', style: `grid-column:${i + 1};grid-row:${rows}` }, `+${n} more`)); });
  return row;
}

export async function renderCalendar({ footer } = {}) {
  const r = document.getElementById('view-root');
  const events = await DB.getAll('events');
  const rerender = () => renderCalendar({ footer });
  const today = dayStr(new Date());
  const c = state.cursor;
  r.innerHTML = '';

  const step = (dir) => {
    if (state.view === 'month') state.cursor = new Date(c.getFullYear(), c.getMonth() + dir, 1, 12);
    else state.cursor = addDays(c, dir * (state.view === 'week' ? 7 : 1));
    rerender();
  };
  r.appendChild(el('div', { class: 'page-header' }, [
    el('div', {}, [el('h1', {}, 'Calendar'), el('p', { class: 'subtitle' }, "Today's events appear on your Inbox until completed.")]),
    el('div', { class: 'page-actions' }, [
      el('button', { class: 'btn btn-primary', onclick: () => openEventForm({ date: state.view === 'day' ? dayStr(c) : today, onSaved: rerender }) }, [el('span', { html: iconSvg('plus', 15) }), ' Add event']),
    ]),
  ]));
  r.appendChild(el('div', { class: 'cal-toolbar' }, [
    el('div', { class: 'cal-nav' }, [
      el('button', { class: 'btn btn-ghost btn-small', onclick: () => { state.cursor = new Date(); rerender(); } }, 'Today'),
      el('button', { class: 'icon-btn', 'aria-label': 'Previous', html: iconSvg('chevronLeft', 18), onclick: () => step(-1) }),
      el('button', { class: 'icon-btn', 'aria-label': 'Next', html: iconSvg('chevronRight', 18), onclick: () => step(1) }),
      el('strong', { class: 'cal-title' }, title(state.view, c)),
    ]),
    el('div', { class: 'cal-views' }, ['day', 'week', 'month'].map((v) => el('button', {
      class: 'btn btn-small ' + (state.view === v ? 'btn-primary' : 'btn-ghost'), onclick: () => { state.view = v; rerender(); },
    }, v[0].toUpperCase() + v.slice(1)))),
  ]));

  const goDay = (d) => { state.cursor = d; state.view = 'day'; rerender(); };
  // Month view: clicking a day opens the event editor for that day.
  const addOnDay = (d) => openEventForm({ date: dayStr(d), onSaved: rerender });
  if (state.view === 'month') {
    const first = new Date(c.getFullYear(), c.getMonth(), 1, 12);
    const gridStart = addDays(first, -first.getDay());
    const box = el('div', { class: 'cal-month' }, DAY_NAMES.map((n) => el('div', { class: 'cal-dow' }, n)));
    for (let w = 0; w < 6; w++) box.appendChild(weekRow(events, addDays(gridStart, w * 7), { month: c.getMonth(), today, maxLanes: 3, rerender, goDay: addOnDay }));
    r.appendChild(box);
  } else if (state.view === 'week') {
    r.appendChild(weekRow(events, addDays(c, -c.getDay()), { today, maxLanes: 99, header: true, rerender, goDay }));
  } else {
    const ds = dayStr(c);
    const list = occurrencesOn(events, ds);
    const box = el('div', { class: 'list' });
    if (!list.length) box.appendChild(el('div', { class: 'empty-state' }, 'No events this day.'));
    const fmt = (x) => parseDay(x).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    list.forEach(({ ev, s: st, e }) => {
      const done = !!ev.completions?.[st];
      box.appendChild(el('div', { class: 'item-row cal-day-row', style: `--ev:${ev.color || EVENT_COLORS[0][0]}` }, [
        el('input', { type: 'checkbox', checked: done, onchange: async (x) => { await toggleComplete(ev, st, x.target.checked); rerender(); } }),
        el('div', { class: 'item-main' }, [
          el('div', { class: 'item-title' + (done ? ' cal-struck' : '') }, ev.title),
          el('div', { class: 'item-meta' }, [e > st ? `${fmt(st)} – ${fmt(e)}` + (timeLabel(ev) ? ' · ' + timeLabel(ev) : '') : timeLabel(ev) || 'All day', ev.recur ? ' · repeats ' + ev.recur.freq : ''].join('')),
          ev.notes ? el('div', { class: 'item-notes' }, ev.notes) : null,
        ].filter(Boolean)),
        el('div', { class: 'item-actions' }, [el('button', { class: 'icon-btn', title: 'Edit', html: iconSvg('edit', 16), onclick: () => openEventForm({ event: ev, onSaved: rerender }) })]),
      ]));
    });
    r.appendChild(box);
  }
  if (footer) { const f = await footer(); if (f) r.appendChild(f); }
}
