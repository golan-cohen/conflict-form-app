// "הודעה מטעם המומחית": Nicole's own Word template, with the court, judge and case number replaced.
// Text is swapped inside the template's own runs, so font, size and colour stay exactly as in the template.
import { unzipSync, zipSync, strFromU8, strToU8 } from './vendor/fflate.mjs';
import { casePrefix } from './pay.mjs';
import { assertNoLeftovers } from './redact.mjs';

const CASE_RE = /\d{2,6}-\d{2}-\d{2,6}/;
const TITLE_RE = /^(?:כבוד\s+)?((?:סגנית\s+ה?נשיאה|סגן\s+ה?נשיא|הנשיאה|הנשיא|השופטת|השופט|הרשמת|הרשם)(?:\s+(?:הבכירה|הבכיר))?)/;

// "כבוד השופט הבכיר עידו רוזין" -> "השופט הבכיר" (used in "לידיעת כב' השופט הבכיר והצדדים")
export const judgeTitle = judge => (judge || '').trim().match(TITLE_RE)?.[1] || '';
export const withKavod = judge => !judge ? '' : /^כבוד\s/.test(judge.trim()) ? judge.trim() : 'כבוד ' + judge.trim();

// Shown inside a sentence where a detail was not found in the appointment letter.
export const BLANK = '________';

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const paraText = p => [...p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map(m => unesc(m[1])).join('');

// Put the whole new text in the paragraph's first text run and empty the others (keeps the first run's formatting).
function setParaText(p, text) {
  let first = true;
  return p.replace(/<w:t(?:\s[^>]*)?>[^<]*<\/w:t>/g, () => {
    if (!first) return '<w:t></w:t>';
    first = false;
    return `<w:t xml:space="preserve">${esc(text)}</w:t>`;
  });
}

// Read what the template currently says (to show it, and as defaults).
export function readNoticeTemplate(docx) {
  const files = unzipSync(docx);
  const xml = strFromU8(files['word/document.xml']);
  const paras = [...xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map(m => paraText(m[0]).trim());
  const i = paras.findIndex(t => /^לכבוד/.test(t));
  const after = i >= 0 ? paras.slice(i + 1).filter(Boolean) : [];
  const heading = paras.find(t => /^הנדון/.test(t)) || '';
  return {
    ok: i >= 0 && !!heading,
    court: after[0] || '',
    judge: /כבוד|השופט|הרשם|הנשיא/.test(after[1] || '') ? after[1] : '',
    heading,
    prefix: (heading.match(new RegExp('(\\S+)\\s*' + CASE_RE.source + '\\s*$')) || [])[1] || 'ת.א.',
  };
}

// f: { court, judge, judgeShort, prefix, caseNo }
export function buildNotice(docx, f) {
  const files = unzipSync(docx);
  let xml = strFromU8(files['word/document.xml']);
  let stage = 0; // 0: before "לכבוד", 1: court next, 2: judge next, 3: done
  xml = xml.replace(/<w:p[ >][\s\S]*?<\/w:p>/g, p => {
    const t = paraText(p);
    const tt = t.trim();
    if (stage === 0 && /^לכבוד/.test(tt)) { stage = 1; return p; }
    if (stage === 1 && tt) { stage = 2; return setParaText(p, f.court || ''); }
    if (stage === 2 && tt) { stage = 3; return /כבוד|השופט|הרשם|הנשיא/.test(tt) ? setParaText(p, f.judge || '') : p; }
    if (/^הנדון/.test(tt)) {
      let n = t;
      n = n.replace(/(מינוי\s+)(.+?)(\s+את\s)/, (_, a, __, c) => a + (f.judge || BLANK) + c);
      n = n.replace(new RegExp('(\\S+)(\\s*)' + CASE_RE.source), (_, pre, sp) => (f.prefix || '') + sp + (f.caseNo || BLANK));
      return n === t ? p : setParaText(p, n);
    }
    if (/לידיעת\s+כב['׳]/.test(t)) {
      const n = t.replace(/(לידיעת\s+כב['׳]\s+)(.+?)(\s+והצדדים)/, (_, a, __, c) => a + (f.judgeShort || BLANK) + c);
      return n === t ? p : setParaText(p, n);
    }
    return p;
  });
  files['word/document.xml'] = strToU8(xml);
  // file properties and comments belong to the template's case
  if (files['docProps/core.xml']) files['docProps/core.xml'] = strToU8(strFromU8(files['docProps/core.xml'])
    .replace(/<(dc:title|dc:subject|dc:description|cp:keywords)>[^<]*<\/\1>/g, '<$1></$1>'));
  const tpl = readNoticeTemplate(docx), texts = [];
  for (const [n, data] of Object.entries(files)) if (/^(word|docProps)\/[^/]+\.xml$/.test(n)) {
    const x = strFromU8(data);
    texts.push(...(x.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || [x]).map(p => unesc(p.replace(/<w:tab\/>|<w:br\/>/g, ' ').replace(/<[^>]*>/g, ''))));
  }
  assertNoLeftovers(texts, f, tpl);
  return zipSync(files, { level: 6 });
}

// "הודעה מטעם המומחית <expert's full name from Settings> <case number>.pdf".
// Never from the template's file name, which may be anything (e.g. "דוגמא להעלאה").
// Characters that file systems refuse are dropped; a straight quote (ד"ר) becomes gershayim (ד״ר).
const fileSafe = t => (t || '').replace(/"/g, '״').replace(/[\\/:*?<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
export const noticeFileName = (caseNo, ext = 'docx', expert = '') =>
  ['הודעה מטעם המומחית', fileSafe(expert), fileSafe(caseNo)].filter(Boolean).join(' ') + '.' + ext;

// Fields for a case, only from what was read in the appointment letter. What was not found stays
// empty: the template is a letter of ANOTHER case, so its court, judge and case type are never used.
export function noticeFields(parsed, caseType, tpl) {
  const judge = withKavod(parsed.judge);
  return {
    court: parsed.court || '',
    judge,
    judgeShort: judgeTitle(judge),
    prefix: casePrefix(caseType, tpl.prefix),
    caseNo: parsed.caseNo,
  };
}

// Lines that change, for the on-screen preview.
export function noticePreview(f) {
  return [
    ['לכבוד', ''], [f.court, 'b'], [f.judge, 'b'],
    [`הנדון: מינוי ${f.judge || BLANK} את ... כמומחה - ${f.prefix || ''} ${f.caseNo || BLANK}`, 'h'],
    [`עם קבלת המינוי, אבקש להביא לידיעת כב' ${f.judgeShort || BLANK} והצדדים את הנקודות הבאות:`, ''],
  ];
}
