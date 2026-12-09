// Quick Reference: small named lists (e.g. "Books I'm reading") for things
// you want to keep track of at a glance that aren't actions or projects.
// Record: { id, title, items: [{ id, text, done }] } in the 'quickLists' store.
import { DB } from '../db.js';
import { el, toast, uid } from '../utils.js';
import { openModal, closeModal, confirmModal } from '../modal.js';
import { iconSvg } from '../icons.js';

function openListForm({ list = null, onSaved }) {
  const title = el('input', { type: 'text', name: 'title', value: list?.title || '', required: true, placeholder: 'e.g. Books I\'m reading' });
  const form = el('form', { class: 'form' }, [
    el('h3', {}, list ? 'Rename list' : 'New list'),
    el('label', { class: 'field' }, [el('span', {}, 'List name'), title]),
    el('div', { class: 'form-actions' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', onclick: closeModal }, 'Cancel'),
      el('button', { type: 'submit', class: 'btn btn-primary' }, list ? 'Save' : 'Create'),
    ]),
  ]);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const t = title.value.trim();
    if (!t) return;
    try {
      if (list) await DB.put('quickLists', { ...list, title: t });
      else await DB.add('quickLists', { title: t, items: [], order: Date.now() });
      closeModal(); onSaved && onSaved();
    } catch (err) { console.error(err); toast('Could not save — please try again', 'error'); }
  });
  openModal(form);
  requestAnimationFrame(() => title.focus({ preventScroll: true }));
}

function openItemEdit(text, onSave) {
  const input = el('input', { type: 'text', name: 'text', value: text, required: true });
  const form = el('form', { class: 'form' }, [
    el('h3', {}, 'Edit item'),
    el('label', { class: 'field' }, [el('span', {}, 'Item'), input]),
    el('div', { class: 'form-actions' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', onclick: closeModal }, 'Cancel'),
      el('button', { type: 'submit', class: 'btn btn-primary' }, 'Save'),
    ]),
  ]);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const t = input.value.trim();
    if (!t) return;
    closeModal();
    await onSave(t);
  });
  openModal(form);
  requestAnimationFrame(() => input.focus({ preventScroll: true }));
}

function listCard(list, rerender) {
  const save = async (items) => { await DB.put('quickLists', { ...list, items }); rerender(); };
  const items = list.items || [];

  const addInput = el('input', { type: 'text', class: 'search-box', placeholder: 'Add an item…', 'aria-label': 'Add an item to ' + list.title });
  const addForm = el('form', { class: 'quicklist-add' }, [addInput, el('button', { type: 'submit', class: 'btn btn-small btn-primary' }, 'Add')]);
  addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = addInput.value.trim();
    if (!text) return;
    await save([...items, { id: uid(), text, done: false }]);
  });

  const rows = items.map((it) => el('div', { class: 'item-row' + (it.done ? ' completed' : '') }, [
    el('input', { type: 'checkbox', checked: !!it.done, onchange: (e) => save(items.map((x) => (x.id === it.id ? { ...x, done: e.target.checked } : x))) }),
    el('div', { class: 'item-main' }, [el('div', { class: 'item-title' }, it.text)]),
    el('div', { class: 'item-actions' }, [
      el('button', { class: 'icon-btn', title: 'Edit item', html: iconSvg('edit', 16), onclick: () => openItemEdit(it.text, (t) => save(items.map((x) => (x.id === it.id ? { ...x, text: t } : x)))) }),
      el('button', { class: 'icon-btn', title: 'Remove item', html: iconSvg('trash', 16), onclick: () => save(items.filter((x) => x.id !== it.id)) }),
    ]),
  ]));

  return el('section', { class: 'quicklist-card' }, [
    el('div', { class: 'section-group-heading' }, [
      el('h3', {}, `${list.title} (${items.filter((i) => !i.done).length})`),
      el('div', { class: 'item-actions' }, [
        el('button', { class: 'icon-btn', title: 'Rename list', html: iconSvg('edit', 16), onclick: () => openListForm({ list, onSaved: rerender }) }),
        el('button', { class: 'icon-btn', title: 'Delete list', html: iconSvg('trash', 16), onclick: async () => {
          if (!(await confirmModal(`Delete the list "${list.title}" and its ${items.length} item${items.length === 1 ? '' : 's'}?`))) return;
          await DB.remove('quickLists', list.id); rerender();
        } }),
      ]),
    ]),
    rows.length ? el('div', { class: 'list' }, rows) : el('div', { class: 'empty-state' }, 'Nothing here yet.'),
    addForm,
  ]);
}

export async function renderQuickReference() {
  const r = document.getElementById('view-root');
  const lists = (await DB.getAll('quickLists')).sort((a, b) => (a.order || 0) - (b.order || 0));
  const rerender = () => renderQuickReference();
  r.innerHTML = '';
  r.appendChild(el('div', { class: 'page-header' }, [
    el('div', {}, [el('h1', {}, 'Quick Reference'), el('p', { class: 'subtitle' }, "Short lists to keep handy — books you're reading, movies to watch, and so on.")]),
    el('div', { class: 'page-actions' }, [
      el('button', { class: 'btn btn-primary', onclick: () => openListForm({ onSaved: rerender }) }, [el('span', { html: iconSvg('plus', 15) }), ' New list']),
    ]),
  ]));
  if (!lists.length) r.appendChild(el('div', { class: 'empty-state' }, 'No lists yet. Create one, e.g. "Books I\'m reading".'));
  lists.forEach((l) => r.appendChild(listCard(l, rerender)));
}
