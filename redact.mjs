// Templates are letters of ANOTHER case. These helpers make sure nothing of that case reaches a new file:
// the replaced lines are really removed from the PDF (not just covered with white), the file is rebuilt
// without the template's hidden parts, and the result is checked before it can be shared.

const WS = c => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
const DELIM = c => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
const mul = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];

// End index of the token starting at i (strings, arrays and dictionaries count as one token).
function tokenEnd(b, i) {
  const c = b[i];
  if (c === 40) { let d = 0; for (; i < b.length; i++) { if (b[i] === 92) i++; else if (b[i] === 40) d++; else if (b[i] === 41 && !--d) return i + 1; } return i; }
  if (c === 60 && b[i + 1] !== 60) { while (i < b.length && b[i] !== 62) i++; return i + 1; }
  if (c === 91 || c === 60) {
    const dict = c === 60; i += dict ? 2 : 1;
    while (i < b.length) {
      if (WS(b[i])) { i++; continue; }
      if (dict ? b[i] === 62 && b[i + 1] === 62 : b[i] === 93) return i + (dict ? 2 : 1);
      i = tokenEnd(b, i);
    }
    return i;
  }
  if (c === 37) { while (i < b.length && b[i] !== 10 && b[i] !== 13) i++; return i; }
  i++;
  while (i < b.length && !WS(b[i]) && !DELIM(b[i])) i++;
  return i;
}

// Drop every text-showing operator whose baseline is one of `ys`; everything else is kept byte for byte.
export function removeTextAt(b, ys) {
  const enc = new TextEncoder(), dec = new TextDecoder('latin1');
  const out = []; let from = 0;
  const cut = (s, e, put = '') => { out.push(b.subarray(from, s), enc.encode(put)); from = e; };
  let ctm = [1, 0, 0, 1, 0, 0], tm = ctm, tlm = ctm, lead = 0; const stack = [];
  let args = [], start = -1;
  const move = (x, y) => { tlm = mul([1, 0, 0, 1, x, y], tlm); tm = tlm; };
  for (let i = 0; i < b.length;) {
    if (WS(b[i])) { i++; continue; }
    const e = tokenEnd(b, i), c = b[i];
    if (c === 37) { i = e; continue; }
    if (start < 0) start = i;
    const t = c === 40 || c === 60 || c === 91 ? null : dec.decode(b.subarray(i, e));
    if (t === null || c === 47 || /^[+\-.\d]/.test(t) || /^(true|false|null)$/.test(t)) { args.push(t === null ? [i, e] : t); i = e; continue; }
    const n = args.map(Number);
    const hit = () => { const y = mul(tm, ctm)[5]; return ys.some(v => Math.abs(v - y) < 0.7); };
    if (t === 'q') stack.push([ctm, lead]);
    else if (t === 'Q') { if (stack.length) [ctm, lead] = stack.pop(); }
    else if (t === 'cm') ctm = mul(n, ctm);
    else if (t === 'BT') tm = tlm = [1, 0, 0, 1, 0, 0];
    else if (t === 'Tm') tm = tlm = n;
    else if (t === 'TL') lead = n[0];
    else if (t === 'Td') move(n[0], n[1]);
    else if (t === 'TD') { lead = -n[1]; move(n[0], n[1]); }
    else if (t === 'T*') move(0, -lead);
    else if (t === 'Tj' || t === 'TJ') { if (hit()) cut(start, e); }
    else if (t === "'") { move(0, -lead); if (hit()) cut(start, e, 'T*'); }
    else if (t === '"') { move(0, -lead); if (hit()) cut(start, e, `${args[0]} Tw ${args[1]} Tc T*`); }
    // the readable copy of the text that some programs keep beside the drawing
    else if ((t === 'BDC' || t === 'DP') && Array.isArray(args[1])) cut(start, e, `${args[0]} <<>> ${t}`);
    else if (t === 'ID') { let k = e; while (k < b.length && !(WS(b[k]) && b[k + 1] === 69 && b[k + 2] === 73 && (k + 3 >= b.length || WS(b[k + 3])))) k++; i = k + 3; args = []; start = -1; continue; }
    args = []; start = -1; i = e;
  }
  out.push(b.subarray(from));
  const res = new Uint8Array(out.reduce((s, x) => s + x.length, 0)); let p = 0;
  for (const x of out) { res.set(x, p); p += x.length; }
  return res;
}

// spots: [{ page, line }] - lines of the template that are about to be replaced. Call before drawing.
export function redactLines(PDFLib, doc, spots) {
  const { PDFName, PDFArray, decodePDFRawStream } = PDFLib;
  const byPage = {};
  for (const s of spots.filter(Boolean)) (byPage[s.page] ||= []).push(...s.line.toks.map(t => t.y));
  for (const [pi, ys] of Object.entries(byPage)) {
    const node = doc.getPage(+pi).node, c = node.Contents();
    const list = c instanceof PDFArray ? c.asArray().map(r => doc.context.lookup(r)) : [c];
    const parts = list.map(s => (s.getUnencodedContents ? s.getUnencodedContents() : decodePDFRawStream(s).decode()));
    const all = new Uint8Array(parts.reduce((n, x) => n + x.length + 1, 0)).fill(10); let p = 0;
    for (const x of parts) { all.set(x, p); p += x.length + 1; }
    node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(removeTextAt(all, ys))));
  }
}

// Save only what the pages use: old content, titles, bookmarks and attachments of the template stay behind.
export async function saveClean(PDFLib, doc, title) {
  const out = await PDFLib.PDFDocument.create();
  for (const p of await out.copyPages(doc, doc.getPageIndices())) {
    for (const k of ['PieceInfo', 'Metadata', 'Thumb', 'StructParents']) p.node.delete(PDFLib.PDFName.of(k));
    out.addPage(p);
  }
  out.setTitle(title);
  return out.save();
}

// <number>-<month>-<year>; a phone or account number does not look like this
const CASE_ALL = /(?<![\d-])\d{3,6}\s*-\s*(?:0[1-9]|1[0-2])\s*-\s*\d{2}(?![\d-])/g;
const squash = s => (s || '').replace(/[\s"'״׳‎‏‪-‮⁦-⁩]/g, '');
const personOf = j => squash((j || '').replace(/כבוד|כב['׳]|סגנית?|ה?נשיאה?|השופטת?|הרשמת?|הבכירה?/g, ' '));

// texts: every line of the finished file; now/old: { caseNo, judge, court } of this case and of the template.
// Returns what is still there from the other case.
export function leftovers(texts, now, old) {
  const found = new Set();
  const all = texts.map(squash).join('\n');
  for (const t of texts) for (const m of t.match(CASE_ALL) || []) {
    const n = m.replace(/\s/g, '');
    if (n !== now.caseNo) found.add(`מספר תיק ${n}`);
  }
  const oj = personOf(old.judge), nj = personOf(now.judge);
  if (oj.length > 3 && !nj.includes(oj) && all.includes(oj)) found.add(old.judge);
  const oc = squash(old.court);
  if (oc.length > 5 && !squash(now.court).includes(oc) && all.includes(oc)) found.add(old.court);
  return [...found];
}
export function assertNoLeftovers(texts, now, old) {
  const l = leftovers(texts, now, old);
  if (l.length) throw new Error(`הקובץ לא הופק: בתבנית שבהגדרות נשארו נתונים של תיק אחר (${l.join(', ')}). יש להסיר אותם מהתבנית ולהעלות אותה מחדש.`);
}
