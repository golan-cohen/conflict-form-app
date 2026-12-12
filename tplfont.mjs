// Draw text with a font that already exists in the template PDF (same face and metrics as the
// template's own words). Works with simple TrueType fonts that carry a ToUnicode map, which is what
// Word/Quartz produce. Returns null when the template's fonts can't spell the text, so callers can fall back.

function parseToUnicode(text) {
  const map = new Map(); // unicode string -> code hex (e.g. "1F")
  let codeLen = 1;
  const cs = text.match(/begincodespacerange\s*<([0-9A-Fa-f]+)>/);
  if (cs) codeLen = cs[1].length / 2;
  const hexToStr = h => { let s = ''; for (let i = 0; i + 4 <= h.length; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4), 16)); return s; };
  for (const blk of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
    for (const m of blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) { const u = hexToStr(m[2]); if (!map.has(u)) map.set(u, m[1].toUpperCase()); }
  for (const blk of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of blk[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<[0-9A-Fa-f]+>|\[[^\]]*\])/g)) {
      const lo = parseInt(m[1], 16), hi = parseInt(m[2], 16), w = m[1].length;
      if (m[3].startsWith('[')) {
        const arr = [...m[3].matchAll(/<([0-9A-Fa-f]+)>/g)].map(x => x[1]);
        arr.forEach((h, i) => { const u = hexToStr(h); if (!map.has(u)) map.set(u, (lo + i).toString(16).toUpperCase().padStart(w, '0')); });
      } else {
        const start = parseInt(m[3].slice(1, -1), 16);
        for (let c = lo; c <= hi; c++) { const u = String.fromCharCode(start + (c - lo)); if (!map.has(u)) map.set(u, c.toString(16).toUpperCase().padStart(w, '0')); }
      }
    }
  }
  return { map, codeLen };
}

// All simple fonts on a page that we can write with: [{ key, base, map, widths, firstChar }]
// Fonts of the given page come first; fonts from other pages are added to this page when used.
export function pageFonts(PDFLib, doc, pageIndex) {
  const { PDFName, PDFDict, PDFArray, PDFNumber } = PDFLib;
  const order = [pageIndex, ...doc.getPages().map((_, i) => i).filter(i => i !== pageIndex)];
  const out = [], seen = new Set();
  for (const pi of order) {
  const res = doc.getPage(pi).node.Resources();
  const fontsDict = res && res.lookup(PDFName.of('Font'), PDFDict);
  if (!fontsDict) continue;
  for (const [key, ref] of fontsDict.entries()) {
    const refKey = String(ref);
    if (seen.has(refKey)) continue; seen.add(refKey);
    const f = doc.context.lookup(ref);
    if (!(f instanceof PDFDict)) continue;
    const subtype = f.get(PDFName.of('Subtype'))?.toString();
    const tu = f.get(PDFName.of('ToUnicode'));
    if (!tu) continue;
    let cmapText;
    try { cmapText = new TextDecoder('latin1').decode(PDFLib.decodePDFRawStream(doc.context.lookup(tu)).decode()); } catch { continue; }
    const { map, codeLen } = parseToUnicode(cmapText);
    if (!map.size) continue;
    const base = (f.get(PDFName.of('BaseFont'))?.toString() || '').slice(1);
    if (subtype === '/Type0') {
      // composite font (Word, Chrome): 2-byte glyph ids (Identity-H), widths in the descendant's /W array
      const enc = f.get(PDFName.of('Encoding'))?.toString();
      if (enc !== '/Identity-H' || codeLen !== 2) continue;
      const desc = f.lookup(PDFName.of('DescendantFonts'), PDFArray)?.lookup(0, PDFDict);
      if (!desc) continue;
      const num = o => { const v = o instanceof PDFNumber ? o : doc.context.lookup(o); return v?.asNumber ? v.asNumber() : 0; };
      const dw = desc.get(PDFName.of('DW')) ? num(desc.get(PDFName.of('DW'))) : 1000;
      const cw = new Map();
      const W = desc.lookup(PDFName.of('W'));
      if (W instanceof PDFArray) {
        const a = W.asArray();
        for (let i = 0; i < a.length;) {
          const c0 = num(a[i]); const nx = doc.context.lookup(a[i + 1]) || a[i + 1];
          if (nx instanceof PDFArray) { nx.asArray().forEach((w, k) => cw.set(c0 + k, num(w))); i += 2; }
          else { const c1 = num(a[i + 1]), w = num(a[i + 2]); for (let c = c0; c <= c1; c++) cw.set(c, w); i += 3; }
        }
      }
      out.push({ key, ref, page: pi, base, map, cid: true, cw, dw });
      continue;
    }
    if (subtype !== '/TrueType' && subtype !== '/Type1') continue; // simple fonts
    const widthsArr = f.lookup(PDFName.of('Widths'));
    const fc = f.lookup(PDFName.of('FirstChar'));
    if (!(widthsArr instanceof PDFArray) || !fc || codeLen !== 1) continue;
    const widths = widthsArr.asArray().map(n => (n instanceof PDFNumber ? n.asNumber() : Number(doc.context.lookup(n)?.asNumber?.() ?? 0)));
    out.push({ key, ref, page: pi, base, map, widths, firstChar: fc.asNumber() });
  }
  }
  return out;
}

// Make sure the font is reachable from `page`; returns the resource name to use there.
function fontKeyOn(PDFLib, page, f) {
  const { PDFName, PDFDict } = PDFLib;
  const res = page.node.Resources();
  let fd = res.lookup(PDFName.of('Font'), PDFDict);
  if (!fd) { fd = page.doc.context.obj({}); res.set(PDFName.of('Font'), fd); }
  for (const [k, r] of fd.entries()) if (String(r) === String(f.ref)) return k;
  const k = PDFName.of('TplF' + String(f.ref).replace(/\D+/g, '_'));
  fd.set(k, f.ref);
  return k;
}

const family = b => b.replace(/^[A-Z]{6}\+/, '');

// Pick a font that can spell every character: the line's own font first, then the same family.
export function pickFont(fonts, base, text) {
  const chars = [...new Set([...text])];
  const can = f => chars.every(c => f.map.has(c));
  const own = fonts.filter(f => f.base === base);
  const fam = fonts.filter(f => f.base !== base && family(f.base) === family(base));
  return [...own, ...fam].find(can) || null;
}

const charWidth = (f, c) => { const code = parseInt(f.map.get(c), 16); return f.cid ? (f.cw.get(code) ?? f.dw) : (f.widths[code - f.firstChar] || 0); };
export const textWidth = (f, text, size) => [...text].reduce((w, c) => w + charWidth(f, c), 0) * size / 1000;

// Visual (left-to-right) order of a right-to-left sentence; numbers keep their digit order.
const MIRROR = { '(': ')', ')': '(', '[': ']', ']': '[', '<': '>', '>': '<' };
export function visualOrder(text) {
  const runs = text.match(/[0-9][0-9,.\-/]*[0-9]|[0-9]|[^0-9]+/g) || [];
  return runs.reverse().map(r => /^[0-9]/.test(r) ? r : [...r].reverse().map(c => MIRROR[c] || c).join('')).join('');
}

// Draw `visualText` (already in left-to-right visual order) at x,y.
export function drawWithFont(PDFLib, page, f, visualText, x, y, size, color, fakeBold = false) {
  const { PDFHexString, pushGraphicsState, popGraphicsState, beginText, endText, setFontAndSize, moveText, showText, setFillingRgbColor,
    setStrokingRgbColor, setLineWidth, setTextRenderingMode } = PDFLib;
  const hex = [...visualText].map(c => f.map.get(c)).join('');
  const key = fontKeyOn(PDFLib, page, f);
  const bold = fakeBold ? [setTextRenderingMode(2), setStrokingRgbColor(...color), setLineWidth(size * 0.04)] : [];
  page.pushOperators(
    pushGraphicsState(), beginText(), setFillingRgbColor(...color), ...bold, setFontAndSize(key, size),
    moveText(x, y), showText(PDFHexString.of(hex)), endText(), popGraphicsState());
}

// Split visual text into runs, each drawn with a template font that has those glyphs: the line's own font
// first, then any font of the same family. Characters no template font has get f = null (caller's fallback).
export function segments(fonts, base, visualText) {
  const isBold = b => /bold|black|heavy|semibold|demi/i.test(b);
  const fam2 = b => family(b).replace(/[-,]?(Bold|Black|Heavy|SemiBold|Demi|Italic|Oblique|Regular|Roman)/gi, '').replace(/(PS)?MT$/, '').replace(/PS$/, '').toLowerCase();
  const own = fonts.filter(f => f.base === base);
  const fam = fonts.filter(f => f.base !== base && family(f.base) === family(base));
  // the same typeface in another weight: a regular font drawn with a thin outline stands in for bold
  const kin = fonts.filter(f => family(f.base) !== family(base) && fam2(f.base) === fam2(base));
  const cands = [...own, ...fam, ...kin.filter(f => isBold(f.base) === isBold(base)), ...kin.filter(f => isBold(f.base) !== isBold(base))];
  const out = [];
  for (const c of visualText) {
    const prev = out[out.length - 1];
    const f = cands.find(x => x.map.has(c)) || null;
    const bold = !!f && isBold(base) && !isBold(f.base);
    if (prev && prev.f === f) prev.text += c; else out.push({ f, text: c, bold });
  }
  return out;
}
