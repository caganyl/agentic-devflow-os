"use strict";
// C1–C3 — code map: zoomable circle packing (folder / community / layer views) over the Graphify
// graph, dependency edges aggregated to what is visible, layer-rule violations, impact radius,
// paths, and the live layer (which file an agent touches now, heat of the run).

const MAP = (() => {
  const $ = DF.$, esc = DF.esc;
  const cv = $('#map-canvas'); const ctx = cv.getContext('2d');
  const cam = new ISO.Camera(cv); cam.min = 0.02; cam.max = 60;
  const LAYER_COLORS = {presentation: '#5b9dff', infrastructure: '#ff9b4a', application: '#3ecf8e', domain: '#a77bff', core: '#c792ea',
    shared: '#38d4e8', frontend: '#ff7ac6', tests: '#f5c542', unknown: '#8ea0bf', other: '#6f7f9c'};
  const KIND_COLORS = {class: '#5b9dff', interface: '#a77bff', fn: '#3ecf8e', type: '#38d4e8', member: '#8ea0bf', external: '#5f6d87', file: '#e6edf7'};
  const KIND_TR = {class: 'sınıf', interface: 'interface', fn: 'fonksiyon/metot', type: 'tip', member: 'üye', external: 'dış sembol', file: 'dosya'};
  const REL_TR = {calls: 'çağırır', references: 'kullanır', imports: 'import', imports_from: 'import', inherits: 'kalıtım', implements: 'uygular',
    dispatches_to: 'dağıtır', re_exports: 'yeniden dışa aktarır', uses: 'kullanır'};
  const MODES = ['klasor', 'topluluk', 'katman', 'sehir'];
  const FONT = getComputedStyle(document.documentElement).getPropertyValue('--font') || 'sans-serif';
  const SYM_R = 1.6;
  const VIOL_ALL_MAX = 300;     // above this, violations show per chosen rule or per selection
  const MAX_EDGES = 400;        // aggregated edges drawn at once (densest first)

  let visible = false, mode = 'klasor', data = null, dataFor = null, loading = false, loadError = '', pollTimer = 0;
  let I = null;                 // indexes over data
  let tree = null, treeKey = '';
  let selected = null, hover = null, blast = null, pathSel = {from: null, to: null, nodes: null}, violFilter = null;
  let heat = new Map(), heatFor = null;
  let raf = 0, dirty = true, stamp = 0, userMoved = false;
  try { mode = localStorage.getItem('devflow-map-mode') || 'klasor'; } catch (err) { /* ignore */ }
  const opts = {edges: 'selected', live: true, heat: true, viol: true, ext: false};

  // ---------------------------------------------------------------------------
  // data
  // ---------------------------------------------------------------------------
  async function load(force) {
    const p = DF.project();
    if (!p) { data = null; dataFor = null; render(); return; }
    if (loading) return;
    loading = true; loadError = '';
    try {
      const d = await DF.fetchJSON('api/map?project=' + encodeURIComponent(p.id));
      if (!DF.project() || DF.project().id !== p.id) return;
      const changed = !data || dataFor !== p.id || d.built_at_commit !== data.built_at_commit || (d.counts || {}).edges !== ((data.counts || {}).edges)
        || (d.status || {}).built !== ((data.status || {}).built);
      data = d; dataFor = p.id;
      if (changed || force) { index(); tree = null; selected = null; blast = null; pathSel = {from: null, to: null, nodes: null}; userMoved = false; }
      loadHeat();
    } catch (err) { loadError = err.message; }
    finally { loading = false; }
    schedulePoll(); render();
  }
  function schedulePoll() {
    clearTimeout(pollTimer);
    const st = data && data.status && data.status.state;
    if (!visible) return;
    pollTimer = setTimeout(() => load(), st === 'building' ? 3000 : 30000);
  }
  async function loadHeat() {
    const p = DF.project(); if (!p || !data || !data.files) return;
    try {
      const h = await DF.fetchJSON('api/history?project=' + encodeURIComponent(p.id));
      heatFor = p.id; computeHeat(h.events || [], h.run);
    } catch (err) { /* heat is optional */ }
  }
  function computeHeat(events, run) {
    heat = new Map();
    const since = run && run.created_at ? DF.parseTs(run.created_at) : Date.now() - 24 * 3600e3;
    for (const e of events) {
      if (!e.path || DF.parseTs(e.ts) < since) continue;
      const f = resolvePath(e.path); if (f < 0) continue;
      heat.set(f, (heat.get(f) || 0) + (['Write', 'Edit', 'NotebookEdit'].includes(e.tool) ? 2 : e.kind === 'deny' ? 3 : 1));
    }
    dirty = true; renderSide();
  }
  function index() {
    I = null; if (!data || !data.files) return;
    const files = data.files, nodes = data.nodes, edges = data.edges;
    const fileSyms = files.map(() => []), fileNode = new Array(files.length).fill(-1);
    nodes.forEach((n, i) => { if (n[0] >= 0) { if (n[2] === 'file') fileNode[n[0]] = i; else fileSyms[n[0]].push(i); } });
    const outAdj = nodes.map(() => []), inAdj = nodes.map(() => []);
    const fileOut = files.map(() => new Map()), fileIn = files.map(() => new Map());
    const viol = [];
    edges.forEach((e, ei) => {
      outAdj[e[0]].push(ei); inAdj[e[1]].push(ei);
      const a = nodes[e[0]][0], b = nodes[e[1]][0];
      if (a >= 0 && b >= 0 && a !== b) {
        const o = fileOut[a].get(b) || {n: 0, v: ''}; o.n++; if (e[4]) o.v = e[4]; fileOut[a].set(b, o);
        const q = fileIn[b].get(a) || {n: 0, v: ''}; q.n++; if (e[4]) q.v = e[4]; fileIn[b].set(a, q);
      }
      if (e[4]) viol.push(ei);
    });
    const byPath = new Map(files.map((f, i) => [f.path, i]));
    const comm = new Map((data.communities || []).map((c, i) => [c.id, Object.assign({color: hslHex((i * 137.508) % 360, 0.58, 0.62)}, c)]));
    I = {fileSyms, fileNode, outAdj, inAdj, fileOut, fileIn, viol, byPath, comm};
  }
  function hslHex(h, s, l) {
    const k = n => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
    const f = n => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1))))).toString(16).padStart(2, '0');
    return '#' + f(0) + f(8) + f(4);
  }
  function resolvePath(p) {
    if (!I || !p) return -1;
    let key = p.replace(/\\/g, '/').replace(/^\.\//, '');
    if (data.path_prefix) { const k2 = data.path_prefix + '/' + key; if (I.byPath.has(k2)) return I.byPath.get(k2); }
    if (I.byPath.has(key)) return I.byPath.get(key);
    const hit = data.files.findIndex(f => f.path.endsWith('/' + key) || key.endsWith('/' + f.path));
    return hit;
  }

  // ---------------------------------------------------------------------------
  // tree + circle packing
  // ---------------------------------------------------------------------------
  function mk(type, name, parent) { const n = {type, name, parent, children: [], r: 0, x: 0, y: 0, file: -1, sym: -1}; if (parent) parent.children.push(n); return n; }
  function addFile(parent, fi) {
    const f = mk('file', data.files[fi].path.split('/').pop(), parent); f.file = fi;
    for (const si of I.fileSyms[fi]) { const s = mk('sym', data.nodes[si][1], f); s.sym = si; }
    return f;
  }
  function dirInsert(root, parts, fi, prefixName) {
    let cur = root;
    for (const part of parts.slice(0, -1)) {
      let next = cur.children.find(c => c.type === 'dir' && c.name === part);
      if (!next) next = mk('dir', part, cur);
      cur = next;
    }
    return addFile(cur, fi);
  }
  function compress(n) {
    for (const c of n.children) compress(c);
    if (n.type === 'dir' && n.children.length === 1 && n.children[0].type === 'dir') {
      const c = n.children[0]; n.name = n.name + '/' + c.name; n.children = c.children; for (const g of n.children) g.parent = n;
    }
  }
  function buildTree() {
    const root = mk('root', data.project || 'proje', null);
    const files = data.files;
    if (mode === 'topluluk') {
      const groups = new Map();
      files.forEach((f, i) => { const k = f.community == null ? -1 : f.community; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(i); });
      const order = [...groups.keys()].sort((a, b) => groups.get(b).length - groups.get(a).length);
      for (const k of order) {
        const c = mk('community', k < 0 ? '(topluluksuz)' : (I.comm.get(k) || {}).name || `Topluluk ${k}`, root); c.community = k;
        // keep folders inside a community so related files sit together
        const sub = mk('dir', '', null);
        for (const fi of groups.get(k)) dirInsert(sub, files[fi].path.split('/'), fi);
        compress(sub);
        let kids = sub.children;
        while (kids.length === 1 && kids[0].type === 'dir') kids = kids[0].children;
        for (const g of kids) { g.parent = c; c.children.push(g); }
      }
    } else if (mode === 'katman') {
      const layers = (data.layers && data.layers.order) || [];
      for (const L of layers) {
        const band = mk('band', (data.layers.labels || {})[L] || L, root); band.layer = L;
        const units = new Map();
        files.forEach((f, i) => { if (f.layer === L) { if (!units.has(f.unit)) units.set(f.unit, []); units.get(f.unit).push(i); } });
        for (const [uname, list] of [...units.entries()].sort((a, b) => b[1].length - a[1].length)) {
          const unit = mk('unit', uname, band); unit.layer = L;
          const udef = ((data.layers && data.layers.units) || []).find(u => u.name === uname);
          const base = udef ? udef.dir : '';
          const lanes = new Map();
          for (const fi of list) { const lane = files[fi].lane || ''; if (!lanes.has(lane)) lanes.set(lane, []); lanes.get(lane).push(fi); }
          for (const [lane, lf] of lanes) {
            const holder = lane ? mk('dir', lane, unit) : unit;
            const sub = mk('dir', '', null);
            for (const fi of lf) {
              let rel = files[fi].path; if (base && rel.startsWith(base + '/')) rel = rel.slice(base.length + 1);
              const parts = rel.split('/'); if (lane && parts[0] === 'src') parts.shift(); if (lane && parts[0] === lane) parts.shift();
              dirInsert(sub, parts.length ? parts : [files[fi].path], fi);
            }
            compress(sub);
            for (const g of sub.children) { g.parent = holder; holder.children.push(g); }
          }
        }
      }
    } else {
      files.forEach((f, i) => dirInsert(root, f.path.split('/'), i));
      compress(root);
    }
    if (opts.ext) {
      const ext = mk('dir', '(dış semboller)', root); ext.external = true;
      data.nodes.forEach((n, i) => { if (n[2] === 'external') { const s = mk('sym', n[1], ext); s.sym = i; } });
      if (!ext.children.length) root.children.pop();
    }
    // index tree nodes by file / symbol for edge representatives
    const fileTree = new Map(), symTree = new Map();
    (function walk(n, depth) {
      n.depth = depth;
      if (n.type === 'file') fileTree.set(n.file, n);
      if (n.type === 'sym') symTree.set(n.sym, n);
      for (const c of n.children) walk(c, depth + 1);
    })(root, 0);
    layout(root);
    root.fileTree = fileTree; root.symTree = symTree;
    return root;
  }
  // d3-hierarchy's front-chain sibling packing (Wang et al.), enclosing circle approximated.
  function place(b, a, c) {
    const dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy;
    if (d2) {
      let a2 = a.r + c.r; a2 *= a2; let b2 = b.r + c.r; b2 *= b2;
      if (a2 > b2) { const x = (d2 + b2 - a2) / (2 * d2), y = Math.sqrt(Math.max(0, b2 / d2 - x * x)); c.x = b.x - x * dx - y * dy; c.y = b.y - x * dy + y * dx; }
      else { const x = (d2 + a2 - b2) / (2 * d2), y = Math.sqrt(Math.max(0, a2 / d2 - x * x)); c.x = a.x + x * dx - y * dy; c.y = a.y + x * dy + y * dx; }
    } else { c.x = a.x + c.r; c.y = a.y; }
  }
  function intersects(a, b) { const dr = a.r + b.r - 1e-6, dx = b.x - a.x, dy = b.y - a.y; return dr > 0 && dr * dr > dx * dx + dy * dy; }
  function score(node) { const a = node._, b = node.next._, ab = a.r + b.r, dx = (a.x * b.r + b.x * a.r) / ab, dy = (a.y * b.r + b.y * a.r) / ab; return dx * dx + dy * dy; }
  function packSiblings(circles) {
    const n = circles.length; if (!n) return 0;
    let a = circles[0], b, c; a.x = 0; a.y = 0;
    if (n === 1) return a.r;
    b = circles[1]; a.x = -b.r; b.x = a.r; b.y = 0;
    if (n > 2) {
      place(b, a, c = circles[2]);
      a = {_: a}; b = {_: b}; c = {_: c};
      a.next = c.previous = b; b.next = a.previous = c; c.next = b.previous = a;
      pack: for (let i = 3; i < n; ++i) {
        place(a._, b._, c = circles[i]); c = {_: c};
        let j = b.next, k = a.previous, sj = b._.r, sk = a._.r;
        do {
          if (sj <= sk) { if (intersects(j._, c._)) { b = j; a.next = b; b.previous = a; --i; continue pack; } sj += j._.r; j = j.next; }
          else { if (intersects(k._, c._)) { a = k; a.next = b; b.previous = a; --i; continue pack; } sk += k._.r; k = k.previous; }
        } while (j !== k.next);
        c.previous = a; c.next = b; a.next = b.previous = b = c;
        let aa = score(a);
        while ((c = c.next) !== b) { const ca = score(c); if (ca < aa) { a = c; aa = ca; } }
        b = a.next;
      }
    }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of circles) { x0 = Math.min(x0, q.x - q.r); y0 = Math.min(y0, q.y - q.r); x1 = Math.max(x1, q.x + q.r); y1 = Math.max(y1, q.y + q.r); }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2; let R = 0;
    for (const q of circles) { q.x -= cx; q.y -= cy; R = Math.max(R, Math.hypot(q.x, q.y) + q.r); }
    return R;
  }
  function layout(root) {
    (function size(n) {
      if (n.type === 'sym') { n.r = SYM_R; return; }
      for (const c of n.children) size(c);
      if (n.type === 'band' || n.type === 'root' && mode === 'katman') return;
      if (!n.children.length) { n.r = n.type === 'file' ? 3 : 4; return; }
      const pad = n.type === 'file' ? 0.55 : n.type === 'unit' ? 3 : 2.2;
      const circles = n.children.map(c => ({r: c.r + pad, node: c})).sort((p, q) => q.r - p.r);
      const R = packSiblings(circles);
      for (const q of circles) { q.node.rx = q.x; q.node.ry = q.y; }
      n.r = R + (n.type === 'file' ? 0.5 : 1.5) + (n.type !== 'file' ? Math.min(6, R * 0.06) : 0);
    })(root);
    if (mode === 'katman') {
      // bands: rows of unit circles, stacked top to bottom in layer order
      const allD = root.children.flatMap(b => b.children.map(u => u.r * 2));
      const target = Math.max(...allD, 10, Math.sqrt(allD.reduce((s, d) => s + d * d, 0)) * 1.15);
      let y = 0; const gap = 14, labelW = Math.max(130, Math.max(...allD, 10) * 0.45);
      for (const band of root.children) {
        const units = band.children.slice().sort((p, q) => q.r - p.r);
        let x = labelW, rowH = 0, rowY = y + 16;
        for (const u of units) {
          const d = u.r * 2 + 10;
          if (x + d > labelW + target && x > labelW) { x = labelW; rowY += rowH; rowH = 0; }
          u.x = x + u.r + 5; u.y = rowY + u.r + 5; x += d; rowH = Math.max(rowH, d);
        }
        const h = (rowY - y) + rowH + 10;
        band.rect = {x: 0, y, w: labelW + target + 20, h: Math.max(h, 60)};
        band.x = band.rect.w / 2; band.y = y + band.rect.h / 2; band.r = Math.hypot(band.rect.w, band.rect.h) / 2;
        y += band.rect.h + gap;
      }
      const wmax = Math.max(...root.children.map(b => b.rect.w), 100);
      for (const b of root.children) { b.rect.w = wmax; b.x = wmax / 2; }
      root.x = wmax / 2; root.y = y / 2; root.r = Math.hypot(wmax, y) / 2;
      root.rect = {x: 0, y: 0, w: wmax, h: y};
      for (const band of root.children) for (const u of band.children) place2(u);
    } else {
      root.x = 0; root.y = 0;
      place2(root);
    }
    function place2(n) { for (const c of n.children) { c.x = n.x + (c.rx || 0); c.y = n.y + (c.ry || 0); place2(c); } }
  }

  // ---------------------------------------------------------------------------
  // colors
  // ---------------------------------------------------------------------------
  function fileColor(fi) {
    const f = data.files[fi];
    if (mode === 'topluluk') { const c = I.comm.get(f.community); return c ? c.color : '#8ea0bf'; }
    return LAYER_COLORS[f.layer] || '#8ea0bf';
  }
  function heatLevel(fi) { const h = heat.get(fi); if (!h) return 0; const max = Math.max(...heat.values()); return Math.log(1 + h) / Math.log(1 + max); }

  // ---------------------------------------------------------------------------
  // rendering
  // ---------------------------------------------------------------------------
  const OPEN = {root: 0, band: 0, community: 22, unit: 18, dir: 26, file: 30};
  function textW(s, size, weight = 600) { ctx.font = `${weight} ${size}px ${FONT}`; return ctx.measureText(s).width; }
  function fitText(s, size, max, weight = 600) { if (textW(s, size, weight) <= max) return s; while (s.length > 1 && textW(s + '…', size, weight) > max) s = s.slice(0, -1); return s.length > 1 ? s + '…' : ''; }
  let view = null;
  function inView(n) {
    if (n.rect) return !(n.rect.x > view.x1 || n.rect.x + n.rect.w < view.x0 || n.rect.y > view.y1 || n.rect.y + n.rect.h < view.y0);
    return !(n.x - n.r > view.x1 || n.x + n.r < view.x0 || n.y - n.r > view.y1 || n.y + n.r < view.y0);
  }
  function isOpen(n) { if (n.type === 'sym') return false; return n.type === 'root' || n.type === 'band' || n.r * cam.k > OPEN[n.type]; }
  const labels = [];
  function drawNode(n, t) {
    n.seen = stamp; n.open = false;
    if (n.type !== 'root' && !inView(n)) return;
    const rs = n.r * cam.k;
    if (n.type !== 'root' && n.type !== 'band' && rs < 0.5) return;
    const open = isOpen(n) && n.children.length > 0;
    n.open = open;
    const hl = highlightOf(n);
    if (n.type === 'band') {
      const c = LAYER_COLORS[n.layer] || '#8ea0bf';
      ctx.fillStyle = ISO.rgba(c, 0.06); ctx.strokeStyle = ISO.rgba(c, 0.35); ctx.lineWidth = 1 / cam.k;
      ctx.beginPath(); ctx.roundRect(n.rect.x, n.rect.y, n.rect.w, n.rect.h, 8 / cam.k); ctx.fill(); ctx.stroke();
      labels.push({x: n.rect.x + 10 / cam.k, y: n.rect.y + 14 / cam.k, text: n.name.toUpperCase(), size: 12, color: c, align: 'left', weight: 800, band: true, count: countFiles(n)});
    } else if (n.type === 'sym') {
      const kind = data.nodes[n.sym][2];
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      ctx.fillStyle = hl ? hl : KIND_COLORS[kind] || '#8ea0bf'; ctx.fill();
      if (selected === n) { ctx.lineWidth = 2.2 / cam.k; ctx.strokeStyle = '#fff'; ctx.stroke(); }
      if (rs > 7) labels.push({x: n.x, y: n.y + n.r + 9 / cam.k, text: data.nodes[n.sym][1], size: 10.5, color: '#c9d4e5', weight: 600, max: 140});
    } else if (n.type === 'file') {
      const base = fileColor(n.file);
      const hv = opts.heat ? heatLevel(n.file) : 0;
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      if (open) { ctx.fillStyle = ISO.rgba(base, 0.13); ctx.fill(); ctx.strokeStyle = ISO.rgba(base, 0.75); ctx.lineWidth = 1.2 / cam.k; ctx.stroke(); }
      else { ctx.fillStyle = hv > 0 ? ISO.mix(base, '#ff6b35', 0.25 + hv * 0.6) : base; ctx.globalAlpha = dimFile(n.file) ? 0.28 : 0.9; ctx.fill(); ctx.globalAlpha = 1;
        ctx.strokeStyle = ISO.rgba('#0b0f17', 0.7); ctx.lineWidth = 0.8 / cam.k; ctx.stroke(); }
      if (hv > 0 && opts.heat) { ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 2.5 / cam.k + hv * 4 / cam.k, 0, Math.PI * 2); ctx.strokeStyle = ISO.rgba('#ff6b35', 0.25 + hv * 0.5); ctx.lineWidth = (1 + hv * 2.5) / cam.k; ctx.stroke(); }
      if (hl) { ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 3 / cam.k, 0, Math.PI * 2); ctx.strokeStyle = hl; ctx.lineWidth = 2.4 / cam.k; ctx.stroke(); }
      if (selected === n) { ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 1.5 / cam.k, 0, Math.PI * 2); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2.4 / cam.k; ctx.stroke(); }
      if (hover === n) { ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2); ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.lineWidth = 1.4 / cam.k; ctx.stroke(); }
      if (open) labels.push({x: n.x, y: n.y - n.r + 11 / cam.k, text: n.name, size: 11, color: '#e6edf7', weight: 700, max: rs * 1.6});
      else if (rs > 15) labels.push({x: n.x, y: n.y, text: n.name, size: Math.min(12, 8 + rs / 10), color: '#0b0f17', weight: 700, max: rs * 1.9, plain: true});
    } else if (n.type !== 'root') {
      const c = n.type === 'community' ? (I.comm.get(n.community) || {}).color || '#8ea0bf' : n.type === 'unit' ? LAYER_COLORS[n.layer] || '#8ea0bf' : dominant(n);
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      ctx.fillStyle = ISO.rgba(c, n.type === 'dir' ? 0.045 + Math.min(0.05, n.depth * 0.012) : 0.1); ctx.fill();
      ctx.strokeStyle = ISO.rgba(c, open ? 0.45 : 0.6); ctx.lineWidth = (n.type === 'dir' ? 1 : 1.6) / cam.k; ctx.stroke();
      if (!open) { // closed container: show a filled disc sized by content
        ctx.beginPath(); ctx.arc(n.x, n.y, n.r * 0.86, 0, Math.PI * 2); ctx.fillStyle = ISO.rgba(c, 0.22); ctx.fill();
      }
      if (hl) { ctx.beginPath(); ctx.arc(n.x, n.y, n.r + 2 / cam.k, 0, Math.PI * 2); ctx.strokeStyle = hl; ctx.lineWidth = 2.2 / cam.k; ctx.stroke(); }
      if (selected === n) { ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2.2 / cam.k; ctx.stroke(); }
      if (rs > 26) labels.push({x: n.x, y: open ? n.y - n.r + 13 / cam.k : n.y, text: n.name, size: n.type === 'dir' ? 11.5 : 12.5,
        color: n.type === 'dir' ? '#c3cee0' : c, weight: 700, max: rs * 1.7, pill: !open});
    }
    if (open) for (const ch of n.children) drawNode(ch, t);
  }
  function dominant(n) {
    if (n._color) return n._color;
    const counts = new Map();
    (function walk(x) { if (x.type === 'file') { const c = fileColor(x.file); counts.set(c, (counts.get(c) || 0) + 1); } for (const ch of x.children) if (ch.type !== 'sym') walk(ch); })(n);
    let best = '#9fb0c9', bn = 0; for (const [c, k] of counts) if (k > bn) { best = c; bn = k; }
    n._color = best.startsWith('#') ? best : '#9fb0c9';
    return n._color;
  }
  function countFiles(n) { if (n._files != null) return n._files; let s = n.type === 'file' ? 1 : 0; for (const c of n.children) s += countFiles(c); n._files = s; return s; }
  function dimFile(fi) {
    if (violFilter) return !violFiles().has(fi);
    if (blast) return !blast.files.has(fi);
    if (pathSel.nodes) return !pathSel.files.has(fi);
    return false;
  }
  let _vf = null, _vfKey = '';
  function violFiles() {
    const key = violFilter || ''; if (_vf && _vfKey === key) return _vf;
    _vf = new Set(); _vfKey = key;
    for (const ei of I.viol) { const e = data.edges[ei]; if (violFilter && e[4] !== violFilter) continue; _vf.add(data.nodes[e[0]][0]); _vf.add(data.nodes[e[1]][0]); }
    return _vf;
  }
  function highlightOf(n) {
    const fi = n.type === 'file' ? n.file : n.type === 'sym' ? data.nodes[n.sym][0] : -1;
    if (pathSel.nodes) { if (n.type === 'sym' && pathSel.nodes.has(n.sym)) return '#38d4e8'; if (n.type === 'file' && pathSel.files.has(fi)) return '#38d4e8'; }
    if (blast && fi >= 0 && blast.files.has(fi)) return ['#ffffff', '#ff9b4a', '#ffb547', '#f5d76e'][Math.min(3, blast.files.get(fi))];
    return null;
  }
  function rep(treeNode) {
    let n = treeNode;
    while (n.parent && !(n.parent.seen === stamp && n.parent.open)) n = n.parent;
    return n;
  }
  function nodeForSym(si) { const t = tree.symTree.get(si); if (t) return t; const f = data.nodes[si][0]; return f >= 0 ? tree.fileTree.get(f) : null; }
  let edgeCache = null, edgeKey = '';
  function aggregatedEdges() {
    const key = [cam.x, cam.y, cam.k, cam.W, cam.H, opts.edges, opts.viol, opts.ext, mode, selected && (selected.file + ':' + selected.sym), violFilter, !!pathSel.nodes, !!blast].join('|');
    if (edgeCache && key === edgeKey) return edgeCache;
    const agg = new Map();
    const allViol = violAll();
    const selFiles = selected ? selectionFiles(selected) : null;
    const selSyms = selected && selected.type === 'sym' ? new Set([selected.sym]) : null;
    data.edges.forEach((e, ei) => {
      const isV = !!e[4];
      const fa = data.nodes[e[0]][0], fb = data.nodes[e[1]][0];
      let want = opts.edges === 'all';
      if (!want && opts.edges === 'selected' && selected) want = selSyms ? (selSyms.has(e[0]) || selSyms.has(e[1])) : (selFiles.has(fa) || selFiles.has(fb));
      if (isV && allViol && (!violFilter || e[4] === violFilter)) want = true;
      if (pathSel.nodes && pathSel.edges.has(ei)) want = true;
      if (!want) return;
      const na = nodeForSym(e[0]), nb = nodeForSym(e[1]);
      if (!na || !nb) return;
      const ra = rep(na), rb = rep(nb);
      if (ra === rb) return;
      const k = ra.uid + '>' + rb.uid;
      let g = agg.get(k);
      if (!g) { g = {a: ra, b: rb, n: 0, v: 0, inf: 0, path: 0}; agg.set(k, g); }
      g.n++; if (isV) g.v++; if (e[3]) g.inf++; if (pathSel.nodes && pathSel.edges.has(ei)) g.path++;
    });
    let list = [...agg.values()];
    capped = list.length > MAX_EDGES ? list.length : 0;
    if (capped) list = list.sort((p, q) => (q.path - p.path) || (q.v - p.v) || (q.n - p.n)).slice(0, MAX_EDGES);
    edgeCache = list; edgeKey = key;
    return edgeCache;
  }
  let capped = 0;
  function violAll() { return opts.viol && I && (!!violFilter || I.viol.length <= VIOL_ALL_MAX); }
  function selectionFiles(n) {
    const s = new Set();
    (function walk(x) { if (x.type === 'file') s.add(x.file); else if (x.type === 'sym') s.add(data.nodes[x.sym][0]); for (const c of x.children) walk(c); })(n);
    return s;
  }
  function drawEdges() {
    const list = aggregatedEdges();
    for (const g of list) {
      const a = g.a, b = g.b;
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
      const sx = a.x + dx / d * a.r, sy = a.y + dy / d * a.r, ex = b.x - dx / d * b.r, ey = b.y - dy / d * b.r;
      const mx = (sx + ex) / 2 - dy / d * d * 0.12, my = (sy + ey) / 2 + dx / d * d * 0.12;
      const viol = g.v > 0 && opts.viol, onPath = g.path > 0;
      ctx.strokeStyle = onPath ? '#38d4e8' : viol ? 'rgba(255,93,93,.85)' : 'rgba(159,176,201,.38)';
      ctx.lineWidth = (onPath ? 2.6 : viol ? 1.8 : 0.8 + Math.log2(1 + g.n) * 0.6) / cam.k;
      if (g.inf === g.n && !viol && !onPath) ctx.setLineDash([4 / cam.k, 3 / cam.k]); else ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.quadraticCurveTo(mx, my, ex, ey); ctx.stroke();
      // arrow head at the target
      const tx = ex - mx, ty = ey - my, tl = Math.hypot(tx, ty) || 1, ah = (viol || onPath ? 7 : 5) / cam.k;
      ctx.setLineDash([]); ctx.fillStyle = ctx.strokeStyle; ctx.beginPath();
      ctx.moveTo(ex, ey); ctx.lineTo(ex - tx / tl * ah - ty / tl * ah * 0.5, ey - ty / tl * ah + tx / tl * ah * 0.5);
      ctx.lineTo(ex - tx / tl * ah + ty / tl * ah * 0.5, ey - ty / tl * ah - tx / tl * ah * 0.5); ctx.closePath(); ctx.fill();
      if (g.n > 1 && cam.k * d > 120) labels.push({x: mx, y: my, text: String(g.n), size: 9.5, color: viol ? '#ffb3b3' : '#9fb0c9', weight: 700, pill: true});
    }
    ctx.setLineDash([]);
  }
  function liveTouches() {
    const s = DF.snap(); const now = Date.now(); const out = [];
    for (const e of s.events || []) {
      if (!e.path) continue;
      const age = now - DF.parseTs(e.ts); if (age > 90e3) continue;
      const fi = resolvePath(e.path); if (fi < 0) continue;
      out.push({fi, e, age});
    }
    // where each working agent is now
    for (const [id, info] of Object.entries(s.agents || {})) {
      if (!info.working || !info.last || !info.last.path) continue;
      const fi = resolvePath(info.last.path); if (fi < 0) continue;
      out.push({fi, e: {agent: id, tool: info.last.tool, kind: 'here'}, age: 0, here: true});
    }
    return out;
  }
  function drawLive(t) {
    if (!opts.live) return [];
    const touches = liveTouches(); const tags = [];
    const seenFile = new Set();
    for (const tch of touches) {
      const tn = tree.fileTree.get(tch.fi); if (!tn) continue;
      const r = rep(tn);
      const deny = tch.e.kind === 'deny';
      const c = deny ? '#ff5d5d' : DF.accent(tch.e.agent || DF.MAIN);
      const pulse = (t * 1.4 + tch.fi * 0.17) % 1;
      const k = cam.k, base = Math.max(r.r, 6 / k);
      ctx.beginPath(); ctx.arc(r.x, r.y, base + (4 + pulse * 16) / k, 0, Math.PI * 2);
      ctx.strokeStyle = ISO.rgba(c, (1 - pulse) * (tch.here ? 0.9 : 0.7)); ctx.lineWidth = 2.4 / k; ctx.stroke();
      if (deny) { ctx.beginPath(); ctx.arc(r.x, r.y, base + 3 / k, 0, Math.PI * 2); ctx.strokeStyle = Math.floor(t * 4) % 2 ? '#ff5d5d' : '#ffb3b3'; ctx.lineWidth = 3 / k; ctx.stroke(); }
      const key = tch.fi + ':' + (tch.e.agent || '');
      if (!seenFile.has(key)) { seenFile.add(key); tags.push({x: r.x, y: r.y - base, text: `${deny ? '⛔ ' : ''}${DF.short(tch.e.agent || DF.MAIN)}${tch.e.tool ? ' · ' + tch.e.tool : ''}`, color: c}); }
    }
    return tags;
  }
  function frame() {
    raf = 0;
    if (!visible || mode === 'sehir') return;
    const tNow = performance.now(), t = tNow / 1000;
    const resized = cam.resize();
    if (data && data.files && !tree) { tree = buildTree(); let uid = 0; (function u(n) { n.uid = uid++; for (const c of n.children) u(c); })(tree); fitAll(0); }
    if (resized && tree && !userMoved) fitAll(0);
    const animating = cam.step(tNow);
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height);
    if (!tree) { renderEmpty(); return; }
    stamp++; labels.length = 0;
    cam.apply(ctx); view = cam.view();
    drawNode(tree, t);
    if (opts.edges !== 'off' || opts.viol || pathSel.nodes) drawEdges();
    const tags = drawLive(t);
    // labels in screen space; later (deeper) labels give way to earlier ones
    cam.screen(ctx);
    const taken = [];
    for (const l of labels) {
      const [x, y] = cam.toScreen(l.x, l.y);
      if (x < -200 || y < -40 || x > cam.W + 200 || y > cam.H + 40) continue;
      const text = l.max ? fitText(l.text, l.size, Math.max(30, l.max), l.weight) : l.text;
      if (!text) continue;
      ctx.font = `${l.weight} ${l.size}px ${FONT}`; ctx.textAlign = l.align || 'center'; ctx.textBaseline = 'middle';
      if (!l.band) {
        const w = ctx.measureText(text).width + 6, x0 = l.align === 'left' ? x : x - w / 2;
        const box = {x0, x1: x0 + w, y0: y - l.size / 2 - 2, y1: y + l.size / 2 + 2};
        if (taken.some(r => !(box.x1 < r.x0 || box.x0 > r.x1 || box.y1 < r.y0 || box.y0 > r.y1))) continue;
        taken.push(box);
      }
      if (l.pill) { const w = ctx.measureText(text).width + 10; ctx.fillStyle = 'rgba(11,15,23,.78)'; ctx.beginPath(); ctx.roundRect(x - w / 2, y - 8, w, 16, 8); ctx.fill(); }
      ctx.fillStyle = l.color; ctx.fillText(text, x, y);
      if (l.band) { ctx.font = `600 11px ${FONT}`; ctx.fillStyle = '#6f7f9c'; ctx.fillText(`${l.count} dosya`, x, y + 15); }
    }
    for (const g of tags) {
      const [x, y] = cam.toScreen(g.x, g.y);
      ctx.font = `700 10.5px ${FONT}`; const w = ctx.measureText(g.text).width + 12;
      ctx.fillStyle = ISO.rgba(g.color, 0.95); ctx.beginPath(); ctx.roundRect(x - w / 2, y - 26, w, 17, 8.5); ctx.fill();
      ctx.fillStyle = '#0b0f17'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(g.text, x, y - 17.5);
    }
    const note = capped ? `En yoğun ${MAX_EDGES} bağlantı çiziliyor (${capped} grup). Yakınlaş veya bir öğe seç.`
      : opts.viol && I.viol.length > VIOL_ALL_MAX && !violFilter ? `${I.viol.length} kural ihlali var; görmek için sağdan bir kural seç veya bir öğeye tıkla.` : '';
    if (note) { ctx.font = `600 11.5px ${FONT}`; const w = ctx.measureText(note).width + 18; ctx.fillStyle = 'rgba(11,15,23,.88)';
      ctx.beginPath(); ctx.roundRect(12, cam.H - 34, w, 24, 8); ctx.fill(); ctx.fillStyle = '#ffb3b3'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(note, 21, cam.H - 22); }
    const liveActive = opts.live && tags.length;
    if (animating || liveActive || dirty) raf = requestAnimationFrame(frame);
    dirty = false;
  }
  function render() {
    dirty = true;
    if (visible && mode !== 'sehir' && !raf) raf = requestAnimationFrame(frame);
    if (visible && mode === 'sehir' && typeof CITY !== 'undefined') CITY.refresh();
    renderSide(); renderEmpty();
  }
  function fitAll(ms = 400) {
    if (!tree) return;
    const b = tree.rect ? {x0: tree.rect.x, y0: tree.rect.y, x1: tree.rect.x + tree.rect.w, y1: tree.rect.y + tree.rect.h}
      : {x0: tree.x - tree.r, y0: tree.y - tree.r, x1: tree.x + tree.r, y1: tree.y + tree.r};
    cam.fit(b, 24, ms); render();
  }
  function focusNode(n, ms = 500) {
    if (!n) return;
    const target = n.type === 'sym' ? n.parent : n;
    const k = Math.min(cam.max, Math.max(cam.min, Math.min(cam.W, cam.H) * 0.32 / Math.max(target.r, 2)));
    cam.go(target.x, target.y, k, ms); userMoved = true; render();
    setTimeout(render, ms + 30);
  }

  // ---------------------------------------------------------------------------
  // interaction
  // ---------------------------------------------------------------------------
  function hitTest(sx, sy) {
    if (!tree) return null;
    const [wx, wy] = cam.toWorld(sx, sy);
    let best = null;
    (function walk(n) {
      if (n.seen !== stamp) return;
      const inside = n.rect ? (wx >= n.rect.x && wx <= n.rect.x + n.rect.w && wy >= n.rect.y && wy <= n.rect.y + n.rect.h)
        : Math.hypot(wx - n.x, wy - n.y) <= n.r + (n.type === 'sym' ? 2 / cam.k : 0);
      if (!inside) return;
      if (n.type !== 'root') best = n;
      if (n.open) for (const c of n.children) walk(c);
    })(tree);
    return best;
  }
  ISO.attach(cam, {
    onHover(sx, sy) {
      const h = hitTest(sx, sy); if (h !== hover) { hover = h; render(); }
      cv.classList.toggle('pointer', !!h);
      const tip = $('#map-tip');
      if (!h) { tip.hidden = true; return; }
      tip.hidden = false; tip.innerHTML = tipHtml(h);
      tip.style.left = Math.min(cam.W - 330, sx + 14) + 'px'; tip.style.top = (sy + 14) + 'px';
    },
    onLeave() { hover = null; $('#map-tip').hidden = true; render(); },
    onClick(sx, sy) { const h = hitTest(sx, sy); select(h); },
    onDblClick(sx, sy) { const h = hitTest(sx, sy); if (h) focusNode(h); else cam.zoomAt(sx, sy, 1.8); render(); },
    onPan() { userMoved = true; render(); },
    onZoom() { userMoved = true; render(); },
  });
  function tipHtml(n) {
    if (n.type === 'sym') { const s = data.nodes[n.sym]; const f = s[0] >= 0 ? data.files[s[0]].path : 'dış'; return `<b>${esc(s[1])}</b>${esc(KIND_TR[s[2]] || s[2])} · ${esc(f)}${s[4] ? ':' + s[4] : ''}`; }
    if (n.type === 'file') { const f = data.files[n.file]; const h = heat.get(n.file);
      return `<b>${esc(f.path)}</b>${esc((data.layers.labels || {})[f.layer] || f.layer)} · ${f.symbols} sembol · ← ${f.fan_in} / → ${f.fan_out}${h ? ` · bu run'da ${h} dokunuş` : ''}`; }
    return `<b>${esc(n.name)}</b>${countFiles(n)} dosya`;
  }
  function select(n) {
    selected = n; blast = null; violFilter = null; edgeCache = null;
    if (n && n.type !== 'sym' && n.type !== 'file' && pathSel.nodes) pathSel = {from: null, to: null, nodes: null};
    render();
    if (typeof CITY !== 'undefined') CITY.refresh();
  }
  function symbolsOf(n) {
    if (n.type === 'sym') return [n.sym];
    const out = []; for (const fi of selectionFiles(n)) out.push(...I.fileSyms[fi], ...(I.fileNode[fi] >= 0 ? [I.fileNode[fi]] : []));
    return out;
  }
  function computeBlast(n) {
    const start = symbolsOf(n); const depth = new Map(start.map(s => [s, 0]));
    let frontier = start;
    for (let d = 1; d <= 3 && frontier.length; d++) {
      const next = [];
      for (const s of frontier) for (const ei of I.inAdj[s]) { const src = data.edges[ei][0]; if (!depth.has(src)) { depth.set(src, d); next.push(src); } }
      frontier = next;
    }
    const files = new Map();
    for (const [s, d] of depth) { const f = data.nodes[s][0]; if (f >= 0 && (!files.has(f) || files.get(f) > d)) files.set(f, d); }
    return {files, depth};
  }
  function computePath(a, b) {
    const A = new Set(symbolsOf(a)), B = new Set(symbolsOf(b));
    const bfs = (undirected) => {
      const prev = new Map(); const q = [...A]; for (const s of q) prev.set(s, -1);
      while (q.length) {
        const s = q.shift();
        if (B.has(s)) { const nodes = new Set(), edges = new Set(); let c = s; while (c !== -1) { nodes.add(c); const p = prev.get(c); if (p && p.e != null) { edges.add(p.e); c = p.n; } else c = -1; } return {nodes, edges}; }
        const nbrs = I.outAdj[s].map(ei => [data.edges[ei][1], ei]);
        if (undirected) nbrs.push(...I.inAdj[s].map(ei => [data.edges[ei][0], ei]));
        for (const [t2, ei] of nbrs) if (!prev.has(t2)) { prev.set(t2, {n: s, e: ei}); q.push(t2); }
      }
      return null;
    };
    const res = bfs(false) || bfs(true);
    if (!res) return null;
    const files = new Set([...res.nodes].map(s => data.nodes[s][0]).filter(f => f >= 0));
    return Object.assign(res, {files});
  }

  // ---------------------------------------------------------------------------
  // side panel
  // ---------------------------------------------------------------------------
  function statusHtml() {
    const st = data && data.status; if (!st) return '<h3>Kod haritası</h3><span class="muted">yükleniyor…</span>';
    const c = data.counts || {};
    const built = st.built ? DF.ago(Date.now() - st.built * 1000) + ' önce' : '—';
    const lay = data.layers || {};
    const src = lay.source === 'profil' ? `onaylı profil${lay.status ? ' (' + lay.status + ')' : ''}` : lay.source === 'öneri' ? 'öneri (onaylı profil yok)' : lay.source || '—';
    const label = st.state === 'building' ? 'kuruluyor' : st.state === 'failed' ? 'hata' : !data.files ? 'yok' : st.stale ? 'eski' : 'güncel';
    const color = {kuruluyor: 'var(--blue)', hata: 'var(--red)', yok: 'var(--amber)', eski: 'var(--amber)', 'güncel': 'var(--green)'}[label];
    if (!data.files) return `<div class="card-head"><h3>Kod haritası</h3><span class="pill" style="color:${color}">${label}</span></div>
      <p class="muted">Graphify ${st.graphify ? 'kurulu' : 'kurulu değil'}. Harita kurulunca dosyalar, katmanlar ve kural ihlalleri burada özetlenir.</p>`;
    return `<div class="card-head"><h3>Kod haritası</h3><span class="pill" style="color:${color}">${label}</span></div>
      <dl class="kv"><dt>Kuruldu</dt><dd>${esc(built)}</dd>${st.stale ? `<dt>Neden eski</dt><dd>${esc(st.stale)}</dd>` : ''}
      <dt>İçerik</dt><dd>${c.files || 0} dosya · ${c.symbols || 0} sembol · ${c.edges || 0} bağımlılık</dd><dt>Katman kuralı</dt><dd>${esc(src)}</dd></dl>
      ${st.stale || st.state === 'failed' ? `<div class="actions"><button data-act="build">Haritayı güncelle</button></div>` : ''}
      ${(lay.violations || []).length ? `<div class="viol">${lay.violations.map(v => `<button data-viol="${esc(v.rule)}" class="${violFilter === v.rule ? 'on' : ''}">⚠ ${esc(v.rule)} · ${v.count}</button>`).join('')}</div>` : c.files ? '<div class="muted" style="margin-top:6px">Katman kuralına aykırı bağımlılık yok.</div>' : ''}
      ${lay.error ? `<div class="muted" style="color:#ff9a9a">${esc(lay.error)}</div>` : ''}`;
  }
  function depList(map, dir) {
    const rows = [...map.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 12);
    if (!rows.length) return '<span class="muted">yok</span>';
    return `<div class="detail-list">${rows.map(([fi, o]) => `<button data-file="${fi}" title="${esc(data.files[fi].path)}"><span class="${o.v ? 'v' : ''}">${o.v ? '⚠ ' : ''}${esc(data.files[fi].path.split('/').slice(-2).join('/'))}</span><span class="n">${dir}${o.n}</span></button>`).join('')}</div>`;
  }
  function detailHtml() {
    const n = selected;
    if (!data || !data.files) return '';
    if (!n) return `<h3>Seçim</h3><p class="muted">Bir klasöre, dosyaya veya sembole tıkla; çift tıklayınca yakınlaşır. Arama kutusu dosya ve sembol bulur.</p>
      <p class="muted">Kırmızı oklar katman kuralına aykırı bağımlılıklar; turuncu halkalar bu run'da ajanların dokunduğu dosyalar (ısı).</p>`;
    const touches = n.type === 'file' ? (DF.snap().events || []).filter(e => e.path && resolvePath(e.path) === n.file).slice(-6).reverse() : [];
    const acts = (n.type === 'file' || n.type === 'sym' || n.type === 'dir' || n.type === 'unit' || n.type === 'community') ? `<div class="actions">
      <button data-act="blast" class="${blast ? 'on' : ''}">Etki alanı</button>
      <button data-act="path-from" class="${pathSel.from === n ? 'on' : ''}">Yol: buradan</button>
      <button data-act="path-to" class="${pathSel.to === n ? 'on' : ''}" ${pathSel.from && pathSel.from !== n ? '' : 'disabled'}>Yol: buraya</button>
      ${pathSel.nodes || blast ? '<button data-act="clear">Temizle</button>' : ''}</div>` : '';
    let body = '';
    if (n.type === 'sym') {
      const s = data.nodes[n.sym]; const f = s[0] >= 0 ? data.files[s[0]] : null;
      const outs = I.outAdj[n.sym].map(ei => data.edges[ei]), ins = I.inAdj[n.sym].map(ei => data.edges[ei]);
      const row = (e, other) => `<button data-sym="${other}"><span class="${e[4] ? 'v' : ''}">${e[4] ? '⚠ ' : ''}${esc(data.nodes[other][1])}</span><span class="n">${esc(REL_TR[data.relations[e[2]]] || data.relations[e[2]])}</span></button>`;
      body = `<h3>${esc(KIND_TR[s[2]] || s[2])}</h3><h2 style="margin:0 0 6px;font-size:15px">${esc(s[1])}</h2>
        <dl class="kv"><dt>Dosya</dt><dd>${f ? `<button class="linkbtn" data-file="${s[0]}">${esc(f.path)}${s[4] ? ':' + s[4] : ''}</button>` : 'dış sembol'}</dd>
        ${f ? `<dt>Katman</dt><dd>${esc((data.layers.labels || {})[f.layer] || f.layer)} · ${esc(f.unit)}</dd>` : ''}</dl>${acts}
        <h4 class="muted" style="margin:10px 0 4px">Kullandıkları · ${outs.length}</h4><div class="detail-list">${outs.slice(0, 30).map(e => row(e, e[1])).join('') || '<span class="muted">yok</span>'}</div>
        <h4 class="muted" style="margin:10px 0 4px">Onu kullananlar · ${ins.length}</h4><div class="detail-list">${ins.slice(0, 30).map(e => row(e, e[0])).join('') || '<span class="muted">yok</span>'}</div>
        <p class="muted" style="margin-top:8px">Terminalde: <code>claude-devflow map affected "${esc(s[1].replace(/\(\)$/, '').replace(/^\./, ''))}"</code></p>`;
    } else if (n.type === 'file') {
      const f = data.files[n.file]; const comm = I.comm.get(f.community);
      const v = data.edges.filter(e => e[4] && (data.nodes[e[0]][0] === n.file || data.nodes[e[1]][0] === n.file));
      body = `<h3>Dosya</h3><h2 style="margin:0 0 6px;font-size:15px;overflow-wrap:anywhere">${esc(f.path)}</h2>
        <dl class="kv"><dt>Katman</dt><dd><span class="sw" style="background:${LAYER_COLORS[f.layer]}"></span>${esc((data.layers.labels || {})[f.layer] || f.layer)} · ${esc(f.unit)}${f.lane ? ' / ' + esc(f.lane) : ''}</dd>
        <dt>Topluluk</dt><dd>${comm ? `<span class="sw" style="background:${comm.color}"></span>${esc(comm.name)}` : '—'}</dd>
        <dt>Semboller</dt><dd>${f.symbols}</dd><dt>Bağımlılık</dt><dd>← ${f.fan_in} gelen · → ${f.fan_out} giden</dd>
        ${heat.get(n.file) ? `<dt>Bu run</dt><dd>${heat.get(n.file)} dokunuş puanı</dd>` : ''}</dl>${acts}
        ${blast ? `<p class="muted" style="margin-top:8px">Etki alanı: ${blast.files.size - 1} dosya (${[1, 2, 3].map(d => [...blast.files.values()].filter(x => x === d).length).join(' / ')} · 1./2./3. halka)</p>` : ''}
        ${v.length ? `<h4 class="muted" style="margin:10px 0 4px;color:#ff9a9a">Kural ihlalleri · ${v.length}</h4><div class="detail-list">${v.slice(0, 12).map(e => `<button data-sym="${data.nodes[e[0]][0] === n.file ? e[1] : e[0]}"><span class="v">⚠ ${esc(data.nodes[e[0]][1])} → ${esc(data.nodes[e[1]][1])}</span><span class="n">${esc(e[4])}</span></button>`).join('')}</div>` : ''}
        <h4 class="muted" style="margin:10px 0 4px">Bağımlı olduğu dosyalar</h4>${depList(I.fileOut[n.file], '→')}
        <h4 class="muted" style="margin:10px 0 4px">Ona bağlı dosyalar</h4>${depList(I.fileIn[n.file], '←')}
        ${touches.length ? `<h4 class="muted" style="margin:10px 0 4px">Son dokunuşlar</h4><div class="detail-list">${touches.map(e => `<button><span style="color:${e.kind === 'deny' ? '#ff9a9a' : DF.accent(e.agent || DF.MAIN)}">${esc(DF.short(e.agent || DF.MAIN))} · ${esc(e.kind === 'deny' ? '⛔ ' + e.hook : e.tool)}</span><span class="n">${DF.hhmm(e.ts)}</span></button>`).join('')}</div>` : ''}`;
    } else {
      const files = [...selectionFiles(n)];
      const top = files.sort((a, b) => data.files[b].fan_in - data.files[a].fan_in).slice(0, 10);
      const label = {dir: 'Klasör', community: 'Topluluk', unit: n.layer === 'frontend' ? 'Frontend uygulaması' : 'Proje', band: 'Katman'}[n.type] || n.type;
      body = `<h3>${esc(label)}</h3><h2 style="margin:0 0 6px;font-size:15px;overflow-wrap:anywhere">${esc(n.name)}</h2>
        <dl class="kv"><dt>Dosya</dt><dd>${files.length}</dd><dt>Sembol</dt><dd>${files.reduce((s, fi) => s + data.files[fi].symbols, 0)}</dd>
        ${n.type === 'community' && I.comm.get(n.community) && I.comm.get(n.community).graphify ? `<dt>Graphify adı</dt><dd>${esc(I.comm.get(n.community).graphify)}</dd>` : ''}
        ${n.type === 'band' && data.layers.allowed && data.layers.allowed[n.layer] ? `<dt>İzinli</dt><dd>${esc((data.layers.allowed[n.layer] || []).join(', ') || 'hiçbiri')}</dd>` : ''}</dl>${n.type === 'band' ? '' : acts}
        <h4 class="muted" style="margin:10px 0 4px">En çok kullanılan dosyalar</h4><div class="detail-list">${top.map(fi => `<button data-file="${fi}"><span>${esc(data.files[fi].path.split('/').slice(-2).join('/'))}</span><span class="n">← ${data.files[fi].fan_in}</span></button>`).join('')}</div>`;
    }
    return body;
  }
  function liveHtml() {
    const s = DF.snap(); const list = (s.events || []).filter(e => e.path).slice(-8).reverse();
    const working = Object.entries(s.agents || {}).filter(([, v]) => v.working).map(([k]) => k);
    return `<div class="card-head"><h3>Canlı</h3><span class="muted">${working.length ? working.length + ' ajan çalışıyor' : 'ekip boşta'}</span></div>${list.length ? `<div class="detail-list">${list.map(e => {
      const fi = resolvePath(e.path);
      return `<button ${fi >= 0 ? `data-file="${fi}"` : 'disabled'} title="${esc(e.path)}"><span style="color:${e.kind === 'deny' ? '#ff9a9a' : DF.accent(e.agent || DF.MAIN)}">${esc(DF.short(e.agent || DF.MAIN))} · ${esc(e.kind === 'deny' ? '⛔' : e.tool)} · ${esc(e.path.split('/').pop())}</span><span class="n">${DF.hhmm(e.ts)}</span></button>`; }).join('')}</div>`
      : '<span class="muted">Ajanlar dosyalara dokundukça burada ve haritada görünür.</span>'}`;
  }
  function legendHtml() {
    let rows = '';
    if (mode === 'topluluk') rows = [...I.comm.values()].slice(0, 12).map(c => `<span><span class="sw" style="background:${c.color}"></span>${esc(c.name)}</span>`).join('');
    else rows = ((data.layers && data.layers.order) || []).map(l => `<span><span class="sw" style="background:${LAYER_COLORS[l]}"></span>${esc((data.layers.labels || {})[l] || l)}</span>`).join('');
    return `<h3>Gösterim</h3><div class="legend">${rows}</div>
      <div class="legend" style="margin-top:8px">${['class', 'interface', 'fn', 'type'].map(k => `<span><span class="sw" style="background:${KIND_COLORS[k]};border-radius:50%"></span>${KIND_TR[k]}</span>`).join('')}
      <span><span class="sw" style="background:#ff5d5d;height:3px"></span>kural ihlali</span><span><span class="sw" style="background:#ff6b35"></span>ısı (bu run)</span></div>`;
  }
  let sideKey = '';
  function renderSide() {
    if (!visible) return;
    const has = !!(data && data.files);
    for (const id of ['#map-detail', '#map-live-card', '#map-legend']) $(id).hidden = !has;
    if (!has) { $('#map-status').innerHTML = data ? statusHtml() : '<h3>Kod haritası</h3><span class="muted">yükleniyor…</span>'; return; }
    $('#map-status').innerHTML = statusHtml();
    const key = [selected && selected.uid, blast && blast.files.size, pathSel.from && pathSel.from.uid, pathSel.to && pathSel.to.uid, !!pathSel.nodes, heat.size, mode].join('|');
    if (key !== sideKey) { $('#map-detail').innerHTML = detailHtml(); sideKey = key; }
    $('#map-live-card').innerHTML = liveHtml();
    $('#map-legend').innerHTML = legendHtml();
    renderCrumbs();
  }
  function renderCrumbs() {
    const el = $('#map-crumbs'); const chain = [];
    for (let n = selected; n; n = n.parent) chain.unshift(n);
    if (!chain.length && tree) chain.push(tree);
    el.replaceChildren(...chain.map(n => { const b = document.createElement('button');
      b.textContent = n.type === 'sym' ? data.nodes[n.sym][1] : n.type === 'root' ? (data.project || 'proje') : n.name;
      b.onclick = () => { select(n.type === 'root' ? null : n); n.type === 'root' ? fitAll() : focusNode(n); }; return b; }));
  }
  function findTreeFile(fi) { return tree && tree.fileTree.get(Number(fi)); }
  document.querySelector('.map-side').addEventListener('click', ev => {
    const b = ev.target.closest('button'); if (!b) return;
    if (b.dataset.file != null) { const n = findTreeFile(b.dataset.file); if (n) { select(n); focusNode(n); } if (mode === 'sehir' && typeof CITY !== 'undefined') CITY.focusFile(Number(b.dataset.file)); return; }
    if (b.dataset.sym != null) {
      const si = Number(b.dataset.sym), fi = data.nodes[si][0];
      if (mode === 'sehir') { if (fi >= 0 && typeof CITY !== 'undefined') CITY.focusFile(fi); return; }
      const n = tree && (tree.symTree.get(si) || findTreeFile(fi)); if (n) { select(n); focusNode(n); } return; }
    if (b.dataset.viol) { violFilter = violFilter === b.dataset.viol ? null : b.dataset.viol; edgeCache = null; _vf = null;
      if (violFilter) { const first = [...violFiles()][0]; const n = findTreeFile(first); if (n) focusNode(n.parent || n); }
      sideKey = ''; render(); return; }
    const act = b.dataset.act;
    if (act === 'build') build();
    if (act === 'blast' && selected) { blast = blast ? null : computeBlast(selected); pathSel = {from: null, to: null, nodes: null}; edgeCache = null; sideKey = ''; render(); }
    if (act === 'path-from' && selected) { pathSel = {from: selected, to: null, nodes: null}; blast = null; sideKey = ''; render(); }
    if (act === 'path-to' && selected && pathSel.from) {
      const res = computePath(pathSel.from, selected);
      pathSel = Object.assign({from: pathSel.from, to: selected}, res ? res : {nodes: null});
      if (!res) alert('Bu iki öğe arasında haritada bir bağımlılık yolu yok.');
      edgeCache = null; sideKey = ''; render();
    }
    if (act === 'clear') { blast = null; pathSel = {from: null, to: null, nodes: null}; edgeCache = null; sideKey = ''; render(); }
  });
  async function build() {
    const p = DF.project(); if (!p) return;
    try { await DF.fetchJSON('api/map/build?project=' + encodeURIComponent(p.id), {method: 'POST', headers: {'X-DevFlow-Hub': '1'}}); }
    catch (err) { alert('Harita kurulamadı: ' + err.message); }
    setTimeout(() => load(true), 800);
  }

  // ---------------------------------------------------------------------------
  // empty states
  // ---------------------------------------------------------------------------
  function renderEmpty() {
    const el = $('#map-empty'); const p = DF.project();
    let html = '';
    if (!p) html = '<h2>Aktif proje yok</h2><p>Bir projede <code>claude-devflow</code> ile oturum açınca harita burada açılır.</p>';
    else if (loadError) html = `<h2>Harita okunamadı</h2><p>${esc(loadError)}</p><button class="btn secondary" data-act="reload">Tekrar dene</button>`;
    else if (!data) html = '<div class="spinner"></div><p>Kod haritası yükleniyor…</p>';
    else if (!data.files) {
      const st = data.status || {};
      if (st.state === 'building') html = `<div class="spinner"></div><h2>Kod haritası kuruluyor</h2><p>Graphify kodu yerelde tarıyor (yalnızca AST, hiçbir şey dışarı gitmez). Büyük repolarda birkaç dakika sürebilir; hazır olunca kendiliğinden açılır.</p>`;
      else if (!st.graphify) html = `<h2>Graphify kurulu değil</h2><p>Kod haritası için Graphify gerekir (opsiyonel):</p><p><code>${esc(st.install_hint || 'uv tool install graphifyy==0.9.93')}</code></p><p>Kurduktan sonra <code>claude-devflow</code> haritayı oturum açılışında arka planda kurar.</p><button class="btn secondary" data-act="reload">Yeniden kontrol et</button>`;
      else if (st.state === 'failed') html = `<h2>Kod haritası kurulamadı</h2><p>${esc(st.error || 'bilinmeyen hata')}</p><p class="muted">Ayrıntı: .devflow/cache/code-map/build.log</p><button class="btn" data-act="build">Yeniden dene</button>`;
      else html = `<h2>Kod haritası henüz yok</h2><p>${esc(data.project || '')} için Graphify haritası kurulmamış. <code>claude-devflow</code> bunu oturum açılışında otomatik yapar; şimdi kurmak için:</p><button class="btn" data-act="build">Haritayı kur</button>`;
    } else if (!data.files.length) html = '<h2>Haritada dosya yok</h2><p>Graphify bu projede desteklenen kaynak dosya bulamadı.</p>';
    el.hidden = !html;
    if (html) { el.innerHTML = `<div class="box">${html}</div>`; el.querySelectorAll('[data-act]').forEach(b => b.onclick = () => b.dataset.act === 'build' ? build() : load(true)); }
  }

  // ---------------------------------------------------------------------------
  // search
  // ---------------------------------------------------------------------------
  const input = $('#map-search'), results = $('#map-results'); let hits = [], hitSel = 0;
  function search(q) {
    q = q.trim().toLowerCase(); hits = [];
    if (!q || !data || !data.files) { results.hidden = true; return; }
    data.files.forEach((f, i) => { const p = f.path.toLowerCase(); const base = p.split('/').pop();
      const sc = base.startsWith(q) ? 3 : base.includes(q) ? 2 : p.includes(q) ? 1 : 0; if (sc) hits.push({sc: sc + 0.5, type: 'file', i, label: f.path.split('/').pop(), sub: f.path}); });
    data.nodes.forEach((n, i) => { if (n[2] === 'file' || (n[2] === 'external' && !opts.ext)) return; const l = n[1].toLowerCase().replace(/^\./, '');
      const sc = l.startsWith(q) ? 3 : l.includes(q) ? 1.5 : 0; if (sc) hits.push({sc, type: 'sym', i, label: n[1], sub: `${KIND_TR[n[2]] || n[2]} · ${n[0] >= 0 ? data.files[n[0]].path : 'dış'}`}); });
    hits.sort((a, b) => b.sc - a.sc || a.label.length - b.label.length); hits = hits.slice(0, 14); hitSel = 0;
    results.hidden = !hits.length;
    results.innerHTML = hits.map((h, i) => `<button data-i="${i}" class="${i === hitSel ? 'sel' : ''}">${esc(h.label)}<small>${esc(h.sub)}</small></button>`).join('');
  }
  function choose(h) {
    results.hidden = true; if (!h || !data || !data.files) return;
    const fi = h.type === 'file' ? h.i : data.nodes[h.i][0];
    if (mode === 'sehir') { if (fi >= 0 && typeof CITY !== 'undefined') CITY.focusFile(fi); return; }
    if (!tree) return;
    const n = h.type === 'file' ? tree.fileTree.get(h.i) : tree.symTree.get(h.i) || tree.fileTree.get(fi);
    if (n) { select(n); focusNode(n); }
  }
  input.addEventListener('input', () => search(input.value));
  input.addEventListener('keydown', ev => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); hitSel = (hitSel + (ev.key === 'ArrowDown' ? 1 : -1) + hits.length) % Math.max(1, hits.length);
      results.querySelectorAll('button').forEach((b, i) => b.classList.toggle('sel', i === hitSel)); }
    if (ev.key === 'Enter') { ev.preventDefault(); choose(hits[hitSel]); }
    if (ev.key === 'Escape') { results.hidden = true; input.blur(); }
  });
  results.addEventListener('click', ev => { const b = ev.target.closest('button'); if (b) choose(hits[Number(b.dataset.i)]); });
  document.addEventListener('click', ev => { if (!ev.target.closest('.search')) results.hidden = true; });

  // ---------------------------------------------------------------------------
  // toolbar + wiring
  // ---------------------------------------------------------------------------
  function setMode(m, push = true) {
    if (!MODES.includes(m)) m = 'klasor';
    const changed = m !== mode; mode = m;
    try { localStorage.setItem('devflow-map-mode', m); } catch (err) { /* ignore */ }
    document.querySelectorAll('#map-mode button').forEach(b => b.classList.toggle('active', b.dataset.mode === m));
    const city = m === 'sehir';
    $('.map-stage').classList.toggle('city', city);
    cv.hidden = city; $('#city-canvas').hidden = !city;
    if (changed && m !== 'sehir') { const keep = selected && selected.type === 'file' ? selected.file : -1; tree = null; selected = null; blast = null; pathSel = {from: null, to: null, nodes: null}; edgeCache = null; userMoved = false;
      if (keep >= 0) setTimeout(() => { const n = tree && tree.fileTree.get(keep); if (n) { select(n); focusNode(n, 0); } }, 30); }
    if (push && visible) DF.setView('harita', m);
    if (typeof CITY !== 'undefined') { if (city && visible) CITY.show(); else CITY.hide(); }
    sideKey = ''; render();
  }
  document.querySelectorAll('#map-mode button').forEach(b => b.onclick = () => setMode(b.dataset.mode));
  $('#map-edges').onchange = ev => { opts.edges = ev.target.value; edgeCache = null; render(); };
  for (const [id, key] of [['#map-live', 'live'], ['#map-heat', 'heat'], ['#map-viol', 'viol'], ['#map-ext', 'ext']]) {
    $(id).onchange = ev => { opts[key] = ev.target.checked; edgeCache = null; if (key === 'ext') { tree = null; selected = null; } render(); if (typeof CITY !== 'undefined') CITY.refresh(); };
  }
  document.querySelector('#view-harita [data-act="map-fit"]').onclick = () => { userMoved = false; mode === 'sehir' && typeof CITY !== 'undefined' ? CITY.fit() : fitAll(); };

  DF.on('project', () => { data = null; dataFor = null; tree = null; selected = null; heat = new Map(); if (visible) load(true); render(); });
  DF.on('snapshot', () => { if (visible) { renderSide(); render(); } });
  DF.on('event', e => {
    if (!visible || !data || !data.files) return;
    if (e.path) { const f = resolvePath(e.path); if (f >= 0) { heat.set(f, (heat.get(f) || 0) + (['Write', 'Edit', 'NotebookEdit'].includes(e.tool) ? 2 : e.kind === 'deny' ? 3 : 1)); } }
    render();
  });
  DF.focusFile = path => {
    DF.setView('harita', mode);
    let tries = 0;
    const iv = setInterval(() => {
      tries++;
      if (data && data.files && I) {
        const fi = resolvePath(path);
        if (fi < 0) { clearInterval(iv); return; }
        if (mode === 'sehir') { if (typeof CITY !== 'undefined') CITY.focusFile(fi); clearInterval(iv); return; }
        if (tree) { const n = tree.fileTree.get(fi); if (n) { select(n); focusNode(n); } clearInterval(iv); return; }
      }
      if (tries > 60 || (data && !data.files)) clearInterval(iv);
    }, 100);
  };
  DF.registerView('harita', {
    show(sub) {
      visible = true;
      setMode(sub && MODES.includes(sub) ? sub : mode, false);
      if (!data || dataFor !== DF.state.currentId) load(true); else { schedulePoll(); render(); }
    },
    hide() { visible = false; clearTimeout(pollTimer); if (raf) cancelAnimationFrame(raf); raf = 0; if (typeof CITY !== 'undefined') CITY.hide(); },
  });

  return {
    get data() { return data; }, get I() { return I; }, get heat() { return heat; }, get opts() { return opts; }, get selected() { return selected; },
    get mode() { return mode; }, LAYER_COLORS, KIND_TR, fileColor: fi => fileColor(fi), heatLevel: fi => heatLevel(fi), liveTouches: () => (data && data.files ? liveTouches() : []),
    selectFile(fi) { if (tree || mode === 'sehir') { const n = tree && tree.fileTree.get(fi); if (n) select(n); else { selected = {type: 'file', file: fi, name: data.files[fi].path.split('/').pop(), children: [], uid: -1 - fi}; sideKey = ''; renderSide(); } } },
    selectedFile() { return selected && selected.type === 'file' ? selected.file : selected && selected.type === 'sym' ? data.nodes[selected.sym][0] : -1; },
    blastFiles() { return blast ? blast.files : null; }, render, renderSide,
    violEdges() { if (!I || !opts.viol) return []; const all = violAll(); return I.viol.filter(ei => violFilter ? data.edges[ei][4] === violFilter : all); },
  };
})();
