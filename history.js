// History of every PDF the app produced, kept only on this phone (IndexedDB "coi-history").
// Items: { id, cat: 'form' | 'demand', caseNo, name, date, bytes, edit: {...} }
// edit holds what is needed to re-make the file after a manual change.

import { demandEditor, parseSentence, sentenceOf } from './demandEditor.js';

const DB = 'coi-history', STORE = 'items';
const CAT_LABEL = { form: 'טופס ניגוד עניינים', demand: 'דרישת תשלום', appt: 'כתב מינוי', notice: 'הודעה מטעם המומחית' };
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
export async function allItems() { return tx('readonly', st => req(st.getAll())); }
async function getItem(id) { return tx('readonly', st => req(st.get(id))); }

// ---------- UI ----------
let hooks = null; // { regenerate(item, edits) -> {bytes, name, caseNo, edit}, share(list), preview(bytes, canvas) }
let editing = null;

export function initHistory(h) {
  hooks = h;
  $('btnHistBack').addEventListener('click', () => { editing = null; $('histEditor').hidden = true; hooks.back(); });
  $('btnHistSave').addEventListener('click', saveEdits);
  $('btnHistShare').addEventListener('click', async () => { const it = editing && await getItem(editing.id); if (it) hooks.share([it]); });
  $('btnHistDelete').addEventListener('click', async () => {
    if (!editing) return;
    await deleteItem(editing.id); editing = null;
    $('histEditor').hidden = true; hooks.back();
  });
}


export const fmtDate = ms => new Date(ms).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' });
export const fmtTime = ms => new Date(ms).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });

export const itemLabel = it => it.cat !== 'demand' ? CAT_LABEL[it.cat] || it.name
  : 'דרישת תשלום ' + (it.name.match(/דרישת תשלום (.+?) [\d-]+\.pdf$/)?.[1] || '');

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
      await hooks.preview(upd.bytes, $('histPreview'), editing.cat === 'demand' ? 2 : (editing.page || 0));
      $('histMsg').textContent = 'יש שינויים שלא נשמרו.';
    } catch (e) { $('histMsg').textContent = 'שגיאה: ' + e.message; }
  }, 300);
}

export async function openEditor(id) {
  const it = await getItem(id); if (!it) return;
  editing = it; edits = {};
  $('histEditor').hidden = false;
  $('histTitle').textContent = itemLabel(it);
  $('histSub').textContent = 'תיק \u2066' + (it.caseNo || '') + '\u2069';
  $('histMsg').textContent = '';
  const f = $('histFields'); f.innerHTML = '';
  $('btnHistSave').hidden = it.cat === 'appt';
  const isNotice = it.cat === 'notice', wordNotice = isNotice && /\.docx$/i.test(it.name);
  $('histNotice').hidden = !wordNotice;
  hooks.zoom($('histPreview')).hidden = wordNotice;
  if (it.cat === 'appt') {
    // the original appointment letter: view and share only
  } else if (isNotice) {
    f.append(field('בית משפט', 'court', it.edit.court), field('שופט/ת (כפי שיופיע בכותרת)', 'judge', it.edit.judge), field("בגוף המכתב: \"לידיעת כב' ...\"", 'judgeShort', it.edit.judgeShort));
    edits = { court: it.edit.court, judge: it.edit.judge, judgeShort: it.edit.judgeShort };
    for (const i of f.querySelectorAll('[data-key]')) i.addEventListener('input', () => {
      edits[i.dataset.key] = i.value.trim();
      if (i.dataset.key === 'judge') { edits.judgeShort = hooks.judgeTitle(edits.judge); f.querySelector('[data-key=judgeShort]').value = edits.judgeShort; }
      if (wordNotice) { hooks.noticePreview($('histNotice'), { ...it.edit, ...edits }); $('histMsg').textContent = 'יש שינויים שלא נשמרו.'; } else livePreview();
    });
    if (wordNotice) { hooks.noticePreview($('histNotice'), it.edit); return; }
  } else if (it.cat === 'form') {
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
  await hooks.preview(it.bytes, $('histPreview'), it.cat === 'demand' ? 2 : (it.page || 0));
}

async function saveEdits() {
  if (!editing) return;
  $('histMsg').textContent = 'שומר…';
  try {
    const upd = await hooks.regenerate(editing, edits);
    const item = { ...editing, ...upd, date: Date.now() }; // replaces the old file
    await saveItem(item); editing = item;
    $('histTitle').textContent = itemLabel(item); $('histSub').textContent = 'תיק \u2066' + (item.caseNo || '') + '\u2069';
    if (/\.docx$/i.test(item.name)) hooks.noticePreview($('histNotice'), item.edit); else await hooks.preview(item.bytes, $('histPreview'), item.cat === 'demand' ? 2 : (item.page || 0));
    $('histMsg').textContent = 'נשמר. הקובץ החדש החליף את הקודם.';
    hooks.share([item]);
  } catch (e) {
    console.error(e); $('histMsg').textContent = 'שגיאה: ' + e.message;
  }
}
