// Pinch-zoom (and pan when zoomed) on a preview canvas only; the rest of the app stays unzoomable.
// Double-tap toggles zoom.
export function enableZoom(canvas) {
  if (canvas._zoomBox) return canvas._zoomBox;
  const box = document.createElement('div');
  box.className = 'zoombox';
  canvas.replaceWith(box); box.append(canvas);
  canvas._zoomBox = box;
  let s = 1, tx = 0, ty = 0, g = null, lastTap = 0;
  const apply = () => {
    canvas.style.transform = s === 1 ? '' : `translate(${tx}px, ${ty}px) scale(${s})`;
    box.style.touchAction = s > 1 ? 'none' : 'pan-y';
    box.classList.toggle('zoomed', s > 1);
  };
  const clamp = () => {
    const w = box.clientWidth, h = box.clientHeight;
    s = Math.min(5, Math.max(1, s));
    tx = Math.min(0, Math.max(w - w * s, tx)); ty = Math.min(0, Math.max(h - h * s, ty));
    if (s < 1.03) { s = 1; tx = 0; ty = 0; }
  };
  const pt = (t, r) => ({ x: t.clientX - r.left, y: t.clientY - r.top });
  box.addEventListener('touchstart', e => {
    const r = box.getBoundingClientRect();
    if (e.touches.length === 2) {
      const a = pt(e.touches[0], r), b = pt(e.touches[1], r);
      g = { kind: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y), m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, s0: s, tx0: tx, ty0: ty };
    } else if (e.touches.length === 1) {
      const p = pt(e.touches[0], r), now = Date.now();
      if (now - lastTap < 300) { // double tap
        if (s > 1) { s = 1; tx = 0; ty = 0; } else { s = 2.5; tx = p.x - p.x * s; ty = p.y - p.y * s; clamp(); }
        apply(); lastTap = 0; g = null; e.preventDefault(); return;
      }
      lastTap = now;
      g = s > 1 ? { kind: 'pan', p0: p, tx0: tx, ty0: ty } : null;
    }
  }, { passive: false });
  box.addEventListener('touchmove', e => {
    if (!g) return;
    const r = box.getBoundingClientRect();
    if (g.kind === 'pinch' && e.touches.length === 2) {
      e.preventDefault();
      const a = pt(e.touches[0], r), b = pt(e.touches[1], r);
      const d = Math.hypot(a.x - b.x, a.y - b.y), m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const ns = Math.min(5, Math.max(1, g.s0 * d / g.d0));
      const cx = (g.m0.x - g.tx0) / g.s0, cy = (g.m0.y - g.ty0) / g.s0; // content point under the fingers
      s = ns; tx = m.x - cx * ns; ty = m.y - cy * ns; clamp(); apply();
    } else if (g.kind === 'pan' && e.touches.length === 1) {
      e.preventDefault();
      const p = pt(e.touches[0], r);
      tx = g.tx0 + (p.x - g.p0.x); ty = g.ty0 + (p.y - g.p0.y); clamp(); apply();
    }
  }, { passive: false });
  box.addEventListener('touchend', e => { if (e.touches.length === 0) { g = null; clamp(); apply(); } });
  box.resetZoom = () => { s = 1; tx = 0; ty = 0; apply(); };
  apply();
  return box;
}
