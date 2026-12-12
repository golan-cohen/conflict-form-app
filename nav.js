// Phone back button = back one screen inside the app (History API). Screens are states like
// { v: 'cases' } or { v: 'case', caseNo }; app.js registers how to show each one.
let show = null, depth = 0;
export function initNav(renderer) {
  show = renderer;
  history.replaceState({ v: 'home', d: 0 }, '');
  addEventListener('popstate', e => { const st = e.state || { v: 'home', d: 0 }; depth = st.d || 0; show(st); });
}
// go forward to a screen (adds a back step)
export function go(state) {
  depth += 1;
  history.pushState({ ...state, d: depth }, '');
  return show(state);
}
// replace the current screen without adding a back step
export function replace(state) {
  history.replaceState({ ...state, d: depth }, '');
  return show(state);
}
// in-app "back" buttons use the same path as the phone's back button
export function back() { if (depth > 0) history.back(); else show({ v: 'home' }); }
// record that a screen was entered by other means (no re-render)
export function mark(state) { depth += 1; history.pushState({ ...state, d: depth }, ''); }
