"use strict";
// DevFlow Ofis hub — shared shell: SSE stream, project tabs, views, attention, helpers.
// Data: /api/stream (SSE, whole multi-office snapshot), /api/history, /api/map (devflow_office.py).

const DF = (() => {
  const MAIN = '@main';
  const ACCENT = {blue:'#5b9dff', green:'#3ecf8e', purple:'#a77bff', cyan:'#38d4e8', yellow:'#f5c542',
    orange:'#ff9b4a', red:'#ff6470', pink:'#ff7ac6'};
  const FALLBACK = ['#5b9dff','#3ecf8e','#a77bff','#38d4e8','#f5c542','#ff9b4a','#ff7ac6','#7fdbca'];
  const MODEL = {opus:{label:'OPUS', c:'#a77bff'}, sonnet:{label:'SONNET', c:'#ff9b4a'}, haiku:{label:'HAIKU', c:'#38d4e8'},
    inherit:{label:'INHERIT', c:'#8ea0bf'}, main:{label:'ORKESTRATÖR', c:'#5b9dff'}};
  const STATUS_TR = {planned:'planlandı', ready:'hazır', in_progress:'devam ediyor', blocked:'blokajda', completed:'tamamlandı',
    verified:'doğrulandı', failed:'başarısız', awaiting_human_approval:'insan onayı bekliyor'};
  const RUN_TR = {created:'oluşturuldu', in_progress:'devam ediyor', completed:'tamamlandı', failed:'başarısız', blocked:'blokajda'};
  const SHORT_TASK = {'Delivery Planning':'Plan','Delivery Planning and Triage':'Plan','Delivery Planning and Baseline':'Plan','Release Planning':'Plan',
    'Security Planning and Triage':'Plan','Acceptance Criteria Review':'Kabul kriterleri','Architecture Decision':'ADR','Architecture Analysis':'Mimari analiz',
    'Contract Definition':'Contract','Backend Implementation':'Backend','Frontend Implementation':'Frontend','Backend API':'Backend API',
    'AI and Data Engineering':'AI/Data','Data Pipeline':'Veri hattı','QA Test Suite':'QA','QA Automation':'QA','QA Bug Reproduction':'Bug repro',
    'QA Verification':'QA doğrulama','QA Final Review':'QA final','Bug Fix Implementation':'Bug fix','Security Review':'Güvenlik',
    'Threat Analysis':'Tehdit analizi','Security Patch Implementation':'Güvenlik yaması','Security Fix Verification':'Fix doğrulama',
    'Security Final Scan':'Güvenlik tarama','EvalOps Review':'EvalOps','Design Review':'Tasarım review','Documentation':'Doküman',
    'Integration and Release Scorecard':'Release','Release Scorecard':'Release','Benchmark and Release Scorecard':'Release',
    'Cost Optimization Implementation':'Maliyet optimizasyonu'};

  const listeners = {};
  const state = { multi: null, currentId: null, view: 'ofis', sub: '', connected: false, lastMsg: 0, es: null };
  const seen = {};           // project id -> Set(event id)
  const primed = {};         // project id -> first snapshot handled
  const notified = {};       // project id -> attention id
  let multiLoaded = false, audioCtx = null;

  try { state.currentId = localStorage.getItem('devflow-office-tab'); } catch (err) { /* storage off */ }

  function on(evt, fn) { (listeners[evt] = listeners[evt] || []).push(fn); }
  function emit(evt, ...args) { for (const fn of listeners[evt] || []) { try { fn(...args); } catch (err) { console.error(err); } } }

  // ---------- helpers ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function hashStr(s) { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) | 0; return Math.abs(h); }
  function parseTs(iso) { const t = Date.parse(iso || ''); return isNaN(t) ? 0 : t; }
  function hhmm(iso, sec = false) { const d = iso ? new Date(iso) : new Date(); if (isNaN(d)) return '--:--';
    return d.toLocaleTimeString('tr-TR', sec ? {hour:'2-digit', minute:'2-digit', second:'2-digit'} : {hour:'2-digit', minute:'2-digit'}); }
  function ago(ms) { const s = Math.max(0, Math.round(ms / 1000)); if (s < 60) return `${s} sn`; const m = Math.round(s / 60);
    if (m < 60) return `${m} dk`; const h = Math.floor(m / 60); return `${h} sa ${m % 60} dk`; }
  function duration(ms) { const s = Math.max(0, Math.round(ms / 1000)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
    return h ? `${h} sa ${m} dk` : m ? `${m} dk ${s % 60} sn` : `${s} sn`; }
  const nm = id => id === MAIN ? 'ana oturum' : (id || 'ana oturum');
  function short(id) {
    if (id === MAIN) return 'orkestratör';
    const map = {'backend-engineer':'backend','frontend-engineer':'frontend','database-engineer':'database','ai-data-engineer':'ai-data',
      'qa-automation':'qa','security-red-team':'security','solution-architect':'architect','architecture-analyst':'arch-analyst',
      'delivery-lead':'lead','product-analyst':'product','integration-release':'release','docs-writer':'docs','design-reviewer':'design',
      'adr-reviewer':'adr','contract-broker':'contract','evalops-reviewer':'evalops','governance-operations-author':'governance'};
    return map[id] || id;
  }
  async function fetchJSON(url, opts = {}) {
    const r = await fetch(url, Object.assign({cache: 'no-store'}, opts));
    let data = null;
    try { data = await r.json(); } catch (err) { data = null; }
    if (!r.ok) throw new Error((data && data.error) || `HTTP ${r.status}`);
    return data;
  }

  // ---------- snapshot accessors ----------
  function project() { return state.multi ? state.multi.projects.find(p => p.id === state.currentId) || null : null; }
  function snap() {
    const s = state.multi && state.multi.offices[state.currentId];
    if (s) return s;
    const p = project();
    return {target: p ? p.name : '—', initialized: true, telemetry: false, run: null, roster: [], skills: [], agents: {},
      attention: null, events: [], placeholder: true};
  }
  function roster(id) { return (snap().roster || []).find(r => r.id === id) || null; }
  function accent(id) {
    if (id === MAIN) return '#5b9dff';
    if (id === '@human') return '#f5c542';
    const r = roster(id);
    return (r && ACCENT[r.color]) || FALLBACK[hashStr(id) % FALLBACK.length];
  }
  function model(id) { if (id === MAIN) return MODEL.main; const r = roster(id); return MODEL[(r && r.model) || 'inherit'] || MODEL.inherit; }
  function taskFor(agent, s = snap()) {
    const run = s && s.run; if (!run) return null;
    const ts = run.tasks.filter(t => t.assigned_role === agent);
    return ts.find(t => t.status === 'in_progress') || ts.find(t => t.status === 'awaiting_human_approval') || ts.find(t => t.status === 'ready') || null;
  }
  function attentionText(a) {
    switch (a && a.reason) {
      case 'permission': return `Claude onayını bekliyor${a.tool ? ' (' + a.tool + ')' : ''}`;
      case 'question': return 'Claude sana bir soru sordu';
      case 'plan': return 'Claude planını onaylamanı bekliyor';
      case 'idle': return 'Claude senden yanıt bekliyor';
      case 'turn_end': return 'Claude işini bitirdi, sıradaki talimatını bekliyor';
    }
    return 'Claude senden bir işlem bekliyor';
  }
  function describe(e) {
    const a = nm(e.agent || MAIN);
    switch (e.kind) {
      case 'agent_start': { const t = taskFor(e.agent); return {log: `${a} işe başladı`, cap: `${a} çalışmaya başladı${t ? ': ' + t.title : ''}.`, icon: '▶', tone: ''}; }
      case 'agent_stop': return {log: `${a} bitirdi`, cap: `${a} işini bitirip sonucu ana oturuma teslim etti.`, icon: '■', tone: 'ok'};
      case 'skill': return {log: `${a} ← ${e.skill}`, cap: `${a}, ${e.skill} skill'ini kitaplıktan aldı.`, icon: '📘', tone: ''};
      case 'delegate': return {log: `ana oturum → ${e.subagent}`, cap: `Ana oturum işi ${e.subagent} ajanına devrediyor.`, icon: '➜', tone: ''};
      case 'tool': return {log: `${a} · ${e.tool}${e.path ? ' ' + e.path : ''}`, cap: null, quiet: ['Read', 'Grep', 'Glob'].includes(e.tool), icon: e.tool === 'Bash' ? '›_' : '✎', tone: ''};
      case 'deny': return {log: `⛔ ${e.hook}: ${a}`, cap: `${e.hook} bir işlemi engelledi: ${a}${e.path ? ' → ' + e.path : ''}.`, icon: '⛔', tone: 'bad'};
      case 'gate': return {log: `✓ ${e.gate}`, cap: `Onay kapısı açıldı: ${e.gate}.`, icon: '✓', tone: 'ok'};
      case 'task': return {log: `${e.title} → ${STATUS_TR[e.status] || e.status}`, cap: e.status === 'awaiting_human_approval'
        ? `Sıra sende: ${e.title} insan onayını bekliyor.` : `${nm(e.role || '')}: ${e.title} ${STATUS_TR[e.status] || e.status}.`, icon: '◆', tone: e.status === 'awaiting_human_approval' ? 'warn' : ''};
      case 'run': return {log: `yeni run: ${e.run}`, cap: `Yeni run başladı: ${e.run}.`, icon: '★', tone: ''};
      case 'attention': return {log: `🔔 ${attentionText(e)}`, cap: `Sıra sende: ${attentionText(e)}.`, icon: '🔔', tone: 'warn'};
      case 'resume': return {log: 'devam ediliyor', cap: null, quiet: true, icon: '↻', tone: ''};
    }
    return {log: e.kind, cap: null, icon: '·', tone: ''};
  }

  // ---------- views ----------
  const views = {};
  function registerView(name, impl) { views[name] = impl; }
  function setView(view, sub, push = true) {
    if (!views[view]) view = 'ofis';
    const changed = view !== state.view || sub !== state.sub;
    state.view = view; state.sub = sub || '';
    for (const [name, impl] of Object.entries(views)) {
      const el = document.getElementById('view-' + name);
      const active = name === view;
      if (el) el.hidden = !active;
      if (active) impl.show && impl.show(state.sub); else impl.hide && impl.hide();
    }
    document.querySelectorAll('#views button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
    if (push && changed) {
      const hash = '#' + view + (state.sub ? '/' + state.sub : '');
      if (location.hash !== hash) history.replaceState(null, '', hash);
    }
    emit('view', view, state.sub);
  }
  function readHash() { const [v, s] = location.hash.replace(/^#/, '').split('/'); return [v || 'ofis', s || '']; }

  // ---------- project tabs ----------
  function projectLabel(p, i) { return `Ofis ${i + 1} · ${p.name}`; }
  function renderTabs() {
    const el = $('#projects'); const ps = state.multi ? state.multi.projects : [];
    const show = ps.length >= 2;
    el.classList.toggle('show', show);
    el.replaceChildren(...ps.map((p, i) => {
      const b = document.createElement('button');
      b.className = (p.id === state.currentId ? 'active ' : '') + (p.attention ? 'wait' : '');
      const dot = document.createElement('span');
      dot.className = 'dot ' + (!p.reachable ? 'off' : p.attention ? 'wait' : p.working ? 'work' : '');
      const label = document.createElement('span'); label.textContent = projectLabel(p, i);
      b.append(dot, label);
      const sub = [p.remote ? (p.host || 'uzak') : '', p.ide].filter(Boolean).join(' · ');
      if (sub) { const s = document.createElement('span'); s.className = 'sub'; s.textContent = sub; b.append(s); }
      b.title = !p.reachable ? `${p.host || p.name}: ${p.error}` : p.attention ? attentionText(p.attention) : p.working ? `${p.working} ajan çalışıyor` : 'sakin';
      b.onclick = () => selectProject(p.id);
      return b;
    }));
    layoutTop();
  }
  function layoutTop() {
    const h = $('#top').offsetHeight + ($('#projects').classList.contains('show') ? $('#projects').offsetHeight : 0)
      + ($('#attention').hidden ? 0 : $('#attention').offsetHeight);
    document.documentElement.style.setProperty('--main-top', h + 'px');
  }
  function selectProject(id) {
    if (id === state.currentId) return;
    state.currentId = id;
    try { localStorage.setItem('devflow-office-tab', id); } catch (err) { /* ignore */ }
    primed[id] = false;
    renderTabs();
    handleProjectSnap(true);
  }

  // ---------- attention: banner, title, sound, notification ----------
  function beep() {
    try {
      if (!audioCtx || audioCtx.state !== 'running') return;
      [0, 0.22].forEach((d, i) => { const o = audioCtx.createOscillator(), g = audioCtx.createGain(); o.type = 'sine'; o.frequency.value = i ? 1046 : 784;
        g.gain.setValueAtTime(0.0001, audioCtx.currentTime + d); g.gain.exponentialRampToValueAtTime(0.25, audioCtx.currentTime + d + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + d + 0.2); o.connect(g).connect(audioCtx.destination);
        o.start(audioCtx.currentTime + d); o.stop(audioCtx.currentTime + d + 0.22); });
    } catch (err) { /* no audio */ }
  }
  function notify(a, p, i) {
    beep();
    try {
      if ('Notification' in window && Notification.permission === 'granted') {
        const n = new Notification(`${projectLabel(p, i)}${p.remote ? ' (' + (p.host || 'uzak') + ')' : ''} · Sıra sende`,
          {body: attentionText(a), tag: 'devflow-attention-' + p.id, renotify: true, requireInteraction: a.reason !== 'turn_end'});
        n.onclick = () => { window.focus(); selectProject(p.id); n.close(); };
      }
    } catch (err) { /* ignore */ }
  }
  function updateAlertsButton() {
    const notifOk = !('Notification' in window) || Notification.permission !== 'default';
    const audioOk = !!audioCtx && audioCtx.state === 'running';
    $('#alerts').hidden = notifOk && audioOk;
  }
  function renderAttention() {
    const el = $('#attention'); const ps = state.multi ? state.multi.projects : [];
    const cur = ps.find(p => p.id === state.currentId && p.attention);
    const other = ps.map((p, i) => [p, i]).find(([p]) => p.id !== state.currentId && p.attention);
    const pick = cur ? [cur, ps.indexOf(cur)] : other;
    const wasHidden = el.hidden;
    if (!pick) { el.hidden = true; if (!wasHidden) layoutTop(); return; }
    const [p, i] = pick; const a = p.attention;
    el.hidden = false;
    el.innerHTML = `<span class="bell">🔔</span><span>${cur ? '' : esc(projectLabel(p, i)) + ' · '}SIRA SENDE · ${esc(attentionText(a))}</span>`
      + (cur ? '' : `<button data-go="${esc(p.id)}">o ofise geç</button>`)
      + `<span class="ago" data-ts="${esc(a.ts)}"></span>`;
    const go = el.querySelector('[data-go]'); if (go) go.onclick = () => selectProject(go.dataset.go);
    tickAttention();
    if (wasHidden) layoutTop();
  }
  function tickAttention() { const s = $('#attention .ago'); if (s) s.textContent = ago(Date.now() - parseTs(s.dataset.ts)); }

  // ---------- stream ----------
  function handleProjectSnap(projectChanged) {
    const s = snap(); const id = state.currentId;
    if (!seen[id]) seen[id] = new Set();
    const fresh = [];
    for (const e of s.events || []) { if (!seen[id].has(e.id)) { seen[id].add(e.id); if (primed[id]) fresh.push(e); } }
    const first = !primed[id];
    primed[id] = !s.placeholder;
    if (projectChanged || first) emit('project', s);
    emit('snapshot', s);
    for (const e of fresh) emit('event', e, s);
    const p = project();
    $('#subtitle').textContent = p ? `${p.name}${p.remote ? ' · ' + (p.host || 'uzak') : ''}${p.remote && !p.reachable ? ' · bağlantı yok' : ' · canlı'}` : 'aktif proje yok';
  }
  function onMulti(m) {
    const prevId = state.currentId;
    state.multi = m; state.lastMsg = Date.now(); state.connected = true;
    if (!m.projects.some(p => p.id === state.currentId)) state.currentId = m.projects.length ? m.projects[0].id : null;
    m.projects.forEach((p, i) => {
      const a = p.attention;
      if (!a || notified[p.id] === a.id) return;
      notified[p.id] = a.id;
      if (multiLoaded || Date.now() - parseTs(a.ts) < 120000) notify(a, p, i);
    });
    multiLoaded = true;
    renderTabs(); renderAttention();
    handleProjectSnap(prevId !== state.currentId);
    emit('multi', m);
  }
  function connect() {
    state.es = new EventSource(document.body.dataset.stream || 'api/stream');
    state.es.addEventListener('ping', () => { state.lastMsg = Date.now(); });
    state.es.onmessage = ev => { try { onMulti(JSON.parse(ev.data)); } catch (err) { console.error(err); } };
    state.es.onerror = () => { state.connected = false; };
    state.es.onopen = () => { state.connected = true; };
  }
  function live() { return !!state.es && state.es.readyState === 1 && Date.now() - state.lastMsg < 30000; }

  // ---------- boot ----------
  function boot() {
    document.querySelectorAll('#views button').forEach(b => { b.onclick = () => setView(b.dataset.view, b.dataset.view === state.view ? state.sub : ''); });
    $('#alerts').onclick = async () => {
      try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); await audioCtx.resume(); } catch (err) { /* ignore */ }
      try { if ('Notification' in window && Notification.permission === 'default') await Notification.requestPermission(); } catch (err) { /* ignore */ }
      beep(); updateAlertsButton();
    };
    updateAlertsButton();
    let flip = false;
    setInterval(() => {
      $('#clock').textContent = new Date().toLocaleTimeString('tr-TR');
      const c = $('#conn'); const ok = live(); c.classList.toggle('live', ok); c.querySelector('span').textContent = ok ? 'canlı' : 'bağlantı yok';
      tickAttention();
      flip = !flip;
      const any = state.multi && state.multi.projects.some(p => p.attention);
      document.title = any && flip ? '🔔 Sıra sende · DevFlow Ofis' : 'DevFlow Ofis';
    }, 1000);
    addEventListener('resize', layoutTop);
    addEventListener('hashchange', () => { const [v, s] = readHash(); setView(v, s, false); });
    const [v, s] = readHash();
    setView(v, s, false);
    connect();
  }

  return { MAIN, MODEL, STATUS_TR, RUN_TR, SHORT_TASK, state, on, emit, $, esc, hashStr, parseTs, hhmm, ago, duration, nm, short,
    fetchJSON, project, snap, roster, accent, model, taskFor, attentionText, describe, registerView, setView, selectProject, live,
    layoutTop, boot };
})();

addEventListener('DOMContentLoaded', () => DF.boot());
