// Case details read from the court's appointment letter + decision (pure; used by the case list).
import { smartText, parseParties } from './pay.mjs';

const HEB_MONTHS = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];

// drop margin line numbers (a lone 1-2 digit token far from the rest of its line)
function noMargin(l) {
  let toks = [...l.toks].sort((a, b) => b.x - a.x);
  if (toks.length > 1 && /^\d{1,2}$/.test(toks[0].str) && toks[0].x - (toks[1].x + toks[1].w) > 12) toks = toks.slice(1);
  const n = toks.length;
  if (n > 1 && /^\d{1,2}$/.test(toks[n - 1].str) && toks[n - 2].x - (toks[n - 1].x + toks[n - 1].w) > 12) toks = toks.slice(0, -1);
  return { ...l, toks };
}
// OCR of scanned letters detaches the geresh: "כב 'השופט" -> "כב' השופט"
const clean = s => s.replace(/(^|\s)(כב|נ|ואח)\s+['׳]\s*(?=[א-ת])/g, "$1$2' ").replace(/[‎‏‪-‮⁦-⁩]/g, '').replace(/\s+/g, ' ').trim();

// "17/11/2026", "10.9.26", "17.1.27" -> "2026-11-17"
export function parseNumDate(s) {
  const m = s && s.match(/(\d{1,2})\s*[./]\s*(\d{1,2})\s*[./]\s*(\d{2,4})/);
  if (!m) return '';
  let [, d, mo, y] = m.map(Number);
  if (y < 100) y += 2000;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return '';
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function parseHebDate(s) {
  const m = s.match(new RegExp(`(\\d{1,2})\\s*(${HEB_MONTHS.join('|')})\\s*(\\d{4})`));
  if (!m) return '';
  return `${m[3]}-${String(HEB_MONTHS.indexOf(m[2]) + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

export const DEADLINE_FROM = {
  appt: 'ממועד המינוי',
  exam: 'ממועד הבדיקה',
  pay: 'ממועד תשלום שכר הטרחה',
  material: 'ממועד קבלת החומר הרפואי',
};

export function parseCase(pages, caseNo, scanned = false) {
  const lines = pages.map(p => p.lines.map(l => clean(smartText(noMargin(l)))));
  const head = lines.slice(0, 2).flat();
  const all = lines.flat().join(' ');
  const out = { caseNo, title: '', court: '', judge: '', judgeOptions: [], apptDate: '', decisionDate: '', deadline: { date: '', days: '', from: '', text: '' } };

  // court: "בית משפט השלום בהרצלייה", "בית המשפט המחוזי בתל אביב"
  const court = head.find(s => /^בית\s*(ה)?משפט\s/.test(s) && s.length < 60);
  if (court) out.court = court.replace(/\s*-\s*\d.*$/, '');

  // judge: "בפני כב' השופטת יעל מרמור דומב" / "לפני כב' ה שופטת ..."
  // Only a full name (2-3 words), from the line where the judge is named. Cited judges must not leak in:
  // a name without a "before" line is only a suggestion for the user to confirm.
  const NAME = `(סגנית\\s*הנשיאה|סגן\\s*הנשיא|הנשיאה|הנשיא|השופטת|השופט|הרשמת|הרשם)((?:\\s+(?:הבכירה|הבכיר))?)\\s+((?:(?!בהחלט|מינה|ה?תובע|ה?נתבע|נגד|מינוי|א\\.ג|מיום|תאריך|ביום|בתיק|אשר|את\\s)[א-ת"'׳״\\-]+(?:\\s+|$)){2,3})`;
  const fix = x => x.replace(/ה\s+(שופט|נשיא|רשם)/g, 'ה$1');
  const show = m => `כבוד ${clean(m[1] + m[2])} ${m[3].trim()}`;
  const before = new RegExp(`(?:בפני|לפני)\\s*:?\\s*(?:כב['׳]|כבוד)?\\s*${NAME}`);
  const named = new RegExp(`(?:כב['׳]|כבוד)\\s*${NAME}`, 'g');
  const rows = pages.flatMap((p, i) => p.lines.map((l, k) => ({ text: fix(lines[i][k]), at: { page: p.index, y: l.y, x0: Math.min(...l.toks.map(t => t.x)), x1: Math.max(...l.toks.map(t => t.x + t.w)), size: l.toks[0].size } })));
  const seen = new Map(); // name -> where it is written
  let sure = 0;
  for (const r of rows) {
    const m = r.text.match(before);
    if (m && !seen.has(show(m))) { seen.set(show(m), r.at); sure++; }
  }
  for (const r of rows) for (const m of r.text.matchAll(named)) if (!seen.has(show(m))) seen.set(show(m), r.at);
  // Certain only when typed text names exactly one judge the case is before. A scan can swap letters, so it only suggests.
  if (sure === 1 && !scanned) out.judge = [...seen.keys()][0];
  else out.judgeOptions = [...seen].slice(0, 4).map(([name, at]) => ({ name, at }));

  // title: "<first plaintiff> נ' <first defendant>" from the header party list, else the short header title
  const parties = parseParties(pages);
  if (parties.pl.length && parties.def.length) {
    const nm = n => n.replace(/^שם\s*פרטי\s*צד\s*[אבג]['׳]?\s*/, '');
    out.title = `${nm(parties.pl[0])} נ' ${nm(parties.def[0])}${parties.def.length > 1 || parties.pl.length > 1 ? " ואח'" : ''}`;
  } else {
    // header line like 'ת"א 7058-12-25 פרזם נ' כלל חברה   23 ספטמבר 2026' (digits may come out reversed)
    const i = head.slice(0, 8).findIndex(s => /\sנ['׳]\s|\sנגד\s/.test(s) && /\d{2,6}\s*-\s*\d{2}\s*-\s*\d{2,6}/.test(s));
    if (i >= 0) {
      let t = head[i].replace(new RegExp(`\\d{1,2}\\s*(${HEB_MONTHS.join('|')})\\s*\\d{4}`), '')
        .replace(/^.*?\d{2,6}\s*-\s*\d{2}\s*-\s*\d{2,6}\s*/, '').trim();
      const nx = head[i + 1];
      if (nx && nx.length < 40 && /^[א-ת]/.test(nx) && !/בפני|לפני|תובע|נתבע|מינוי|הצהרת/.test(nx)) t += ' ' + nx;
      out.title = clean(t);
    }
  }

  // appointment (letter) date: the date at the top of the letter; decision date: "בהחלטה מיום ..."
  out.apptDate = head.slice(0, 6).map(parseHebDate).find(Boolean) || '';
  const dm = all.match(/בהחלט\S*\s+(?:[^\s.\d]+\s+){0,4}?מיום[\s_:,.-]*(\d{1,2}\s*[./]\s*\d{1,2}\s*[./]\s*\d{2,4})/);
  if (dm) out.decisionDate = parseNumDate(dm[1]);

  // deadline: a date ("עד ליום 17.1.27") or a rule ("תוך 45 ימים ממועד הבדיקה")
  const t = all.replace(/(\d)(ימים|יום)/g, '$1 $2');
  const OPN = '(?:ליתן|לתת|להגיש|להמציא|המצאת|יגיש|תגיש|ימציא|תמציא|יינתן|תינתן|תוגש|יוגש)\\s*(?:את\\s*)?חוו(?:ת|ות)\\s*(?:ה)?דע\\S*';
  const dm2 = t.match(new RegExp(OPN + '[^.]{0,40}?עד\\s*(?:ליום|יום|לתאריך|ל-)?\\s*(\\d{1,2}\\s*[./]\\s*\\d{1,2}\\s*[./]\\s*\\d{2,4})'));
  const rm = t.match(new RegExp(OPN + '[^.]{0,40}?תוך\\s*(\\d{1,3})\\s*(?:ימים|יום)\\s*(מהיום|ממועד\\s*\\S+(?:\\s*\\S+){0,3}|מיום\\s*\\S+(?:\\s*\\S+){0,3}|מקבלת\\s*\\S+(?:\\s*\\S+){0,2})?'));
  const sentenceAt = (i, len) => {
    let a = 0; for (const m of t.slice(0, i).matchAll(/[.;]\s+(?:\d{1,2}\s+)?(?=[^\d\s])/g)) a = m.index + m[0].length;
    const e = t.slice(i + len).search(/\.(?=\s+[^\d\s]|\s*$)/);
    return clean(t.slice(a, e < 0 ? undefined : i + len + e + 1)).slice(0, 220);
  };
  if (dm2 && parseNumDate(dm2[1])) out.deadline = { date: parseNumDate(dm2[1]), days: '', from: '', text: sentenceAt(dm2.index, dm2[0].length) };
  else if (rm) {
    const f = rm[2] || '';
    const from = /בדיק/.test(f) ? 'exam' : /תשלום|שכר|הסדרת/.test(f) ? 'pay' : /חומר|מסמכ/.test(f) ? 'material' : /היום|מינוי|החלט/.test(f) ? 'appt' : ''; // not stated: left open
    out.deadline = { date: '', days: rm[1], from, text: sentenceAt(rm.index, rm[0].length) };
  }
  return out;
}

const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + Number(n)); return d.toISOString().slice(0, 10); };

// The date the opinion is due, given what is known so far (or '' if it can't be computed yet).
export function dueDate(c) {
  const dl = c.deadline || {};
  if (dl.date) return dl.date;
  if (!dl.days) return '';
  const base = dl.from === 'exam' ? c.exam?.date
    : dl.from === 'pay' ? latest(Object.values(c.paid || {}).map(p => p.on ? p.date : '')) || ''
    : dl.from === 'material' ? latest(Object.values(c.material || {}).map(p => p.on ? p.date : '')) || ''
    : dl.from === 'appt' ? c.decisionDate || c.apptDate : '';
  return base ? addDays(base, dl.days) : '';
}
const latest = arr => arr.filter(Boolean).sort().pop();
