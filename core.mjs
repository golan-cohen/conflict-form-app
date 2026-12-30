// Core logic: find the conflict-of-interest page, fill fixed fields, add signature.
// Pure functions; libraries are injected so the same code runs in the browser and in Node tests.

const BLUE = [0.12, 0.25, 0.85];
const CASE_RE = /\d{3,6}-\d{2}-\d{2}/;

// ---------- text helpers ----------

function groupLines(items) {
  const lines = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const x = it.transform[4], y = it.transform[5];
    const size = Math.hypot(it.transform[0], it.transform[1]) || it.height || 10;
    const tok = { str: it.str.trim(), x, y, w: it.width, size, font: it.fontName };
    let line = lines.find(l => Math.abs(l.y - y) < Math.max(2.5, size * 0.3));
    if (!line) { line = { y, toks: [] }; lines.push(line); }
    line.toks.push(tok);
  }
  for (const l of lines) l.toks.sort((a, b) => b.x - a.x); // right-to-left reading order
  lines.sort((a, b) => b.y - a.y); // top to bottom
  return lines;
}

const lineText = l => l.toks.map(t => t.str).join(' ');
// visual left-to-right string, gluing tokens that touch (keeps numbers like 8204-05-26 intact)
export function visualLTR(l) {
  const toks = [...l.toks].sort((a, b) => a.x - b.x);
  let s = '', prevEnd = null;
  for (const t of toks) {
    if (prevEnd !== null) s += (t.x - prevEnd > 1.5 ? ' ' : '');
    s += t.str; prevEnd = t.x + t.w;
  }
  return s;
}

// withFonts: also record each token's PDF font name (tok.fontBase), e.g. "AAAAAM+TimesNewRomanPSMT"
export async function readPages(pdfjs, bytes, opts = {}, withFonts = false) {
  const doc = await pdfjs.getDocument({ data: bytes.slice(0), isEvalSupported: false, ...opts }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const lines = groupLines(tc.items);
    if (withFonts) {
      await page.getOperatorList();
      const names = {};
      for (const l of lines) for (const t of l.toks) {
        if (!(t.font in names)) { try { names[t.font] = page.commonObjs.get(t.font).name || ''; } catch { names[t.font] = ''; } }
        t.fontBase = names[t.font];
      }
    }
    pages.push({ index: p - 1, lines, text: lines.map(lineText).join('\n') });
  }
  // Scanned letter: its text is a machine reading (invisible OCR text over a picture), or there is no text at all.
  const info = (await doc.getMetadata().catch(() => null))?.info || {};
  let scanned = /ocr|tesseract/i.test(`${info.Creator} ${info.Producer}`) || !pages.some(p => p.text.trim());
  for (let p = 1; p <= Math.min(doc.numPages, 3) && !scanned; p++) {
    const ops = await (await doc.getPage(p)).getOperatorList();
    scanned = ops.fnArray.some((fn, i) => fn === pdfjs.OPS.setTextRenderingMode && ops.argsArray[i][0] === 3);
  }
  return { doc, pages, scanned };
}

// ---------- detection ----------

// The form may continue on the next page(s); include pages until the signature label.
const flat = pg => pg.text.replace(/\s+/g, '');
const SIG_LABEL = /חתימתה?(מצהיר|מומחה)|ריהצמה?תמיתח|החמומה?תמיתח/;
const hasSigLabel = pg => SIG_LABEL.test(flat(pg));
// a page that carries the rest of the form: more declaration items, the closing sentence or a signature
const looksLikeFormRest = pg => /יש\/?אין|נתתי\/?לאנתתי|אםהשבתבחיוב|זהשמיוזאתחתימתי|חתימ/.test(flat(pg));
export function findFormPages(pages, formPage) {
  if (!formPage) return [];
  const out = [formPage];
  for (let i = formPage.index + 1; !hasSigLabel(out[out.length - 1]) && i < pages.length && out.length < 3; i++) {
    if (!looksLikeFormRest(pages[i])) break;
    out.push(pages[i]);
  }
  // the declaration header may sit on the page before the one that scored best
  const prev = pages[formPage.index - 1];
  if (prev && !/הצהרתמומחה/.test(flat(formPage)) && /הצהרתמומחה/.test(flat(prev))) out.unshift(prev);
  return out;
}

export function findFormPage(pages) {
  let best = null, bestScore = 0;
  for (const pg of pages) {
    const t = pg.text.replace(/\s+/g, ' ');
    let s = 0;
    if (/הצהרת מומחה/.test(t)) s += 3;
    if (/ניגוד עניינים/.test(t)) s += 1;
    if (/מחק את המיותר/.test(t)) s += 2;
    if (/חתימת המצהיר/.test(t)) s += 1;
    if (s > bestScore) { bestScore = s; best = pg; }
  }
  return bestScore >= 3 ? best : null;
}

export function findCaseNumber(pages, formPage) {
  const search = pg => {
    for (const l of pg.lines) { const m = visualLTR(l).match(CASE_RE); if (m) return m[0]; }
    return null;
  };
  const first = (formPage && search(formPage)) || search(pages[0]);
  if (first) return first;
  // elsewhere in the file: only if a single number appears (a decision may cite other cases)
  const others = [...new Set(pages.map(search).filter(Boolean))];
  return others.length === 1 ? others[0] : '';
}

// Old form ("טופס 6", תקנה 89) has a judge-name field.
export function isOldForm(formPage) {
  return formPage.lines.some(l => /החתום/.test(lineText(l))) &&
         formPage.lines.some(l => /השופט/.test(lineText(l)) && /שם/.test(lineText(l)));
}

// Best-effort guess of the judge's name from the whole document.
export function guessJudge(pages, formPage) {
  const all = pages.filter(p => p !== formPage).map(p => p.lines.map(lineText).join('\n')).join('\n');
  const m = all.match(/(?:כבוד|כב['׳])\s*(סגן\s+הנשיא|סגנית\s+הנשיאה|הנשיא|הנשיאה|השופטת|השופט)\s+([א-ת"'׳״\-]+(?:\s+[א-ת"'׳״\-]+){1,2})/);
  return m ? `${m[1]} ${m[2]}`.trim() : '';
}

// ---------- layout targets ----------

function tokIdx(line, pred) { return line.toks.findIndex(pred); }

// Returns {circles:[{x0,x1,y,size}], fields:[{text, xRight, y, size, ltr?}], sig:{cx, yBottom, size}}
// measure(str) -> relative advance width; used to locate a phrase inside a long RTL text token.
function rangeInToken(tok, start, len, measure) {
  const W = measure(tok.str) || 1;
  const right = tok.x + tok.w - tok.w * measure(tok.str.slice(0, start)) / W;
  const left = tok.x + tok.w - tok.w * measure(tok.str.slice(0, start + len)) / W;
  return { x0: left, x1: right };
}

export function computeTargets(formPage, { name, id, judge }, measure = s => s.length) {
  const L = formPage.lines;
  const circles = [], fields = [];
  const old = isOldForm(formPage);

  // ---- circles: "אין לי" after "יש /", and "לא נתתי" after "נתתי /"
  for (const l of L) {
    const t = l.toks;
    // phrase inside one token, e.g. "1. ☐ יש/אין לי קרבה..." or "יש/אין"
    let done = false;
    for (const tok of t) {
      const m = tok.str.match(/(?:^|[\s☐□])יש\s*\/\s*(אין(?:\s*לי)?)/) || tok.str.match(/(?:^|[\s☐□])נתתי\s*\/\s*(לא(?:\s*נתתי)?)/);
      if (!m) continue;
      const start = m.index + m[0].length - m[1].length;
      let { x0, x1 } = rangeInToken(tok, start, m[1].length, measure);
      // "לי" / "נתתי" may be the next token
      const nxt = t[t.indexOf(tok) + 1];
      if (!/\s/.test(m[1]) && nxt && /^(לי|נתתי)/.test(nxt.str) && x0 - (nxt.x + nxt.w) < tok.size) {
        const w2 = nxt.str.startsWith('לי') ? 2 : 4;
        x0 = rangeInToken(nxt, 0, w2, measure).x0;
      }
      circles.push({ x0, x1, y: tok.y, size: tok.size }); done = true; break;
    }
    if (done) continue;
    // scanned letters (OCR): the slash is glued to the next word or lost: "יש" "/אין" "לי", "יש" "אין" "לי", "נתתי" "/לא" "נתתי"
    for (let i = 0; i + 1 < t.length && i < 5; i++) {
      const w = t[i].str.replace(/^[□☐]/, ''), a = t[i + 1];
      const m = w === 'יש' ? a.str.match(/^\/?\s*(אין(?:\s*לי)?)$/) : w === 'נתתי' ? a.str.match(/^\/?\s*(לא(?:\s*נתתי)?)$/) : null;
      if (!m) continue;
      let { x0, x1 } = rangeInToken(a, a.str.length - m[1].length, m[1].length, measure);
      const nxt = t[i + 2];
      if (/^(אין|לא)$/.test(m[1]) && nxt && nxt.str === (w === 'יש' ? 'לי' : 'נתתי') && x0 - (nxt.x + nxt.w) < a.size * 1.5) x0 = nxt.x;
      circles.push({ x0, x1, y: a.y, size: Math.max(a.size, t[i].size) }); done = true; break;
    }
    if (done) continue;
    // separate tokens: "יש" "/" "אין" "לי"
    for (let i = 0; i + 2 < t.length; i++) {
      if (t[i].str.replace(/^□/, '') === 'יש' && t[i + 1].str === '/' && /^אין/.test(t[i + 2].str)) {
        const a = t[i + 2], b = !/^אין\s*לי/.test(a.str) && t[i + 3] && /^לי/.test(t[i + 3].str) ? t[i + 3] : null;
        const x0 = b ? rangeInToken(b, 0, 2, measure).x0 : (a.str.length > 6 ? rangeInToken(a, 0, a.str.match(/^אין(\s*לי)?/)[0].length, measure).x0 : a.x);
        circles.push({ x0, x1: a.x + a.w, y: a.y, size: a.size }); break;
      }
      if (/^נתתי$/.test(t[i].str.replace(/^[□☐]/, '')) && t[i + 1].str === '/' && /^לא/.test(t[i + 2].str)) {
        const a = t[i + 2], b = !/^לא\s*נתתי/.test(a.str) && t[i + 3] && /^נתתי/.test(t[i + 3].str) ? t[i + 3] : null;
        const x0 = b ? rangeInToken(b, 0, 4, measure).x0 : (a.str.length > 8 ? rangeInToken(a, 0, a.str.match(/^לא(\s*נתתי)?/)[0].length, measure).x0 : a.x);
        circles.push({ x0, x1: a.x + a.w, y: a.y, size: a.size }); break;
      }
    }
  }

  // ---- name / id / judge
  const minX = l => Math.min(...l.toks.map(t => t.x));
  if (old) {
    const lName = L.find(l => /החתום/.test(lineText(l)));
    if (lName) fields.push({ text: name, xRight: minX(lName) - 10, y: lName.y, size: lName.toks[0].size * 0.8 });
    const lId = L.find(l => /זהות/.test(lineText(l)));
    if (lId) {
      const zi = tokIdx(lId, t => /זהות/.test(t.str));
      const colon = lId.toks.slice(zi + 1).find(t => t.str === ':') || lId.toks[zi];
      fields.push({ text: id, xRight: colon.x - 10, y: lId.y, size: lId.toks[0].size * 0.8, ltr: true });
    }
    const lJudge = L.find(l => /השופט/.test(lineText(l)) && /שם/.test(lineText(l)));
    if (lJudge && judge) fields.push({ text: judge, xRight: minX(lJudge) - 10, y: lJudge.y, size: lJudge.toks[0].size * 0.8 });
  } else {
    // table form: header cells "שם" and "מס' זהות"; values go in the row below, centred
    for (const l of L) {
      const nameTok = l.toks.find(t => /^ש[םס]$/.test(t.str)); // OCR reads שם as שס
      const idTok = l.toks.find(t => /זהות/.test(t.str));
      if (nameTok && idTok) {
        const idTokens = l.toks.filter(t => /זהות|מס/.test(t.str));
        const idL = Math.min(...idTokens.map(t => t.x)), idR = Math.max(...idTokens.map(t => t.x + t.w));
        const next = L.find(l2 => l2.y < l.y - 2 && /מספר\s*תיק|בית\s*משפט|בעניין/.test(lineText(l2)));
        const gap = next ? l.y - next.y : nameTok.size * 3;
        const size = Math.min(nameTok.size * 1.3, gap * 0.42);
        const rowY = l.y + nameTok.size * 0.35 - gap / 2 - size * 0.35;
        fields.push({ text: name, xCenter: nameTok.x + nameTok.w / 2, y: rowY, size });
        fields.push({ text: id, xCenter: (idL + idR) / 2, y: rowY, size, ltr: true });
        break;
      }
    }
  }

  // ---- signature above "חתימת המצהיר"
  let sig = null;
  const lSig = L.find(l => /חתימת/.test(lineText(l)) && /המצהיר/.test(lineText(l))) || L.find(l => /חתימת\s*ה?מומחה/.test(lineText(l)));
  if (lSig) {
    let x0 = Infinity, x1 = -Infinity;
    for (const tok of lSig.toks) {
      const i = tok.str.search(/חתימת\s*המצהיר/);
      if (i >= 0) { const m = tok.str.match(/חתימת\s*המצהיר/)[0]; const r = rangeInToken(tok, i, m.length, measure); x0 = r.x0; x1 = r.x1; break; }
      if (/^(חתימת|המצהיר)$/.test(tok.str)) { x0 = Math.min(x0, tok.x); x1 = Math.max(x1, tok.x + tok.w); }
    }
    sig = { cx: (x0 + x1) / 2, yBottom: lSig.y - lSig.toks[0].size * 0.4, size: lSig.toks[0].size };
    // a short signature line ("_____") just above the label, over it: sign on it
    const under = L.flatMap(l => l.toks)
      .filter(t => /^_{5,}$/.test(t.str) && t.w > 35 && t.w < 170 && t.y > lSig.y && t.y - lSig.y < 40 && t.x < x1 && t.x + t.w > x0)
      .sort((a, b) => (a.y - lSig.y) - (b.y - lSig.y))[0];
    if (under) sig = { cx: under.x + under.w / 2, yBottom: under.y - under.size * 0.3, size: lSig.toks[0].size };
  }
  return { old, circles, fields, sig };
}

// What could not be filled on the form, in words (an unmarked item must never pass unnoticed).
export function formGaps(formPages, targets) {
  const items = formPages.flatMap(p => p.lines).filter(l => /השבת/.test(lineText(l)) && /בחיוב/.test(lineText(l))).length;
  const marked = targets.reduce((n, t) => n + t.circles.length, 0);
  const gaps = [];
  if (marked < (items || 1)) gaps.push(items ? `סומנו ${marked} מתוך ${items} סעיפים` : 'הסעיפים לא סומנו');
  if (!targets.some(t => t.fields.length >= 2)) gaps.push('השם ומספר הזהות לא נכנסו');
  if (!targets.some(t => t.sig)) gaps.push('לא נמצא המקום לחתימה');
  return gaps;
}

// ---------- drawing ----------

// pageIdx: number or array of page indexes; targets: one targets object or an array (same order)
export async function buildOutput({ PDFLib, fontkit }, bytes, pageIdx, targetsIn, fontBytes, sigPng, sigWidth) {
  const { PDFDocument, rgb } = PDFLib;
  const idxs = Array.isArray(pageIdx) ? pageIdx : [pageIdx];
  const all = Array.isArray(targetsIn) ? targetsIn : [targetsIn];
  const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const out = await PDFDocument.create();
  out.registerFontkit(fontkit);
  const copied = await out.copyPages(src, idxs);
  const font = await out.embedFont(fontBytes, { subset: true });
  const color = rgb(...BLUE);
  const img = sigPng ? await out.embedPng(sigPng) : null;
  copied.forEach((page, k) => {
    out.addPage(page);
    const targets = all[k];
    if (!targets) return;
    for (const f of targets.fields) {
      if (!f.text) continue;
      const txt = f.text; // fontkit lays out RTL runs itself
      const w = font.widthOfTextAtSize(txt, f.size);
      const x = f.xCenter !== undefined ? f.xCenter - w / 2 : f.xRight - w;
      page.drawText(txt, { x, y: f.y, size: f.size, font, color });
    }
    for (const c of targets.circles) {
      const cx = (c.x0 + c.x1) / 2, cy = c.y + c.size * 0.33;
      page.drawEllipse({ x: cx, y: cy, xScale: (c.x1 - c.x0) / 2 + c.size * 0.35, yScale: c.size * 0.72,
        borderColor: color, borderWidth: Math.max(0.8, c.size * 0.07), opacity: 0, borderOpacity: 1 });
    }
    if (targets.sig && img) {
      const w = sigWidth || Math.max(95, targets.sig.size * 9);
      const h = w * img.height / img.width;
      page.drawImage(img, { x: targets.sig.cx - w / 2, y: targets.sig.yBottom, width: w, height: h });
    }
  });
  out.setTitle('טופס ניגוד עניינים');
  return out.save();
}

// Copy some pages into a new, unfilled PDF (kept in history so a form can be re-filled later).
export async function extractPages({ PDFLib }, bytes, idxs) {
  const { PDFDocument } = PDFLib;
  const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const out = await PDFDocument.create();
  for (const p of await out.copyPages(src, idxs)) out.addPage(p);
  return out.save();
}
