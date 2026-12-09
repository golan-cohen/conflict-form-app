/**
 * טופס ניגוד עניינים – עיבוד לילי של מיילי "מינוי מומחה"
 *
 * רץ בחשבון הגוגל שלך, כל ערב בסביבות 20:00 (שעון ישראל):
 *   1. מחפש ב-Gmail מיילים חדשים שהנושא שלהם מכיל "מינוי מומחה" ויש בהם PDF.
 *   2. מוצא בקובץ את דף "הצהרת מומחה … ניגוד עניינים".
 *   3. ממלא שם, ת"ז, מעגל על "אין לי" / "לא נתתי", ומוסיף חתימה.
 *   4. שומר "טופס ניגוד עניינים <מספר תיק>.pdf" בתיקייה ב-Drive, ושולח לך אותו במייל.
 *   5. מסמן את המייל בתווית כדי שלא יעובד שוב.
 *
 * התקנה: ראו apps-script/README.md. בקצרה: ממלאים את CONFIG, ומריצים פעם אחת את install.
 * הפרטים האישיים (ת"ז, חתימה) נשארים רק בפרויקט ובחשבון ה-Drive שלך, לא בקוד שבגיטהאב.
 */

// ===================== הגדרות (למלא פעם אחת) =====================
const CONFIG = {
  NAME: 'ד"ר מדלן פלדשטיין',
  ID_NUMBER: '',                 // ← מספר תעודת זהות
  SIGNATURE_FILE_ID: '',         // ← מזהה קובץ החתימה ב-Drive (PNG שקוף או JPG)
  OUTPUT_FOLDER_ID: '1eI1T3ojdcZbi9JEk-IpVdjDUFqOrdUfW', // תיקיית "טופס ניגוד עניינים"
  SEND_EMAIL: true,              // לשלוח לך את הטופס המוכן במייל
  SIGNATURE_SCALE: 100,          // גודל החתימה באחוזים
  SUBJECT_TEXT: 'מינוי מומחה',
  LABEL_DONE: 'ניגוד-עניינים-טופל',
  LABEL_NO_FORM: 'ניגוד-עניינים-לא-נמצא',
  RUN_HOUR: 20,
  TIME_ZONE: 'Asia/Jerusalem',
};

// ספריות קוד פתוח (pdf.js, pdf-lib, fontkit) וגופן עברי. הקוד נטען בכל הרצה; לא נשלח שום מידע החוצה.
const NPM = 'https://cdn.jsdelivr.net/npm/';
const APP = 'https://raw.githubusercontent.com/golan-cohen/conflict-form-app/main/';
const LIBS = {
  streams: NPM + 'web-streams-polyfill@3.3.3/dist/polyfill.es2018.min.js',
  pdfjsWorker: NPM + 'pdfjs-dist@3.11.174/legacy/build/pdf.worker.min.js',
  pdfjs: NPM + 'pdfjs-dist@3.11.174/legacy/build/pdf.min.js',
  pdflib: NPM + 'pdf-lib@1.17.1/dist/pdf-lib.min.js',
  fontkit: NPM + '@pdf-lib/fontkit@1.1.1/dist/fontkit.umd.min.js',
  font: APP + 'fonts/hebrew.ttf',
};

// ===================== פעולות להרצה ידנית =====================

/** להריץ פעם אחת: מאשר הרשאות, יוצר תוויות ומתזמן הרצה יומית ב-20:00. */
function install() {
  checkConfig_();
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'nightlyRun')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('nightlyRun').timeBased()
    .atHour(CONFIG.RUN_HOUR).everyDays(1).inTimezone(CONFIG.TIME_ZONE).create();
  getLabel_(CONFIG.LABEL_DONE); getLabel_(CONFIG.LABEL_NO_FORM);
  // מעבדים רק מיילים מהיום הקודם ואילך, לא את כל ההיסטוריה.
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('START_DATE')) {
    const d = new Date(Date.now() - 24 * 3600 * 1000);
    props.setProperty('START_DATE', Utilities.formatDate(d, CONFIG.TIME_ZONE, 'yyyy/MM/dd'));
  }
  DriveApp.getFolderById(CONFIG.OUTPUT_FOLDER_ID).getName();
  console.log('הותקן. ההרצה היומית תתבצע בין 20:00 ל-21:00. מיילים מ-' + props.getProperty('START_DATE') + ' ואילך.');
}

/** בדיקה: מעבד את המייל האחרון עם "מינוי מומחה", גם אם כבר טופל, ושולח את התוצאה. */
async function testLatest() {
  checkConfig_();
  const threads = GmailApp.search(`subject:"${CONFIG.SUBJECT_TEXT}" has:attachment filename:pdf`, 0, 1);
  if (!threads.length) { console.log('לא נמצא מייל עם "' + CONFIG.SUBJECT_TEXT + '" ו-PDF מצורף.'); return; }
  const report = await processThreads_(threads, false);
  console.log(report.join('\n'));
}

/** מבטל את ההרצה היומית. */
function uninstall() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'nightlyRun')
    .forEach(t => ScriptApp.deleteTrigger(t));
  console.log('ההרצה היומית בוטלה.');
}

// ===================== ההרצה היומית =====================

async function nightlyRun() {
  checkConfig_();
  const start = PropertiesService.getScriptProperties().getProperty('START_DATE') || '';
  const q = `subject:"${CONFIG.SUBJECT_TEXT}" has:attachment filename:pdf` +
    ` -label:"${CONFIG.LABEL_DONE}" -label:"${CONFIG.LABEL_NO_FORM}"` + (start ? ` after:${start}` : '');
  const threads = GmailApp.search(q, 0, 30);
  if (!threads.length) { console.log('אין מיילים חדשים.'); return; }
  const report = await processThreads_(threads, true);
  console.log(report.join('\n'));
}

async function processThreads_(threads, label) {
  const libs = loadLibs_();
  const sig = loadSignature_();
  const folder = DriveApp.getFolderById(CONFIG.OUTPUT_FOLDER_ID);
  const me = Session.getEffectiveUser().getEmail();
  const report = [], problems = [];

  for (const thread of threads) {
    let found = 0, pdfs = 0, failed = false;
    const subject = thread.getFirstMessageSubject();
    for (const msg of thread.getMessages()) {
      if (msg.getSubject().indexOf(CONFIG.SUBJECT_TEXT) < 0) continue;
      for (const att of msg.getAttachments({ includeInlineImages: false })) {
        const isPdf = att.getContentType() === 'application/pdf' || /\.pdf$/i.test(att.getName());
        if (!isPdf) continue;
        pdfs++;
        try {
          const bytes = Uint8Array.from(att.getBytes(), b => b & 255);
          const res = await fillForm(libs, bytes, sig);
          if (!res) continue;
          found++;
          const name = 'טופס ניגוד עניינים' + (res.caseNo ? ' ' + res.caseNo : '') + '.pdf';
          const blob = Utilities.newBlob(toJavaBytes_(res.bytes), 'application/pdf', name);
          const existing = folder.getFilesByName(name);
          const file = existing.hasNext() && label ? existing.next() : folder.createFile(blob);
          report.push(`✓ ${name} (עמוד ${res.page}) ← "${subject}"`);
          if (!res.caseNo) problems.push(`לא נמצא מספר תיק ב-"${subject}". הקובץ נשמר בלי מספר: ${file.getUrl()}`);
          if (CONFIG.SEND_EMAIL) {
            GmailApp.sendEmail(me, name.replace(/\.pdf$/, ''),
              `הטופס מולא אוטומטית מתוך המייל "${subject}".\nנא לבדוק לפני השליחה.\n\nב-Drive: ${file.getUrl()}`,
              { attachments: [blob], name: 'טופס ניגוד עניינים' });
          }
        } catch (err) {
          failed = true;
          problems.push(`שגיאה בקובץ "${att.getName()}" במייל "${subject}": ${err && err.message || err}`);
          console.error(err && err.stack || err);
        }
      }
    }
    if (!found && !failed) {
      report.push(`✗ לא נמצא דף ניגוד עניינים ב-"${subject}" (${pdfs} קבצי PDF)`);
      problems.push(`לא נמצא דף ניגוד עניינים במייל "${subject}". ייתכן שהקובץ סרוק כתמונה. יש למלא ידנית.`);
      if (label) thread.addLabel(getLabel_(CONFIG.LABEL_NO_FORM));
    } else if (found && !failed && label) {
      thread.addLabel(getLabel_(CONFIG.LABEL_DONE));
    }
    // אם הייתה שגיאה, לא מסמנים, כדי שינסה שוב מחר.
  }

  if (problems.length && CONFIG.SEND_EMAIL) {
    GmailApp.sendEmail(me, 'טופס ניגוד עניינים: דרוש טיפול ידני', problems.join('\n\n'), { name: 'טופס ניגוד עניינים' });
  }
  return report.concat(problems);
}

// ===================== עזרים =====================

function checkConfig_() {
  const miss = [];
  if (!CONFIG.NAME) miss.push('NAME');
  if (!CONFIG.ID_NUMBER) miss.push('ID_NUMBER');
  if (!CONFIG.SIGNATURE_FILE_ID) miss.push('SIGNATURE_FILE_ID');
  if (miss.length) throw new Error('חסר למלא ב-CONFIG: ' + miss.join(', '));
}

function getLabel_(name) { return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name); }

function toJavaBytes_(u8) { return Array.from(new Int8Array(u8.buffer, u8.byteOffset, u8.byteLength)); }

function loadSignature_() {
  const blob = DriveApp.getFileById(CONFIG.SIGNATURE_FILE_ID).getBlob();
  const type = blob.getContentType();
  return { bytes: Uint8Array.from(blob.getBytes(), b => b & 255), type: /png/i.test(type) ? 'png' : 'jpg' };
}

function fetchBytes_(url) {
  const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('הורדת ספרייה נכשלה: ' + url + ' (' + r.getResponseCode() + ')');
  return r;
}

let LIBS_CACHE_ = null;
function loadLibs_() {
  if (LIBS_CACHE_) return LIBS_CACHE_;
  installPolyfills_();
  const g = globalThis, geval = eval;
  if (typeof g.ReadableStream === 'undefined') geval(fetchBytes_(LIBS.streams).getContentText());
  geval(fetchBytes_(LIBS.pdfjsWorker).getContentText()); // sets globalThis.pdfjsWorker → pdf.js runs without a worker
  geval(fetchBytes_(LIBS.pdfjs).getContentText());
  geval(fetchBytes_(LIBS.pdflib).getContentText());
  geval(fetchBytes_(LIBS.fontkit).getContentText());
  const font = Uint8Array.from(fetchBytes_(LIBS.font).getContent(), b => b & 255);
  LIBS_CACHE_ = { pdfjs: g.pdfjsLib, PDFLib: g.PDFLib, fontkit: g.fontkit, font };
  return LIBS_CACHE_;
}

function installPolyfills_() {
  const g = globalThis;
  if (typeof g.setTimeout !== 'function') {
    g.setTimeout = (fn, _ms, ...args) => { Promise.resolve().then(() => fn(...args)); return 0; };
    g.clearTimeout = () => {};
  }
  if (typeof g.self === 'undefined') g.self = g;
  if (typeof g.URL === 'undefined') {
    // We only pass bytes, never URLs; pdf.js just needs the name to exist (instanceof / try-catch checks).
    g.URL = class URL { constructor(u) { throw new TypeError('URL not supported: ' + u); } };
  }
  if (typeof g.DOMException === 'undefined') {
    g.DOMException = class DOMException extends Error {
      constructor(message, name) { super(message); this.name = name || 'Error'; this.code = 0; }
    };
  }
  if (typeof g.URLSearchParams === 'undefined') {
    // Minimal version: pdf.js' bundled polyfills only patch it, they don't create it.
    g.URLSearchParams = class URLSearchParams {
      constructor(init) {
        this._l = [];
        String(init || '').replace(/^\?/, '').split('&').filter(Boolean).forEach(p => {
          const [k, v = ''] = p.split('='); this._l.push([decodeURIComponent(k), decodeURIComponent(v)]);
        });
      }
      append(k, v) { this._l.push([String(k), String(v)]); }
      delete(k, v) { this._l = this._l.filter(([a, b]) => !(a === String(k) && (v === undefined || b === String(v)))); }
      get(k) { const e = this._l.find(([a]) => a === String(k)); return e ? e[1] : null; }
      getAll(k) { return this._l.filter(([a]) => a === String(k)).map(e => e[1]); }
      has(k, v) { return this._l.some(([a, b]) => a === String(k) && (v === undefined || b === String(v))); }
      set(k, v) { this.delete(k); this.append(k, v); }
      forEach(fn, self) { this._l.forEach(([k, v]) => fn.call(self, v, k, this)); }
      get size() { return this._l.length; }
      toString() { return this._l.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&'); }
    };
  }
}

// ===================== מילוי הטופס =====================

/** Returns {bytes, caseNo, page} or null if the declaration page wasn't found. */
async function fillForm(libs, bytes, sig) {
  const { pdfjs, PDFLib, fontkit, font } = libs;
  const pages = await readPages(pdfjs, bytes);
  const formPage = findFormPage(pages);
  if (!formPage) return null;
  const caseNo = findCaseNumber(pages, formPage).replace(/[\\/:*?"<>|]/g, '-');
  const measureFont = fontkit.create(font);
  const t = computeTargets(formPage, { name: CONFIG.NAME, id: CONFIG.ID_NUMBER, judge: '' },
    s => measureFont.layout(s).advanceWidth);
  const sigW = t.sig ? Math.max(95, t.sig.size * 9) * CONFIG.SIGNATURE_SCALE / 100 : 0;
  const out = await buildOutput({ PDFLib, fontkit }, bytes, formPage.index, t, font, sig, sigW);
  return { bytes: out, caseNo, page: formPage.index + 1 };
}

// ---- the logic below mirrors core.mjs of the phone app ----

const BLUE = [0.12, 0.25, 0.85];
const CASE_RE = /\d{3,6}-\d{2}-\d{2}/;

function groupLines(items) {
  const lines = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const x = it.transform[4], y = it.transform[5];
    const size = Math.hypot(it.transform[0], it.transform[1]) || it.height || 10;
    const tok = { str: it.str.trim(), x, y, w: it.width, size };
    let line = lines.find(l => Math.abs(l.y - y) < Math.max(2.5, size * 0.3));
    if (!line) { line = { y, toks: [] }; lines.push(line); }
    line.toks.push(tok);
  }
  for (const l of lines) l.toks.sort((a, b) => b.x - a.x);
  lines.sort((a, b) => b.y - a.y);
  return lines;
}

const lineText = l => l.toks.map(t => t.str).join(' ');
function visualLTR(l) {
  const toks = [...l.toks].sort((a, b) => a.x - b.x);
  let s = '', prevEnd = null;
  for (const t of toks) {
    if (prevEnd !== null) s += (t.x - prevEnd > 1.5 ? ' ' : '');
    s += t.str; prevEnd = t.x + t.w;
  }
  return s;
}

async function readPages(pdfjs, bytes) {
  const doc = await pdfjs.getDocument({
    data: bytes.slice(0), isEvalSupported: false, disableFontFace: true, useSystemFonts: false,
    useWorkerFetch: false, stopAtErrors: false, verbosity: 0,
  }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const lines = groupLines(tc.items);
    pages.push({ index: p - 1, lines, text: lines.map(lineText).join('\n') });
  }
  await doc.destroy();
  return pages;
}

function findFormPage(pages) {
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

function findCaseNumber(pages, formPage) {
  const search = pg => {
    for (const l of pg.lines) { const m = visualLTR(l).match(CASE_RE); if (m) return m[0]; }
    return null;
  };
  return (formPage && search(formPage)) || search(pages[0]) || pages.map(search).find(Boolean) || '';
}

function isOldForm(formPage) {
  return formPage.lines.some(l => /החתום/.test(lineText(l))) &&
         formPage.lines.some(l => /השופט/.test(lineText(l)) && /שם/.test(lineText(l)));
}

function tokIdx(line, pred) { return line.toks.findIndex(pred); }

function rangeInToken(tok, start, len, measure) {
  const W = measure(tok.str) || 1;
  const right = tok.x + tok.w - tok.w * measure(tok.str.slice(0, start)) / W;
  const left = tok.x + tok.w - tok.w * measure(tok.str.slice(0, start + len)) / W;
  return { x0: left, x1: right };
}

function computeTargets(formPage, { name, id, judge }, measure = s => s.length) {
  const L = formPage.lines;
  const circles = [], fields = [];
  const old = isOldForm(formPage);

  for (const l of L) {
    const t = l.toks;
    let done = false;
    for (const tok of t) {
      const m = tok.str.match(/(?:^|[\s☐□])יש\s*\/\s*(אין(?:\s*לי)?)/) || tok.str.match(/(?:^|[\s☐□])נתתי\s*\/\s*(לא(?:\s*נתתי)?)/);
      if (!m) continue;
      const start = m.index + m[0].length - m[1].length;
      let { x0, x1 } = rangeInToken(tok, start, m[1].length, measure);
      const nxt = t[t.indexOf(tok) + 1];
      if (!/\s/.test(m[1]) && nxt && /^(לי|נתתי)/.test(nxt.str) && x0 - (nxt.x + nxt.w) < tok.size) {
        const w2 = nxt.str.startsWith('לי') ? 2 : 4;
        x0 = rangeInToken(nxt, 0, w2, measure).x0;
      }
      circles.push({ x0, x1, y: tok.y, size: tok.size }); done = true; break;
    }
    if (done) continue;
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
    for (const l of L) {
      const nameTok = l.toks.find(t => t.str === 'שם');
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

  let sig = null;
  const lSig = L.find(l => /חתימת/.test(lineText(l)) && /המצהיר/.test(lineText(l)));
  if (lSig) {
    let x0 = Infinity, x1 = -Infinity;
    for (const tok of lSig.toks) {
      const i = tok.str.search(/חתימת\s*המצהיר/);
      if (i >= 0) { const m = tok.str.match(/חתימת\s*המצהיר/)[0]; const r = rangeInToken(tok, i, m.length, measure); x0 = r.x0; x1 = r.x1; break; }
      if (/^(חתימת|המצהיר)$/.test(tok.str)) { x0 = Math.min(x0, tok.x); x1 = Math.max(x1, tok.x + tok.w); }
    }
    sig = { cx: (x0 + x1) / 2, yBottom: lSig.y - lSig.toks[0].size * 0.4, size: lSig.toks[0].size };
  }
  return { old, circles, fields, sig };
}

async function buildOutput({ PDFLib, fontkit }, bytes, formPageIndex, targets, fontBytes, sig, sigWidth) {
  const { PDFDocument, rgb } = PDFLib;
  const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const out = await PDFDocument.create();
  out.registerFontkit(fontkit);
  const [page] = await out.copyPages(src, [formPageIndex]);
  out.addPage(page);
  const font = await out.embedFont(fontBytes, { subset: true });
  const color = rgb(...BLUE);

  for (const f of targets.fields) {
    if (!f.text) continue;
    const w = font.widthOfTextAtSize(f.text, f.size);
    const x = f.xCenter !== undefined ? f.xCenter - w / 2 : f.xRight - w;
    page.drawText(f.text, { x, y: f.y, size: f.size, font, color });
  }
  for (const c of targets.circles) {
    const cx = (c.x0 + c.x1) / 2, cy = c.y + c.size * 0.33;
    page.drawEllipse({ x: cx, y: cy, xScale: (c.x1 - c.x0) / 2 + c.size * 0.35, yScale: c.size * 0.72,
      borderColor: color, borderWidth: Math.max(0.8, c.size * 0.07), opacity: 0, borderOpacity: 1 });
  }
  if (targets.sig && sig && sig.bytes) {
    const img = sig.type === 'png' ? await out.embedPng(sig.bytes) : await out.embedJpg(sig.bytes);
    const w = sigWidth || Math.max(95, targets.sig.size * 9);
    const h = w * img.height / img.width;
    page.drawImage(img, { x: targets.sig.cx - w / 2, y: targets.sig.yBottom, width: w, height: h });
  }
  out.setTitle('טופס ניגוד עניינים');
  return out.save({ useObjectStreams: false });
}
