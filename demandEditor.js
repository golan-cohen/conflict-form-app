// Manual editing of one payment demand: the party's name, its share of the fee and the amount.
// The sentence on the letter is rebuilt from these; the caller re-renders the PDF live.

export const BUILTIN_SHARES = [
  { word: 'מחצית משכר הטרחה', frac: 1 / 2 },
  { word: 'שליש משכר הטרחה', frac: 1 / 3 },
  { word: 'את מלוא שכר הטרחה', frac: 1 },
];
export const ROLE_LABEL = { pl: 'תובעים', def: 'נתבעים', third: "צד ג'" };
export const sentenceOf = st => `על ${st.who} לשלם ${st.share}, ${st.amount} ש״ח כולל מע״מ.`;

// Recover {who, share, amount} from a sentence made by the app (for older history items).
export function parseSentence(sentence) {
  const m = (sentence || '').match(/^על\s+(.+?)\s+לשלם\s+(.+?),\s*([\d,.]+)\s*ש/);
  return m ? { who: m[1], share: m[2], amount: m[3].replace(/,/g, '') } : null;
}

const OTHER = '__other__';

// opts: { container, state: {party, who, share, amount}, total (fee incl. VAT), custom: () => string[],
//         addCustom: async (word) => void, onChange: (state) => void }
export function demandEditor(opts) {
  const { container, total } = opts;
  const st = opts.state;
  const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

  const role = el('div', { className: 'role-tag' }, el('strong', { textContent: ROLE_LABEL[st.party] || st.party }));
  const who = el('input', { value: st.who, autocomplete: 'off' });
  const share = el('select');
  const other = el('input', { placeholder: 'לדוגמה: רבע משכר הטרחה', autocomplete: 'off' });
  const otherWrap = el('label', { className: 'sub', hidden: true }, 'חלק אחר (יישמר לפעם הבאה)', other);
  const amount = el('input', { value: st.amount, inputMode: 'numeric', autocomplete: 'off' });

  function fillShares() {
    share.innerHTML = '';
    const words = [...BUILTIN_SHARES.map(b => b.word), ...opts.custom().filter(w => !BUILTIN_SHARES.some(b => b.word === w))];
    if (st.share && !words.includes(st.share)) words.push(st.share);
    for (const w of words) share.append(el('option', { value: w, textContent: w }));
    share.append(el('option', { value: OTHER, textContent: 'אחר… (לכתוב חלק חדש)' }));
    share.value = st.share;
  }
  fillShares();

  const changed = () => opts.onChange({ ...st });
  who.addEventListener('input', () => { st.who = who.value.trim() || ROLE_LABEL[st.party]; changed(); });
  share.addEventListener('change', () => {
    if (share.value === OTHER) { otherWrap.hidden = false; other.focus(); return; }
    otherWrap.hidden = true;
    st.share = share.value;
    const b = BUILTIN_SHARES.find(x => x.word === st.share);
    if (b) { st.amount = String(Math.round(total * b.frac)); amount.value = st.amount; }
    changed();
  });
  other.addEventListener('input', () => { if (other.value.trim()) { st.share = other.value.trim(); changed(); } });
  const keepOther = async () => {
    const w = other.value.trim(); if (!w) return;
    await opts.addCustom(w); st.share = w; otherWrap.hidden = true; other.value = ''; fillShares(); changed();
  };
  other.addEventListener('change', keepOther);
  other.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); other.blur(); } });
  amount.addEventListener('input', () => { st.amount = amount.value.replace(/[^\d.]/g, ''); changed(); });

  container.append(
    role,
    el('label', {}, 'שם הצד במכתב', who),
    el('label', {}, 'החלק בתשלום', share),
    otherWrap,
    el('label', {}, 'סכום לתשלום (ש"ח כולל מע"מ)', amount),
  );
  return st;
}
