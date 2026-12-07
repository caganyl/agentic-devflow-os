"use strict";
// B4 — control room: KPIs, per-agent swimlane timeline, task flow, approval gates, hook denies, event feed.

(() => {
  const $ = DF.$, esc = DF.esc, MAIN = DF.MAIN;
  const SVGNS = 'http://www.w3.org/2000/svg';
  const ATTENTION_CLEARS = new Set(['resume', 'tool', 'skill', 'delegate', 'agent_start', 'agent_stop', 'deny']);
  const PHASES = [
    ['Plan', /planning|triage|baseline|intake/],
    ['Tasarım', /contract|architecture|adr|design_system|api_design/],
    ['Uygulama', /implement|engineering|pipeline|fix|patch|data|migration|build/],
    ['Doğrulama', /qa|security|eval|review|verification|scan|threat|test/],
    ['Doküman', /doc/],
    ['Yayın', /release|scorecard|benchmark|deploy/],
  ];
  let visible = false, history = null, historyFor = null, loading = false, loadError = '';
  let range = 'run', filter = 'all', pending = 0, reloadTimer = 0;
  try { range = localStorage.getItem('devflow-tl-range') || 'run'; } catch (err) { /* ignore */ }
  const live = new Map();           // id -> event seen on the stream after the history load

  async function load() {
    const p = DF.project();
    if (!p) { history = null; render(); return; }
    loading = true; loadError = '';
    try {
      const data = await DF.fetchJSON('api/history?project=' + encodeURIComponent(p.id));
      if (DF.project() && DF.project().id === p.id) { history = data; historyFor = p.id; live.clear(); }
    } catch (err) { loadError = err.message; }
    loading = false;
    render();
  }
  function allEvents() {
    const s = DF.snap(); const map = new Map();
    for (const e of (history && historyFor === DF.state.currentId ? history.events : []) || []) map.set(e.id, e);
    for (const e of s.events || []) map.set(e.id, e);
    for (const [id, e] of live) map.set(id, e);
    return [...map.values()].sort((a, b) => DF.parseTs(a.ts) - DF.parseTs(b.ts));
  }
  function schedule() { if (pending) return; pending = setTimeout(() => { pending = 0; render(); }, 400); }

  // ---------- derived ----------
  function intervals(events, now) {
    const open = new Map(), out = [];
    for (const e of events) {
      const t = DF.parseTs(e.ts);
      const key = e.agent_key || e.agent;
      if (e.kind === 'agent_start' && e.agent) open.set(key, {agent: e.agent, t0: t});
      else if (e.kind === 'agent_stop' && e.agent) {
        let k = open.has(key) ? key : [...open.keys()].find(x => open.get(x).agent === e.agent);
        if (k != null) { const o = open.get(k); open.delete(k); out.push({agent: o.agent, t0: o.t0, t1: t, done: true}); }
      }
    }
    const s = DF.snap();
    for (const o of open.values()) {
      const working = s.agents && s.agents[o.agent] && s.agents[o.agent].working;
      const last = Math.max(o.t0, ...events.filter(e => e.agent === o.agent).map(e => DF.parseTs(e.ts)));
      out.push({agent: o.agent, t0: o.t0, t1: working ? now : last, open: working});
    }
    return out;
  }
  function attentionSpans(events, now) {
    const spans = []; let cur = null;
    for (const e of events) {
      const t = DF.parseTs(e.ts);
      if (e.kind === 'attention') { if (!cur) cur = {t0: t, e}; }
      else if (cur && ATTENTION_CLEARS.has(e.kind)) { spans.push({t0: cur.t0, t1: t, e: cur.e}); cur = null; }
    }
    if (cur) spans.push({t0: cur.t0, t1: DF.snap().attention ? now : cur.t0 + 1000, e: cur.e, open: !!DF.snap().attention});
    return spans;
  }
  function window_(events, now) {
    if (range !== 'run') return [now - Number(range) * 1000, now];
    const run = DF.snap().run;
    const start = run && DF.parseTs(run.created_at);
    const first = events.length ? DF.parseTs(events[0].ts) : now - 3600e3;
    const t0 = start && start < now ? Math.min(start, now - 60e3) : first;
    return [Math.min(t0, now - 60e3), now];
  }

  // ---------- KPIs ----------
  function renderKpis(events, now) {
    const s = DF.snap(); const run = s.run;
    const tasks = (run && run.tasks) || [];
    const done = tasks.filter(t => t.status === 'completed' || t.status === 'verified').length;
    const working = Object.entries(s.agents || {}).filter(([k, v]) => v.working && k !== MAIN).map(([k]) => k);
    const [t0] = window_(events, now);
    const denies = events.filter(e => e.kind === 'deny' && DF.parseTs(e.ts) >= t0);
    const att = s.attention;
    const lastAtt = [...events].reverse().find(e => e.kind === 'attention');
    const k = (cls, l, v, sub) => `<div class="kpi ${cls}"><div class="l">${l}</div><div class="v">${esc(v)}</div><div class="s">${esc(sub)}</div></div>`;
    const allDone = tasks.length && done === tasks.length;
    $('#kpis').innerHTML = [
      k(allDone ? 'good' : '', 'Run', run ? (run.req_id || run.run_id) : 'yok', run ? (allDone ? 'tamamlandı' : DF.RUN_TR[run.status] || run.status || '') + (run.objective ? ' · ' + run.objective : '') : 'serbest çalışma'),
      k(allDone ? 'good' : '', 'Görevler', tasks.length ? `${done}/${tasks.length}` : '—', tasks.length ? `${tasks.filter(t => t.status === 'in_progress').length} devam ediyor` : 'task graph yok'),
      k(working.length ? 'good' : '', 'Çalışan ajan', String(working.length), working.length ? working.map(DF.short).join(', ') : 'ekip boşta'),
      k('', 'Süre', run && run.created_at ? DF.duration(now - DF.parseTs(run.created_at)) : '—', run && run.created_at ? 'başlangıç ' + DF.hhmm(run.created_at) : ''),
      k(denies.length ? 'bad' : '', 'Hook engeli', String(denies.length), denies.length ? `son: ${denies[denies.length - 1].hook}` : range === 'run' ? 'bu run’da yok' : 'bu aralıkta yok'),
      k(att ? 'warn' : '', 'İnsan', att ? 'bekliyor' : 'sakin', att ? `${DF.attentionText(att)} · ${DF.ago(now - DF.parseTs(att.ts))}` : lastAtt ? `son istek ${DF.hhmm(lastAtt.ts)}` : 'istek yok'),
    ].join('');
  }

  // ---------- timeline ----------
  function el(tag, attrs, parent) {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, v);
    if (parent) parent.appendChild(n);
    return n;
  }
  function niceStep(span) {
    const steps = [15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 14400e3];
    return steps.find(s => span / s <= 8) || 28800e3;
  }
  function renderTimeline(events, now) {
    const box = $('#timeline');
    const [t0, t1] = window_(events, now);
    const inRange = events.filter(e => { const t = DF.parseTs(e.ts); return t >= t0 - 1 && t <= t1 + 1; });
    const ivs = intervals(events, now).filter(iv => iv.t1 >= t0 && iv.t0 <= t1);
    const spans = attentionSpans(events, now).filter(sp => sp.t1 >= t0 && sp.t0 <= t1);
    const agents = [];
    const add = a => { if (a && a !== MAIN && !agents.includes(a)) agents.push(a); };
    ivs.forEach(iv => add(iv.agent));
    inRange.forEach(e => add(e.agent));
    const run = DF.snap().run;
    if (run) run.tasks.forEach(t => add(t.assigned_role));
    const lanes = ['@human', MAIN, ...agents];
    const W = Math.max(520, box.clientWidth - 4), LW = 132, laneH = 26, top = 26;
    const H = top + lanes.length * laneH + 8;
    const x = t => LW + (t - t0) / Math.max(1, t1 - t0) * (W - LW - 14);
    const svg = el('svg', {width: W, height: H, viewBox: `0 0 ${W} ${H}`});
    // grid + axis
    const step = niceStep(t1 - t0);
    for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) {
      el('line', {x1: x(t), x2: x(t), y1: top - 6, y2: H, stroke: '#1d2738', 'stroke-width': 1}, svg);
      const tx = el('text', {x: x(t), y: 14, 'text-anchor': 'middle', class: 'axis'}, svg); tx.textContent = DF.hhmm(new Date(t).toISOString(), step < 60e3);
    }
    lanes.forEach((id, i) => {
      const y = top + i * laneH;
      el('rect', {x: 0, y, width: W, height: laneH, fill: i % 2 ? '#111827' : '#0f1522'}, svg);
      const name = el('text', {x: 10, y: y + laneH / 2 + 4, class: 'lane-name'}, svg);
      name.textContent = id === '@human' ? 'sen (insan)' : id === MAIN ? 'ana oturum' : DF.short(id);
      el('circle', {cx: LW - 12, cy: y + laneH / 2, r: 4, fill: id === '@human' ? '#f5c542' : DF.accent(id)}, svg);
    });
    const laneY = id => top + Math.max(0, lanes.indexOf(id)) * laneH;
    // attention spans
    for (const sp of spans) {
      const a = Math.max(x(sp.t0), LW), b = Math.max(a + 3, Math.min(x(sp.t1), W - 14));
      el('rect', {x: a, y: laneY('@human') + 5, width: b - a, height: laneH - 10, rx: 4, fill: sp.open ? 'rgba(255,181,71,.55)' : 'rgba(255,181,71,.3)',
        stroke: '#ffb547', 'data-tip': `🔔 ${DF.attentionText(sp.e)}<br>${DF.hhmm(new Date(sp.t0).toISOString(), true)} · ${DF.duration(sp.t1 - sp.t0)}${sp.open ? ' (sürüyor)' : ''}`}, svg);
    }
    // work intervals
    for (const iv of ivs) {
      const a = Math.max(x(iv.t0), LW), b = Math.max(a + 3, Math.min(x(iv.t1), W - 14));
      const c = DF.accent(iv.agent);
      el('rect', {x: a, y: laneY(iv.agent) + 5, width: b - a, height: laneH - 10, rx: 5, fill: c, 'fill-opacity': iv.open ? 0.85 : 0.55, stroke: iv.open ? '#fff' : 'none',
        'stroke-opacity': 0.5, 'data-tip': `<b>${esc(iv.agent)}</b>${DF.hhmm(new Date(iv.t0).toISOString(), true)} → ${iv.open ? 'şimdi' : DF.hhmm(new Date(iv.t1).toISOString(), true)} · ${DF.duration(iv.t1 - iv.t0)}`}, svg);
    }
    // markers
    for (const e of inRange) {
      const t = DF.parseTs(e.ts), cx = x(t);
      if (cx < LW) continue;
      const lane = e.kind === 'attention' || e.kind === 'resume' ? '@human' : e.agent || MAIN;
      const y = laneY(lane) + laneH / 2;
      const tip = `${DF.hhmm(e.ts, true)} · ${esc(DF.describe(e).log)}`;
      if (e.kind === 'skill') el('path', {d: `M${cx},${y - 6} l5,6 l-5,6 l-5,-6z`, fill: '#f5c542', stroke: '#1b1404', 'stroke-width': 0.8, 'data-tip': tip}, svg);
      else if (e.kind === 'tool') {
        const strong = ['Write', 'Edit', 'NotebookEdit'].includes(e.tool);
        el('line', {x1: cx, x2: cx, y1: y - (strong ? 8 : 5), y2: y + (strong ? 8 : 5), stroke: strong ? '#e6edf7' : '#6f7f9c', 'stroke-width': strong ? 1.6 : 1, 'data-tip': tip}, svg);
      } else if (e.kind === 'deny') {
        const g = el('g', {'data-tip': `<b style="color:#ff9a9a">⛔ ${esc(e.hook)}</b>${tip}${e.reason ? '<br>' + esc(e.reason) : ''}`}, svg);
        el('circle', {cx, cy: y, r: 7, fill: '#ff5d5d'}, g);
        el('path', {d: `M${cx - 3},${y - 3} l6,6 M${cx + 3},${y - 3} l-6,6`, stroke: '#fff', 'stroke-width': 1.8}, g);
      } else if (e.kind === 'delegate') {
        el('path', {d: `M${cx - 4},${laneY(MAIN) + laneH / 2 - 5} l8,5 l-8,5z`, fill: DF.accent(e.subagent), 'data-tip': tip}, svg);
      } else if (e.kind === 'gate') {
        el('line', {x1: cx, x2: cx, y1: top, y2: H, stroke: '#3ecf8e', 'stroke-dasharray': '4 4', 'stroke-width': 1.2}, svg);
        el('rect', {x: cx - 5, y: top - 4, width: 10, height: 10, rx: 2, fill: '#3ecf8e', 'data-tip': `✓ ${esc(e.gate)} · ${DF.hhmm(e.ts, true)}`}, svg);
      } else if (e.kind === 'task' && e.status === 'awaiting_human_approval') {
        el('circle', {cx, cy: laneY('@human') + laneH / 2, r: 5, fill: '#ffb547', 'data-tip': tip}, svg);
      }
    }
    // now
    el('line', {x1: x(t1), x2: x(t1), y1: top - 8, y2: H, stroke: '#5b9dff', 'stroke-width': 1.5}, svg);
    box.replaceChildren(svg);
    if (!inRange.length && !ivs.length) {
      const note = document.createElement('div'); note.className = 'empty-note';
      note.textContent = loading ? 'Geçmiş yükleniyor…' : loadError ? `Geçmiş okunamadı: ${loadError}` : 'Bu aralıkta olay yok. Aralığı genişlet veya bir ajan çalışmaya başlasın.';
      box.appendChild(note);
    }
  }

  // ---------- flow, gates, denies, feed ----------
  function phaseOf(t) {
    const key = `${t.task_type || ''} ${(t.title || '').toLowerCase()}`;
    const hit = PHASES.find(([, re]) => re.test(key));
    return hit ? hit[0] : 'Diğer';
  }
  function renderFlow() {
    const run = DF.snap().run; const tasks = (run && run.tasks) || [];
    $('#flow-sub').textContent = tasks.length ? `${tasks.length} görev` : '';
    if (!tasks.length) { $('#flow').innerHTML = `<div class="empty-note">${run ? 'Task graph henüz oluşturulmadı.' : 'Run yok. `claude-devflow launch` ile başlatılan run’ın görevleri burada akar.'}</div>`; return; }
    const cols = [...PHASES.map(p => p[0]), 'Diğer'].map(name => ({name, tasks: tasks.filter(t => phaseOf(t) === name)})).filter(c => c.tasks.length);
    $('#flow').innerHTML = cols.map(c => `<div class="col"><h4><span>${esc(c.name)}</span><span>${c.tasks.filter(t => t.status === 'completed' || t.status === 'verified').length}/${c.tasks.length}</span></h4>${
      c.tasks.map(t => { const st = t.status; const cls = st === 'completed' || st === 'verified' ? 'done' : st === 'in_progress' ? 'active' : st === 'awaiting_human_approval' ? 'human' : st === 'failed' || st === 'blocked' ? 'bad' : '';
        return `<div class="task ${cls}" style="border-left-color:${cls ? '' : DF.accent(t.assigned_role)}"><b>${esc(DF.SHORT_TASK[t.title] || t.title)}</b><span class="r">${esc(t.assigned_role || '—')}</span><div class="st">${esc(DF.STATUS_TR[st] || st || '')}</div></div>`; }).join('')}</div>`).join('');
  }
  function renderGates(events) {
    const run = DF.snap().run;
    const gates = Object.entries((run && run.approval_gates) || {});
    if (!gates.length) { $('#gates2').innerHTML = '<div class="empty-note">Run yok.</div>'; return; }
    const when = {}; for (const e of events) if (e.kind === 'gate') when[e.gate] = e.ts;
    $('#gates2').innerHTML = gates.map(([g, on]) => `<div class="gate ${on ? 'on' : ''}"><span class="box">${on ? '✓' : ''}</span><span>${esc(g)}</span>
      <span class="who">${on ? (when[g] ? DF.hhmm(when[g]) : 'açık') : g === 'human_approval' ? '🔒 insan' : 'bekliyor'}</span></div>`).join('');
  }
  function renderDenies(events) {
    const list = events.filter(e => e.kind === 'deny').slice(-120).reverse();
    $('#deny-sub').textContent = list.length ? `${list.length} kayıt` : '';
    if (!list.length) { $('#denies').innerHTML = '<div class="empty-note">Engel yok — hook’lar bir işlemi reddettiğinde burada görünür.</div>'; return; }
    $('#denies').innerHTML = `<table class="t"><thead><tr><th>Saat</th><th>Hook</th><th>Ajan</th><th>Araç</th><th>Yol</th><th>Neden</th></tr></thead><tbody>${
      list.map(e => `<tr><td class="m">${DF.hhmm(e.ts, true)}</td><td style="color:#ff9a9a">${esc(e.hook || '')}</td><td>${esc(DF.short(e.agent || MAIN))}</td>
        <td class="m">${esc(e.tool || '')}</td><td class="m">${e.path ? `<button class="linkbtn" data-path="${esc(e.path)}">${esc(e.path)}</button>` : ''}</td><td>${esc(e.reason || '')}</td></tr>`).join('')}</tbody></table>`;
    $('#denies').querySelectorAll('[data-path]').forEach(b => b.onclick = () => DF.focusFile && DF.focusFile(b.dataset.path));
  }
  function renderFeed(events) {
    const keep = e => {
      const d = DF.describe(e);
      if (filter === 'all') return !d.quiet;
      if (filter === 'agent') return ['agent_start', 'agent_stop', 'skill', 'delegate'].includes(e.kind);
      if (filter === 'file') return e.kind === 'tool' && e.path;
      if (filter === 'human') return e.kind === 'attention' || e.kind === 'resume' || (e.kind === 'task' && e.status === 'awaiting_human_approval') || (e.kind === 'gate' && e.gate === 'human_approval');
      if (filter === 'deny') return e.kind === 'deny';
      return true;
    };
    const list = events.filter(keep).slice(-200).reverse();
    const tone = {bad: 'color:#ff9a9a', ok: 'color:#8ff0c4', warn: 'color:#ffe3a3'};
    $('#feed').innerHTML = list.length ? list.map(e => { const d = DF.describe(e); const c = e.agent ? DF.accent(e.agent) : 'var(--sub)';
      const text = d.log.startsWith(d.icon) ? d.log.slice(d.icon.length).trim() : d.log;
      return `<div class="row"><span class="t">${DF.hhmm(e.ts, true)}</span><span style="color:${c}">${esc(d.icon)}</span><span style="${tone[d.tone] || ''}">${esc(text)}</span></div>`; }).join('')
      : '<div class="empty-note">Bu filtrede olay yok.</div>';
  }

  function render() {
    if (!visible) return;
    const now = Date.now(); const events = allEvents();
    renderKpis(events, now); renderTimeline(events, now); renderFlow(); renderGates(events); renderDenies(events); renderFeed(events);
  }

  // ---------- tooltip ----------
  const tip = document.createElement('div'); tip.className = 'tl-tip'; tip.hidden = true; $('#timeline').appendChild(tip);
  $('#timeline').addEventListener('mousemove', ev => {
    const t = ev.target.closest && ev.target.closest('[data-tip]');
    if (!t) { tip.hidden = true; return; }
    tip.innerHTML = t.getAttribute('data-tip'); tip.hidden = false;
    const r = $('#timeline').getBoundingClientRect();
    tip.style.left = Math.min(r.width - 330, ev.clientX - r.left + 12) + 'px'; tip.style.top = (ev.clientY - r.top + $('#timeline').scrollTop + 12) + 'px';
    if (!tip.parentNode) $('#timeline').appendChild(tip);
  });
  $('#timeline').addEventListener('mouseleave', () => { tip.hidden = true; });

  // ---------- wiring ----------
  const segSync = () => {
    document.querySelectorAll('#tl-range button').forEach(b => b.classList.toggle('active', b.dataset.range === range));
    document.querySelectorAll('#feed-filter button').forEach(b => b.classList.toggle('active', b.dataset.f === filter));
  };
  document.querySelectorAll('#tl-range button').forEach(b => b.onclick = () => { range = b.dataset.range; try { localStorage.setItem('devflow-tl-range', range); } catch (err) { /* ignore */ } segSync(); render(); });
  document.querySelectorAll('#feed-filter button').forEach(b => b.onclick = () => { filter = b.dataset.f; segSync(); render(); });
  segSync();
  addEventListener('resize', () => visible && schedule());
  DF.on('project', () => { history = null; live.clear(); if (visible) load(); });
  DF.on('event', e => { live.set(e.id, e); if (visible) schedule(); });
  DF.on('snapshot', () => { if (visible) schedule(); });
  DF.registerView('kontrol', {
    show() { visible = true; if (historyFor !== DF.state.currentId || !history) load(); else render();
      clearInterval(reloadTimer); reloadTimer = setInterval(() => { if (visible) load(); }, 60000);
      // the clock-driven parts (durations, "now" line) move even without events
      clearInterval(this._tick); this._tick = setInterval(() => visible && render(), 5000); },
    hide() { visible = false; clearInterval(reloadTimer); clearInterval(this._tick); },
  });
})();
