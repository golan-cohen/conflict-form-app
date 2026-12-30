// Case list: one entry per case number, kept only on this phone (IndexedDB "coi-cases").
// Details are read from the appointment letter when a PDF is processed; Nicole updates the tracking herself.
import { DEADLINE_FROM, dueDate } from './cases.mjs';
import * as hist from './history.js';
import * as nav from './nav.js';

const DB = 'coi-cases', STORE = 'cases';
const $ = id => document.getElementById(id);

export const STATUS = {
  new: { label: 'חדש', hint: 'התקבל המינוי' },
  hold: { label: 'בהמתנה', hint: 'הטופס נשלח, מחכים לפניית עורכי הדין' },
  process: { label: 'בתהליך', hint: 'עורכי הדין פנו' },
  done: { label: 'הסתיים', hint: 'חוות הדעת הוגשה' },
};
const OPINION = { none: 'טרם התחילה', writing: 'בכתיבה', nearly: 'לקראת סיום', done: 'הסתיימה' };
const ROLE = { pl: 'תובעים', def: 'נתבעים', third: "צד ג'" };
const FILTERS = [['active', 'פעילים'], ['new', 'חדשים'], ['hold', 'בהמתנה'], ['process', 'בתהליך'], ['done', 'הסתיימו'], ['all', 'הכל']];

// ---------- storage ----------
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'caseNo' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function run(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(STORE, mode); const st = t.objectStore(STORE);
    const r = fn(st); let out;
    if (r && 'onsuccess' in r) r.onsuccess = () => { out = r.result; };
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error);
  });
}
const getCase = caseNo => run('readonly', st => st.get(caseNo));
const allCases = () => run('readonly', st => st.getAll());
const putCase = c => run('readwrite', st => st.put({ ...c, updated: Date.now() }));
const delCase = caseNo => run('readwrite', st => st.delete(caseNo));

const blank = caseNo => ({
  caseNo, title: '', court: '', judge: '', apptDate: '', decisionDate: '',
  deadline: { date: '', days: '', from: '', text: '' }, status: 'new',
  roles: ['pl', 'def'], names: {}, payers: ['pl', 'def'],
  material: {}, paid: {}, exam: { date: '', time: '' }, opinion: 'none', notes: '', created: Date.now(),
});

// From a processed appointment PDF: create the case, or fill in only what is still empty.
export async function upsertFromPdf(parsed, parties) {
  if (!parsed.caseNo) return;
  const old = await getCase(parsed.caseNo);
  const c = old || blank(parsed.caseNo);
  for (const k of ['title', 'court', 'judge', 'apptDate', 'decisionDate']) if (!c[k] && parsed[k]) c[k] = parsed[k];
  if (!c.deadline.date && !c.deadline.days && (parsed.deadline.date || parsed.deadline.days)) c.deadline = parsed.deadline;
  if (parties) {
    c.roles = ['pl', 'def', ...(parties.third.length ? ['third'] : [])];
    for (const r of c.roles) if (!c.names[r] && parties[r]?.length) c.names[r] = parties[r].join(', ');
  }
  await putCase(c);
}
export async function setPayers(caseNo, payers) {
  const c = caseNo && await getCase(caseNo); if (!c) return;
  if (String(c.payers) !== String(payers)) { c.payers = payers; await putCase(c); }
}
// Sharing moves a case forward: form sent -> waiting for the lawyers; demands sent -> in process.
export async function onShared(caseNo, kind) {
  const c = caseNo && await getCase(caseNo); if (!c) return;
  if (kind === 'form' && c.status === 'new') { c.status = 'hold'; await putCase(c); }
  if (kind === 'demand' && (c.status === 'new' || c.status === 'hold')) { c.status = 'process'; await putCase(c); }
}

// ---------- helpers ----------
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.filter(k => k != null)); return e; };
const today = () => new Date().toISOString().slice(0, 10);
const fmt = iso => { if (!iso) return ''; const [y, m, d] = iso.split('-'); return `${+d}.${+m}.${y.slice(2)}`; };
const daysTo = iso => Math.round((new Date(iso + 'T12:00:00') - new Date(today() + 'T12:00:00')) / 864e5);
const ltr = s => '⁦' + s + '⁩';

function dueInfo(c) {
  const d = dueDate(c);
  if (d) {
    const n = daysTo(d);
    const left = n < 0 ? `באיחור של ${-n} ימים` : n === 0 ? 'היום' : `עוד ${n} ימים`;
    return { text: `הגשה עד ${ltr(fmt(d))} · ${left}`, cls: c.status === 'done' ? '' : n < 7 ? 'late' : n < 21 ? 'soon' : '' };
  }
  if (c.deadline?.days) return { text: `הגשה תוך ${c.deadline.days} ימים ${DEADLINE_FROM[c.deadline.from] || ''} (טרם ידוע)`, cls: '' };
  return { text: 'אין מועד הגשה', cls: 'none' };
}
// "שכ"ט: ✓ תובעים ✗ נתבעים" - who already did it, and who not yet
const whoTag = (label, obj, roles) => el('span', { className: 'who' }, label + ':',
  ...roles.map(r => el('b', { className: obj?.[r]?.on ? 'yes' : 'no', textContent: (obj?.[r]?.on ? '✓ ' : '✗ ') + ROLE[r] })));

// ---------- list ----------
let filter = 'active', current = null, rendering = false;

let hooks = {};
export function initCases(h) {
  hooks = h || {};
  $('histSearch').addEventListener('input', renderList);
}

// Keep the appointment letter with its case (one per case; a new upload replaces it).
export async function saveAppointment(caseNo, bytes) {
  if (!caseNo) return;
  await hist.saveItem({ id: 'appt-' + caseNo, cat: 'appt', caseNo, name: `כתב מינוי ${caseNo}.pdf`, date: Date.now(), bytes });
}

export async function showList() {
  current = null;
  $('caseView').hidden = true; $('histEditor').hidden = true; $('histListWrap').hidden = false;
  await renderList();
}

async function syncFromFiles() {
  // cases for files made before the case list existed; fill their details from what was saved
  const items = await hist.allItems();
  const cases = new Map((await allCases()).map(c => [c.caseNo, c]));
  for (const it of items) if (it.caseNo && !cases.has(it.caseNo)) { const c = { ...blank(it.caseNo), created: it.date }; cases.set(it.caseNo, c); await putCase(c); }
  if (!hooks.parsePdf) return items;
  for (const c of cases.values()) {
    if (c.title && c.court && c.filledFrom === 'appt') continue;
    const mine = items.filter(it => it.caseNo === c.caseNo);
    const src = mine.find(it => it.cat === 'appt') || mine.find(it => it.cat === 'form' && it.edit?.base);
    if (!src) continue;
    const kind = src.cat === 'appt' ? 'appt' : 'form';
    if (c.filledFrom === kind || c.filledFrom === 'appt') continue;
    try {
      const { parsed, parties } = await hooks.parsePdf(src.cat === 'appt' ? src.bytes : src.edit.base, c.caseNo);
      await upsertFromPdf({ ...parsed, caseNo: c.caseNo }, parties);
      const nc = await getCase(c.caseNo); nc.filledFrom = kind;
      const dp = [...new Set(mine.filter(it => it.cat === 'demand' && it.edit?.party).map(it => it.edit.party))];
      if (dp.length) nc.payers = ['pl', 'def', 'third'].filter(r => dp.includes(r));
      await putCase(nc);
    } catch (e) { console.error(e); }
  }
  return items;
}

async function renderList() {
  if (rendering) return; rendering = true;
  try {
    await syncFromFiles();
    const q = $('histSearch').value.trim().replace(/\s+/g, ' ');
    const cases = await allCases();
    const chips = $('statusChips'); chips.innerHTML = '';
    for (const [k, label] of FILTERS) {
      const n = cases.filter(c => k === 'all' || (k === 'active' ? c.status !== 'done' : c.status === k)).length;
      const b = el('button', { type: 'button', className: 'chip' + (filter === k ? ' on' : ''), textContent: `${label} ${n}` });
      b.addEventListener('click', () => { filter = k; renderList(); });
      chips.append(b);
    }
    const shown = cases
      .filter(c => filter === 'all' || (filter === 'active' ? c.status !== 'done' : c.status === filter))
      .filter(c => !q || c.caseNo.includes(q.replace(/\s/g, '')) || (c.title || '').includes(q) || (c.court || '').includes(q))
      .sort((a, b) => (a.status === 'done') - (b.status === 'done') || (dueDate(a) || '9999').localeCompare(dueDate(b) || '9999') || b.created - a.created);
    const list = $('histList'); list.innerHTML = '';
    $('histEmpty').hidden = shown.length > 0;
    for (const c of shown) {
      const due = dueInfo(c);
      const b = el('button', { type: 'button', className: 'case-card' },
        el('span', { className: 'case-top' },
          el('span', { className: 'case-title' }, el('span', { className: 'folder' }), el('bdi', { textContent: c.caseNo })),
          el('span', { className: 'pill st-' + c.status, textContent: STATUS[c.status].label })),
        c.title ? el('span', { className: 'case-name', textContent: c.title }) : null,
        el('span', { className: 'case-due ' + due.cls, textContent: due.text }),
        el('span', { className: 'case-prog' },
          whoTag('חומר רפואי', c.material, c.roles),
          whoTag('שכ"ט', c.paid, c.payers),
          el('span', { textContent: c.exam?.date ? `בדיקה ${ltr(fmt(c.exam.date))}${c.exam.time ? ' ' + c.exam.time : ''}` : 'בדיקה: טרם נקבעה' }),
          el('span', { textContent: `חוו"ד: ${OPINION[c.opinion] || OPINION.none}` })));
      b.addEventListener('click', () => nav.go({ v: 'case', caseNo: c.caseNo }));
      list.append(b);
    }
  } finally { rendering = false; }
}

// ---------- one case ----------
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  $('caseSaved').textContent = '';
  saveTimer = setTimeout(async () => { if (current) { await putCase(current); $('caseSaved').textContent = 'נשמר'; } }, 400);
}

function input(label, value, onInput, type = 'text', extra = {}) {
  const i = el('input', { type, value: value || '', autocomplete: 'off', ...extra });
  i.addEventListener('input', () => { onInput(i.value); saveSoon(); });
  return el('label', {}, label, i);
}
function pills(options, value, onPick) {
  const wrap = el('div', { className: 'seg' });
  for (const [k, label] of Object.entries(options)) {
    const b = el('button', { type: 'button', className: k === value ? 'on' : '', textContent: typeof label === 'string' ? label : label.label });
    b.addEventListener('click', () => { for (const x of wrap.children) x.classList.toggle('on', x === b); onPick(k); saveSoon(); });
    wrap.append(b);
  }
  return wrap;
}
// per-party checkbox with the date it was ticked
function partyChecks(obj, roles, names, onChange) {
  const wrap = el('div', { className: 'checks' });
  for (const r of roles) {
    const st = obj[r] || { on: false, date: '' };
    const cb = el('input', { type: 'checkbox', checked: !!st.on });
    const date = el('input', { type: 'date', value: st.date || '', hidden: !st.on });
    const lab = el('label', { className: 'check' }, cb, el('span', {}, el('strong', { textContent: ROLE[r] }), names[r] ? el('span', { className: 'note', textContent: ' ' + names[r] }) : null));
    cb.addEventListener('change', () => { st.on = cb.checked; if (cb.checked && !st.date) st.date = today(); date.value = st.date; date.hidden = !cb.checked; obj[r] = st; onChange(); saveSoon(); });
    date.addEventListener('input', () => { st.date = date.value; obj[r] = st; onChange(); saveSoon(); });
    wrap.append(el('div', { className: 'party-row' }, lab, date));
  }
  return wrap;
}

export async function openCase(caseNo) {
  const c = await getCase(caseNo); if (!c) return;
  current = c;
  $('histListWrap').hidden = true; $('histEditor').hidden = true; $('caseView').hidden = false;
  const v = $('caseBody'); v.innerHTML = '';
  $('caseHead').textContent = 'תיק ' + ltr(c.caseNo);
  $('caseSaved').textContent = '';
  const dueLine = el('p', { className: 'case-due' });
  const refreshDue = () => { const d = dueInfo(c); dueLine.className = 'case-due ' + d.cls; dueLine.textContent = d.text; };

  v.append(el('div', { className: 'card' }, el('h3', { textContent: 'סטטוס' }),
    pills(STATUS, c.status, k => { c.status = k; }),
    el('p', { className: 'note', textContent: Object.values(STATUS).map(s => `${s.label}: ${s.hint}`).join(' · ') })));

  const fromSel = el('select');
  fromSel.append(el('option', { value: '', textContent: 'ממתי? (לא צוין)', selected: !c.deadline.from }));
  for (const [k, label] of Object.entries(DEADLINE_FROM)) fromSel.append(el('option', { value: k, textContent: label, selected: c.deadline.from === k }));
  fromSel.addEventListener('change', () => { c.deadline.from = fromSel.value; refreshDue(); saveSoon(); });
  v.append(el('div', { className: 'card' }, el('h3', { textContent: 'פרטי התיק' }),
    input('שם התיק', c.title, x => { c.title = x; }, 'text', { placeholder: "התובע נ' הנתבע" }),
    input('בית משפט', c.court, x => { c.court = x; }),
    input('שופט/ת', c.judge, x => { c.judge = x; }),
    input('תאריך קבלת המינוי', c.apptDate, x => { c.apptDate = x; refreshDue(); }, 'date')));

  v.append(el('div', { className: 'card' }, el('h3', { textContent: 'מועד הגשת חוות הדעת' }),
    dueLine,
    input('תאריך מדויק (אם נקבע)', c.deadline.date, x => { c.deadline.date = x; refreshDue(); }, 'date'),
    el('div', { className: 'rule' },
      el('span', { textContent: 'או תוך' }),
      (() => { const i = el('input', { type: 'text', inputMode: 'numeric', value: c.deadline.days || '', className: 'days' });
        i.addEventListener('input', () => { c.deadline.days = i.value.replace(/\D/g, ''); if (!c.deadline.from) c.deadline.from = fromSel.value; refreshDue(); saveSoon(); }); return i; })(),
      el('span', { textContent: 'ימים' }), fromSel),
    c.deadline.text ? el('p', { className: 'note quote', textContent: `לפי ההחלטה: "${c.deadline.text}"` }) : null));
  refreshDue();

  v.append(el('div', { className: 'card' }, el('h3', { textContent: 'חומר רפואי התקבל מ:' }),
    partyChecks(c.material, c.roles, c.names, refreshDue)));
  v.append(el('div', { className: 'card' }, el('h3', { textContent: 'שכר טרחה שולם על ידי:' }),
    partyChecks(c.paid, c.payers, c.names, refreshDue)));
  v.append(el('div', { className: 'card' }, el('h3', { textContent: 'מועד בדיקה' }),
    el('div', { className: 'two' },
      input('תאריך', c.exam.date, x => { c.exam.date = x; refreshDue(); }, 'date'),
      input('שעה', c.exam.time, x => { c.exam.time = x; }, 'time'))));
  v.append(el('div', { className: 'card' }, el('h3', { textContent: 'חוות הדעת' }),
    pills(OPINION, c.opinion, k => { c.opinion = k; })));
  const notes = el('textarea', { rows: 3, value: c.notes || '' });
  notes.addEventListener('input', () => { c.notes = notes.value; saveSoon(); });
  v.append(el('div', { className: 'card' }, el('h3', { textContent: 'הערות' }), notes));

  const files = (await hist.allItems()).filter(it => it.caseNo === c.caseNo).sort((a, b) => (b.cat === 'appt') - (a.cat === 'appt') || b.date - a.date);
  const fl = el('div', { className: 'card' }, el('h3', { textContent: 'קבצים' }));
  if (!files.some(it => it.cat === 'appt') && hooks.parsePdf) {
    const pick = el('input', { type: 'file', accept: 'application/pdf', hidden: true });
    const lab = el('label', { className: 'filebtn' }, 'הוספת כתב המינוי', pick);
    pick.addEventListener('change', async () => {
      const f = pick.files[0]; if (!f) return;
      const bytes = new Uint8Array(await f.arrayBuffer());
      try {
        const { parsed, parties } = await hooks.parsePdf(bytes, c.caseNo);
        await flushCase();
        await upsertFromPdf({ ...parsed, caseNo: c.caseNo }, parties);
        await saveAppointment(c.caseNo, bytes);
        const nc = await getCase(c.caseNo); nc.filledFrom = 'appt'; await putCase(nc);
        await openCase(c.caseNo);
      } catch (e) { alert('לא הצלחתי לקרוא את הקובץ: ' + e.message); }
    });
    fl.append(el('p', { className: 'note', textContent: 'כתב המינוי לא נשמר לתיק הזה. אפשר להוסיף אותו, והפרטים החסרים יושלמו ממנו.' }), lab);
  }
  if (!files.length) fl.append(el('p', { className: 'note', textContent: 'אין קבצים לתיק הזה.' }));
  for (const it of files) {
    const b = el('button', { type: 'button', className: 'hist-item' },
      el('span', { className: 'hist-name', textContent: hist.itemLabel(it) }),
      el('span', { className: 'note', textContent: `${hist.fmtDate(it.date)} · ${hist.fmtTime(it.date)}` }));
    b.addEventListener('click', () => nav.go({ v: 'file', id: it.id }));
    fl.append(b);
  }
  v.append(fl);
  const del = el('button', { type: 'button', className: 'danger wide', textContent: 'מחיקת התיק מהרשימה' });
  del.addEventListener('click', async () => {
    if (!confirm('למחוק את התיק מהרשימה? הקבצים שלו יימחקו גם הם.')) return;
    for (const it of files) await hist.deleteItem(it.id);
    await delCase(c.caseNo); current = null; nav.back();
  });
  v.append(del);
  window.scrollTo({ top: 0 });
}

// back from a file to the case it belongs to
export async function backToCase() {
  if (current) await openCase(current.caseNo); else await showList();
}
export const flushCase = async () => { if (current) { clearTimeout(saveTimer); await putCase(current); } };
