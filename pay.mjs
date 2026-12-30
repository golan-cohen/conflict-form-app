// Payment demand letters (דרישת תשלום): detect the fee split in the appointment decision
// and fill the user's own letter template (kept only on the device).

import * as TF from './tplfont.mjs';
import { redactLines, saveClean } from './redact.mjs';

const CASE_RE = /\d{3,6}-\d{2}-\d{2}/;
const HEADING_BLUE = [46 / 255, 116 / 255, 181 / 255];

// Join tokens of one line in reading order, adding spaces only where there is a visible gap.
// (Some PDFs give one token per letter.)
export function smartText(line) {
  const t = [...line.toks].sort((a, b) => b.x - a.x);
  let s = '', prev = null;
  for (const k of t) {
    if (prev) s += (prev.x - (k.x + k.w) > k.size * 0.18 ? ' ' : '');
    s += k.str; prev = k;
  }
  return s;
}

// Party names from the decision header: a role label ("תובעים", "נתבעים", "צד ג'") followed by
// numbered names ("1. ...", "2. ..." on the next lines).
const ROLE_RE = [
  ['third', /^(?:ה)?(?:צד(?:די)?\s*ג['׳]?|צדדים\s*שלישיים|הצד(?:דים)?\s*השלישי(?:ים)?|צד\s*שלישי)/],
  ['def', /^(?:ה)?נתבע(?:ים|ות|ת)?/],
  ['pl', /^(?:ה)?תובע(?:ים|ות|ת)?/],
];
export function parseParties(pages) {
  const res = { pl: [], def: [], third: [] };
  let role = null, labelX = 0, lastY = 0;
  // several names on one line: "1. א 2. ב 3. ג"
  const add = (r, t) => res[r].push(...t.split(/\s+\d+\s*\.\s*(?=[א-ת])/).map(x => x.trim()).filter(Boolean));
  for (const pg of pages.slice(0, 3)) for (const l of pg.lines) {
    const s = smartText(l).trim(), b = bbox(l);
    let hit = null;
    for (const [r, re] of ROLE_RE) { const m = s.match(re); if (m) { hit = [r, s.slice(m[0].length).trim()]; break; } }
    if (hit && /^\d+\s*\./.test(hit[1])) { role = hit[0]; add(role, hit[1].replace(/^\d+\s*\.\s*/, '')); labelX = Math.min(...l.toks.filter(t => /תובע|נתבע|צד|צדדים|שלישי/.test(t.str)).map(t => t.x), b.x1); lastY = l.y; continue; }
    const n = s.match(/^\d+\s*\.\s*(.+)/);
    if (role && n) { add(role, n[1]); lastY = l.y; continue; }
    // the last name wrapped to the next line, inside the names column
    if (role && !hit && lastY - l.y > 0 && lastY - l.y < b.size * 1.6 && b.x1 < labelX - 5 && /^[א-ת"'״׳\s.\-]+$/.test(s) && !/^נגד$/.test(s)) {
      res[role][res[role].length - 1] += ' ' + s; lastY = l.y; continue;
    }
    role = null;
  }
  return res;
}

export const PARTIES = { pl: 'התובעים', def: 'הנתבעים', third: "צד ג'" };
const FILE_PARTY = { pl: 'תובעים', def: 'נתבעים', third: 'צד ג' };

export const MODES = {
  half:  { label: 'חצי-חצי (תובעים ונתבעים)', payers: ['pl', 'def'], frac: 1 / 2, word: 'מחצית משכר הטרחה' },
  def:   { label: 'הנתבעים משלמים הכל', payers: ['def'], frac: 1, word: 'את מלוא שכר הטרחה' },
  pl:    { label: 'התובעים משלמים הכל', payers: ['pl'], frac: 1, word: 'את מלוא שכר הטרחה' },
  third: { label: "שליש לכל צד (תובעים, נתבעים, צד ג')", payers: ['pl', 'def', 'third'], frac: 1 / 3, word: 'שליש משכר הטרחה' },
};

// pages: from core.readPages. Returns { mode, clause, sure }.
// mode is '' unless the letter says it clearly: the split is never assumed.
export function detectFeeSplit(pages) {
  // drop margin line numbers: a lone 1-2 digit token far to the right of the rest of its line
  const noMargin = l => {
    const t = [...l.toks].sort((a, b) => b.x - a.x);
    let toks = t;
    if (toks.length > 1 && /^\d{1,2}$/.test(toks[0].str) && toks[0].x - (toks[1].x + toks[1].w) > 12) toks = toks.slice(1);
    const n = toks.length;
    if (n > 1 && /^\d{1,2}$/.test(toks[n - 1].str) && toks[n - 2].x - (toks[n - 1].x + toks[n - 1].w) > 12) toks = toks.slice(0, -1);
    return { ...l, toks };
  };
  const text = pages.map(p => p.lines.map(l => smartText(noMargin(l))).join(' ')).join(' ').replace(/\s+/g, ' ');
  const head = pages[0] ? pages[0].lines.map(smartText).join(' ') : '';
  const hasThird = parseParties(pages).third.length > 0 || /צד(?:די)?\s*ג['׳]|צד\s*שלישי|הצדדים\s*השלישיים/.test(head);

  const m = text.match(/בשכ\s*ר[\s\-–]*טרח(?:ת|ה)[^.]{0,250}?(?:יישא|ישאו|יישאו|יחולק|ישולם|יחול)[^.]{0,200}\./);
  if (!m) return { mode: '', clause: '', sure: false };
  const clause = m[0].replace(/\s+/g, ' ').trim();
  const unsure = { mode: '', clause, sure: false };
  if (/%|אחוז|רבע|שני\s*שליש/.test(clause)) return unsure; // a split the presets can't express
  if (/שליש(?!י)/.test(clause)) return hasThird ? { mode: 'third', clause, sure: true } : unsure;
  if (/מחצית/.test(clause)) return hasThird ? unsure : { mode: 'half', clause, sure: true };
  if (/בחלקים\s*שו(?:ו)?ים|שווה\s*בשווה/.test(clause))
    return { mode: hasThird ? 'third' : 'half', clause, sure: true };
  const def = /הנתבע/.test(clause), pl = /התובע/.test(clause);
  if (def && !pl) return { mode: 'def', clause, sure: true };
  if (pl && !def) return { mode: 'pl', clause, sure: true };
  return unsure;
}

// Case type from the decision header, e.g. ת"א
export function findCaseType(pages, caseNo) {
  for (const pg of pages.slice(0, 3)) for (const l of pg.lines) {
    const s = smartText(l);
    if (caseNo && caseNo.split('-').every(part => s.includes(part))) {
      const m = s.match(/([א-ת]{1,3}["״][א-ת])\s*\d/);
      if (m) return m[1].replace('״', '"');
      if (/ת\s*\.\s*א\s*\.?\s*\d/.test(s)) return 'ת"א';
    }
  }
  return '';
}

// Locate the two lines to replace in the template. tplPages: core.readPages(template)
export function findTemplateSpots(tplPages) {
  let heading = null, payLine = null;
  for (const pg of tplPages) for (const l of pg.lines) {
    const s = smartText(l);
    if (!heading && (CASE_RE.test(s) || /\d{2}-\d{2}-\d{3,6}/.test(s))) heading = { page: pg.index, line: l };
    if (!payLine && /לשלם/.test(s) && /טרחה/.test(s)) payLine = { page: pg.index, line: l };
  }
  return { heading, payLine };
}

export const bbox = l => {
  const x0 = Math.min(...l.toks.map(t => t.x)), x1 = Math.max(...l.toks.map(t => t.x + t.w));
  const size = Math.max(...l.toks.map(t => t.size));
  return { x0, x1, y: l.y, size };
};

// Draw a right-to-left sentence that contains numbers: runs are placed right to left,
// numbers keep their left-to-right digit order.
function drawRtl(page, text, xRight, y, size, font, color) {
  const runs = text.match(/[0-9][0-9,.\-]*[0-9]|[0-9]|[^0-9]+/g) || [];
  let x = xRight;
  for (const r of runs) {
    const w = font.widthOfTextAtSize(r, size);
    x -= w;
    page.drawText(r, { x, y, size, font, color });
  }
}

export function amountFor(mode, fee, vat) {
  return Math.round(fee * (1 + vat / 100) * MODES[mode].frac);
}

export function templatePrefix(spots) {
  const l = spots.heading.line;
  const numToks = l.toks.filter(t => /[\d-]/.test(t.str));
  const numRight = Math.max(...numToks.map(t => t.x + t.w));
  return l.toks.filter(t => t.x >= numRight - 0.5).sort((a, c) => c.x - a.x).map(t => t.str).join('') || 'ת.א.';
}

// Case type as written in the letters. The template only decides the spelling of ת"א (ת.א. / ת"א);
// a type that was not found stays empty instead of being copied from the template's case.
export const casePrefix = (caseType, tplPrefix) => !caseType ? '' : caseType !== 'ת"א' ? caseType
  : /^ת["״.]?א\.?$/.test(tplPrefix || '') ? tplPrefix : 'ת.א.';
export const headingPrefix = (caseType, spots) => casePrefix(caseType, templatePrefix(spots));

export const demandFileName = (party, caseNo) => `דרישת תשלום ${FILE_PARTY[party] || party} ${caseNo}.pdf`;

// Fonts embedded in PDFs are often stripped of the 'post' and 'OS/2' tables; pdf-lib needs a few values from them.
const patchedFontkits = new WeakMap();
export function patchFontkit(fontkit) {
  if (patchedFontkits.has(fontkit)) return patchedFontkits.get(fontkit);
  const pk = {
    create(buf, name) {
      const f = fontkit.create(buf, name);
      const t = f.directory?.tables || {};
      if (!t.post) Object.defineProperty(f, 'post', { configurable: true, value: { italicAngle: 0, isFixedPitch: 0, underlinePosition: -100, underlineThickness: 50, version: 3 } });
      if (!t['OS/2']) {
        const asc = f.hhea?.ascent || 800;
        Object.defineProperty(f, 'OS/2', { configurable: true, value: { capHeight: Math.round(asc * 0.7), xHeight: Math.round(asc * 0.5), sFamilyClass: 0, usWeightClass: 400, fsType: 0, fsSelection: {}, typoAscender: asc, typoDescender: f.hhea?.descent || -200 } });
      }
      return f;
    },
  };
  patchedFontkits.set(fontkit, pk);
  return pk;
}

// ---- fonts: reuse the template's own embedded font for each replaced line, so new words match it
export function lineFontBase(line) {
  const count = {};
  for (const t of line.toks) if (t.fontBase) count[t.fontBase] = (count[t.fontBase] || 0) + t.str.length;
  return Object.entries(count).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}
// Fallback when the template's own fonts can't spell the text: a bundled font close to the template's.
export async function fontFor({ PDFLib, fontkit }, doc, line, text, fonts, cache) {
  const base = lineFontBase(line);
  const key = base + '|' + text;
  if (cache[key]) return cache[key];
  const bold = /bold|black|heavy/i.test(base) || (!base && line.bold);
  const serifLike = !base || /times|david|frank|narkis|serif|georgia|garamond|miriam/i.test(base);
  const fb = serifLike ? (bold ? fonts.bold : fonts.regular) : ((bold ? fonts.sansBold : fonts.sans) || (bold ? fonts.bold : fonts.regular)); // Arial/Calibri -> Liberation Sans
  return (cache[key] = await doc.embedFont(fb, { subset: true }));
}

// Lay out a logical (RTL) string with the template's fonts, mixing fonts per character when the
// template's subsets are split; characters no template font has use the bundled fallback font.
export async function mixedText(PDFLib, page, pf, base, text, size, getFallback) {
  const segs = TF.segments(pf, base, TF.visualOrder(text));
  let fb = null;
  for (const s of segs) {
    if (s.f) s.w = TF.textWidth(s.f, s.text, size);
    else { fb = fb || await getFallback(); s.w = [...s.text].reduce((w, c) => w + fb.widthOfTextAtSize(c, size), 0); }
  }
  const w = segs.reduce((a, s) => a + s.w, 0);
  const draw = (x, y, color) => {
    for (const s of segs) {
      if (s.f) TF.drawWithFont(PDFLib, page, s.f, s.text, x, y, size, color, s.bold);
      else { let cx = x; for (const c of s.text) { page.drawText(c, { x: cx, y, size, font: fb, color: PDFLib.rgb(...color) }); cx += fb.widthOfTextAtSize(c, size); } }
      x += s.w;
    }
  };
  return { w, draw };
}

// One letter: template with the heading "<prefix> <caseNo>" and the payment sentence replaced.
export async function buildDemandOne({ PDFLib, fontkit }, tplBytes, spots, { caseNo, prefix, sentence }, fonts) {
  const { PDFDocument, rgb } = PDFLib;
  if (!spots.heading || !spots.payLine) throw new Error('לא זיהיתי בתבנית את שורת מספר התיק או את שורת התשלום');
  const doc = await PDFDocument.load(tplBytes, { ignoreEncryption: true });
  doc.registerFontkit(patchFontkit(fontkit));
  const cache = {};
  const white = rgb(1, 1, 1);
  redactLines(PDFLib, doc, [spots.heading, spots.payLine]); // the other case's text leaves the file
  { // heading: blue, bold, underlined, centred where it was
    const page = doc.getPage(spots.heading.page);
    const b = bbox(spots.heading.line);
    page.drawRectangle({ x: b.x0 - 3, y: b.y - b.size * 0.3, width: b.x1 - b.x0 + 6, height: b.size * 1.25, color: white });
    const size = b.size, gap = size * 0.28;
    const pf = TF.pageFonts(PDFLib, doc, spots.heading.page), base = lineFontBase(spots.heading.line);
    // each piece: the template's own font if it can spell it, else a bundled bold font
    const piece = async text => {
      const m = await mixedText(PDFLib, page, pf, base, text, size, () => fontFor({ PDFLib, fontkit }, doc, { ...spots.heading.line, bold: true }, text, fonts, cache));
      return { w: m.w, draw: (x, c) => m.draw(x, b.y, c) };
    };
    const P = await piece(prefix), N = await piece(caseNo);
    const wP = P.w, wN = N.w;
    const total = wP + (prefix ? gap : 0) + wN, cx = (b.x0 + b.x1) / 2;
    const blue = rgb(...HEADING_BLUE);
    N.draw(cx - total / 2, HEADING_BLUE);
    P.draw(cx + total / 2 - wP, HEADING_BLUE);
    page.drawRectangle({ x: cx - total / 2, y: b.y - size * 0.165, width: total, height: size * 0.08, color: blue });
  }
  { // payment sentence, right-aligned where it was
    const page = doc.getPage(spots.payLine.page);
    const b = bbox(spots.payLine.line);
    page.drawRectangle({ x: Math.min(b.x0, b.x1 - 400) - 2, y: b.y - b.size * 0.35, width: Math.max(b.x1 - b.x0, 400) + 4, height: b.size * 1.3, color: white });
    const pf = TF.pageFonts(PDFLib, doc, spots.payLine.page);
    const m = await mixedText(PDFLib, page, pf, lineFontBase(spots.payLine.line), sentence, b.size, () => fontFor({ PDFLib, fontkit }, doc, spots.payLine.line, sentence, fonts, cache));
    m.draw(b.x1 - m.w, b.y, [0, 0, 0]);
  }
  return saveClean(PDFLib, doc, 'דרישת תשלום');
}

// Returns [{ party, name, bytes, sentence, prefix }]
export async function buildDemands(libs, tplBytes, spots, { caseNo, caseType, mode, fee = 8000, vat = 18, names = {} }, fonts) {
  if (!spots.heading || !spots.payLine) throw new Error('לא זיהיתי בתבנית את שורת מספר התיק או את שורת התשלום');
  const amount = amountFor(mode, fee, vat);
  const prefix = headingPrefix(caseType, spots);
  const out = [];
  for (const party of MODES[mode].payers) {
    const who = (names[party] || '').trim() || PARTIES[party];
    const sentence = `על ${who} לשלם ${MODES[mode].word}, ${amount} ש״ח כולל מע״מ.`;
    const bytes = await buildDemandOne(libs, tplBytes, spots, { caseNo, prefix, sentence }, fonts);
    out.push({ party, sentence, prefix, name: demandFileName(party, caseNo), bytes });
  }
  return out;
}
