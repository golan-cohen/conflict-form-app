// History of every PDF the app produced, kept only on this phone (IndexedDB "coi-history").
// Items: { id, cat: 'form' | 'demand', caseNo, name, date, bytes, edit: {...} }
// edit holds what is needed to re-make the file after a manual change.

import { demandEditor, parseSentence, sentenceOf } from './demandEditor.js';

const DB = 'coi-history', STORE = 'items';
const CAT_LABEL = { form: 'טופס ניגוד עניינים', demand: 'דרישת תשלום' };
const $ = id => document.getElementById(id);

function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(STORE, mode); const st = t.objectStore(STORE);
    let out; Promise.resolve(fn(st)).then(v => { out = v; });
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error);
  });
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
export async function saveItem(item) { await tx('readwrite', st => st.put(item)); }
export async function deleteItem(id) { await tx('readwrite', st => st.delete(id)); }
async function allItems() { return tx('readonly', st => req(st.getAll())); }
async function getItem(id) { return tx('readonly', st => req(st.get(id))); }

// ---------- UI ----------
let hooks = null; // { regenerate(item, edits) -> {bytes, name, caseNo, edit}, share(list), preview(bytes, canvas) }
let editing = null;

export function initHistory(h) {
  hooks = h;
  $('histSearch').addEventListener('input', renderList);
  $('histCat').addEventListener('change', renderList);
  $('btnHistBack').addEventListener('click', () => { editing = null; $('histEditor').hidden = true; $('histListWrap').hidden = false; renderList(); });
  $('btnHistSave').addEventListener('click', saveEdits);
  $('btnHistShare').addEventListener('click', async () => { const it = editing && await getItem(editing.id); if (it) hooks.share([it]); });
  $('btnHistDelete').addEventListener('click', async () => {
    if (!editing) return;
    await deleteItem(editing.id); editing = null;
    $('histEditor').hidden = true; $('histListWrap').hidden = false; renderList();
  });
}

export async function refreshHistory() {
  if (!$('viewHistory').hidden) await renderList();
}

const fmtDate = ms => new Date(ms).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' });
const fmtTime = ms => new Date(ms).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });

const openCases = new Set(); // folders the user opened stay open while editing
const itemLabel = it => it.cat === 'form' ? CAT_LABEL.form
  : 'דרישת תשלום ' + (it.name.match(/דרישת תשלום (.+?) [\d-]+\.pdf$/)?.[1] || '');

// One folder per case number, newest case first; inside, that case's files, newest first.
async function renderList() {
  const q = $('histSearch').value.replace(/\s/g, '');
  const cat = $('histCat').value;
  const items = (await allItems())
    .filter(it => (!cat || it.cat === cat) && (!q || (it.caseNo || '').includes(q) || it.name.replace(/\s/g, '').includes(q)))
    .sort((a, b) => b.date - a.date);
  const list = $('histList'); list.innerHTML = '';
  $('histEmpty').hidden = items.length > 0;
  const cases = new Map();
  for (const it of items) { const k = it.caseNo || 'ללא מספר תיק'; if (!cases.has(k)) cases.set(k, []); cases.get(k).push(it); }
  for (const [caseNo, its] of cases) {
    const det = document.createElement('details'); det.className = 'grp case';
    det.open = !!q || openCases.has(caseNo) || cases.size === 1;
    det.addEventListener('toggle', () => { det.open ? openCases.add(caseNo) : openCases.delete(caseNo); });
    const sum = document.createElement('summary');
    const ttl = document.createElement('span'); ttl.className = 'case-title';
    const ic = document.createElement('span'); ic.className = 'folder'; ic.setAttribute('aria-hidden', 'true');
    const num = document.createElement('bdi'); num.textContent = caseNo;
    ttl.append(ic, 'תיק ', num);
    const meta = document.createElement('span'); meta.className = 'note case-meta';
    meta.textContent = `${its.length} ${its.length === 1 ? 'קובץ' : 'קבצים'} · ${fmtDate(its[0].date)}`;
    sum.append(ttl, meta); det.append(sum);
    for (const it of its) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'hist-item';
      const t = document.createElement('span'); t.className = 'hist-name'; t.textContent = itemLabel(it);
      const m = document.createElement('span'); m.className = 'note'; m.textContent = `${fmtDate(it.date)} · ${fmtTime(it.date)}`;
      b.append(t, m);
      b.addEventListener('click', () => openEditor(it.id));
      det.append(b);
    }
    list.append(det);
  }
}

function field(label, key, value, multiline) {
  const l = document.createElement('label'); l.textContent = label;
  const i = document.createElement(multiline ? 'textarea' : 'input');
  i.value = value || ''; i.dataset.key = key; i.autocomplete = 'off';
  if (multiline) i.rows = 3;
  l.append(i); return l;
}

let edits = {}, liveTimer = null;
function livePreview() {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(async () => {
    if (!editing) return;
    try {
      const upd = await hooks.regenerate(editing, edits);
      await hooks.preview(upd.bytes, $('histPreview'), editing.cat === 'demand' ? 2 : 0);
      $('histMsg').textContent = 'יש שינויים שלא נשמרו.';
    } catch (e) { $('histMsg').textContent = 'שגיאה: ' + e.message; }
  }, 300);
}

async function openEditor(id) {
  const it = await getItem(id); if (!it) return;
  editing = it; edits = {};
  $('histListWrap').hidden = true; $('histEditor').hidden = false;
  $('histTitle').textContent = itemLabel(it);
  $('histSub').textContent = 'תיק \u2066' + (it.caseNo || '') + '\u2069';
  $('histMsg').textContent = '';
  const f = $('histFields'); f.innerHTML = '';
  if (it.cat === 'form') {
    f.append(field('מספר תיק', 'caseNo', it.caseNo), field('שם', 'name', it.edit.name), field('מספר זהות', 'id', it.edit.id));
    for (const i of f.querySelectorAll('[data-key]')) {
      edits[i.dataset.key] = i.value.trim();
      i.addEventListener('input', () => { edits[i.dataset.key] = i.value.trim(); livePreview(); });
    }
  } else {
    const parsed = parseSentence(it.edit.sentence) || {};
    const state = { party: it.edit.party, who: it.edit.who || parsed.who || '', share: it.edit.share || parsed.share || '', amount: it.edit.amount || parsed.amount || '' };
    edits = { ...state };
    demandEditor({ container: f, state, ...hooks.demandOpts(), onChange: st => { edits = { ...st }; livePreview(); } });
  }
  hooks.zoom($('histPreview'));
  await hooks.preview(it.bytes, $('histPreview'), it.cat === 'demand' ? 2 : 0);
}

async function saveEdits() {
  if (!editing) return;
  $('histMsg').textContent = 'שומר…';
  try {
    const upd = await hooks.regenerate(editing, edits);
    const item = { ...editing, ...upd, date: Date.now() }; // replaces the old file
    await saveItem(item); editing = item;
    $('histTitle').textContent = itemLabel(item); $('histSub').textContent = 'תיק \u2066' + (item.caseNo || '') + '\u2069';
    await hooks.preview(item.bytes, $('histPreview'), item.cat === 'demand' ? 2 : 0);
    $('histMsg').textContent = 'נשמר. הקובץ החדש החליף את הקודם.';
    hooks.share([item]);
  } catch (e) {
    console.error(e); $('histMsg').textContent = 'שגיאה: ' + e.message;
  }
}
