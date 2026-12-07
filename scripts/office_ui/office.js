"use strict";
// B2 — isometric pixel-art office. Agents walk (A* on the tile grid), fetch skills from the
// library, meet in the meeting room, hand results to the orchestrator; hook guards stop them.

(() => {
  const {P, shade, rgba, box, poly} = ISO;
  const MAIN = DF.MAIN, HUMAN = '@human';
  const $ = DF.$;
  const cv = $('#office-canvas'); const ctx = cv.getContext('2d');
  const cam = new ISO.Camera(cv); cam.min = 0.3; cam.max = 5;
  const SPR = 2;                       // world px per sprite pixel
  const SW = 14, SH = 26;              // sprite size in sprite pixels
  const SPEED = 5.2;                   // tiles per second
  let visible = false, raf = 0, lastT = performance.now(), fitted = false, follow = false, userMoved = false;

  // ---------------------------------------------------------------------------
  // rooms and who sits where
  // ---------------------------------------------------------------------------
  const ROOMS = {
    yonetim: {name: 'Yönetim & Ürün', floor: '#28314a', alt: '#2d3753', wall: '#3d4a6b'},
    mimari: {name: 'Mimari Ofisi', floor: '#2c2a47', alt: '#322f51', wall: '#47426d'},
    muhendislik: {name: 'Mühendislik', floor: '#20343b', alt: '#253c44', wall: '#35565f'},
    kalite: {name: 'Kalite & Güvenlik', floor: '#38292f', alt: '#3f2e36', wall: '#5c424d'},
    yayin: {name: 'Yayın & Doküman', floor: '#2f3326', alt: '#363a2c', wall: '#50573c'},
    toplanti: {name: 'Toplantı Odası', floor: '#30291f', alt: '#372f24', wall: '#54493a'},
    lobi: {name: 'Lobi · Skill Kitaplığı · Hook Görevlileri', floor: '#1f2738', alt: '#232c40', wall: '#36435f'},
  };
  const HOME = {'delivery-lead': 'yonetim', 'product-analyst': 'yonetim', 'design-reviewer': 'yonetim',
    'solution-architect': 'mimari', 'adr-reviewer': 'mimari', 'architecture-analyst': 'mimari', 'contract-broker': 'mimari',
    'frontend-engineer': 'muhendislik', 'backend-engineer': 'muhendislik', 'database-engineer': 'muhendislik', 'ai-data-engineer': 'muhendislik',
    'qa-automation': 'kalite', 'security-red-team': 'kalite', 'evalops-reviewer': 'kalite',
    'docs-writer': 'yayin', 'integration-release': 'yayin', 'governance-operations-author': 'yayin'};
  function roomFor(id) {
    if (HOME[id]) return HOME[id];
    if (/architect|adr|contract|design-system/.test(id)) return 'mimari';
    if (/engineer|developer|implement|coder|dev$/.test(id)) return 'muhendislik';
    if (/qa|test|secur|eval|review|audit/.test(id)) return 'kalite';
    if (/doc|release|governance|ops|writer/.test(id)) return 'yayin';
    return 'yonetim';
  }
  const MEETING_TYPES = new Set(['planning', 'contract_definition', 'architecture', 'architecture_decision', 'adr', 'adr_review', 'design_review']);
  const GUARDS = [
    {id: 'session-start', label: 'session-start'}, {id: 'protect-main', label: 'protect-main'},
    {id: 'protect-sensitive-paths', label: 'sensitive-paths'}, {id: 'enforce-role-boundaries', label: 'role-boundaries'},
  ];
  const SKIN = ['#f1c7a1', '#d9a37a', '#a8734f', '#e8b996', '#c58c64', '#f3d2b3', '#8d5a3b'];
  const HAIR = ['#2b1d16', '#5a3a22', '#141414', '#8a5a2b', '#3b2f2a', '#6b4a2f', '#b98a52', '#20262f', '#7a2e1f'];
  const PANTS = ['#2a3346', '#33302b', '#1f2a3a', '#3a2f3f', '#2c3a32', '#3b3b44'];

  // ---------------------------------------------------------------------------
  // pixel sprites
  // ---------------------------------------------------------------------------
  function looks(id) {
    const h = DF.hashStr(id);
    if (id === HUMAN) return {shirt: '#f5c542', skin: '#e8b996', hair: '#2b1d16', pants: '#2a3346', style: 0, acc: 'headset'};
    if (id.startsWith('guard:')) return {shirt: '#22304d', skin: SKIN[h % SKIN.length], hair: '#1c2740', pants: '#1a2236', style: 0, acc: 'cap'};
    return {shirt: DF.accent(id), skin: SKIN[h % SKIN.length], hair: HAIR[(h >> 3) % HAIR.length],
      pants: PANTS[(h >> 6) % PANTS.length], style: (h >> 9) % 4, acc: id === MAIN ? 'headset' : ['', '', 'glasses', '', 'headphones'][(h >> 12) % 5]};
  }
  function paint(o, view, frame) {
    const c = document.createElement('canvas'); c.width = SW; c.height = SH;
    const g = c.getContext('2d');
    const px = (x, y, col, w = 1, hh = 1) => { g.fillStyle = col; g.fillRect(x, y, w, hh); };
    const front = view === 'front' || view === 'seatFront' || view === 'wave';
    const seated = view.startsWith('seat');
    const skinD = shade(o.skin, -0.2), shirtD = shade(o.shirt, -0.3), shirtL = shade(o.shirt, 0.22), hairL = shade(o.hair, 0.18);
    const swing = seated ? 0 : [1, 0, -1, 0][frame % 4];
    // legs and shoes
    if (!seated) {
      const lL = 23 + (swing > 0 ? 1 : swing < 0 ? -1 : 0), lR = 23 + (swing < 0 ? 1 : swing > 0 ? -1 : 0);
      px(4, 18, o.pants, 3, lL - 18); px(7, 18, o.pants, 3, lR - 18);
      px(4, 18, shade(o.pants, -0.25), 1, lL - 18);
      px(4, lL, '#2a1d17', 3, 1); px(7, lR, '#2a1d17', 3, 1);
      if (front) { px(4, lL, '#3a2a20', 1, 1); }
      px(3, 17, '#1d2330', 8, 1);                                  // belt
    }
    // torso
    px(3, 10, o.shirt, 8, 7); px(3, 10, shirtD, 1, 7); px(10, 10, shirtD, 1, 7);
    if (front) { px(5, 10, shirtL, 4, 1); px(6, 10, o.skin, 2, 1); px(6, 11, shirtL, 2, 1); }
    else { px(4, 10, shirtD, 6, 1); }
    if (o.acc === 'cap') px(8, 11, '#f5c542', 1, 1);              // guard badge
    // arms
    if (view === 'wave') {
      px(2, 10, o.shirt, 1, 4); px(2, 14, o.skin, 1, 2);
      px(11, 5, o.shirt, 1, 5); px(11, 3, o.skin, 1, 2);
    } else if (seated) {
      const t = frame % 2;
      if (front) { px(2, 11, o.shirt, 1, 3); px(11, 11, o.shirt, 1, 3); px(3, 13 + t, o.skin, 2, 1); px(9, 14 - t, o.skin, 2, 1); }
      else { px(2, 11 + t, shirtD, 1, 3); px(11, 12 - t, shirtD, 1, 3); }
    } else {
      px(2, 10 - (front ? 0 : 0) + (swing < 0 ? 1 : 0), o.shirt, 1, 4); px(11, 10 + (swing > 0 ? 1 : 0), o.shirt, 1, 4);
      px(2, 14 + (swing < 0 ? 1 : 0), o.skin, 1, 2); px(11, 14 + (swing > 0 ? 1 : 0), o.skin, 1, 2);
    }
    // neck + head
    px(6, 9, skinD, 2, 1);
    px(4, 2, o.skin, 6, 7);
    px(3, 5, o.skin, 1, 2); px(10, 5, o.skin, 1, 2);               // ears
    if (front) {
      px(5, 5, '#1b1b25', 1, 1); px(8, 5, '#1b1b25', 1, 1);         // eyes
      px(6, 7, skinD, 2, 1);                                       // mouth
      px(4, 7, shade(o.skin, -0.06), 1, 1); px(9, 7, shade(o.skin, -0.06), 1, 1);
    }
    // hair
    if (o.acc === 'cap') {
      px(3, 0, o.hair, 8, 3); px(4, 0, shade(o.hair, 0.25), 6, 1); px(front ? 2 : 3, 3, '#121a2c', front ? 10 : 8, 1);
    } else if (front) {
      px(4, 1, o.hair, 6, 1); px(3, 2, o.hair, 8, 2); px(3, 4, o.hair, 1, 2); px(10, 4, o.hair, 1, 2); px(5, 1, hairL, 3, 1);
      if (o.style === 1) { px(3, 6, o.hair, 1, 5); px(10, 6, o.hair, 1, 5); }
      if (o.style === 2) { px(6, 0, o.hair, 2, 1); }
      if (o.style === 3) { px(3, 2, o.hair, 8, 1); px(4, 3, o.skin, 6, 1); }
    } else {
      px(4, 1, o.hair, 6, 1); px(3, 2, o.hair, 8, 6); px(4, 8, o.hair, 6, 1); px(5, 2, hairL, 3, 1);
      if (o.style === 1) { px(3, 8, o.hair, 8, 4); }
      if (o.style === 2) { px(6, 0, o.hair, 2, 1); px(5, 1, o.hair, 4, 1); }
    }
    if (o.acc === 'glasses' && front) { px(4, 5, '#1b1b25', 6, 1); px(5, 5, '#9fd0ff', 1, 1); px(8, 5, '#9fd0ff', 1, 1); }
    if (o.acc === 'headphones' || o.acc === 'headset') {
      px(3, 1, '#20242e', 8, 1); px(2, 4, '#20242e', 1, 3); px(11, 4, '#20242e', 1, 3);
      if (o.acc === 'headset' && front) px(4, 7, '#20242e', 2, 1);
    }
    return c;
  }
  const spriteCache = new Map();
  function sprites(id) {
    if (spriteCache.has(id)) return spriteCache.get(id);
    const o = looks(id);
    const set = {front: [0, 1, 2, 3].map(f => paint(o, 'front', f)), back: [0, 1, 2, 3].map(f => paint(o, 'back', f)),
      seatBack: [0, 1].map(f => paint(o, 'seatBack', f)), seatFront: [0, 1].map(f => paint(o, 'seatFront', f)), wave: [paint(o, 'wave', 0)]};
    spriteCache.set(id, set);
    return set;
  }

  // ---------------------------------------------------------------------------
  // world layout
  // ---------------------------------------------------------------------------
  let W = null;                  // world: rooms, props, walls, grid, seats, agents

  function build(rosterIds, skills) {
    const groups = {yonetim: [MAIN], mimari: [], muhendislik: [], kalite: [], yayin: []};
    for (const id of rosterIds) groups[roomFor(id)].push(id);
    const roomW = 8, depthFor = n => Math.max(7, 2 + Math.ceil(n / 2) * 3);
    const rowA = ['yonetim', 'mimari', 'muhendislik'], rowB = ['kalite', 'yayin', 'toplanti'];
    const dA = Math.max(...rowA.map(r => depthFor(groups[r].length)));
    const dB = Math.max(7, ...['kalite', 'yayin'].map(r => depthFor(groups[r].length)));
    const shelves = Math.max(6, Math.ceil(skills.length / 12));
    const lobbyW = 3 * roomW + 2;
    const X = 1 + 3 * (roomW + 1), lobbyD = 9;
    const Y = 1 + dA + 1 + dB + 1 + lobbyD + 1;
    const rooms = {};
    rowA.forEach((r, i) => { rooms[r] = {id: r, x0: 1 + i * (roomW + 1), y0: 1, w: roomW, d: dA}; });
    rowB.forEach((r, i) => { rooms[r] = {id: r, x0: 1 + i * (roomW + 1), y0: 2 + dA, w: roomW, d: dB}; });
    rooms.lobi = {id: 'lobi', x0: 1, y0: 3 + dA + dB, w: lobbyW, d: lobbyD};
    for (const r of Object.values(rooms)) { r.x1 = r.x0 + r.w; r.y1 = r.y0 + r.d; Object.assign(r, ROOMS[r.id]); }

    const w = {X, Y, rooms, props: [], walls: [], blocked: new Set(), edges: new Set(), seats: {}, meetingSeats: [], points: {},
      shelves: [], books: [], guards: [], agents: {}, skills};
    const block = (x, y) => w.blocked.add(x + ',' + y);
    const blockEdge = (a, b) => { w.edges.add(a + '|' + b); w.edges.add(b + '|' + a); };

    // walls: back edges of every room, outer walls taller with windows
    for (const r of Object.values(rooms)) {
      const doorX = r.x0 + Math.floor(r.w / 2), doorY = r.y0 + Math.floor(r.d / 2);
      for (let i = r.x0; i < r.x1; i++) {
        const door = i === doorX || i === doorX - 1 && r.id === 'lobi';
        const outer = r.y0 === 1;
        if (!door) { w.walls.push({axis: 'y', i, c: r.y0, h: outer ? 46 : 30, room: r, win: outer && i % 3 === 1});
          blockEdge(`${i},${r.y0 - 1}`, `${i},${r.y0}`); }
      }
      for (let j = r.y0; j < r.y1; j++) {
        const door = j === doorY;
        const outer = r.x0 === 1;
        if (!door) { w.walls.push({axis: 'x', i: j, c: r.x0, h: outer ? 46 : 30, room: r, win: outer && j % 3 === 1});
          blockEdge(`${r.x0 - 1},${j}`, `${r.x0},${j}`); }
      }
    }
    // building shell (outer corridor edges)
    for (let i = 0; i < X; i++) w.walls.push({axis: 'y', i, c: 0, h: 50, shell: true, win: i % 4 === 2});
    for (let j = 0; j < Y; j++) w.walls.push({axis: 'x', i: j, c: 0, h: 50, shell: true, win: j % 4 === 2});

    // desks
    const deskSeat = (room, idx, id) => {
      const col = idx % 2, row = Math.floor(idx / 2);
      const dx = room.x0 + 1 + col * 4, dy = room.y0 + 1 + row * 3;
      block(dx, dy); block(dx + 1, dy);
      const special = id === MAIN;
      w.props.push({kind: 'desk', x: dx + 0.15, y: dy + 0.15, wd: 1.7, dd: 0.7, owner: id, special, key: dx + 1 + dy + 0.5});
      w.props.push({kind: 'chair', x: dx + 1, y: dy + 1.4, owner: id, face: 'back', key: dx + 1 + dy + 1.4 - 0.02});
      w.props.push({kind: 'chairBack', x: dx + 1, y: dy + 1.4, owner: id, face: 'back', key: dx + 1 + dy + 1.4 + 0.03});
      w.seats[id] = {x: dx + 1, y: dy + 1.4, tile: [dx, dy + 1], face: 'back', desk: [dx, dy]};
    };
    for (const [rid, ids] of Object.entries(groups)) ids.forEach((id, i) => deskSeat(rooms[rid], i, id));

    // room decoration
    for (const rid of ['yonetim', 'mimari', 'muhendislik', 'kalite', 'yayin']) {
      const r = rooms[rid];
      w.props.push({kind: 'plant', x: r.x1 - 0.6, y: r.y0 + 0.6, key: r.x1 - 0.6 + r.y0 + 0.6}); block(r.x1 - 1, r.y0);
      w.props.push({kind: 'board', x: r.x0 + 2.2, y: r.y0, wall: 'y', w: 1.6, key: r.x0 + 3 + r.y0 + 0.01, room: rid});
    }
    // meeting room
    const m = rooms.toplanti;
    const tx = m.x0 + 2, ty = m.y0 + Math.max(2, Math.floor(m.d / 2) - 1);
    for (let i = 0; i < 4; i++) for (let j = 0; j < 2; j++) block(tx + i, ty + j);
    w.props.push({kind: 'table', x: tx + 0.1, y: ty + 0.15, wd: 3.8, dd: 1.7, key: tx + 2 + ty + 1});
    w.props.push({kind: 'rug', x: m.x0 + 1, y: ty - 1, wd: 6, dd: 4});
    w.props.push({kind: 'board', x: m.x0 + 2.5, y: m.y0, wall: 'y', w: 3, key: m.x0 + 4 + m.y0 + 0.01, room: 'toplanti', big: true});
    w.props.push({kind: 'plant', x: m.x1 - 0.6, y: m.y0 + 0.6, key: m.x1 - 0.6 + m.y0 + 0.6}); block(m.x1 - 1, m.y0);
    for (let i = 0; i < 4; i++) {
      w.meetingSeats.push({x: tx + 0.5 + i, y: ty - 0.25, tile: [tx + i, ty - 1], face: 'front', key: tx + 2 + ty + 1 - 0.3 - (3 - i) * 0.01, taken: null});
      w.meetingSeats.push({x: tx + 0.5 + i, y: ty + 2.4, tile: [tx + i, ty + 2], face: 'back', taken: null});
    }
    for (const s of w.meetingSeats) {
      w.props.push({kind: 'chair', x: s.x, y: s.y, face: s.face, key: (s.key != null ? s.key : s.x + s.y) - 0.02});
      if (s.face === 'back') w.props.push({kind: 'chairBack', x: s.x, y: s.y, face: 'back', key: s.x + s.y + 0.03});
      else w.props.push({kind: 'chairBack', x: s.x, y: s.y, face: 'front', key: (s.key != null ? s.key : s.x + s.y) - 0.04});
    }

    // lobby: library, coffee, sofa, human desk, guards
    const L = rooms.lobi;
    for (let s = 0; s < shelves; s++) {
      const sx = L.x0 + 1 + s;
      block(sx, L.y0);
      w.shelves.push({x: sx, y: L.y0, stand: [sx, L.y0 + 1]});
      w.props.push({kind: 'shelf', x: sx + 0.04, y: L.y0 + 0.06, idx: s, key: sx + 0.5 + L.y0 + 0.3});
    }
    skills.forEach((name, i) => {
      const per = Math.ceil(skills.length / shelves) || 1;
      const s = Math.min(shelves - 1, Math.floor(i / per)), slot = i % per;
      w.books.push({name, shelf: s, row: Math.floor(slot / Math.ceil(per / 4)) % 4, col: slot % Math.ceil(per / 4),
        perRow: Math.ceil(per / 4), hue: (i * 47) % 360});
    });
    w.props.push({kind: 'rug', x: L.x0 + 9, y: L.y0 + 2.5, wd: 8, dd: 4, lobby: true});
    const cx = L.x0 + 1 + shelves + 1;
    w.props.push({kind: 'coffee', x: cx + 0.15, y: L.y0 + 0.12, key: cx + 0.5 + L.y0 + 0.4}); block(cx, L.y0);
    w.points.coffee = {x: cx + 0.5, y: L.y0 + 1.35, tile: [cx, L.y0 + 1], face: 'back'};
    w.props.push({kind: 'cooler', x: cx + 1.2, y: L.y0 + 0.15, key: cx + 1.5 + L.y0 + 0.4}); block(cx + 1, L.y0);
    w.props.push({kind: 'sofa', x: L.x0 + 1, y: L.y0 + 4.2, wd: 2.6, dd: 0.9, key: L.x0 + 2.3 + L.y0 + 4.65}); block(L.x0 + 1, L.y0 + 4); block(L.x0 + 2, L.y0 + 4); block(L.x0 + 3, L.y0 + 4);
    w.props.push({kind: 'plant', x: L.x0 + 0.6, y: L.y1 - 0.6, key: L.x0 + 0.6 + L.y1 - 0.6, big: true}); block(L.x0, L.y1 - 1);
    w.props.push({kind: 'plant', x: L.x1 - 0.6, y: L.y0 + 0.6, key: L.x1 - 0.6 + L.y0 + 0.6, big: true}); block(L.x1 - 1, L.y0);
    // human desk faces the viewer
    const hx = L.x1 - 5, hy = L.y0 + 3;
    block(hx, hy); block(hx + 1, hy); block(hx + 2, hy);
    w.props.push({kind: 'desk', x: hx + 0.1, y: hy + 0.15, wd: 2.6, dd: 0.75, owner: HUMAN, special: 'human', key: hx + 1.4 + hy + 0.6});
    w.props.push({kind: 'chairBack', x: hx + 1.4, y: hy - 0.35, face: 'front', key: hx + 1.4 + hy - 0.35 - 0.04});
    w.props.push({kind: 'chair', x: hx + 1.4, y: hy - 0.35, face: 'front', key: hx + 1.4 + hy - 0.35 - 0.02});
    w.seats[HUMAN] = {x: hx + 1.4, y: hy - 0.35, tile: [hx + 1, hy - 1], face: 'front', key: hx + 1.4 + hy - 0.35};
    // guards at the entrance (front edge of the lobby)
    GUARDS.forEach((g, i) => {
      const gx = L.x0 + 5 + i * 2.4, gy = L.y1 - 1.4;
      w.guards.push({id: g.id, label: g.label, x: gx, y: gy, alarm: 0});
      w.props.push({kind: 'post', x: gx + 0.75, y: gy + 0.2, key: gx + 0.75 + gy + 0.2});
    });
    // deliver point next to the orchestrator
    const ms = w.seats[MAIN];
    w.points.deliver = {x: ms.x + 1.1, y: ms.y + 0.1, tile: [ms.tile[0] + 1, ms.tile[1]], face: 'back'};

    // agents
    const ids = [MAIN, ...rosterIds, HUMAN];
    for (const id of ids) {
      const seat = w.seats[id];
      w.agents[id] = {id, x: seat.x, y: seat.y, seat, place: seat, seated: true, face: seat.face, path: [], steps: [],
        working: false, carry: [], paper: false, cup: false, phase: Math.random() * 4, nextIdle: performance.now() / 1000 + 20 + Math.random() * 50,
        wave: false, flash: 0, flashColor: '', done: 0, meeting: null};
    }
    return w;
  }

  // ---------------------------------------------------------------------------
  // pathfinding (4-neighbour A* with thin walls)
  // ---------------------------------------------------------------------------
  function walkable(x, y) { return x >= 0 && y >= 0 && x < W.X && y < W.Y && !W.blocked.has(x + ',' + y); }
  function astar(from, to) {
    const key = (x, y) => x + ',' + y;
    const goal = key(to[0], to[1]);
    const open = [[from[0], from[1]]], came = new Map(), g = new Map([[key(from[0], from[1]), 0]]);
    const f = new Map([[key(from[0], from[1]), Math.abs(from[0] - to[0]) + Math.abs(from[1] - to[1])]]);
    let guard = 0;
    while (open.length && guard++ < 6000) {
      let bi = 0; for (let i = 1; i < open.length; i++) if (f.get(key(...open[i])) < f.get(key(...open[bi]))) bi = i;
      const [x, y] = open.splice(bi, 1)[0]; const k = key(x, y);
      if (k === goal) { const path = [[x, y]]; let c = k; while (came.has(c)) { c = came.get(c); path.unshift(c.split(',').map(Number)); } return path; }
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy, nk = key(nx, ny);
        if (!walkable(nx, ny) && nk !== goal) continue;
        if (W.edges.has(k + '|' + nk)) continue;
        const ng = g.get(k) + 1;
        if (ng < (g.has(nk) ? g.get(nk) : Infinity)) {
          came.set(nk, k); g.set(nk, ng); f.set(nk, ng + Math.abs(nx - to[0]) + Math.abs(ny - to[1]));
          if (!open.some(p => p[0] === nx && p[1] === ny)) open.push([nx, ny]);
        }
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // agent actions
  // ---------------------------------------------------------------------------
  const now = () => performance.now() / 1000;
  function tileOf(a) { return [Math.floor(a.x), Math.floor(a.y)]; }
  function goSteps(a, place) {
    const path = astar(tileOf(a), place.tile) || [place.tile];
    const pts = path.map(([x, y]) => ({x: x + 0.5, y: y + 0.5}));
    pts.push({x: place.x, y: place.y});
    return [{walk: pts}, {sit: place}];
  }
  function standSteps(a, place, secs, pose, onArrive, onDone) {
    const path = astar(tileOf(a), place.tile) || [place.tile];
    const pts = path.map(([x, y]) => ({x: x + 0.5, y: y + 0.5})); pts.push({x: place.x, y: place.y});
    return [{walk: pts}, {stand: secs, face: place.face, pose, onArrive, onDone}];
  }
  function workplace(a) {
    const t = DF.taskFor(a.id);
    const meet = t && (MEETING_TYPES.has(t.task_type) || /ADR|Contract|Kabul|Acceptance/i.test(t.title || ''));
    if (meet && a.id !== MAIN) {
      if (a.meeting) return a.meeting;
      const s = W.meetingSeats.find(x => !x.taken);
      if (s) { s.taken = a.id; a.meeting = s; return s; }
    }
    return a.seat;
  }
  function releaseMeeting(a) { if (a.meeting) { a.meeting.taken = null; a.meeting = null; } }
  function queue(a, steps, replace = false) { if (replace) { a.steps = steps; a.path = []; } else a.steps.push(...steps); }
  function atPlace(a, place) { return Math.abs(a.x - place.x) < 0.05 && Math.abs(a.y - place.y) < 0.05 && a.seated; }

  function goWork(a) {
    const place = workplace(a);
    a.place = place;
    if (atPlace(a, place) && !a.steps.length) return;
    queue(a, goSteps(a, place), !a.steps.length);
  }
  function fetchBook(a, skill) {
    const book = W.books.find(b => b.name === skill) || W.books.find(b => skill.endsWith(b.name));
    if (!book) { a.carry.push(skill); return; }
    const shelf = W.shelves[book.shelf];
    const place = {x: shelf.stand[0] + 0.5, y: shelf.stand[1] + 0.25, tile: shelf.stand, face: 'back'};
    const back = () => a.working ? workplace(a) : a.seat;
    queue(a, [...standSteps(a, place, 0.7, 'reach', null, () => { a.carry.push(book.name); }), {to: back}]);
  }
  function deliver(a) {
    const place = W.points.deliver;
    queue(a, [...standSteps(a, place, 0.9, 'hand', () => { flights.push({kind: 'paper', t0: now(), dur: 0.7, from: a.id, to: MAIN, label: 'sonuç'}); }, () => { a.carry = []; }), {to: () => a.seat}]);
  }
  function coffee(a) {
    queue(a, [...standSteps(a, W.points.coffee, 2.4, 'cup', () => { a.cup = true; }, null), {to: () => a.seat}]);
  }

  function update(a, dt) {
    a.phase += dt * (a.path.length ? 9 : 2.2);
    if (a.path.length) {
      const t = a.path[0]; const dx = t.x - a.x, dy = t.y - a.y; const d = Math.hypot(dx, dy);
      const stepLen = SPEED * dt;
      if (Math.abs(dx) > Math.abs(dy)) a.face = dx > 0 ? 'SE' : 'NW'; else if (d > 0.001) a.face = dy > 0 ? 'SW' : 'NE';
      if (d <= stepLen) { a.x = t.x; a.y = t.y; a.path.shift(); } else { a.x += dx / d * stepLen; a.y += dy / d * stepLen; }
      return;
    }
    if (a.hold) { if (now() >= a.hold.until) { const done = a.hold.onDone; a.hold = null; a.pose = ''; done && done(); } else return; }
    if (!a.steps.length) {
      if (a.id !== MAIN && a.id !== HUMAN && !a.working && settings.idle && now() > a.nextIdle && a.seated && !dimmed(a.id)) {
        a.nextIdle = now() + 60 + Math.random() * 120;
        if (Math.random() < 0.35) coffee(a);
      }
      return;
    }
    const s = a.steps.shift();
    if (s.walk) { a.seated = false; a.path = s.walk.slice(); }
    else if (s.sit) { a.x = s.sit.x; a.y = s.sit.y; a.seated = true; a.face = s.sit.face; a.cup = false; }
    else if (s.stand) { a.seated = false; a.face = s.face || a.face; a.pose = s.pose || ''; s.onArrive && s.onArrive(); a.hold = {until: now() + s.stand, onDone: s.onDone}; }
    else if (s.to) { const place = s.to(); a.steps.unshift(...goSteps(a, place)); }
  }

  // ---------------------------------------------------------------------------
  // live data -> world
  // ---------------------------------------------------------------------------
  const settings = {idle: true};
  const flights = [], fx = [];
  const recent = {};          // agent -> {text, t, bad}
  let caption = {text: 'Bağlanıyor…', t: 0};
  let lastActor = null, rosterKey = '';
  let snapRef = null;

  function dimmed(id) {
    const run = snapRef && snapRef.run;
    if (!run || !run.tasks || !run.tasks.length || id === MAIN || id === HUMAN) return false;
    return !run.tasks.some(t => t.assigned_role === id) && !(snapRef.events || []).some(e => e.agent === id);
  }
  function extraAgents(s) {
    const ids = new Set((s.roster || []).map(r => r.id));
    const extra = [];
    for (const e of s.events || []) if (e.agent && !ids.has(e.agent) && e.agent !== MAIN && e.agent !== 'unknown') { ids.add(e.agent); extra.push(e.agent); }
    return extra;
  }
  function rebuild(s) {
    const ids = [...(s.roster || []).map(r => r.id), ...extraAgents(s)];
    rosterKey = ids.join('|') + '#' + (s.skills || []).length;
    W = build(ids, s.skills || []);
    flights.length = 0; fx.length = 0;
    for (const k of Object.keys(recent)) delete recent[k];
    syncWorking(s, true);
    if (!fitted || cam.W > 1) fitView(0);
  }
  function syncWorking(s, instant) {
    for (const a of Object.values(W.agents)) {
      if (a.id === MAIN || a.id === HUMAN) continue;
      const want = !!(s.agents && s.agents[a.id] && s.agents[a.id].working);
      if (want && !a.working) {
        a.working = true;
        if (instant) { const p = workplace(a); a.place = p; a.x = p.x; a.y = p.y; a.face = p.face; a.seated = true; }
        else goWork(a);
      } else if (!want && a.working) {
        a.working = false; releaseMeeting(a);
        if (instant) { a.x = a.seat.x; a.y = a.seat.y; a.face = a.seat.face; a.seated = true; }
        else queue(a, goSteps(a, a.seat));
      }
    }
    const human = W.agents[HUMAN];
    const waiting = !!s.attention || !!(s.run && (s.run.tasks || []).some(t => t.status === 'awaiting_human_approval'));
    human.wave = waiting;
  }
  function deskOf(id) { const a = W.agents[id]; return a ? a : W.agents[MAIN]; }

  function onEvent(e) {
    if (!W) return;
    const t = now(); const id = e.agent || MAIN;
    const d = DF.describe(e);
    if (d.cap) caption = {text: d.cap, t};
    let a = W.agents[id];
    if (!a && id !== MAIN && e.kind !== 'delegate') { rebuild(DF.snap()); a = W.agents[id]; }
    if (a) lastActor = id;
    switch (e.kind) {
      case 'agent_start':
        if (!a || id === MAIN) break;
        a.working = true; a.carry = [];
        goWork(a);
        if (!flights.some(f => f.kind === 'paper' && f.to === id && t - f.t0 < 5)) {
          const task = DF.taskFor(id);
          flights.push({kind: 'paper', t0: t, dur: 1.2, from: MAIN, to: id, label: task ? (DF.SHORT_TASK[task.title] || task.title) : 'görev'});
        }
        break;
      case 'agent_stop':
        if (!a || id === MAIN) break;
        a.working = false; a.done = t; releaseMeeting(a);
        deliver(a);
        break;
      case 'skill':
        if (!a) break;
        recent[id] = {text: `skill: ${e.skill}`, t};
        if (id === MAIN) flights.push({kind: 'book', t0: t, dur: 1.0, skill: e.skill, to: MAIN});
        else fetchBook(a, e.skill);
        break;
      case 'delegate':
        recent[MAIN] = {text: `→ ${e.subagent}`, t};
        lastActor = MAIN;
        if (W.agents[e.subagent]) flights.push({kind: 'paper', t0: t, dur: 1.2, from: MAIN, to: e.subagent,
          label: (() => { const k = DF.taskFor(e.subagent); return k ? (DF.SHORT_TASK[k.title] || k.title) : 'görev'; })()});
        break;
      case 'tool':
        if (!a) break;
        recent[id] = {text: `${e.tool}${e.path ? ' · ' + e.path : ''}`, t, quiet: ['Read', 'Grep', 'Glob'].includes(e.tool)};
        if (['Write', 'Edit', 'NotebookEdit'].includes(e.tool)) { a.flash = t; a.flashColor = DF.accent(id); }
        break;
      case 'deny': {
        const target = a || W.agents[MAIN];
        recent[target.id] = {text: `engellendi: ${e.path || e.tool || ''}`, t, bad: true};
        target.flash = t; target.flashColor = '#ff5d5d';
        const g = W.guards.find(x => x.id === e.hook) || W.guards[W.guards.length - 1];
        g.alarm = t;
        fx.push({kind: 'deny', t0: t, dur: 3.4, guard: g, agent: target.id, text: `DENY${e.path ? ' · ' + e.path : ''}`});
        break;
      }
      case 'gate':
        if (e.gate === 'human_approval') fx.push({kind: 'merge', t0: t, dur: 3.2});
        else fx.push({kind: 'gate', t0: t, dur: 2.2, gate: e.gate});
        break;
      case 'attention': W.agents[HUMAN].wave = true; break;
      case 'resume': W.agents[HUMAN].wave = !!(DF.snap().run && DF.snap().run.tasks.some(x => x.status === 'awaiting_human_approval')); break;
    }
    if (follow && lastActor && W.agents[lastActor]) { const ag = W.agents[lastActor]; const [sx, sy] = P(ag.x, ag.y, 30); cam.go(sx, sy, Math.max(cam.k, 1.6), 700); }
    renderSide();
  }

  // ---------------------------------------------------------------------------
  // drawing: props
  // ---------------------------------------------------------------------------
  const WOOD = '#7a5b43';
  function skyColor() {
    const h = new Date().getHours() + new Date().getMinutes() / 60;
    if (h >= 7 && h < 17) return ['#9fd3ff', '#cfeaff'];
    if (h >= 17 && h < 20) return ['#ff9e6e', '#ffd0a1'];
    if (h >= 5 && h < 7) return ['#9a8cd8', '#ffc2a8'];
    return ['#14213f', '#22325a'];
  }
  function drawWall(wl) {
    const H = wl.h; const r = wl.room;
    const base = wl.shell ? '#2a3550' : r.wall;
    const face = wl.axis === 'y' ? shade(base, 0.06) : shade(base, -0.12);
    let a, b, c, d, capA, capB;
    if (wl.axis === 'y') { a = P(wl.i, wl.c, 0); b = P(wl.i + 1, wl.c, 0); c = P(wl.i + 1, wl.c, H); d = P(wl.i, wl.c, H);
      capA = P(wl.i + 1, wl.c - 0.14, H); capB = P(wl.i, wl.c - 0.14, H); }
    else { a = P(wl.c, wl.i, 0); b = P(wl.c, wl.i + 1, 0); c = P(wl.c, wl.i + 1, H); d = P(wl.c, wl.i, H);
      capA = P(wl.c - 0.14, wl.i + 1, H); capB = P(wl.c - 0.14, wl.i, H); }
    poly(ctx, [a, b, c, d], face);
    poly(ctx, [d, c, capA, capB], shade(base, 0.28));
    // baseboard
    const k = 4; const a2 = [a[0], a[1] - k], b2 = [b[0], b[1] - k];
    poly(ctx, [a, b, b2, a2], shade(base, -0.3));
    if (wl.win) {
      const [s1, s2] = skyColor();
      const u0 = 0.18, u1 = 0.82, z0 = H * 0.38, z1 = H * 0.82;
      const q = (u, z) => wl.axis === 'y' ? P(wl.i + u, wl.c, z) : P(wl.c, wl.i + u, z);
      const g = ctx.createLinearGradient(0, q(0, z1)[1], 0, q(0, z0)[1]); g.addColorStop(0, s1); g.addColorStop(1, s2);
      poly(ctx, [q(u0, z0), q(u1, z0), q(u1, z1), q(u0, z1)], g, shade(base, -0.4), 1.2);
      poly(ctx, [q(0.5, z0), q(0.5, z1), q(0.5, z1), q(0.5, z0)], null, shade(base, -0.4), 1);
    }
  }
  function drawProp(p, t) {
    switch (p.kind) {
      case 'desk': {
        const top = p.special === true ? '#6a5a8a' : p.special === 'human' ? '#8d6a4c' : WOOD;
        box(ctx, p.x, p.y, p.wd, p.dd, 15, 0, shade(top, 0.08), shade(top, -0.18), shade(top, -0.32), shade(top, 0.2));
        const a = W.agents[p.owner];
        if (p.special === 'human') {
          // monitor faces the human (away from us): we see its back
          box(ctx, p.x + 0.9, p.y + 0.12, 0.8, 0.07, 15, 15, '#20242e', '#2a2f3a', '#1a1d25');
          box(ctx, p.x + 1.22, p.y + 0.2, 0.15, 0.1, 3, 15, '#30343e', '#262a33', '#1e2129');
          const ns = P(p.x + 0.75, p.y + p.dd - 0.02, 16.5); ctx.fillStyle = '#f5c542'; ctx.fillRect(ns[0] - 10, ns[1] - 4, 20, 5);
          ctx.fillStyle = '#3d2f05'; ctx.font = '700 3.6px ' + getComputedStyle(document.body).fontFamily; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText('MERGE YETKİSİ', ns[0], ns[1] - 1.4);
          drawPaperStack(p.x + 2.1, p.y + 0.4, 16);
          return;
        }
        const n = p.special === true ? 2 : 1;
        for (let i = 0; i < n; i++) drawMonitor(p.x + (n === 2 ? 0.25 + i * 0.75 : 0.45), p.y + 0.08, a, t, n === 2 ? 0.62 : 0.8);
        box(ctx, p.x + 0.55, p.y + p.dd - 0.28, 0.6, 0.16, 1.5, 15, '#c9d1dc', '#9aa3b0', '#8a929e');     // keyboard
        box(ctx, p.x + 1.4, p.y + p.dd - 0.32, 0.12, 0.12, 4, 15, '#e9eef5', '#c9cfd8', '#aeb5bf');      // mug
        if (a && a.working) drawDeskBooks(p, a);
        return;
      }
      case 'chair': {
        const c = p.face === 'front' ? '#3b4356' : '#2f3647';
        box(ctx, p.x - 0.2, p.y - 0.2, 0.4, 0.4, 9, 0, shade(c, 0.15), shade(c, -0.1), shade(c, -0.25));
        return;
      }
      case 'chairBack': {
        const c = '#353d50';
        if (p.face === 'back') box(ctx, p.x - 0.18, p.y + 0.16, 0.36, 0.07, 7, 9, shade(c, 0.2), shade(c, 0.02), shade(c, -0.2));
        else box(ctx, p.x - 0.2, p.y - 0.24, 0.4, 0.08, 17, 9, shade(c, 0.2), shade(c, 0.02), shade(c, -0.2));
        return;
      }
      case 'table':
        box(ctx, p.x, p.y, p.wd, p.dd, 14, 0, '#8b6a4e', '#6c513b', '#5a4331', '#a0806a');
        box(ctx, p.x + 1.4, p.y + 0.55, 0.9, 0.6, 1, 14, '#e9eef5', '#cfd5de', '#b8bec8');
        return;
      case 'rug': {
        const c = p.lobby ? '#2c3657' : '#4a3a2c';
        ISO.tile(ctx, p.x, p.y, p.wd, p.dd, c, shade(c, 0.25));
        ISO.tile(ctx, p.x + 0.3, p.y + 0.3, p.wd - 0.6, p.dd - 0.6, null, rgba('#ffffff', 0.08));
        return;
      }
      case 'plant': {
        const s = p.big ? 1.25 : 1;
        box(ctx, p.x - 0.22 * s, p.y - 0.22 * s, 0.44 * s, 0.44 * s, 11 * s, 0, '#a86f4c', '#8a5a3c', '#714a31');
        const [cx, cy] = P(p.x, p.y, 11 * s + 10 * s);
        ctx.fillStyle = '#2f8f5b';
        for (let i = 0; i < 7; i++) { const ang = -Math.PI / 2 + (i - 3) * 0.48; ctx.beginPath();
          ctx.ellipse(cx + Math.cos(ang) * 7 * s, cy + Math.sin(ang) * 7 * s + 4, 3.6 * s, 8 * s, ang + Math.PI / 2, 0, Math.PI * 2); ctx.fill(); }
        ctx.fillStyle = '#3fb170'; ctx.beginPath(); ctx.arc(cx, cy, 5 * s, 0, Math.PI * 2); ctx.fill();
        return;
      }
      case 'board': {
        const z0 = 12, z1 = p.big ? 34 : 28;
        const q = (u, z) => P(p.x + u, p.y + 0.02, z);
        poly(ctx, [q(0, z0), q(p.w, z0), q(p.w, z1), q(0, z1)], '#e9eef5', '#9aa3b0', 1);
        const cols = ['#5b9dff', '#ff6470', '#3ecf8e', '#a77bff'];
        for (let i = 0; i < (p.big ? 5 : 3); i++) {
          const z = z1 - 5 - i * 4.5, u0 = 0.15 + (i % 2) * 0.2, u1 = Math.min(p.w - 0.15, u0 + 0.5 + ((i * 37) % 10) / 12);
          ctx.strokeStyle = cols[(i + p.room.length) % 4]; ctx.lineWidth = 1.1; ctx.beginPath();
          ctx.moveTo(...q(u0, z)); ctx.lineTo(...q(u1, z)); ctx.stroke();
        }
        return;
      }
      case 'shelf': {
        box(ctx, p.x, p.y, 0.92, 0.42, 54, 0, '#7b5a40', '#5d4330', '#4a3526', '#8f6b4d');
        for (let r = 0; r < 4; r++) {
          const z = 4 + r * 12.5;
          poly(ctx, [P(p.x, p.y + 0.42, z), P(p.x + 0.92, p.y + 0.42, z), P(p.x + 0.92, p.y + 0.42, z + 1.6), P(p.x, p.y + 0.42, z + 1.6)], '#3a2a1e');
        }
        for (const b of W.books) {
          if (b.shelf !== p.idx || booksOut.has(b.name)) continue;
          const z = 5.6 + b.row * 12.5, u = 0.06 + b.col * (0.84 / Math.max(1, b.perRow));
          const bw = Math.min(0.15, 0.8 / Math.max(1, b.perRow) - 0.02), bh = 8 + (b.hue % 3);
          const q = (uu, zz) => P(p.x + uu, p.y + 0.42, zz);
          poly(ctx, [q(u, z), q(u + bw, z), q(u + bw, z + bh), q(u, z + bh)], `hsl(${b.hue} 55% 55%)`);
          poly(ctx, [q(u + 0.02, z + bh - 3), q(u + bw - 0.02, z + bh - 3), q(u + bw - 0.02, z + bh - 2.2), q(u + 0.02, z + bh - 2.2)], 'rgba(255,255,255,.45)');
        }
        return;
      }
      case 'coffee': {
        box(ctx, p.x, p.y, 0.7, 0.55, 18, 0, '#3a4356', '#2b3242', '#222837');
        box(ctx, p.x + 0.08, p.y + 0.05, 0.54, 0.4, 12, 18, '#2a3140', '#1d2230', '#171b26');
        const [lx, ly] = P(p.x + 0.55, p.y + 0.55, 24); ctx.fillStyle = Math.floor(t * 2) % 2 ? '#ff5d5d' : '#5a2020'; ctx.fillRect(lx - 1, ly - 1, 2, 2);
        const [sx, sy] = P(p.x + 0.35, p.y + 0.55, 30);
        ctx.strokeStyle = 'rgba(255,255,255,.35)'; ctx.lineWidth = 1.2;
        for (let i = 0; i < 2; i++) { const off = (t * 0.8 + i * 0.5) % 1; ctx.globalAlpha = 1 - off; ctx.beginPath();
          ctx.moveTo(sx - 2 + i * 4, sy - off * 12); ctx.quadraticCurveTo(sx + 3 + i * 4, sy - 5 - off * 12, sx - 2 + i * 4, sy - 10 - off * 12); ctx.stroke(); }
        ctx.globalAlpha = 1;
        return;
      }
      case 'cooler': {
        box(ctx, p.x, p.y, 0.45, 0.45, 20, 0, '#d9dee6', '#b9c0cb', '#a2aab6');
        const [cx, cy] = P(p.x + 0.22, p.y + 0.22, 28); ctx.fillStyle = 'rgba(120,190,255,.85)'; ctx.beginPath(); ctx.ellipse(cx, cy, 6, 8, 0, 0, Math.PI * 2); ctx.fill();
        return;
      }
      case 'sofa':
        box(ctx, p.x, p.y, p.wd, p.dd, 9, 0, '#5a4a7a', '#47395f', '#3a2f4f');
        box(ctx, p.x, p.y, p.wd, 0.25, 20, 0, '#665585', '#504270', '#41355c');
        return;
      case 'post':
        box(ctx, p.x - 0.08, p.y - 0.08, 0.16, 0.16, 18, 0, '#9aa3b0', '#7a828e', '#646b76');
        return;
    }
  }
  const booksOut = new Set();
  function drawMonitor(x, y, a, t, wdt) {
    box(ctx, x + wdt * 0.42, y + 0.12, 0.12, 0.1, 4, 15, '#30343e', '#262a33', '#1e2129');                // stand
    box(ctx, x, y, wdt, 0.07, 16, 18, '#15181f', '#1d212b', '#121419');
    const q = (u, z) => P(x + u, y + 0.07, z);
    const s0 = 19.2, s1 = 32.6, u0 = 0.06, u1 = wdt - 0.06;
    let fill = '#0f141d';
    const working = a && (a.working || (a.id === MAIN && recent[MAIN] && t - recent[MAIN].t < 6));
    const flashing = a && a.flash && t - a.flash < 0.6;
    const done = a && a.done && t - a.done < 1.6;
    if (flashing && a.flashColor === '#ff5d5d') fill = '#5a1a1a';
    else if (done) fill = '#14382a';
    else if (working) fill = '#0f1d2c';
    poly(ctx, [q(u0, s0), q(u1, s0), q(u1, s1), q(u0, s1)], fill);
    if (done && !flashing) {
      ctx.strokeStyle = '#3ecf8e'; ctx.lineWidth = 1.6; ctx.beginPath();
      ctx.moveTo(...q(wdt * 0.38, 25.5)); ctx.lineTo(...q(wdt * 0.48, 23)); ctx.lineTo(...q(wdt * 0.66, 29)); ctx.stroke();
    } else if (working || flashing) {
      const acc = a ? DF.accent(a.id) : '#5b9dff'; const cols = [acc, '#7fdbca', '#c792ea', '#e6edf7'];
      for (let i = 0; i < 5; i++) {
        const z = s0 + 1.5 + ((i * 2.6 + t * 6) % (s1 - s0 - 3));
        const len = 0.18 + ((i * 7 + Math.floor(t * 2)) % 5) * 0.08;
        ctx.strokeStyle = flashing && a.flashColor === '#ff5d5d' ? '#ff9a9a' : cols[i % 4]; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(...q(u0 + 0.05 + (i % 2) * 0.06, z)); ctx.lineTo(...q(Math.min(u1 - 0.04, u0 + 0.05 + len), z)); ctx.stroke();
      }
      ctx.save(); ctx.globalAlpha = 0.18 + 0.08 * Math.sin(t * 3); const [gx, gy] = q(wdt / 2, 26);
      const gr = ctx.createRadialGradient(gx, gy, 1, gx, gy, 26); gr.addColorStop(0, flashing && a.flashColor === '#ff5d5d' ? '#ff5d5d' : DF.accent(a ? a.id : MAIN)); gr.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = gr; ctx.fillRect(gx - 26, gy - 26, 52, 52); ctx.restore();
    } else {
      const [lx, ly] = q(wdt - 0.12, 20.5); ctx.fillStyle = '#3b6'; ctx.globalAlpha = 0.35 + 0.3 * Math.sin(t * 1.5); ctx.fillRect(lx - 0.6, ly - 0.6, 1.2, 1.2); ctx.globalAlpha = 1;
    }
  }
  function drawDeskBooks(p, a) {
    const list = deskSkills(a.id);
    list.forEach((name, i) => {
      const b = W.books.find(x => x.name === name); const hue = b ? b.hue : DF.hashStr(name) % 360;
      box(ctx, p.x + 0.08, p.y + 0.18 + i * 0.02, 0.3, 0.22, 2.2, 15 + i * 2.3, `hsl(${hue} 60% 60%)`, `hsl(${hue} 55% 45%)`, `hsl(${hue} 55% 38%)`);
    });
  }
  function drawPaperStack(x, y, z) { for (let i = 0; i < 3; i++) box(ctx, x - 0.15, y - 0.12, 0.3, 0.24, 1, z + i * 1.2, '#f4f6fa', '#d5dae2', '#c3c9d2'); }
  function deskSkills(id) {
    const r = DF.roster(id); const list = ((r && r.skills) || []).slice();
    const a = W.agents[id]; if (a) for (const s of a.carry) if (!list.includes(s)) list.push(s);
    return list.slice(0, 3);
  }
  function computeBooksOut() {
    booksOut.clear();
    for (const a of Object.values(W.agents)) {
      if (a.working) for (const s of deskSkills(a.id)) booksOut.add(s);
      for (const s of a.carry) booksOut.add(s);
    }
    for (const f of flights) if (f.kind === 'book') booksOut.add(f.skill);
  }

  // ---------------------------------------------------------------------------
  // drawing: characters
  // ---------------------------------------------------------------------------
  function drawAgent(a, t, alpha) {
    const set = sprites(a.id);
    const [sx, sy] = P(a.x, a.y);
    ctx.save(); ctx.globalAlpha = alpha;
    // shadow
    ctx.fillStyle = 'rgba(0,0,0,.32)'; ctx.beginPath(); ctx.ellipse(sx, sy, 9, 4.2, 0, 0, Math.PI * 2); ctx.fill();
    if (selected === a.id) { ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1.4; ctx.setLineDash([3, 2]); ctx.lineDashOffset = -t * 8;
      ctx.beginPath(); ctx.ellipse(sx, sy, 13, 6.5, 0, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]); }
    let img, flip = false, oy;
    const walkF = Math.floor(a.phase) % 4;
    if (a.seated) {
      const typing = a.working || (a.id === MAIN && recent[MAIN] && t - recent[MAIN].t < 6);
      const f = typing ? Math.floor(t * 7 + DF.hashStr(a.id)) % 2 : 0;
      if (a.id === HUMAN && a.wave) { img = set.wave[0]; oy = SH * SPR; }
      else { img = a.face === 'front' ? set.seatFront[f] : set.seatBack[f]; oy = 17 * SPR + 9; }
    } else {
      const moving = a.path.length > 0;
      const frame = moving ? walkF : 1;
      const frontish = a.face === 'SE' || a.face === 'SW' || a.face === 'front';
      img = frontish ? set.front[frame] : set.back[frame];
      flip = a.face === 'SE' || a.face === 'NE';
      oy = SH * SPR;
      if (a.pose === 'reach' || a.pose === 'hand') { img = set.back[1]; flip = false; }
    }
    const bob = a.seated ? 0 : (a.path.length ? Math.abs(Math.sin(a.phase * Math.PI / 2)) * -1.2 : 0);
    ctx.imageSmoothingEnabled = false;
    if (flip) { ctx.translate(sx, 0); ctx.scale(-1, 1); ctx.drawImage(img, -SW * SPR / 2, sy - oy + bob, SW * SPR, SH * SPR); }
    else ctx.drawImage(img, sx - SW * SPR / 2, sy - oy + bob, SW * SPR, SH * SPR);
    ctx.restore();
    // carried items
    const head = [sx, sy - (a.seated ? 17 * SPR + 9 - 2 : SH * SPR) - 4];
    if (!a.seated && a.carry.length) a.carry.slice(-2).forEach((name, i) => {
      const b = W.books.find(x => x.name === name); const hue = b ? b.hue : DF.hashStr(name) % 360;
      ctx.fillStyle = `hsl(${hue} 60% 58%)`; ctx.fillRect(sx + 9 + i * 3, sy - 34 - i * 2, 6, 9); ctx.fillStyle = 'rgba(255,255,255,.5)'; ctx.fillRect(sx + 10 + i * 3, sy - 31 - i * 2, 4, 1);
    });
    if (a.cup) { ctx.fillStyle = '#e9eef5'; ctx.fillRect(sx + 8, sy - 30, 5, 6); ctx.fillStyle = '#6b4a2f'; ctx.fillRect(sx + 9, sy - 30, 3, 1); }
    a.headX = head[0]; a.headY = head[1];
  }
  function drawGuard(g, t) {
    const set = sprites('guard:' + g.id);
    const [sx, sy] = P(g.x, g.y);
    const alarm = g.alarm && t - g.alarm < 3.4;
    if (alarm) { const pu = 0.5 + 0.5 * Math.sin(t * 9); ctx.fillStyle = rgba('#ff5d5d', 0.18 + 0.2 * pu); ctx.beginPath(); ctx.ellipse(sx, sy, 18, 9, 0, 0, Math.PI * 2); ctx.fill(); }
    ctx.fillStyle = 'rgba(0,0,0,.32)'; ctx.beginPath(); ctx.ellipse(sx, sy, 9, 4.2, 0, 0, Math.PI * 2); ctx.fill();
    ctx.imageSmoothingEnabled = false;
    const hop = alarm ? -Math.abs(Math.sin(t * 10)) * 3 : 0;
    ctx.drawImage(set.front[1], sx - SW * SPR / 2, sy - SH * SPR + hop, SW * SPR, SH * SPR);
    g.headX = sx; g.headY = sy - SH * SPR - 4;
  }

  // ---------------------------------------------------------------------------
  // overlays (screen space)
  // ---------------------------------------------------------------------------
  const FONT = getComputedStyle(document.documentElement).getPropertyValue('--font') || 'sans-serif';
  function textW(s, size, weight = 600) { ctx.font = `${weight} ${size}px ${FONT}`; return ctx.measureText(s).width; }
  function fit(s, size, max, weight = 600) { if (textW(s, size, weight) <= max) return s; while (s.length > 1 && textW(s + '…', size, weight) > max) s = s.slice(0, -1); return s + '…'; }
  function pill(x, y, text, bg, fg, size = 10.5, weight = 700, border) {
    const w = textW(text, size, weight) + 12, h = size + 7;
    ctx.beginPath(); ctx.roundRect(x - w / 2, y - h / 2, w, h, h / 2); ctx.fillStyle = bg; ctx.fill();
    if (border) { ctx.strokeStyle = border; ctx.lineWidth = 1; ctx.stroke(); }
    ctx.fillStyle = fg; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, x, y + 0.5);
    return {x0: x - w / 2, x1: x + w / 2, y0: y - h / 2, y1: y + h / 2};
  }
  const placed = [];
  function bubble(x, y, text, style, accent, force) {
    const size = 11, maxW = 190;
    const lines = [fit(text, size, maxW)];
    const w = Math.min(maxW, textW(lines[0], size)) + 18, h = 22;
    const bx = Math.max(6, Math.min(cam.W - w - 6, x - w / 2)), by = y - h - 8;
    const rect = {x0: bx, x1: bx + w, y0: by, y1: by + h};
    if (!force && placed.some(r => !(rect.x1 < r.x0 || rect.x0 > r.x1 || rect.y1 < r.y0 || rect.y0 > r.y1))) return;
    placed.push(rect);
    let bg = '#f4f7fc', fg = '#121927', bd = accent;
    if (style === 'deny') { bg = '#ff5d5d'; fg = '#fff'; bd = '#ff5d5d'; }
    if (style === 'warn') { bg = '#3d321a'; fg = '#ffe3a3'; bd = '#ffb547'; }
    if (style === 'muted') { bg = '#2a3448'; fg = '#c3cee0'; bd = '#3c4964'; }
    ctx.save(); ctx.shadowColor = 'rgba(0,0,0,.45)'; ctx.shadowBlur = 10; ctx.shadowOffsetY = 3;
    ctx.beginPath(); ctx.roundRect(bx, by, w, h, 8); ctx.fillStyle = bg; ctx.fill(); ctx.restore();
    ctx.strokeStyle = bd; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.roundRect(bx, by, w, h, 8); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x - 5, by + h - 0.5); ctx.lineTo(x, by + h + 6); ctx.lineTo(x + 5, by + h - 0.5); ctx.closePath(); ctx.fillStyle = bg; ctx.fill();
    ctx.font = `600 ${size}px ${FONT}`; ctx.fillStyle = fg; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(lines[0], bx + w / 2, by + h / 2 + 0.5);
  }
  function drawOverlays(t) {
    cam.screen(ctx);
    placed.length = 0;
    const k = cam.k;
    // room signs
    if (k > 0.42) for (const r of Object.values(W.rooms)) {
      const [x, y] = cam.toScreen(...P(r.x0 + r.w / 2, r.y0, r.id === 'lobi' ? 34 : 38));
      ctx.font = `700 ${Math.max(9, Math.min(12, 10 * k))}px ${FONT}`;
      pill(x, y - 6, r.name.toUpperCase(), 'rgba(11,15,23,.82)', '#c3cee0', Math.max(9, Math.min(11.5, 9.5 * k)), 700, rgba(r.wall, 1));
    }
    // flights
    for (let i = flights.length - 1; i >= 0; i--) {
      const f = flights[i]; const u = (t - f.t0) / f.dur;
      if (u >= 1) { flights.splice(i, 1); continue; }
      if (u < 0) continue;
      const e = u < .5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
      const from = f.kind === 'book' ? libraryPoint(f.skill) : headOf(f.from), to = headOf(f.to);
      if (!from || !to) continue;
      const A = cam.toScreen(...from), B = cam.toScreen(...to);
      const mx = (A[0] + B[0]) / 2, my = Math.min(A[1], B[1]) - 70;
      const px = (1 - e) * (1 - e) * A[0] + 2 * (1 - e) * e * mx + e * e * B[0], py = (1 - e) * (1 - e) * A[1] + 2 * (1 - e) * e * my + e * e * B[1];
      const acc = DF.accent(f.kind === 'book' ? f.to : f.from === MAIN ? f.to : f.from);
      ctx.save(); ctx.globalAlpha = Math.min(1, u * 8, (1 - u) * 8);
      if (f.kind === 'book') { ctx.fillStyle = '#f5c542'; ctx.fillRect(px - 5, py - 7, 10, 14); pill(px, py + 15, f.skill, '#f5c542', '#1b1404', 9.5); }
      else {
        ctx.fillStyle = '#f7f9fc'; ctx.beginPath(); ctx.moveTo(px - 7, py - 9); ctx.lineTo(px + 3, py - 9); ctx.lineTo(px + 7, py - 5); ctx.lineTo(px + 7, py + 9); ctx.lineTo(px - 7, py + 9); ctx.closePath(); ctx.fill();
        ctx.fillStyle = acc; ctx.fillRect(px - 5, py - 5, 8, 1.6); ctx.fillStyle = '#c4ccd8'; ctx.fillRect(px - 5, py - 1, 10, 1.4); ctx.fillRect(px - 5, py + 3, 7, 1.4);
        pill(px, py + 18, f.label, acc, '#0b0f17', 9.5);
      }
      ctx.restore();
    }
    // deny beams
    for (let i = fx.length - 1; i >= 0; i--) {
      const f = fx[i]; const u = (t - f.t0) / f.dur;
      if (u >= 1) { fx.splice(i, 1); continue; }
      const al = Math.min(1, u * 6, (1 - u) * 4);
      if (f.kind === 'deny') {
        const g = f.guard; const a = W.agents[f.agent];
        if (g.headX == null || !a || a.headX == null) continue;
        const A = cam.toScreen(g.headX, g.headY), B = cam.toScreen(a.headX, a.headY);
        ctx.save(); ctx.globalAlpha = al * 0.9; ctx.setLineDash([7, 6]); ctx.lineDashOffset = -t * 40; ctx.strokeStyle = '#ff5d5d'; ctx.lineWidth = 2.2;
        ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.quadraticCurveTo((A[0] + B[0]) / 2, Math.min(A[1], B[1]) - 80, B[0], B[1]); ctx.stroke(); ctx.restore();
        ctx.save(); ctx.globalAlpha = al; bubble(A[0], A[1] - 4, f.text, 'deny', '#ff5d5d', true); ctx.restore();
      } else if (f.kind === 'merge') {
        const h = W.agents[HUMAN]; if (h.headX == null) continue;
        const [x, y] = cam.toScreen(h.headX, h.headY);
        for (let j = 0; j < 70; j++) { const tt = t - f.t0; const cx = x + (Math.sin(j * 12.9898) * 0.5) * 300 * tt, cy = y + (-120 - (j * 7 % 13) * 14) * tt + 260 * tt * tt;
          ctx.save(); ctx.globalAlpha = al; ctx.translate(cx, cy); ctx.rotate(tt * 8 + j); ctx.fillStyle = ['#3ecf8e', '#f5c542', '#5b9dff', '#ff7ac6', '#a77bff'][j % 5]; ctx.fillRect(-3, -1.5, 6, 3); ctx.restore(); }
        const s = Math.min(1, u * 5); ctx.save(); ctx.globalAlpha = al; ctx.translate(x - 110, y - 10); ctx.rotate(-0.12); ctx.scale(s, s);
        ctx.beginPath(); ctx.roundRect(-64, -18, 128, 36, 7); ctx.fillStyle = 'rgba(20,56,42,.94)'; ctx.fill(); ctx.strokeStyle = '#3ecf8e'; ctx.lineWidth = 3; ctx.stroke();
        ctx.font = `800 14px ${FONT}`; ctx.fillStyle = '#8ff0c4'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('ONAYLANDI ✓', 0, 1); ctx.restore();
      } else if (f.kind === 'gate') {
        const h = W.agents[HUMAN]; if (h.headX == null) continue;
        const [x, y] = cam.toScreen(h.headX, h.headY);
        ctx.save(); ctx.globalAlpha = al; pill(x, y - 46 - u * 20, `✓ ${f.gate}`, 'rgba(20,56,42,.95)', '#8ff0c4', 11, 700, '#3ecf8e'); ctx.restore();
      }
    }
    // names, bubbles (higher priority first)
    const order = Object.values(W.agents).sort((a, b) => priority(b, t) - priority(a, t));
    for (const a of order) {
      if (a.headX == null) continue;
      const [x, y] = cam.toScreen(a.headX, a.headY);
      if (x < -50 || y < -50 || x > cam.W + 50 || y > cam.H + 50) continue;
      const ra = recent[a.id]; const dim = dimmed(a.id);
      let shown = false;
      if (a.id === HUMAN && a.wave) {
        const at = DF.snap().attention; bubble(x, y - 14, at ? DF.attentionText(at) : 'Onayını bekliyor', 'warn', '#ffb547', true); shown = true;
      } else if (ra && t - ra.t < 7 && !(ra.quiet && !a.working) && (a.working || a.id === MAIN || ra.bad || !a.seated)) {
        bubble(x, y - 14, ra.text, ra.bad ? 'deny' : 'normal', DF.accent(a.id), ra.bad); shown = true;
      } else if (a.working && a.seated) {
        const task = DF.taskFor(a.id); bubble(x, y - 14, task ? task.title : 'çalışıyor…', 'normal', DF.accent(a.id)); shown = true;
      }
      if (k > 0.7 || shown || hover === a.id || selected === a.id) {
        const label = a.id === HUMAN ? 'sen' : DF.short(a.id);
        ctx.save(); ctx.globalAlpha = dim ? 0.55 : 1;
        const m = a.id === HUMAN ? {c: '#f5c542'} : DF.model(a.id);
        const r = pill(x, y - 3, label, 'rgba(11,15,23,.85)', a.working ? '#ffffff' : '#c9d4e5', 9.5, 700, rgba(m.c, 0.8));
        if (a.done && t - a.done < 1.6) { ctx.beginPath(); ctx.arc(r.x1 + 7, y - 3, 6, 0, Math.PI * 2); ctx.fillStyle = '#3ecf8e'; ctx.fill();
          ctx.fillStyle = '#08130e'; ctx.font = `800 8px ${FONT}`; ctx.fillText('✓', r.x1 + 7, y - 2.5); }
        ctx.restore();
      }
    }
    if (k > 0.55) for (const g of W.guards) {
      if (g.headX == null) continue;
      const [x, y] = cam.toScreen(g.headX, g.headY + SH * SPR + 20);
      pill(x, y, g.label, 'rgba(11,15,23,.8)', '#b8c5da', 8.5, 600, '#3a4a68');
    }
    // library label
    if (k > 0.5) { const L = W.rooms.lobi; const n = W.shelves.length; const [x, y] = cam.toScreen(...P(L.x0 + 1 + n / 2, L.y0 + 0.5, 62));
      pill(x, y, `skill kitaplığı · ${W.skills.length} skill`, 'rgba(58,42,30,.92)', '#f1d9b8', 9.5, 700, '#8f6b4d'); }
  }
  function priority(a, t) { const ra = recent[a.id]; return (a.id === HUMAN && a.wave ? 100 : 0) + (ra && ra.bad && t - ra.t < 7 ? 50 : 0) + (a.working ? 10 : 0) + (ra ? Math.max(0, 7 - (t - ra.t)) : 0); }
  function headOf(id) { const a = W.agents[id]; if (!a) return null; return a.headX != null ? [a.headX, a.headY] : P(a.x, a.y, 50); }
  function libraryPoint(skill) { const b = W.books.find(x => x.name === skill); const s = W.shelves[b ? b.shelf : 0]; return P(s.x + 0.5, s.y + 0.4, 40); }

  // ---------------------------------------------------------------------------
  // frame
  // ---------------------------------------------------------------------------
  function drawFloors() {
    // corridor base
    poly(ctx, [P(0, 0), P(W.X, 0), P(W.X, W.Y), P(0, W.Y)], '#161c29');
    for (let x = 0; x < W.X; x++) for (let y = 0; y < W.Y; y++) if ((x + y) % 2) ISO.tile(ctx, x, y, 1, 1, '#181f2d');
    for (const r of Object.values(W.rooms)) {
      ISO.tile(ctx, r.x0, r.y0, r.w, r.d, r.floor);
      for (let x = r.x0; x < r.x1; x++) for (let y = r.y0; y < r.y1; y++) if ((x + y) % 2) ISO.tile(ctx, x, y, 1, 1, r.alt);
      ISO.tile(ctx, r.x0, r.y0, r.w, r.d, null, rgba('#ffffff', 0.05));
    }
  }
  function frame() {
    raf = 0;
    if (!visible || !W) return;
    const tNow = performance.now(); const dt = Math.min(0.05, (tNow - lastT) / 1000); lastT = tNow;
    const t = tNow / 1000;
    if (cam.resize() && !userMoved) fitView(0);
    cam.step(tNow);
    for (const a of Object.values(W.agents)) update(a, dt);
    computeBooksOut();
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height);
    cam.apply(ctx);
    drawFloors();
    for (const p of W.props) if (p.kind === 'rug') drawProp(p, t);
    const list = [];
    for (const wl of W.walls) list.push({k: wl.axis === 'y' ? wl.i + 0.5 + wl.c - 0.001 : wl.c + wl.i + 0.5 - 0.001, f: () => drawWall(wl)});
    for (const p of W.props) if (p.kind !== 'rug') list.push({k: p.key != null ? p.key : p.x + p.y, f: () => drawProp(p, t)});
    for (const a of Object.values(W.agents)) {
      const seatKey = a.seated && a.place && a.place.key != null && Math.abs(a.x - a.place.x) < 0.01 && Math.abs(a.y - a.place.y) < 0.01 ? a.place.key : a.x + a.y;
      const alpha = dimmed(a.id) ? 0.55 : 1;
      list.push({k: seatKey, f: () => drawAgent(a, t, alpha)});
    }
    for (const g of W.guards) list.push({k: g.x + g.y, f: () => drawGuard(g, t)});
    list.sort((p, q) => p.k - q.k);
    for (const it of list) it.f();
    drawOverlays(t);
    renderCaption(t);
    raf = requestAnimationFrame(frame);
  }
  function bounds() {
    const pts = [P(0, 0, 60), P(W.X, 0, 60), P(W.X, W.Y), P(0, W.Y), P(0, 0)];
    return {x0: Math.min(...pts.map(p => p[0])), x1: Math.max(...pts.map(p => p[0])), y0: Math.min(...pts.map(p => p[1])) - 30, y1: Math.max(...pts.map(p => p[1]))};
  }
  function fitView(ms = 400) { if (!W) return; cam.resize(); cam.fit(bounds(), 18, ms); fitted = cam.W > 1; }

  // ---------------------------------------------------------------------------
  // interaction
  // ---------------------------------------------------------------------------
  let hover = null, selected = null;
  function hit(sx, sy) {
    if (!W) return null;
    let best = null, bestD = 1e9;
    for (const a of Object.values(W.agents)) {
      const [fx2, fy2] = cam.toScreen(...P(a.x, a.y));
      const h = (a.seated ? 17 * SPR + 9 : SH * SPR) * cam.k, w = SW * SPR * cam.k * 0.6;
      if (sx >= fx2 - w && sx <= fx2 + w && sy >= fy2 - h && sy <= fy2 + 4) { const d = Math.abs(sy - (fy2 - h / 2)); if (d < bestD) { bestD = d; best = a.id; } }
    }
    return best;
  }
  ISO.attach(cam, {
    onHover(sx, sy) { const h = hit(sx, sy); hover = h; cv.classList.toggle('pointer', !!h); },
    onLeave() { hover = null; },
    onClick(sx, sy) { const h = hit(sx, sy); selected = h; renderDrawer(); },
    onPan() { userMoved = true; if (follow) setFollow(false); },
    onZoom() { userMoved = true; },
  });
  document.querySelectorAll('#view-ofis .stage-tools button').forEach(b => b.onclick = () => {
    const act = b.dataset.act;
    if (act === 'zoom-in') cam.zoomAt(cam.W / 2, cam.H / 2, 1.3);
    if (act === 'zoom-out') cam.zoomAt(cam.W / 2, cam.H / 2, 1 / 1.3);
    if (act === 'fit') { userMoved = false; fitView(); }
    if (act === 'zoom-in' || act === 'zoom-out') userMoved = true;
    if (act === 'follow') setFollow(!follow);
  });
  function setFollow(on) { follow = on; $('#view-ofis [data-act="follow"]').classList.toggle('on', on); }

  // ---------------------------------------------------------------------------
  // DOM: task strip, side cards, caption, drawer
  // ---------------------------------------------------------------------------
  const esc = DF.esc;
  function renderStrip(s) {
    const el = $('#taskstrip'); const tasks = (s.run && s.run.tasks) || [];
    if (!tasks.length) { el.innerHTML = `<div class="empty">${s.run ? 'Task graph henüz oluşturulmadı' : 'Run yok · serbest çalışma — görev şeridi claude-devflow launch ile açılan run\'larda dolar'}</div>`; return; }
    el.innerHTML = tasks.map(t => {
      const st = t.status; const cls = st === 'completed' || st === 'verified' ? 'done' : st === 'in_progress' ? 'active' : st === 'awaiting_human_approval' ? 'human' : st === 'failed' || st === 'blocked' ? 'bad' : '';
      const mark = cls === 'done' ? '✓' : cls === 'human' ? '⏳' : cls === 'bad' ? '!' : '';
      return `<div class="chip ${cls}" title="${esc(t.title)} · ${esc(t.assigned_role || '')} · ${esc(DF.STATUS_TR[st] || st)}">${mark ? `<b>${mark}</b>` : ''}<span>${esc(DF.SHORT_TASK[t.title] || t.title)}</span></div>`;
    }).join('');
  }
  function renderSide() {
    const s = DF.snap(); snapRef = s;
    renderStrip(s);
    const run = s.run;
    const active = Object.entries(s.agents || {}).filter(([k, v]) => v.working && k !== MAIN).length;
    const allDone = run && run.tasks.length && run.tasks.every(x => x.status === 'verified' || x.status === 'completed');
    const status = run ? (allDone ? 'tamamlandı' : DF.RUN_TR[run.status] || run.status || '—') : 'yok';
    const sc = !run ? 'var(--dim)' : allDone ? 'var(--green)' : run.tasks.some(x => x.status === 'awaiting_human_approval') ? 'var(--amber)' : 'var(--blue)';
    $('#run-card').innerHTML = `<div class="run-head"><h3>${esc(run ? `${run.run_id || 'RUN'}${run.req_id ? ' · ' + run.req_id : ''}` : 'Run')}</h3>
      <span class="pill" style="color:${sc}">${esc(status)}</span></div>
      <div class="muted">Hedef</div><div class="objective">${esc(run ? run.objective || '—' : 'Run yok · serbest çalışma')}</div>
      <div class="muted">Şu an çalışan</div><div class="dots">${Array.from({length: 9}, (_, i) => `<i class="${i < active ? 'on' : ''}"></i>`).join('')}<b style="margin-left:auto">${active} ajan</b></div>`;
    const gates = Object.entries((run && run.approval_gates) || {contract_approved: false, tests_passing: false, qa_sign_off: false, security_review_complete: false, human_approval: false});
    $('#gates-card').innerHTML = `<h3>Onay kapıları</h3>` + gates.map(([g, on]) =>
      `<div class="gate ${on ? 'on' : ''}"><span class="box">${on ? '✓' : ''}</span><span>${esc(g)}</span>${g === 'human_approval' ? `<span class="who">${on ? 'insan ✓' : '🔒 insan'}</span>` : ''}</div>`).join('');
    const evs = (s.events || []).filter(e => !DF.describe(e).quiet).slice(-14).reverse();
    $('#log-card').innerHTML = `<h3>Olay günlüğü</h3><div class="log">${evs.length ? evs.map(e => { const d = DF.describe(e);
      return `<div class="row"><span class="t">${DF.hhmm(e.ts)}</span><span class="${d.tone}">${esc(d.log)}</span></div>`; }).join('') : '<span class="muted">Henüz olay yok</span>'}</div>`;
    const counts = {}; for (const r of s.roster || []) counts[r.model] = (counts[r.model] || 0) + 1;
    const total = Object.values(counts).reduce((x, y) => x + y, 0) || 1;
    $('#roster-card').innerHTML = `<div class="run-head"><h3>Kadro · ${(s.roster || []).length} ajan</h3><span class="muted">${s.telemetry ? 'telemetri açık' : 'telemetri yok'}</span></div>
      <div class="models">${Object.entries(counts).map(([m, n]) => `<i style="flex:${n};background:${(DF.MODEL[m] || DF.MODEL.inherit).c}"></i>`).join('')}</div>
      <div class="legend-row">${Object.entries(counts).map(([m, n]) => `<span><i style="background:${(DF.MODEL[m] || DF.MODEL.inherit).c}"></i>${esc((DF.MODEL[m] || DF.MODEL.inherit).label.toLowerCase())} ${n}</span>`).join('')}</div>`;
    if (selected) renderDrawer();
  }
  function idleText(s) {
    const p = DF.project();
    if (p && p.remote && !p.reachable) return `${p.host || p.name}: ${p.error}. Paylaşan bilgisayarda "claude-devflow office --share" açık mı, iki bilgisayar aynı ağda mı?`;
    if (DF.state.multi && !DF.state.multi.projects.length) return 'Aktif DevFlow projesi yok. Bir projede claude-devflow ile oturum açınca ofis kendiliğinden gelir.';
    if (!s.initialized) return `${s.target} içinde .devflow/ yok. claude-devflow ile bir oturum başlatınca ofis canlanır.`;
    if (!s.telemetry && !(s.events || []).length) return 'Henüz olay gelmedi. Claude oturumunu güncel DevFlow plugin’iyle yeniden başlat; yeni hook o zaman yüklenir.';
    const working = Object.entries(s.agents || {}).filter(([k, v]) => v.working && k !== MAIN).map(([k]) => k);
    if (working.length) return `${working.length} ajan çalışıyor: ${working.join(', ')}.`;
    if (!s.run) return 'Run yok; ana oturum ve ajanlar çalıştıkça burada görünür.';
    return 'Ofis sakin. Yeni bir delegasyon bekleniyor.';
  }
  let lastCaptionText = '';
  function renderCaption(t) {
    const s = DF.snap(); const el = $('#caption');
    const att = s.attention;
    const stale = t - caption.t > 45;
    const text = att ? `Sıra sende: ${DF.attentionText(att)}. Claude terminalde seni bekliyor.` : (stale || s.placeholder) ? idleText(s) : caption.text;
    if (text !== lastCaptionText) { el.textContent = text; el.classList.toggle('att', !!att); lastCaptionText = text; }
  }
  function renderDrawer() {
    const el = $('#agent-drawer');
    if (!selected || !W || !W.agents[selected]) { el.hidden = true; return; }
    const s = DF.snap(); const id = selected; const a = W.agents[id];
    const info = (s.agents || {})[id] || {};
    const m = id === HUMAN ? {label: 'İNSAN', c: '#f5c542'} : DF.model(id);
    const task = DF.taskFor(id);
    const evs = (s.events || []).filter(e => (e.agent || MAIN) === id || (id === MAIN && e.kind === 'delegate')).slice(-12).reverse();
    const paths = [...new Set((s.events || []).filter(e => e.agent === id && e.path).map(e => e.path))].slice(-6).reverse();
    const denies = (s.events || []).filter(e => e.kind === 'deny' && e.agent === id).slice(-4).reverse();
    const room = W.rooms[roomFor(id)] || W.rooms.yonetim;
    const where = a.meeting ? 'toplantı odasında' : !a.seated ? 'yolda' : id === HUMAN ? 'lobide' : room.name;
    const state = id === HUMAN ? (a.wave ? 'onayını bekliyor' : 'sakin') : a.working ? `çalışıyor${info.since ? ' · ' + DF.duration(Date.now() - DF.parseTs(info.since)) : ''}` : 'boşta';
    el.hidden = false;
    el.innerHTML = `<button class="close" aria-label="Kapat">×</button>
      <h2>${esc(id === HUMAN ? 'sen (insan)' : DF.nm(id))}</h2>
      <div class="badges"><span class="pill" style="color:${m.c}">${esc(m.label)}</span><span class="pill" style="color:${a.working ? 'var(--green)' : 'var(--dim)'}">${esc(state)}</span>
        <span class="pill" style="color:var(--sub)">${esc(where)}</span></div>
      ${task ? `<dl class="kv"><dt>Görev</dt><dd>${esc(task.title)}</dd><dt>Durum</dt><dd>${esc(DF.STATUS_TR[task.status] || task.status)}</dd></dl>` : ''}
      ${info.runs ? `<div class="muted" style="margin-top:6px">${info.runs} kez işini bitirip teslim etti</div>` : ''}
      ${deskSkills(id).length ? `<h4>Skill'ler</h4><div class="badges">${deskSkills(id).map(x => `<span class="pill" style="color:#f5c542">${esc(x)}</span>`).join('')}</div>` : ''}
      ${paths.length ? `<h4>Dokunduğu dosyalar</h4><ul>${paths.map(p => `<li><span class="t">↗</span><button class="linkbtn" data-path="${esc(p)}">${esc(p)}</button></li>`).join('')}</ul>` : ''}
      ${denies.length ? `<h4>Engeller</h4><ul>${denies.map(e => `<li><span class="t">${DF.hhmm(e.ts)}</span><span style="color:#ff9a9a">${esc(e.hook)}${e.path ? ' · ' + esc(e.path) : ''}</span></li>`).join('')}</ul>` : ''}
      <h4>Son hareketler</h4><ul>${evs.length ? evs.map(e => `<li><span class="t">${DF.hhmm(e.ts)}</span><span>${esc(DF.describe(e).log)}</span></li>`).join('') : '<li><span></span><span class="muted">henüz yok</span></li>'}</ul>`;
    el.querySelector('.close').onclick = () => { selected = null; el.hidden = true; };
    el.querySelectorAll('[data-path]').forEach(b => b.onclick = () => DF.focusFile && DF.focusFile(b.dataset.path));
  }

  // ---------------------------------------------------------------------------
  // wiring
  // ---------------------------------------------------------------------------
  DF.on('project', s => { snapRef = s; selected = null; $('#agent-drawer').hidden = true; rebuild(s); caption = {text: '', t: -999}; renderSide(); });
  DF.on('snapshot', s => {
    snapRef = s;
    const ids = [...(s.roster || []).map(r => r.id), ...extraAgents(s)];
    if (!W || ids.join('|') + '#' + (s.skills || []).length !== rosterKey) rebuild(s);
    else syncWorking(s, false);
    renderSide();
  });
  DF.on('event', e => onEvent(e));
  DF.registerView('ofis', {
    show() { visible = true; lastT = performance.now(); if (!W) rebuild(DF.snap()); requestAnimationFrame(() => { if (!fitted) fitView(0); }); if (!raf) raf = requestAnimationFrame(frame); },
    hide() { visible = false; if (raf) cancelAnimationFrame(raf); raf = 0; },
  });
})();
