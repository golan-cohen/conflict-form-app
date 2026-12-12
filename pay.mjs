// Payment demand letters (דרישת תשלום): detect the fee split in the appointment decision
// and fill the user's own letter template (kept only on the device).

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

export const PARTIES = { pl: 'התובעים', def: 'הנתבעים', third: "צד ג'" };
const FILE_PARTY = { pl: 'תובעים', def: 'נתבעים', third: 'צד ג' };

export const MODES = {
  half:  { label: 'חצי-חצי (תובעים ונתבעים)', payers: ['pl', 'def'], frac: 1 / 2, word: 'מחצית משכר הטרחה' },
  def:   { label: 'הנתבעים משלמים הכל', payers: ['def'], frac: 1, word: 'את מלוא שכר הטרחה' },
  pl:    { label: 'התובעים משלמים הכל', payers: ['pl'], frac: 1, word: 'את מלוא שכר הטרחה' },
  third: { label: "שליש לכל צד (תובעים, נתבעים, צד ג')", payers: ['pl', 'def', 'third'], frac: 1 / 3, word: 'שליש משכר הטרחה' },
};

// pages: from core.readPages. Returns { mode, clause, sure }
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
  const hasThird = /צד(?:די)?\s*ג['׳]|צד\s*שלישי|הצדדים\s*השלישיים/.test(head);

  const m = text.match(/בשכ\s*ר[\s\-–]*טרח(?:ת|ה)[^.]{0,250}?(?:יישא|ישאו|יישאו|יחולק|ישולם|יחול)[^.]{0,200}\./);
  if (!m) return { mode: hasThird ? 'third' : 'half', clause: '', sure: false };
  const clause = m[0].replace(/\s+/g, ' ').trim();
  if (/שליש/.test(clause)) return { mode: 'third', clause, sure: true };
  if (/בחלקים\s*שו(?:ו)?ים|שווה\s*בשווה|מחצית|בחלקים\s*שווים/.test(clause))
    return { mode: hasThird ? 'third' : 'half', clause, sure: true };
  const def = /הנתבע/.test(clause), pl = /התובע/.test(clause);
  if (def && !pl) return { mode: 'def', clause, sure: true };
  if (pl && !def) return { mode: 'pl', clause, sure: true };
  return { mode: hasThird ? 'third' : 'half', clause, sure: false };
}

// Case type from the decision header, e.g. ת"א
export function findCaseType(pages, caseNo) {
  for (const pg of pages.slice(0, 3)) for (const l of pg.lines) {
    const s = smartText(l);
    if (caseNo && caseNo.split('-').every(part => s.includes(part))) {
      const m = s.match(/([א-ת]{1,3}["״][א-ת])\s*\d/);
      if (m) return m[1].replace('״', '"');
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

const bbox = l => {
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

// Returns [{ party, name, bytes, sentence }]
export async function buildDemands({ PDFLib, fontkit }, tplBytes, spots, { caseNo, caseType, mode, fee = 8000, vat = 18 }, fonts) {
  const { PDFDocument, rgb } = PDFLib;
  if (!spots.heading || !spots.payLine) throw new Error('לא זיהיתי בתבנית את שורת מספר התיק או את שורת התשלום');
  const out = [];
  const amount = amountFor(mode, fee, vat);
  for (const party of MODES[mode].payers) {
    const doc = await PDFDocument.load(tplBytes, { ignoreEncryption: true });
    doc.registerFontkit(fontkit);
    const reg = await doc.embedFont(fonts.regular, { subset: true });
    const bold = await doc.embedFont(fonts.bold, { subset: true });
    const white = rgb(1, 1, 1);

    // ---- heading: "<prefix> <case number>", blue, bold, underlined, centred where it was
    {
      const page = doc.getPage(spots.heading.page);
      const l = spots.heading.line, b = bbox(l);
      const numToks = l.toks.filter(t => /[\d-]/.test(t.str));
      const numRight = Math.max(...numToks.map(t => t.x + t.w));
      const tplPrefix = l.toks.filter(t => t.x >= numRight - 0.5).sort((a, c) => c.x - a.x).map(t => t.str).join('');
      const prefix = caseType && caseType !== 'ת"א' ? caseType : (tplPrefix || 'ת.א.');
      page.drawRectangle({ x: b.x0 - 3, y: b.y - b.size * 0.3, width: b.x1 - b.x0 + 6, height: b.size * 1.25, color: white });
      const size = b.size, gap = size * 0.28;
      const wP = bold.widthOfTextAtSize(prefix, size), wN = bold.widthOfTextAtSize(caseNo, size);
      const total = wP + gap + wN, cx = (b.x0 + b.x1) / 2;
      const blue = rgb(...HEADING_BLUE);
      page.drawText(caseNo, { x: cx - total / 2, y: b.y, size, font: bold, color: blue });
      page.drawText(prefix, { x: cx + total / 2 - wP, y: b.y, size, font: bold, color: blue });
      page.drawRectangle({ x: cx - total / 2, y: b.y - size * 0.165, width: total, height: size * 0.08, color: blue });
    }
    // ---- payment sentence, right-aligned where it was
    let sentence;
    {
      const page = doc.getPage(spots.payLine.page);
      const b = bbox(spots.payLine.line);
      sentence = `על ${PARTIES[party]} לשלם ${MODES[mode].word}, ${amount} ש״ח כולל מע״מ.`;
      page.drawRectangle({ x: Math.min(b.x0, b.x1 - 400) - 2, y: b.y - b.size * 0.35, width: Math.max(b.x1 - b.x0, 400) + 4, height: b.size * 1.3, color: white });
      drawRtl(page, sentence, b.x1, b.y, b.size, reg, rgb(0, 0, 0));
    }
    out.push({ party, sentence, name: `דרישת תשלום ${FILE_PARTY[party]} ${caseNo}.pdf`, bytes: await doc.save() });
  }
  return out;
}
