"use strict";
// C4 — isometric code city: districts = projects/apps, blocks = folders, buildings = files.
// Footprint ~ symbols, height ~ dependencies; lit windows = heat of the run; beams = agents now.

const CITY = (() => {
  const $ = DF.$, esc = DF.esc;
  const {P, shade, rgba, poly} = ISO;
  const cv = $('#city-canvas'); const ctx = cv.getContext('2d');
  const cam = new ISO.Camera(cv); cam.min = 0.05; cam.max = 8;
  const FONT = getComputedStyle(document.documentElement).getPropertyValue('--font') || 'sans-serif';
  let visible = false, raf = 0, city = null, cityFor = null, rot = 0, hover = -1, userMoved = false, dirty = true;

  // ---------- squarified treemap ----------
  function squarify(items, rect) {
    // items: [{value, ...}] -> sets item.rect within rect {x, y, w, h}
    const total = items.reduce((s, i) => s + i.value, 0) || 1;
    const scale = rect.w * rect.h / total;
    const list = items.map(i => Object.assign(i, {area: i.value * scale})).sort((a, b) => b.area - a.area);
    let {x, y, w, h} = rect; let row = [];
    const worst = (r, side) => { const s = r.reduce((a, b) => a + b.area, 0); const mx = Math.max(...r.map(i => i.area)), mn = Math.min(...r.map(i => i.area));
      return Math.max(side * side * mx / (s * s), s * s / (side * side * mn)); };
    const layoutRow = (r, side) => {
      const s = r.reduce((a, b) => a + b.area, 0);
      if (w >= h) { const cw = s / h; let cy = y; for (const i of r) { const ih = i.area / cw; i.rect = {x, y: cy, w: cw, h: ih}; cy += ih; } x += cw; w -= cw; }
      else { const ch = s / w; let cx = x; for (const i of r) { const iw = i.area / ch; i.rect = {x: cx, y, w: iw, h: ch}; cx += iw; } y += ch; h -= ch; }
    };
    for (const item of list) {
      const side = Math.min(w, h);
      if (!row.length || worst(row.concat(item), side) <= worst(row, side)) row.push(item);
      else { layoutRow(row, side); row = [item]; }
    }
    if (row.length) layoutRow(row, Math.min(w, h));
    return list;
  }
  const inset = (r, m) => ({x: r.x + m, y: r.y + m, w: Math.max(0.2, r.w - 2 * m), h: Math.max(0.2, r.h - 2 * m)});

  function build() {
    const data = MAP.data; if (!data || !data.files) return null;
    const files = data.files;
    const units = new Map();
    const unitDir = new Map(((data.layers && data.layers.units) || []).map(u => [u.name, u.dir]));
    files.forEach((f, i) => {
      if (!units.has(f.unit)) units.set(f.unit, {name: f.unit, layer: f.layer, blocks: new Map()});
      const u = units.get(f.unit);
      let rel = f.path; const base = unitDir.get(f.unit);
      if (base && rel.startsWith(base + '/')) rel = rel.slice(base.length + 1);
      const parts = rel.split('/'); if (parts[0] === 'src' && parts.length > 2) parts.shift();
      const block = parts.length > 1 ? parts[0] : '·';
      if (!u.blocks.has(block)) u.blocks.set(block, []);
      u.blocks.get(block).push(i);
    });
    const lot = fi => 3 + files[fi].symbols * 1.1;
    const districts = [...units.values()].map(u => {
      const blocks = [...u.blocks.entries()].map(([name, list]) => ({name, files: list, value: list.reduce((s, fi) => s + lot(fi), 0) * 1.5 + 6}));
      return Object.assign(u, {blocks, value: blocks.reduce((s, b) => s + b.value, 0) * 1.35 + 20});
    });
    const area = districts.reduce((s, d) => s + d.value, 0);
    const side = Math.sqrt(area) * 1.05;
    squarify(districts, {x: 0, y: 0, w: side, h: side});
    const buildings = [];
    for (const d of districts) {
      d.inner = inset(d.rect, Math.min(2.2, Math.min(d.rect.w, d.rect.h) * 0.12));
      squarify(d.blocks, d.inner);
      for (const b of d.blocks) {
        b.inner = inset(b.rect, Math.min(0.9, Math.min(b.rect.w, b.rect.h) * 0.12));
        const lots = b.files.map(fi => ({fi, value: lot(fi)}));
        squarify(lots, b.inner);
        for (const l of lots) {
          const r = inset(l.rect, Math.min(0.35, Math.min(l.rect.w, l.rect.h) * 0.16));
          const f = files[l.fi]; const deg = f.fan_in + f.fan_out;
          buildings.push({fi: l.fi, rect: r, h: 10 + 13 * Math.log2(1 + deg) + Math.min(40, f.symbols * 1.6), layer: f.layer});
        }
      }
    }
    return {size: side, districts, buildings, byFile: new Map(buildings.map((b, i) => [b.fi, i]))};
  }

  // ---------- rotation ----------
  function rp(x, y) {
    const S = city.size;
    switch (rot) { case 1: return [S - y, x]; case 2: return [S - x, S - y]; case 3: return [y, S - x]; default: return [x, y]; }
  }
  function rr(r) {
    const [ax, ay] = rp(r.x, r.y), [bx, by] = rp(r.x + r.w, r.y + r.h);
    return {x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay)};
  }

  // ---------- drawing ----------
  function plate(r, z, fill, stroke) { poly(ctx, [P(r.x, r.y, z), P(r.x + r.w, r.y, z), P(r.x + r.w, r.y + r.h, z), P(r.x, r.y + r.h, z)], fill, stroke, 1 / cam.k); }
  function hash(n) { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); }
  function drawBuilding(b, r, t, info) {
    const base = MAP.fileColor(b.fi);
    const sel = info.sel === b.fi, dim = info.dim && !info.dim.has(b.fi);
    const hv = MAP.opts.heat ? MAP.heatLevel(b.fi) : 0;
    ctx.globalAlpha = dim ? 0.22 : 1;
    const top = shade(base, 0.12), left = shade(base, -0.15), right = shade(base, -0.34);
    const {x, y, w, h: d} = r; const H = b.h;
    const A = P(x, y, H), B = P(x + w, y, H), C = P(x + w, y + d, H), D = P(x, y + d, H);
    const C0 = P(x + w, y + d, 0), D0 = P(x, y + d, 0), B0 = P(x + w, y, 0);
    poly(ctx, [D, C, C0, D0], left); poly(ctx, [C, B, B0, C0], right);
    // windows
    const px = cam.k * Math.min(w, d) * 16;
    if (px > 10 && H * cam.k > 18) {
      const rows = Math.max(1, Math.floor(H / 9)), lit = 0.08 + hv * 0.85;
      for (const face of ['l', 'r']) {
        const len = face === 'l' ? w : d, cols = Math.max(1, Math.floor(len * 2.2));
        for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
          const on = hash(b.fi * 131 + i * 17 + j * 7 + (face === 'l' ? 0 : 999)) < lit;
          const u0 = (j + 0.25) / cols * len, u1 = (j + 0.7) / cols * len, z0 = 4 + i * 9, z1 = z0 + 4.5;
          if (z1 > H - 3) continue;
          const q = face === 'l' ? (u, z) => P(x + u, y + d, z) : (u, z) => P(x + w, y + u, z);
          poly(ctx, [q(u0, z0), q(u1, z0), q(u1, z1), q(u0, z1)], on ? (hv > 0.5 ? '#ffd27a' : '#f5e6a8') : rgba('#0b0f17', 0.35));
        }
      }
    }
    poly(ctx, [A, B, C, D], top, sel ? '#ffffff' : rgba('#000000', 0.25), sel ? 2.2 / cam.k : 0.6 / cam.k);
    if (hv > 0) poly(ctx, [A, B, C, D], rgba('#ff6b35', 0.15 + hv * 0.5));
    if (info.blast && info.blast.has(b.fi)) poly(ctx, [A, B, C, D], rgba(['#ffffff', '#ff9b4a', '#ffb547', '#f5d76e'][Math.min(3, info.blast.get(b.fi))], 0.55));
    if (info.viol && info.viol.has(b.fi)) { const [cx, cy] = P(x + w / 2, y + d / 2, H + 2); ctx.fillStyle = '#ff5d5d'; ctx.beginPath(); ctx.moveTo(cx, cy - 5 / Math.max(0.5, cam.k)); ctx.lineTo(cx + 4 / Math.max(0.5, cam.k), cy); ctx.lineTo(cx, cy + 5 / Math.max(0.5, cam.k)); ctx.lineTo(cx - 4 / Math.max(0.5, cam.k), cy); ctx.closePath(); ctx.fill(); }
    if (sel || hover === b.fi) poly(ctx, [A, B, C, D], null, '#ffffff', (sel ? 2.4 : 1.4) / cam.k);
    ctx.globalAlpha = 1;
  }
  function roof(b) { const r = rr(b.rect); return P(r.x + r.w / 2, r.y + r.h / 2, b.h); }
  function frame() {
    raf = 0;
    if (!visible) return;
    const tNow = performance.now(), t = tNow / 1000;
    const resized = cam.resize();
    const data = MAP.data;
    if (data && data.files && (!city || cityFor !== data)) { city = build(); cityFor = data; userMoved = false; fit(0); }
    if (resized && city && !userMoved) fit(0);
    const anim = cam.step(tNow);
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height);
    if (!city) return;
    cam.apply(ctx);
    const S = city.size;
    // ground
    poly(ctx, [P(-3, -3), P(S + 3, -3), P(S + 3, S + 3), P(-3, S + 3)], '#0f1521', rgba('#5b9dff', 0.15), 1 / cam.k);
    const blast = MAP.blastFiles();
    const viol = new Set(); if (MAP.opts.viol) for (const e of data.edges) if (e[4]) { viol.add(data.nodes[e[0]][0]); viol.add(data.nodes[e[1]][0]); }
    const info = {sel: MAP.selectedFile(), blast, viol, dim: blast ? new Set(blast.keys()) : null};
    for (const d of city.districts) {
      const c = MAP.LAYER_COLORS[d.layer] || '#8ea0bf';
      plate(rr(d.rect), 0, '#151c2b', rgba(c, 0.55));
      for (const b of d.blocks) plate(rr(b.rect), 0.5, '#1b2435', rgba('#ffffff', 0.05));
    }
    const view = cam.view();
    const list = city.buildings.map(b => ({b, r: rr(b.rect)}))
      .filter(({r}) => { const [sx] = P(r.x, r.y + r.h), [ex] = P(r.x + r.w, r.y); const [, sy] = P(r.x, r.y, 150), [, ey] = P(r.x + r.w, r.y + r.h);
        return !(sx > view.x1 || ex < view.x0 || sy > view.y1 || ey < view.y0); })
      .sort((p, q) => (p.r.x + p.r.w / 2 + p.r.y + p.r.h / 2) - (q.r.x + q.r.w / 2 + q.r.y + q.r.h / 2));
    for (const {b, r} of list) drawBuilding(b, r, t, info);
    // dependency arcs for the selection + violation arcs
    const sel = info.sel; const arcs = [];
    if (sel >= 0 && MAP.opts.edges !== 'off') {
      for (const [fi, o] of MAP.I.fileOut[sel]) arcs.push([sel, fi, o.v ? '#ff5d5d' : '#5b9dff']);
      for (const [fi, o] of MAP.I.fileIn[sel]) arcs.push([fi, sel, o.v ? '#ff5d5d' : '#9fb0c9']);
    }
    for (const ei of MAP.violEdges()) { const e = data.edges[ei]; const a = data.nodes[e[0]][0], b = data.nodes[e[1]][0]; if (a >= 0 && b >= 0 && a !== b) arcs.push([a, b, '#ff5d5d']); }
    if (arcs.length > 300) arcs.length = 300;
    const seenArc = new Set();
    for (const [a, b, c] of arcs) {
      const k = a + '>' + b; if (seenArc.has(k)) continue; seenArc.add(k);
      const ba = city.buildings[city.byFile.get(a)], bb = city.buildings[city.byFile.get(b)]; if (!ba || !bb) continue;
      const A = roof(ba), B = roof(bb); const lift = 40 + Math.hypot(B[0] - A[0], B[1] - A[1]) * 0.25;
      ctx.strokeStyle = rgba(c, 0.8); ctx.lineWidth = 1.6 / cam.k; ctx.beginPath(); ctx.moveTo(A[0], A[1]);
      ctx.quadraticCurveTo((A[0] + B[0]) / 2, Math.min(A[1], B[1]) - lift, B[0], B[1]); ctx.stroke();
      ctx.fillStyle = c; ctx.beginPath(); ctx.arc(B[0], B[1], 2.2 / cam.k, 0, Math.PI * 2); ctx.fill();
    }
    // live beams
    const tags = [];
    if (MAP.opts.live) for (const tch of MAP.liveTouches()) {
      const bi = city.byFile.get(tch.fi); if (bi == null) continue; const b = city.buildings[bi];
      const [x, y] = roof(b); const deny = tch.e.kind === 'deny'; const c = deny ? '#ff5d5d' : DF.accent(tch.e.agent || DF.MAIN);
      const g = ctx.createLinearGradient(0, y - 160, 0, y); g.addColorStop(0, rgba(c, 0)); g.addColorStop(1, rgba(c, deny && Math.floor(t * 4) % 2 ? 0.35 : 0.65));
      ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(x - 6, y); ctx.lineTo(x - 2, y - 160); ctx.lineTo(x + 2, y - 160); ctx.lineTo(x + 6, y); ctx.closePath(); ctx.fill();
      const pulse = (t * 1.3 + tch.fi * 0.2) % 1;
      ctx.strokeStyle = rgba(c, 1 - pulse); ctx.lineWidth = 2 / cam.k; ctx.beginPath(); ctx.ellipse(x, y, 8 + pulse * 18, (8 + pulse * 18) / 2, 0, 0, Math.PI * 2); ctx.stroke();
      tags.push({x, y: y - 160, text: `${deny ? '⛔ ' : ''}${DF.short(tch.e.agent || DF.MAIN)}${tch.e.tool ? ' · ' + tch.e.tool : ''}`, c});
    }
    // labels (screen space)
    cam.screen(ctx);
    for (const d of city.districts) {
      const r = rr(d.rect); const [x, y] = cam.toScreen(...P(r.x + r.w / 2, r.y + r.h, 0));
      const wpx = r.w * 16 * cam.k; if (wpx < 50) continue;
      const c = MAP.LAYER_COLORS[d.layer] || '#8ea0bf';
      ctx.font = `800 ${Math.min(13, 9 + cam.k * 2)}px ${FONT}`; const text = d.name.length > 34 ? d.name.slice(0, 33) + '…' : d.name;
      const w = ctx.measureText(text).width + 14; ctx.fillStyle = 'rgba(11,15,23,.85)'; ctx.beginPath(); ctx.roundRect(x - w / 2, y + 6, w, 19, 9.5); ctx.fill();
      ctx.strokeStyle = c; ctx.lineWidth = 1; ctx.stroke(); ctx.fillStyle = c; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, x, y + 16);
      if (cam.k > 0.9) for (const b of d.blocks) { if (b.name === '·') continue; const br = rr(b.rect); if (br.w * 16 * cam.k < 70) continue;
        const [bx, by] = cam.toScreen(...P(br.x + br.w / 2, br.y + br.h, 0.5)); ctx.font = `600 10.5px ${FONT}`; ctx.fillStyle = '#8ea0bf'; ctx.fillText(b.name, bx, by + 8); }
    }
    for (const g of tags) { const [x, y] = cam.toScreen(g.x, g.y); ctx.font = `700 10.5px ${FONT}`; const w = ctx.measureText(g.text).width + 12;
      ctx.fillStyle = rgba(g.c, 0.95); ctx.beginPath(); ctx.roundRect(x - w / 2, y - 9, w, 17, 8.5); ctx.fill(); ctx.fillStyle = '#0b0f17'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(g.text, x, y); }
    if (anim || tags.length || dirty) raf = requestAnimationFrame(frame);
    dirty = false;
  }
  function bounds() {
    const S = city.size; const pts = [P(0, 0, 160), P(S, 0, 160), P(S, S), P(0, S)];
    return {x0: Math.min(...pts.map(p => p[0])), x1: Math.max(...pts.map(p => p[0])), y0: Math.min(...pts.map(p => p[1])), y1: Math.max(...pts.map(p => p[1])) + 30};
  }
  function fit(ms = 400) { if (!city) return; cam.resize(); cam.fit(bounds(), 20, ms); refresh(); }
  function refresh() { dirty = true; if (visible && !raf) raf = requestAnimationFrame(frame); }
  function hitTest(sx, sy) {
    if (!city) return -1;
    const [wx, wy] = cam.toWorld(sx, sy);
    const list = city.buildings.map(b => ({b, r: rr(b.rect)})).sort((p, q) => (q.r.x + q.r.w / 2 + q.r.y + q.r.h / 2) - (p.r.x + p.r.w / 2 + p.r.y + p.r.h / 2));
    for (const {b, r} of list) {
      const pts = [P(r.x, r.y, b.h), P(r.x + r.w, r.y, b.h), P(r.x + r.w, r.y, 0), P(r.x + r.w, r.y + r.h, 0), P(r.x, r.y + r.h, 0), P(r.x, r.y + r.h, b.h)];
      let inside = false;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i], [xj, yj] = pts[j];
        if ((yi > wy) !== (yj > wy) && wx < (xj - xi) * (wy - yi) / (yj - yi) + xi) inside = !inside;
      }
      if (inside) return b.fi;
    }
    return -1;
  }
  ISO.attach(cam, {
    onHover(sx, sy) {
      const h = hitTest(sx, sy); if (h !== hover) { hover = h; refresh(); }
      cv.classList.toggle('pointer', h >= 0);
      const tip = $('#map-tip');
      if (h < 0) { tip.hidden = true; return; }
      const f = MAP.data.files[h]; const heat = MAP.heat.get(h);
      tip.hidden = false; tip.innerHTML = `<b>${esc(f.path)}</b>${esc((MAP.data.layers.labels || {})[f.layer] || f.layer)} · ${f.symbols} sembol · ← ${f.fan_in} / → ${f.fan_out}${heat ? ` · bu run'da ${heat} dokunuş` : ''}`;
      tip.style.left = Math.min(cam.W - 330, sx + 14) + 'px'; tip.style.top = (sy + 14) + 'px';
    },
    onLeave() { hover = -1; $('#map-tip').hidden = true; refresh(); },
    onClick(sx, sy) { const h = hitTest(sx, sy); if (h >= 0) MAP.selectFile(h); refresh(); },
    onDblClick(sx, sy) { const h = hitTest(sx, sy); if (h >= 0) focusFile(h); else cam.zoomAt(sx, sy, 1.8); refresh(); },
    onPan() { userMoved = true; refresh(); }, onZoom() { userMoved = true; refresh(); },
  });
  function focusFile(fi) {
    if (!city) { setTimeout(() => focusFile(fi), 120); return; }
    const bi = city.byFile.get(fi); if (bi == null) return;
    const b = city.buildings[bi]; const r = rr(b.rect); const [x, y] = P(r.x + r.w / 2, r.y + r.h / 2, b.h / 2);
    MAP.selectFile(fi); userMoved = true; cam.go(x, y, Math.max(cam.k, 2.2), 600); refresh(); setTimeout(refresh, 650);
  }
  document.querySelector('#view-harita [data-act="city-rot-l"]').onclick = () => { rot = (rot + 3) % 4; refresh(); };
  document.querySelector('#view-harita [data-act="city-rot-r"]').onclick = () => { rot = (rot + 1) % 4; refresh(); };
  DF.on('snapshot', () => visible && refresh());
  DF.on('project', () => { city = null; cityFor = null; });
  return {
    show() { visible = true; refresh(); }, hide() { visible = false; if (raf) cancelAnimationFrame(raf); raf = 0; },
    refresh, fit: (ms) => { userMoved = false; fit(ms); }, focusFile,
  };
})();
