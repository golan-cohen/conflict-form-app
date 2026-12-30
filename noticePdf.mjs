// "הודעה מטעם המומחית" from Nicole's PDF template: the court, judge, heading and the
// "לידיעת כב' ..." line are redrawn with the template's own fonts and sizes (like the demand letters).
import { smartText, bbox, lineFontBase, fontFor, mixedText, patchFontkit } from './pay.mjs';
import * as TF from './tplfont.mjs';
import { BLANK } from './notice.mjs';
import { redactLines, saveClean } from './redact.mjs';

const CASE_RE = /\d{2,6}\s*-\s*\d{2}\s*-\s*\d{2,6}/;
export const NOTICE_BLUE = [0x4F / 255, 0x89 / 255, 0xD1 / 255]; // the samples' heading colour (Word 4F89D1)
const JUDGE_RE = /כבוד|השופט|הרשם|הנשיא/;

// Template lines that change, in reading order across pages.
export function findNoticeSpots(pages) {
  const lines = pages.flatMap(pg => pg.lines.map(l => ({ page: pg.index, line: l, text: smartText(l).trim() })));
  const spots = { court: null, judge: null, heading: [], body: null, headingText: '', bodyText: '' };
  const i = lines.findIndex(x => /^לכבוד/.test(x.text));
  if (i >= 0) {
    const rest = lines.slice(i + 1).filter(x => x.text && !/^[-–\s\d]+$/.test(x.text)); // skip page numbers
    spots.court = rest[0] || null;
    if (rest[1] && JUDGE_RE.test(rest[1].text)) spots.judge = rest[1];
  }
  const h = lines.findIndex(x => /^הנדון/.test(x.text));
  if (h >= 0) {
    for (let k = h; k < Math.min(lines.length, h + 3); k++) {
      if (k > h && lines[k].page !== lines[h].page) break;
      spots.heading.push(lines[k]);
      if (CASE_RE.test(lines[k].text.replace(/\s/g, '')) || CASE_RE.test(lines[k].text)) break;
    }
    spots.headingText = spots.heading.map(x => x.text).join(' ');
  }
  const b = lines.find(x => /לידיעת\s*כב['׳]/.test(x.text) && /והצדדים/.test(x.text));
  if (b) { spots.body = b; spots.bodyText = b.text; }
  spots.ok = !!(spots.court && spots.heading.length);
  // what the template says now (defaults for the fields)
  spots.tpl = {
    court: spots.court?.text || '',
    judge: spots.judge?.text || '',
    prefix: (spots.headingText.match(/(\S+)\s*\d{2,6}-\d{2}-\d{2,6}\s*$/) || [])[1] || 'ת.א.',
  };
  return spots;
}

const newHeading = (old, f) => {
  let n = old;
  n = n.replace(/(מינוי\s+)(.+?)(\s+את\s)/, (_, a, __, c) => a + (f.judge || BLANK) + c);
  n = n.replace(/(\S+)(\s*)\d{2,6}\s*-\s*\d{2}\s*-\s*\d{2,6}/, (_, pre, sp) => (f.prefix || '') + sp + (f.caseNo || BLANK));
  return n;
};
const newBody = (old, f) => old.replace(/(לידיעת\s*כב['׳]\s*)(.+?)(\s*והצדדים)/, (_, a, __, c) => a + (f.judgeShort || BLANK) + c);

// f: { court, judge, judgeShort, prefix, caseNo }; color: heading colour [r,g,b] 0..1
export async function buildNoticePdf({ PDFLib, fontkit }, tplBytes, spots, f, fonts, color = NOTICE_BLUE) {
  const { PDFDocument, rgb } = PDFLib;
  if (!spots.ok) throw new Error('לא זיהיתי בתבנית את "לכבוד" ואת שורת "הנדון"');
  const doc = await PDFDocument.load(tplBytes, { ignoreEncryption: true });
  doc.registerFontkit(patchFontkit(fontkit));
  const cache = {}, white = rgb(1, 1, 1);
  const fontsOf = {};
  const pf = p => (fontsOf[p] ||= TF.pageFonts(PDFLib, doc, p));
  const layout = (spot, text, size, bold) => mixedText(PDFLib, doc.getPage(spot.page), pf(spot.page), lineFontBase(spot.line), text, size,
    () => fontFor({ PDFLib, fontkit }, doc, bold ? { ...spot.line, bold: true } : spot.line, text, fonts, cache));
  // take the other case's text out of the file before writing the new one
  redactLines(PDFLib, doc, [
    ...[[spots.court, f.court], [spots.judge, f.judge]].filter(([s, t]) => s && t !== s.text).map(([s]) => s),
    ...(newHeading(spots.headingText, f) !== spots.headingText ? spots.heading : []),
    ...(spots.body && newBody(spots.bodyText, f) !== spots.bodyText ? [spots.body] : []),
  ]);

  // court / judge: right-aligned where they were
  for (const [spot, text] of [[spots.court, f.court], [spots.judge, f.judge]]) {
    if (!spot || text === spot.text) continue;
    const page = doc.getPage(spot.page), b = bbox(spot.line);
    if (!text) { // not found in the appointment letter: erase the template's own value, leave the line empty
      page.drawRectangle({ x: b.x0 - 3, y: b.y - b.size * 0.3, width: b.x1 - b.x0 + 6, height: b.size * 1.25, color: white });
      continue;
    }
    const m = await layout(spot, text, b.size, true);
    const x0 = Math.min(b.x0, b.x1 - m.w);
    page.drawRectangle({ x: x0 - 3, y: b.y - b.size * 0.3, width: b.x1 - x0 + 6, height: b.size * 1.25, color: white });
    m.draw(b.x1 - m.w, b.y, [0, 0, 0]);
  }

  // heading: centred, coloured, underlined, wrapped like the template
  if (spots.heading.length) {
    const text = newHeading(spots.headingText, f);
    if (text !== spots.headingText) {
      const first = spots.heading[0], page = doc.getPage(first.page);
      const bs = spots.heading.map(x => bbox(x.line));
      const size = Math.max(...bs.map(b => b.size));
      const cx = (Math.min(...bs.map(b => b.x0)) + Math.max(...bs.map(b => b.x1))) / 2;
      const avail = Math.max(...bs.map(b => b.x1 - b.x0), (spots.textRight?.[first.page] ?? 0) - (spots.textLeft?.[first.page] ?? 0)) * 1.001;
      const gap = bs.length > 1 ? bs[0].y - bs[1].y : size * 1.15;
      for (const b of bs) page.drawRectangle({ x: b.x0 - 3, y: b.y - size * 0.32, width: b.x1 - b.x0 + 6, height: size * 1.3, color: white });
      // greedy wrap by words (right-to-left reading order)
      const words = text.split(/\s+/), rows = [];
      let cur = '';
      for (const w of words) {
        const t = cur ? cur + ' ' + w : w;
        if (cur && (await layout(first, t, size, true)).w > avail) { rows.push(cur); cur = w; } else cur = t;
      }
      if (cur) rows.push(cur);
      for (let r = 0; r < rows.length; r++) {
        const y = bs[0].y - gap * r;
        const m = await layout(first, rows[r], size, true);
        const x = cx - m.w / 2;
        if (r >= bs.length) page.drawRectangle({ x: x - 3, y: y - size * 0.32, width: m.w + 6, height: size * 1.3, color: white });
        m.draw(x, y, color);
        page.drawRectangle({ x, y: y - size * 0.13, width: m.w, height: Math.max(0.6, size * 0.05), color: rgb(...color) });
      }
    }
  }

  // "לידיעת כב' ... והצדדים": right-aligned; shrinks a little if it would run past the text block
  if (spots.body) {
    const text = newBody(spots.bodyText, f);
    if (text !== spots.bodyText) {
      const spot = spots.body, page = doc.getPage(spot.page), b = bbox(spot.line);
      const left = Math.min(b.x0, spots.textLeft?.[spot.page] ?? b.x0);
      let size = b.size, m = await layout(spot, text, size, false);
      if (m.w > b.x1 - left) { size = size * (b.x1 - left) / m.w; m = await layout(spot, text, size, false); }
      page.drawRectangle({ x: Math.min(b.x0, b.x1 - m.w) - 3, y: b.y - b.size * 0.3, width: Math.max(b.x1 - b.x0, m.w) + 6, height: b.size * 1.25, color: white });
      m.draw(b.x1 - m.w, b.y, [0, 0, 0]);
    }
  }
  return saveClean(PDFLib, doc, 'הודעה מטעם המומחית');
}

// Text block edges per page (left/right of body lines), used for wrapping and fitting.
export function withMargins(spots, pages) {
  spots.textLeft = {}; spots.textRight = {};
  for (const pg of pages) {
    const bs = pg.lines.filter(l => l.toks.length > 2).map(bbox);
    if (!bs.length) continue;
    const xs0 = bs.map(b => b.x0).sort((a, b) => a - b), xs1 = bs.map(b => b.x1).sort((a, b) => a - b);
    spots.textLeft[pg.index] = xs0[Math.floor(xs0.length * 0.1)];
    spots.textRight[pg.index] = xs1[Math.floor(xs1.length * 0.9)];
  }
  return spots;
}
