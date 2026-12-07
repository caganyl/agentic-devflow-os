"use strict";
// Shared canvas helpers: pan/zoom camera with pointer handling, isometric projection, shaded boxes.

const ISO = (() => {
  const TW = 32, TH = 16;                       // tile diamond, world px
  const P = (x, y, z = 0) => [(x - y) * TW / 2, (x + y) * TH / 2 - z];

  function hexToRgb(hex) {
    const h = hex.replace('#', '');
    const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function shade(hex, f) {                       // f in [-1, 1]: darken / lighten
    const [r, g, b] = hexToRgb(hex);
    const t = f < 0 ? 0 : 255, p = Math.abs(f);
    const c = v => Math.round((t - v) * p + v);
    return `rgb(${c(r)},${c(g)},${c(b)})`;
  }
  function rgba(hex, a) { const [r, g, b] = hexToRgb(hex); return `rgba(${r},${g},${b},${a})`; }
  function mix(a, b, t) {
    const A = hexToRgb(a), B = hexToRgb(b);
    const c = i => Math.round(A[i] + (B[i] - A[i]) * t).toString(16).padStart(2, '0');
    return '#' + c(0) + c(1) + c(2);
  }
  function poly(ctx, pts, fill, stroke, lw = 1) {
    ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
  }
  // Box with min corner (x, y) in tiles, size w (along x) by d (along y), height h px, base z px.
  function box(ctx, x, y, w, d, h, z, top, left, right, edge) {
    const a = P(x, y, z + h), b = P(x + w, y, z + h), c = P(x + w, y + d, z + h), e = P(x, y + d, z + h);
    const c0 = P(x + w, y + d, z), e0 = P(x, y + d, z), b0 = P(x + w, y, z);
    poly(ctx, [e, c, c0, e0], left);             // +y face (front-left)
    poly(ctx, [c, b, b0, c0], right);            // +x face (front-right)
    poly(ctx, [a, b, c, e], top, edge, 0.6);
  }
  function tile(ctx, x, y, w, d, fill, stroke) { poly(ctx, [P(x, y), P(x + w, y), P(x + w, y + d), P(x, y + d)], fill, stroke, 0.5); }

  class Camera {
    constructor(canvas) {
      this.cv = canvas; this.x = 0; this.y = 0; this.k = 1; this.min = 0.2; this.max = 8;
      this.W = 1; this.H = 1; this.dpr = 1; this.anim = null; this.changed = true;
    }
    resize() {
      const r = this.cv.getBoundingClientRect(); const dpr = window.devicePixelRatio || 1;
      const W = Math.max(1, r.width), H = Math.max(1, r.height);
      if (W === this.W && H === this.H && dpr === this.dpr) return false;
      this.W = W; this.H = H; this.dpr = dpr;
      this.cv.width = Math.round(W * dpr); this.cv.height = Math.round(H * dpr);
      this.changed = true;
      return true;
    }
    apply(ctx) { const s = this.k * this.dpr; ctx.setTransform(s, 0, 0, s, (this.W / 2 - this.x * this.k) * this.dpr, (this.H / 2 - this.y * this.k) * this.dpr); }
    screen(ctx) { ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0); }
    toScreen(wx, wy) { return [(wx - this.x) * this.k + this.W / 2, (wy - this.y) * this.k + this.H / 2]; }
    toWorld(sx, sy) { return [(sx - this.W / 2) / this.k + this.x, (sy - this.H / 2) / this.k + this.y]; }
    view() { const [x0, y0] = this.toWorld(0, 0), [x1, y1] = this.toWorld(this.W, this.H); return {x0, y0, x1, y1}; }
    fitK(b, pad = 30) { return Math.max(this.min, Math.min(this.max, Math.min((this.W - pad * 2) / Math.max(1, b.x1 - b.x0), (this.H - pad * 2) / Math.max(1, b.y1 - b.y0)))); }
    fit(b, pad = 30, ms = 0) { const k = this.fitK(b, pad); this.go((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2, k, ms); }
    go(x, y, k, ms = 350) {
      k = Math.max(this.min, Math.min(this.max, k));
      if (!ms) { this.x = x; this.y = y; this.k = k; this.anim = null; this.changed = true; return; }
      this.anim = {t0: performance.now(), ms, from: [this.x, this.y, this.k], to: [x, y, k]};
    }
    zoomAt(sx, sy, f) {
      const [wx, wy] = this.toWorld(sx, sy);
      this.k = Math.max(this.min, Math.min(this.max, this.k * f));
      this.x = wx - (sx - this.W / 2) / this.k; this.y = wy - (sy - this.H / 2) / this.k;
      this.anim = null; this.changed = true;
    }
    step(now) {
      if (!this.anim) return false;
      const a = this.anim, t = Math.min(1, (now - a.t0) / a.ms), e = t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      // Zoom moves in log space so long zooms feel even.
      this.x = a.from[0] + (a.to[0] - a.from[0]) * e; this.y = a.from[1] + (a.to[1] - a.from[1]) * e;
      this.k = Math.exp(Math.log(a.from[2]) + (Math.log(a.to[2]) - Math.log(a.from[2])) * e);
      this.changed = true;
      if (t >= 1) this.anim = null;
      return true;
    }
  }

  // Pointer handling: drag to pan, wheel / pinch to zoom, click and hover callbacks in CSS px.
  function attach(cam, h = {}) {
    const cv = cam.cv; const pts = new Map(); let drag = null, pinch = null, moved = false;
    const pos = ev => { const r = cv.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
    cv.addEventListener('pointerdown', ev => {
      cv.setPointerCapture(ev.pointerId); pts.set(ev.pointerId, pos(ev)); moved = false;
      if (pts.size === 1) drag = {p: pos(ev), x: cam.x, y: cam.y};
      if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = {d: Math.hypot(a[0] - b[0], a[1] - b[1]), k: cam.k}; drag = null; }
    });
    cv.addEventListener('pointermove', ev => {
      const p = pos(ev);
      if (pts.has(ev.pointerId)) pts.set(ev.pointerId, p);
      if (pinch && pts.size === 2) {
        const [a, b] = [...pts.values()]; const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        cam.zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (pinch.k * d / pinch.d) / cam.k); moved = true; return;
      }
      if (drag) {
        const dx = p[0] - drag.p[0], dy = p[1] - drag.p[1];
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = true; cv.classList.add('dragging');
        cam.x = drag.x - dx / cam.k; cam.y = drag.y - dy / cam.k; cam.anim = null; cam.changed = true;
        h.onPan && h.onPan();
        return;
      }
      h.onHover && h.onHover(p[0], p[1], ev);
    });
    const end = ev => {
      const p = pos(ev); const was = pts.has(ev.pointerId);
      pts.delete(ev.pointerId); cv.classList.remove('dragging');
      if (pts.size < 2) pinch = null;
      if (was && !moved && pts.size === 0 && ev.type === 'pointerup') h.onClick && h.onClick(p[0], p[1], ev);
      if (pts.size === 0) drag = null;
    };
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
    cv.addEventListener('pointerleave', () => { if (!drag) h.onLeave && h.onLeave(); });
    cv.addEventListener('wheel', ev => {
      ev.preventDefault(); const p = pos(ev);
      cam.zoomAt(p[0], p[1], Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0018)));
      h.onZoom && h.onZoom();
    }, {passive: false});
    cv.addEventListener('dblclick', ev => { const p = pos(ev); h.onDblClick ? h.onDblClick(p[0], p[1], ev) : cam.zoomAt(p[0], p[1], 1.8); });
  }

  return { TW, TH, P, shade, rgba, mix, poly, box, tile, Camera, attach };
})();
