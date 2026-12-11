// The office: one open-plan floor seen from above at a 2:1 isometric angle. Everyone has a desk of their own:
// working members sit at it, members waiting for a continuation sleep in the rest pods, the human sits in the corner
// office, and idle members wander the lounge and the lobby (a coffee, a snack, a chat with someone).
// The floor plan is fixed (PLAN below); which desk is whose, each member's look and the wanderers are stored in the hub
// (/api/base-layout). Wheel to zoom in; only while zoomed can you drag to look around. In edit mode ("调整座位") drag a
// nameplate onto another desk to swap seats. Uses app.js's globals (state, esc, api, loadChannel, openMember, openSheet, ...).
window.office = (() => {
  // ---------- geometry: tiles (x runs to the back-right wall, y to the back-left wall), world px for drawing ----------
  const GW = 28, GD = 18, WALL = 3.2; // the floor in tiles, the back walls' height in tiles
  const GRID = !/[?&]grid=0/.test(location.search); // tile grid drawn on the floor (for talking about positions)
  const GZ = -0.3; // the ground outside: a step below the office floor
  const T = 48; // one tile along x moves T px right and T/2 down; one tile up is T px
  const PAD = 48;
  const OX = PAD + GD * T, OY = PAD + 40 + WALL * T;
  const W = 2 * PAD + (GW + GD) * T, H = OY + (GW + GD) * T / 2 + PAD;
  const P = (x, y, z = 0) => [OX + (x - y) * T, OY + (x + y) * T / 2 - z * T];
  const depth = (x, y) => Math.round((x + y) * 40) + 10; // z-index: nearer the viewer is higher
  // a piece goes by its middle; one standing against a wall ("front") by the middle of its front, so a long one (the
  // bookshelf) isn't put behind a pane of the glass wall at its back
  const pieceDepth = (p) => { // long pieces sort by their near-left corner, not their centre, or they swallow whoever sits at their end
    const [dx, dy] = p.depthAt || [p.x + p.w / 2, p.y + (p.front ? p.d : p.d / 2)];
    return depth(dx, dy) + (p.z > 0 ? Math.round(p.z * 30) : 0); // just enough to sit on its host surface, not enough to cover a person standing at it
  };
  const DESK_COUNT = 10;
  const SCHED_CH = '日程'; // the schedules' own channel: the schedule board in the lobby opens it
  let SCHED = []; // the hub's schedules (GET /api/schedules, then the 'schedules' event)
  let L = null, loaded = false, editing = false, saveTimer = null;
  const view = { x: 0, y: 0, k: 1 };
  let minK = 1;
  const bubbles = new Map(); // member -> { text, until }
  const $root = () => document.getElementById('office');
  let world = null;

  // ---------- the floor plan ----------
  const ZONES = [ // floor tints (k: the texture it takes from the painted scenery, if there is one)
    { k: 'lounge', x: 0, y: 0, w: 8, d: 9, c: '#f1e0c3' },
    { k: 'lobby', x: 0, y: 9.5, w: 8.5, d: 8.5, c: '#dedad2' },
    { k: 'pods', x: 22, y: 0, w: 6, d: 7, c: '#e3ddf0' }, // the rest pods
    { k: 'boss', x: 22, y: 7, w: 6, d: 11, c: '#f0d8cd' }, // the human's office
    { k: 'mat', x: 3, y: 17.3, w: 2, d: 0.7, c: '#b8b2a6' }, // the doormat at the entrance
  ];
  const ENTRANCE = [4, 17.6];
  // Furniture: boxes in tiles (x, y, w, d, h; z = how high it floats, e.g. a monitor on a desk). Each one is its own
  // element layered by depth, so people walk in front of and behind it. "walk" pieces don't block the way (chairs, stools).
  // The pieces of one thing (a desk with its partitions, chair and monitor) share a group. With painted furniture
  // (art.json "furniture") a group is one painting cut into a layer per piece, so people still go in between. A group can
  // come in variants (v): the same pieces painted differently, "<group>~<v>" in the scene's furniture (else the plain one).
  const PIECES = [];
  let inGroup = null; // { g: the group's name, a: where this one stands (tiles), v: which variant, n: its pieces so far }
  const group = (g, ax, ay, v) => { inGroup = g ? { g, a: [ax, ay], v, n: 0 } : null; };
  const add = (x, y, w, d, h, c, o = {}) => {
    const p = { x, y, w, d, h, c, z: 0, ...o };
    if (inGroup) Object.assign(p, { g: inGroup.g, a: inGroup.a, v: inGroup.v, gi: inGroup.n++ });
    PIECES.push(p); return p;
  };
  const GLASS = '#b9d6ea';
  function glass(x0, y0, x1, y1) { // a straight glass wall, cut into tile-long panes so people layer right against it
    group(null);
    const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) - 1e-6);
    for (let k = 0; k < n; k++) {
      const xa = x0 + (x1 - x0) * k / n, ya = y0 + (y1 - y0) * k / n, xb = x0 + (x1 - x0) * (k + 1) / n, yb = y0 + (y1 - y0) * (k + 1) / n;
      add(x0 === x1 ? xa - 0.06 : xa, y0 === y1 ? ya - 0.06 : ya, x0 === x1 ? 0.12 : xb - xa, y0 === y1 ? 0.12 : yb - ya, WALL - 0.5, GLASS, { op: 0.42 });
    }
  }
  // lounge: a counter with the coffee machine, a fridge, a round table with two stools, a sofa, a plant
  group('counter', 0.4, 0.3); add(0.4, 0.3, 5, 1, 1.1, '#c49a6c', { depthAt: [0.4, 1.3] }); add(1, 0.3, 0.7, 0.6, 0.7, '#55524c', { z: 1.1 }); add(2.0, 0.3, 0.8, 0.48, 0.24, '#ffffff', { z: 1.1 }); add(3.2, 0.3, 0.8, 0.48, 0.24, '#ffffff', { z: 1.1 }); add(4.05, 0.3, 0.64, 0.48, 0.24, '#ffffff', { z: 1.1 }); // sort the long counter by its near-left corner: whoever stands at it stays in front
  group('fridge', 5, 0.3); add(5, 0.3, 2.4, 1, 2.4, '#d8d8d8');
  group('table', 2.3, 3.6); add(3.2, 3.6, 1.6, 1.6, 0.8, '#d8b88f'); add(2.3, 4.1, 0.6, 0.6, 0.5, '#8a8a8a', { walk: true }); add(5.1, 4.1, 0.6, 0.6, 0.5, '#8a8a8a', { walk: true });
  group('sofa', 1, 6.4); add(1, 6.4, 4.5, 1.35, 1.2, '#7f9cc0', { depthAt: [1, 7.75] }); // one piece: backrest + seat // sort by the near-left corner: people at either end stay in front
  group('plant', 7.1, 7.6); add(7.1, 7.6, 0.6, 0.6, 1.3, '#6a9a5a');
  // lobby: the reception counter and a plant (the status screen and the schedule board hang on the wall: see boards)
  group('reception', 2, 13); add(2, 13, 4, 1, 1.1, '#c49a6c');
  group('plant', 7.3, 16.8); add(7.3, 16.8, 0.6, 0.6, 1.3, '#6a9a5a');
  // desks: two columns of five, each with a partition behind and on its left, the chair behind the desk (people face you)
  const DESKS = Array.from({ length: DESK_COUNT }, (_, i) => {
    const x = i % 2 ? 16 : 10.6, y = 1.9 + Math.floor(i / 2) * 3.2;
    return { i, x, y, seat: [x + 1.8, y + 1.15] }; // where the figure sits when working
  });
  for (const d of DESKS) {
    group('desk', d.x, d.y, d.i); // every desk has its own things on it
    add(d.x - 0.1, d.y - 0.2, 3.3, 0.15, 1.5, '#a9bccd', { rid: 'desk:' + d.i }); // the back panel is the desk: clicking it picks this desk too
    add(d.x - 0.3, d.y - 0.2, 0.15, 3.0, 1.5, '#a9bccd');
    add(d.x + 1.15, d.y + 0.2, 0.7, 0.7, 0.55, '#56585c', { walk: true });
    add(d.x, d.y + 1.2, 3, 1.6, 1.0, '#c9a27a', { rid: 'desk:' + d.i });
    add(d.x + 1.05, d.y + 2.45, 0.9, 0.15, 0.7, '#2f3338', { z: 1.0, rid: 'desk:' + d.i, mon: d.i });
  }
  // rest pods: three beds behind glass (door on the side facing the desks)
  glass(22, 0, 22, 4.8); glass(22, 6.4, 22, 7);
  const BEDS = [0, 1, 2].map((j) => ({ j, at: [23.4 + j * 1.8, 2.4] }));
  for (const b of BEDS) { group('bed', b.at[0] - 0.7, 0.4); add(b.at[0] - 0.7, 0.4, 1.4, 3.4, 1.1, '#efe9f7', { rid: 'dorm' }); } // one piece: frame, mattress, duvet, pillow, headboard at the far end
  // the human's office: glass on two sides (door toward the desks), a bookshelf with the handoff notes, a big desk, a sofa
  glass(22, 7, 28, 7); glass(22, 7, 22, 9); glass(22, 10.8, 22, 18);
  group('shelf', 22.7, 7.02);
  add(22.7, 7.02, 2.6, 0.6, 2.4, '#a6744f', { rid: 'arc', front: true });
  group('boss', 23.6, 9.4); add(25.1, 9.3, 1.1, 1.1, 0.9, '#3a3a3a', { walk: true });
  add(23.6, 10.7, 3.6, 1.8, 1.05, '#8a5a3c', { rid: 'boss' }); add(25, 12.1, 1.1, 0.15, 0.75, '#2f3338', { z: 1.05, rid: 'boss', mon: 'boss' });
  group('bsofa', 23.2, 13.7); add(23.2, 13.7, 4, 0.3, 1.1, '#c87d5e'); add(23.2, 14, 4, 1, 0.6, '#d68e70'); // facing you, the low table in front
  group('ctable', 24.2, 15.6); add(24.2, 15.6, 2, 1, 0.45, '#d8b88f');
  group('plant', 27.4, 17.2); add(27.4, 17.2, 0.6, 0.6, 1.3, '#6a9a5a');
  group(null);
  const BOSS_SEAT = [23.6 + 2.3, 10.55]; // boss desk starts at x 23.6
  // where idle people go to do something: the spot, what they do there, and what they look at
  const SPOTS = [
    { id: 'coffee', at: [1.35, 1.8], look: [1.35, 0.5], act: 'coffee' },
    { id: 'fridge', at: [6.6, 1.9], look: [6.6, 0.5], act: 'snack' },
    { id: 'stool1', at: [2.6, 4.4], look: [4, 4.4], act: 'coffee' },
    { id: 'stool2', at: [5.4, 4.4], look: [4, 4.4], act: 'snack' },
    { id: 'sofa1', at: [2.45, 8.05], look: [2.45, 8.8], act: 'read' },
    { id: 'sofa2', at: [4.55, 8.05], look: [4.55, 8.8], act: 'read' },
    { id: 'screen', at: [1.8, 12.6], look: [0, 12.6], act: '' }, // watching the lobby screen
  ];
  const SOFA_NAP = [[2.2, 7.3], [4.3, 7.3]]; // more sleepers than beds: they nap on the lounge sofa
  // the lobby's wall: the status screen and the schedule board (live text on the x = 0 wall)
  const BOARDS = [
    { rid: 'lobby', cls: 'oscreen', y0: 14.8, y1: 10.8, z: 2.75, h: 1.7 },
    { rid: 'sched', cls: 'oboard', y0: 17.4, y1: 15.3, z: 2.45, h: 1.4 },
  ];

  // ---------- walking: a grid of half tiles; furniture and glass block it ----------
  const CELL = 0.5, GX = GW / CELL, GY = GD / CELL, R = 0.2;
  const blocked = new Uint8Array(GX * GY);
  for (let j = 0; j < GY; j++) for (let i = 0; i < GX; i++) {
    const cx = (i + 0.5) * CELL, cy = (j + 0.5) * CELL;
    blocked[j * GX + i] = PIECES.some((p) => !p.walk && p.z < 1 && cx > p.x - R && cx < p.x + p.w + R && cy > p.y - R && cy < p.y + p.d + R) ? 1 : 0;
  }
  const cellOf = (p) => [Math.max(0, Math.min(GX - 1, Math.floor(p[0] / CELL))), Math.max(0, Math.min(GY - 1, Math.floor(p[1] / CELL)))];
  const free = (i, j) => i >= 0 && j >= 0 && i < GX && j < GY && !blocked[j * GX + i];
  const centre = (i, j) => [(i + 0.5) * CELL, (j + 0.5) * CELL];
  function nearestFree([i, j]) { // a blocked cell (a sofa seat, a bed): the closest free one
    if (free(i, j)) return [i, j];
    for (let r = 1; r < 12; r++) {
      let best = null, bd = 1e9;
      for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) {
        if (Math.max(Math.abs(di), Math.abs(dj)) !== r || !free(i + di, j + dj)) continue;
        const d = di * di + dj * dj; if (d < bd) { bd = d; best = [i + di, j + dj]; }
      }
      if (best) return best;
    }
    return [i, j];
  }
  function clearLine(a, b) { // nothing blocks a straight walk from a to b (tile coords)
    const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.2);
    for (let k = 1; k < n; k++) { const [i, j] = cellOf([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]); if (!free(i, j)) return false; }
    return true;
  }
  function findPath(from, to) { // A* over the grid (8 ways, no cutting corners), then straightened
    const [si, sj] = nearestFree(cellOf(from)), [ti, tj] = nearestFree(cellOf(to));
    const N = GX * GY, g = new Float32Array(N).fill(Infinity), par = new Int32Array(N).fill(-1), done = new Uint8Array(N);
    const s = sj * GX + si, t = tj * GX + ti, hh = (c) => Math.hypot(c % GX - ti, Math.floor(c / GX) - tj);
    const open = [[hh(s), s]]; g[s] = 0;
    while (open.length) {
      let bi = 0; for (let k = 1; k < open.length; k++) if (open[k][0] < open[bi][0]) bi = k;
      const [, c] = open.splice(bi, 1)[0];
      if (done[c]) continue; done[c] = 1;
      if (c === t) break;
      const ci = c % GX, cj = Math.floor(c / GX);
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        if (!di && !dj) continue;
        const ni = ci + di, nj = cj + dj;
        if (!free(ni, nj) || (di && dj && (!free(ci + di, cj) || !free(ci, cj + dj)))) continue;
        const n = nj * GX + ni, ng = g[c] + (di && dj ? Math.SQRT2 : 1);
        if (ng < g[n]) { g[n] = ng; par[n] = c; open.push([ng + hh(n), n]); }
      }
    }
    const cells = [];
    if (par[t] === -1 && t !== s) cells.push(t); // no way there: just head for it
    else for (let c = t; c !== -1; c = par[c]) cells.push(c);
    cells.reverse();
    const pts = [from, ...cells.map((c) => centre(c % GX, Math.floor(c / GX))), to];
    const out = [pts[0]]; // string-pulling: skip every point a straight line can do without
    for (let k = 1; k < pts.length; k++) if (k === pts.length - 1 || !clearLine(out[out.length - 1], pts[k + 1])) out.push(pts[k]);
    return out.slice(1);
  }
  const ROAM = [[0.3, 0.3, 7.8, 9.6], [0.3, 9.5, 8.4, 17.6], [8, 0.3, 21.6, 17.6]]; // lounge, lobby, the aisles around the desks
  function randomPoint(near) { // a free spot to stroll to (near: within a few tiles of there)
    for (let n = 0; n < 60; n++) {
      const [x0, y0, x1, y1] = ROAM[Math.floor(Math.random() * ROAM.length)];
      const p = near ? [near[0] + (Math.random() - 0.5) * 8, near[1] + (Math.random() - 0.5) * 8] : [x0 + Math.random() * (x1 - x0), y0 + Math.random() * (y1 - y0)];
      if (!ROAM.some(([a, b, c, d]) => p[0] > a && p[0] < c && p[1] > b && p[1] < d)) continue;
      if (DESKS.some((d) => p[0] > d.x - 0.4 && p[0] < d.x + 3.2 && p[1] > d.y - 0.3 && p[1] < d.y + 2.9)) continue; // not into someone's chair
      const [i, j] = cellOf(p);
      if (free(i, j)) return centre(i, j);
    }
    return [4, 11];
  }

  // ---------- art: optional character sprite sheets (public/office-art/art.json "chars", see its README.md) ----------
  // The set comes from ?art=<folder> or localStorage 'hub.officeArt' (office-art/<folder>/art.json), else office-art/art.json.
  // The scenery has its own optional paintings: see loadScene.
  let ART = null;
  const ANIMS = ['idle', 'walk', 'work', 'sleep', 'coffee', 'read', 'snack', 'chat', 'chatcoffee', 'chatsnack'];
  function artDir() {
    let set = new URLSearchParams(location.search).get('art');
    if (set == null) try { set = localStorage.getItem('hub.officeArt'); } catch {}
    return set && /^[\w.-]+$/.test(set) ? `/office-art/${set}/` : '/office-art/';
  }
  const loadImg = (url) => new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = url; });
  async function loadArt() {
    const dir = artDir();
    let m;
    try { const r = await fetch(dir + 'art.json', { cache: 'no-cache' }); if (!r.ok) return null; m = await r.json(); }
    catch (e) { console.warn('office art: art.json', e.message); return null; }
    const scale = +m.scale > 0 ? +m.scale : 2; // images are drawn at this many times the size they show at
    const art = { name: m.name || dir, pixelated: !!m.pixelated, chars: {} };
    const jobs = [];
    const want = (p, use) => {
      if (typeof p !== 'string' || !p) return;
      const url = new URL(p, location.origin + dir).href;
      jobs.push(loadImg(url).then((img) => (img ? use(url, img) : console.warn('office art: cannot load', dir + p))));
    };
    for (const [k, c] of Object.entries(m.chars || {})) {
      const fw = +c?.frame?.[0], fh = +c?.frame?.[1];
      if (!(fw > 0 && fh > 0)) { console.warn('office art: chars.' + k + ' needs "frame": [w, h]'); continue; }
      const anims = {};
      for (const [n, a] of Object.entries(c.anims || {})) {
        if (!ANIMS.includes(n)) continue;
        const frames = Math.max(1, Math.floor(+a?.frames) || 1);
        anims[n] = { r: Math.max(0, Math.floor(+a?.row) || 0), n: frames, t: frames / Math.max(0.1, +a?.fps || 4) };
      }
      anims.idle ||= Object.values(anims)[0] || { r: 0, n: 1, t: 1 };
      anims.chatcoffee ||= anims.coffee; anims.chatsnack ||= anims.snack; // chatting over a mug or a cookie: else the plain coffee / snack row
      for (const n of ANIMS) anims[n] ||= anims.idle; // a missing action shows the idle one
      const e = { key: k, label: typeof c.label === 'string' ? c.label.slice(0, 30) : '', dw: +c.size?.[0] || fw / scale, dh: +c.size?.[1] || fh / scale, anims };
      want(c.src, (u, img) => { Object.assign(e, { src: u, cols: img.naturalWidth / fw, rows: img.naturalHeight / fh }); art.chars[k] = e; });
      want(c.tint, (u) => { e.tint = u; });
      want(c.hair, (u) => { e.hair = u; });
    }
    await Promise.all(jobs);
    console.info(`office art: "${art.name}" — ${Object.keys(art.chars).length} 个小人`);
    return art;
  }
  const cu = (u) => `url('${u.replace(/'/g, '%27')}')`;
  // ---------- painted scenery: optional (public/office-art/scene/scene.json, made by art-src/scene/cut.py) ----------
  // { box: [x, y, w, h] (world px the surroundings paintings cover), day, night: those paintings, edge: { day, night }: the
  //   colour round their edges, ground: { day, night: { lawn, pave, road } }: the paintings' ground colours (the plain ground drawn round
  //   it for windows wider than it), front: { day, night }: what of the paintings stands in front of the building and reaches
  //   over it on screen (the street lamps' tops), transparent elsewhere, same size and place, put over the building, floors: { <zone>|work|wall: { src, span: tiles one copy covers } }: textures that repeat,
  //   furniture: { <group>: [{ gi, src, at: [x, y], size: [w, h] }] }: a group's painting cut into a layer per piece, at: world
  //   px from where the group stands (P of its anchor) }. Paths are relative to office-art/. Whatever has no painting is
  //   drawn by the code as before. Off with localStorage 'hub.officePaint' = '0' (the office's right-click menu).
  let SCENE = null, hasPaint = false; // hasPaint: scene.json is there (switched on or not)
  const paintOff = () => { try { return localStorage.getItem('hub.officePaint') === '0'; } catch { return false; } };
  async function loadScene() {
    let m;
    try { const r = await fetch('/office-art/scene/scene.json', { cache: 'no-cache' }); hasPaint = r.ok; if (!r.ok || paintOff()) return null; m = await r.json(); }
    catch (e) { console.warn('office scene: scene.json', e.message); return null; }
    const url = (p) => (typeof p === 'string' && p ? new URL(p, location.origin + '/office-art/').href : null);
    const nums = (a, n) => Array.isArray(a) && a.length === n && a.every((v) => Number.isFinite(+v)) ? a.map(Number) : null;
    const hex = (c) => (/^#[0-9a-f]{6}$/i.test(c) ? c : null);
    const s = { box: nums(m.box, 4) || ENV_BOX, day: url(m.day), night: url(m.night), edge: { day: hex(m.edge?.day), night: hex(m.edge?.night) }, floors: {}, furniture: {} };
    s.front = { day: s.day && url(m.front?.day), night: s.night && url(m.front?.night) };
    const ground = (g = {}, lawn) => ({ lawn: hex(g.lawn) || lawn, pave: hex(g.pave), road: hex(g.road) }); // the flat ground round a painting, in its colours
    s.ground = { day: ground(m.ground?.day, s.edge.day), night: ground(m.ground?.night, s.edge.night) };
    for (const [k, f] of Object.entries(m.floors || {})) if (url(f?.src) && +f.span > 0) s.floors[k] = { src: url(f.src), span: +f.span };
    for (const [g, list] of Object.entries(m.furniture || {})) {
      const ok = (Array.isArray(list) ? list : []).filter((l) => Number.isInteger(l?.gi) && url(l.src) && nums(l.at, 2) && nums(l.size, 2));
      if (ok.length) s.furniture[g] = ok.map((l) => ({ gi: l.gi, src: url(l.src), at: nums(l.at, 2), size: nums(l.size, 2) }));
    }
    console.info(`office scene: ${s.day ? '外面有画' : '外面用程序画'}，地板材质 ${Object.keys(s.floors).length} 种，家具 ${Object.keys(s.furniture).length} 组有画`);
    return s;
  }
  function dimColor(hex) { // roughly what the painting's night filter (app.css: brightness .5, saturate .7) does to a colour
    const n = parseInt(hex.slice(1), 16), c = [n >> 16, (n >> 8) & 255, n & 255].map((v) => v * 0.5);
    const l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    return '#' + c.map((v) => Math.max(0, Math.min(255, Math.round(l + (v - l) * 0.7))).toString(16).padStart(2, '0')).join('');
  }
  function charArt(a) { // the look picked for this member, else their own sheet, else their type's (claude, codex, human), else the default
    if (!ART) return null;
    const c = ART.chars, pick = a.npc ? a.npc.look : L?.looks?.[a.name];
    return (pick && c[pick]) || c[a.name] || c[a.base] || (a.kind === 'human' && c.human) || c.default || null;
  }

  // ---------- who is who ----------
  const people = () => state.agents.filter((a) => a.name !== 'system' && !isSlot(a));
  const isTemp = (a) => a.kind !== 'human' && !!a.base && a.name !== a.base && a.name.startsWith(a.base + '-') && /-\d+$/.test(a.name); // claude-2, codex-3: a passing session
  // Wanderers (L.npcs): office extras with no hub member behind them, named by you. They roam, nap in a free bed and
  // pretend to work at a free desk; real members always come first. Each window plays them on its own.
  const NPC_DEFAULT = () => [{ id: 'n1', name: '小闲', look: '' }, { id: 'n2', name: '小逛', look: '' }];
  const npcSim = new Map(); // id -> { mode: 'idle' | 'work' | 'sleep', until }
  let npcSeeded = false;
  function npcs() {
    if (L?.showNpcs === false) return [];   // hidden in the settings menu; default is shown
    return (L?.npcs || []).map((n) => {
      let s = npcSim.get(n.id);
      if (!s) npcSim.set(n.id, (s = { mode: 'idle', until: Date.now() + 15000 + Math.random() * 30000 }));
      return { name: 'npc:' + n.id, npc: n, sim: s, online: true, base: '' }; // member names never hold ':'
    });
  }
  const everyone = () => [...people(), ...npcs()];
  function kindOf(a) {
    if (a.npc) return a.sim.mode;
    if (a.working) return 'work';
    if (a.continues?.length) return 'sleep';
    if (a.kind === 'human' && calls.has(a.name)) return 'wait'; // @-ed: a 📣 over them until they answer
    return a.online || a.worker ? 'idle' : 'off'; // a dispatch worker with nothing to do wanders the office too
  }
  // Humans someone @-ed and who have not written since: name -> { channel, at } (kept in this window's storage)
  const calls = new Map((() => { try { return JSON.parse(localStorage.getItem('hub.officeCalls') || '[]'); } catch { return []; } })());
  const saveCalls = () => { try { localStorage.setItem('hub.officeCalls', JSON.stringify([...calls])); } catch {} };
  function noteCall(m) { // a message: its author has answered; a human it names is wanted
    let changed = calls.delete(m.author);
    for (const a of state.agents) {
      if (a.kind !== 'human' || a.name === m.author) continue;
      if ((m.mentions || []).some((t) => t === a.name || t === a.base || (a.roles || []).includes(t))) { calls.set(a.name, { channel: m.channel, at: Date.now() }); changed = true; }
    }
    if (changed) saveCalls();
  }
  // Who sits in the corner office. A signed-in administrator (app.js `session`, role 'admin') is always the boss; a
  // signed-in visitor is a wanderer like L.npcs and never takes a desk. Without a web sign-in (desktop app, older page)
  // the corner office stays with the first human the hub lists, and any other human gets a desk like everyone else.
  const signedIn = () => (typeof session === 'undefined' ? null : session?.user || null);
  const visitorAccount = () => { const u = signedIn(); return u && u.role !== 'admin' ? u.member || u.account : null; };
  const isVisitorPerson = (a) => !!a && a.kind === 'human' && a.name === visitorAccount();
  const bossName = () => (signedIn()?.role === 'admin' ? signedIn().member || signedIn().account : null) || people().find((a) => a.kind === 'human')?.name || null;

  // ---------- seats: every member but passing sessions owns a desk (L.desks: name -> desk number), kept in the hub ----------
  const tempDesk = new Map(); // passing session -> the free desk it took while it's here (this window only)
  const bedOf = new Map(); // sleeper -> bed (or sofa) it took
  function ensureDesks() {
    if (!L) return;
    L.desks ||= {};
    const boss = bossName(), names = new Set(people().filter((a) => !isVisitorPerson(a)).map((a) => a.name)), used = new Set();
    let changed = false;
    for (const [n, i] of Object.entries(L.desks)) { // a member who left the hub, the boss, a bad number, a taken desk: free it
      if ((state.agents.length && !names.has(n)) || n === boss || !(i >= 0 && i < DESK_COUNT) || used.has(i) || isTemp({ ...agentOf(n), name: n })) { delete L.desks[n]; changed = true; } else used.add(i);
    }
    for (const a of people()) { // new members take the first free desk, in the order the hub lists them
      if (a.name === boss || isVisitorPerson(a) || isTemp(a) || L.desks[a.name] != null) continue;
      const i = DESKS.findIndex((d) => !used.has(d.i));
      if (i < 0) break;
      L.desks[a.name] = i; used.add(i); changed = true;
    }
    if (changed) save();
  }
  function seatMap() { // desk number -> who sits there now: { name, fixed }
    const out = new Map();
    for (const [n, i] of Object.entries(L?.desks || {})) out.set(i, { name: n, fixed: true });
    const here = new Set();
    for (const a of people()) if (isTemp(a) && kindOf(a) !== 'off') here.add(a.name);
    for (const n of [...tempDesk.keys()]) if (!here.has(n) || out.has(tempDesk.get(n))) tempDesk.delete(n); // gone, or the desk got an owner
    for (const n of here) {
      if (!tempDesk.has(n)) { const d = DESKS.find((x) => !out.has(x.i) && ![...tempDesk.values()].includes(x.i)); if (d) tempDesk.set(n, d.i); }
      if (tempDesk.has(n)) out.set(tempDesk.get(n), { name: n, fixed: false });
    }
    return out;
  }
  const deskOf = (name, seats = seatMap()) => { for (const [i, s] of seats) if (s.name === name) return i; return null; };

  // ---------- where everyone wants to be ----------
  // A goal is a spot (seat, bed, ...) with a pose, or { roam: true } for wandering about.
  function goals() {
    const seats = seatMap(), boss = bossName(), out = new Map();
    const list = everyone().filter((a) => kindOf(a) !== 'off').sort((a, b) => (!!a.npc - !!b.npc) || a.name.localeCompare(b.name)); // members take seats first
    const npcDesk = new Map();
    for (const a of list) if (a.npc && kindOf(a) === 'work') { // a wanderer pretending to work: a desk nobody is at
      const d = DESKS.find((x) => !seats.has(x.i) && ![...npcDesk.values()].includes(x.i));
      if (d) npcDesk.set(a.name, d.i); else a.sim.mode = 'idle';
    }
    const sleepers = list.filter((a) => kindOf(a) === 'sleep').map((a) => a.name);
    for (const n of [...bedOf.keys()]) if (!sleepers.includes(n)) bedOf.delete(n);
    const BEDLIKE = [...BEDS.map((b) => ({ id: 'bed' + b.j, at: [b.at[0] + 0.7, 2.75], z: 0.35 })), ...SOFA_NAP.map((at, k) => ({ id: 'sofa' + k, at, z: 0 }))]; // the sprite's bottom edge is the feet, so the anchor sits at the foot end and the head reaches the pillow
    for (const n of sleepers) if (!bedOf.has(n)) { const b = BEDLIKE.find((x) => ![...bedOf.values()].includes(x.id)); if (b) bedOf.set(n, b.id); }
    for (const a of list) {
      const k = kindOf(a), human = a.kind === 'human', di = a.npc ? npcDesk.get(a.name) : deskOf(a.name, seats);
      const seat = a.name === boss ? BOSS_SEAT : di != null ? DESKS[di].seat : null;
      if (k === 'sleep') {
        const b = BEDLIKE.find((x) => x.id === bedOf.get(a.name));
        out.set(a.name, b ? { key: b.id, at: b.at, z: b.z, pose: 'sleep', lift: 160 } : { roam: true }); // the bed layer sorts higher than the sleeper: lift enough to lie on top of it
      } else if ((k === 'work' || human) && seat && !isVisitorPerson(a)) out.set(a.name, { key: 'seat', at: seat, pose: 'work', z: 0.25 }); // humans online are at their computer: raised a quarter tile so the hands reach the desk top (the desk hides everything below)
      else out.set(a.name, { roam: true, desk: di }); // nothing to do (or no desk free): wander
    }
    return out;
  }

  // ---------- drawing the floor ----------
  const pts = (a) => a.map((p) => P(...p).map((v) => v.toFixed(1)).join(',')).join(' ');
  function shade(hex, f) { const n = parseInt(hex.slice(1), 16), m = (c) => Math.max(0, Math.min(255, Math.round(c * f))); return `rgb(${m(n >> 16)},${m((n >> 8) & 255)},${m(n & 255)})`; }
  const poly = (a, fill, extra = '') => `<polygon points="${pts(a)}" fill="${fill}"${extra}/>`;
  function boxSvg(p) { // the three faces you see of a box: front (+y), side (+x), top
    const { x, y, w, d, h, z, c } = p;
    return poly([[x, y + d, z], [x + w, y + d, z], [x + w, y + d, z + h], [x, y + d, z + h]], shade(c, 0.84))
      + poly([[x + w, y, z], [x + w, y + d, z], [x + w, y + d, z + h], [x + w, y, z + h]], shade(c, 0.7))
      + poly([[x, y, z + h], [x + w, y, z + h], [x + w, y + d, z + h], [x, y + d, z + h]], c);
  }
  // A texture of the painted scenery laid on a plane: tile coords (u, v) -> world px is [OX, OY] + u * (a, b) + v * (c, d).
  // The floor: u = x, v = y. The back walls: u runs along the wall to the right, v = -z (down the wall).
  const PLANES = { floor: [T, T / 2, -T, T / 2], wallR: [T, T / 2, 0, T], wallL: [T, -T / 2, 0, T] };
  function texDefs() {
    let s = '';
    for (const [k, f] of Object.entries(SCENE?.floors || {})) for (const [pl, [a, b, c, d]] of Object.entries(PLANES)) {
      if ((k === 'wall') !== pl.startsWith('wall')) continue;
      const q = f.span / 512; // the image is drawn 512 units wide: one unit is q tiles
      s += `<pattern id="otx-${k}${k === 'wall' ? '-' + pl : ''}" patternUnits="userSpaceOnUse" width="512" height="512" patternTransform="matrix(${[a * q, b * q, c * q, d * q, OX, OY].map((v) => +v.toFixed(4)).join(' ')})">`
        + `<image href="${esc(f.src)}" width="512" height="512" preserveAspectRatio="none"/></pattern>`;
    }
    return s ? `<defs>${s}</defs>` : '';
  }
  const texFill = (k, c, id = k) => (SCENE?.floors?.[k] ? `url(#otx-${id})` : c);
  function floorInner() {
    // the plinth: the office floor stands a step above the ground outside; you see its two front edges
    let s = texDefs() + poly([[0, GD, GZ], [GW, GD, GZ], [GW, GD, 0], [0, GD, 0]], '#cdc5b5') + poly([[GW, 0, GZ], [GW, GD, GZ], [GW, GD, 0], [GW, 0, 0]], '#b8b0a0');
    s += poly([[0, 0, 0], [GW, 0, 0], [GW, GD, 0], [0, GD, 0]], texFill('work', '#e6e3dc'));
    if (GRID) { // one line per tile, so a position can be read off the picture (add ?grid=0 to hide)
      let d = '';
      for (let x = 0; x <= GW; x++) { const a = P(x, 0), b = P(x, GD); d += `M${a[0].toFixed(1)} ${a[1].toFixed(1)}L${b[0].toFixed(1)} ${b[1].toFixed(1)}`; }
      for (let y = 0; y <= GD; y++) { const a = P(0, y), b = P(GW, y); d += `M${a[0].toFixed(1)} ${a[1].toFixed(1)}L${b[0].toFixed(1)} ${b[1].toFixed(1)}`; }
      s += `<path d="${d}" stroke="#2b3a55" stroke-opacity=".16" stroke-width="1" fill="none"/>`;
      const marks = [];
      for (let x = 2; x < GW; x += 2) { const [mx, my] = P(x, GD); marks.push(`<text x="${mx + 2}" y="${my - 4}" fill="#2b3a55" fill-opacity=".55" font-size="11" font-family="Segoe UI">${x}</text>`); }
      for (let y = 2; y < GD; y += 2) { const [mx, my] = P(GW, y); marks.push(`<text x="${mx + 4}" y="${my + 4}" fill="#2b3a55" fill-opacity=".55" font-size="11" font-family="Segoe UI">${y}</text>`); }
      s += marks.join('');
    }
    for (const z of ZONES) s += poly([[z.x, z.y, 0], [z.x + z.w, z.y, 0], [z.x + z.w, z.y + z.d, 0], [z.x, z.y + z.d, 0]], texFill(z.k, z.c));
    // the two back walls (the front ones are left out so you can see in), their tops, and the windows
    const wallR = [[0, 0, 0], [GW, 0, 0], [GW, 0, WALL], [0, 0, WALL]], wallL = [[0, 0, 0], [0, GD, 0], [0, GD, WALL], [0, 0, WALL]];
    s += poly(wallR, texFill('wall', '#f5f3ef', 'wall-wallR')) + poly(wallL, texFill('wall', '#e2dfd8', 'wall-wallL'));
    if (SCENE?.floors?.wall) s += poly(wallL, '#3a2f20', ' fill-opacity=".08"'); // the left wall is a little in shadow
    s += poly([[0, 0, 0.18], [GW, 0, 0.18], [GW, 0, 0], [0, 0, 0]], '#cfc8bb') + poly([[0, 0, 0.18], [0, GD, 0.18], [0, GD, 0], [0, 0, 0]], '#c4bdaf'); // skirting
    s += poly([[-0.25, -0.25, WALL], [GW, -0.25, WALL], [GW, 0, WALL], [0, 0, WALL], [0, GD, WALL], [-0.25, GD, WALL]], '#bdb5a6');
    s += poly([[GW, -0.25, WALL], [GW, 0, WALL], [GW, 0, GZ], [GW, -0.25, GZ]], '#a9a192') + poly([[-0.25, GD, WALL], [0, GD, WALL], [0, GD, GZ], [-0.25, GD, GZ]], '#b3ab9c');
    s += '<defs><linearGradient id="owin" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a9d2ee"/><stop offset="1" stop-color="#e2f1fb"/></linearGradient></defs>';
    for (const [a, b] of [[9.5, 15], [15.5, 21]]) s += windowSvg(true, a, b, 1.1, 2.7);
    s += windowSvg(false, 1.5, 5, 1.2, 2.7);
    return s;
  }
  function windowSvg(onX, a, b, z0, z1) { // a window in a back wall (the y = 0 one, else the x = 0 one): frame, sky, a glint, mullions, the sill
    const at = (u, z) => (onX ? [u, 0, z] : [0, u, z]), q = (u0, u1, za, zb) => [at(u0, za), at(u1, za), at(u1, zb), at(u0, zb)];
    let s = poly(q(a - 0.1, b + 0.1, z0 - 0.1, z1 + 0.1), '#ddd6c9') + poly(q(a, b, z0, z1), 'url(#owin)');
    const n = Math.max(1, Math.round((b - a) / 1.8));
    for (let k = 1; k < n; k++) { const u = a + (b - a) * k / n; s += poly(q(u - 0.05, u + 0.05, z0, z1), '#ddd6c9'); }
    const g = a + (b - a) / n * 0.3;
    s += poly([at(g, z1), at(g + 0.45, z1), at(g + 0.05, z0), at(g - 0.4, z0)], '#fff', ' fill-opacity=".3"');
    return s + poly(q(a - 0.18, b + 0.18, z0 - 0.17, z0 - 0.1), '#f1ece2') + poly(q(a - 0.18, b + 0.18, z0 - 0.1, z0 - 0.07), '#c9c1b3');
  }

  // ---------- around the building: a park ----------
  // Flat ground (the lawn, the paths, the pond) and whatever stands behind the back walls go under the building; what
  // stands in front of it (trees, lamps, benches, the vending machines, the pavilion) goes over it. Nothing in front reaches
  // up over the building on screen: a thing h tiles tall stands at y >= GD + h in front, or x >= GW + h to the right.
  // The pavilion and the vending machines are named here so something can happen there later.
  const ENV = [-1700, -1000, 5700, 3600]; // the part of the world (px) the surroundings are drawn for: x, y, w, h
  const ENV_BOX = [-640, -291, 3584, 2016]; // what the surroundings paintings cover (scene.json's box says, else this)
  const TREES = [[-3.2, 2.5, 1.15], [-3.6, 8.6, 1], [-3, 14.2, 1.25], [-6, -2, 1.2], [4.5, -3.2, 1.1], [11.2, -3.6, 1.3], [18.6, -3.1, 1], [25.2, -3.4, 1.2],
    [33.4, -2.4, 1.1], [34, 3, 1.2], [35.6, 9.4, 1], [34.2, 15.8, 1.3], [36.5, 20.5, 1.1], [-6.4, 25.6, 1.1], [0.6, 27.2, 1.25], [-2.6, 31, 1.1],
    [3.4, 32.2, 1], [9.4, 35, 1.2], [19.4, 33, 1.3], [24.6, 30, 1.1], [28.8, 26.6, 1.2], [33.2, 25, 1]]; // x, y, size
  const LAMPS = [[-1.2, 21.9], [9.9, 21.7], [16.6, 22.4], [24.6, 23.6], [31.6, 4], [31.6, 13], [13.4, 31.8]];
  const PLANTERS = [[10.6, 18.5, 3.2, 0.6], [15.6, 18.5, 3.2, 0.6], [20.6, 18.5, 3.2, 0.6], [28.5, 2, 0.6, 3.6], [28.5, 12.5, 0.6, 3.6]]; // x, y, w, d
  const POND = { x: 10.6, y: 26.6, rx: 4.6, ry: 3 }; // an oval, a little uneven
  const PAVILION = { x: 14.8, y: 25.1, w: 3, d: 3, h: 3.7 }; // a wooden pavilion standing half over the pond's east end
  const VENDING = [{ x: 6.3, y: 20, c: '#d65a4f' }, { x: 7.35, y: 20, c: '#4d82c4' }]; // 0.95 x 0.7 tiles, 1.9 tall, facing +y
  const BENCHES = [[10.4, 21, 'y'], [-6.2, 21.4, 'y'], [31.2, 7.6, 'x']]; // x, y, which way you face sitting on it
  const FLOWERS = [[33.2, 21.2, 1.4]]; // a round flower bed: x, y, radius
  const PLAZA = [2.2, 18.45, 9.4, 22.2]; // paved, in front of the door: x0, y0, x1, y1
  const PATHS = [ // in tiles: an svg path and its width
    ['M4 18.4 C4 21 4.6 22.4 6.4 23.3', 1.5], // from the door down to the pond
    [`M${10.6 - 6.4} 26.6 A6.4 4.4 0 1 0 ${10.6 + 6.4} 26.6 A6.4 4.4 0 1 0 ${10.6 - 6.4} 26.6`, 1.3], // round the pond
    ['M17.8 26.6 C21.4 26.6 25.6 25 30.2 21.2', 1.4], // from the pavilion to the side of the building
    ['M30.2 -4 L30.2 21.2', 1.5], // along the building's right side
    ['M3 20.8 C1 21 -1.2 21.6 -3.4 22.2 S-9 23.4 -15 23.6', 1.2], // past a bench and a lamp, off to the left
  ];
  const area = (x0, y0, x1, y1, c, z = GZ, extra = '') => poly([[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]], c, extra);
  const flat = (inner, z = GZ) => `<g transform="matrix(${T} ${T / 2} ${-T} ${T / 2} ${OX} ${OY - z * T})">${inner}</g>`; // draw on the ground in tiles
  const FAR = 70; // how far the lawn goes, in tiles
  function treeSvg([x, y, s], shadow = true) {
    const [gx, gy] = P(x, y, GZ), [cx, cy] = P(x, y, GZ + 1.25 * s + 0.8 * s), r = 50 * s;
    return (shadow ? `<ellipse cx="${gx}" cy="${gy}" rx="${56 * s}" ry="${28 * s}" fill="#2c3a22" fill-opacity=".16"/>` : '')
      + boxSvg({ x: x - 0.14, y: y - 0.14, w: 0.28, d: 0.28, h: 1.3 * s, z: GZ, c: '#8b6b4d' })
      + `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#6f9f5c"/><circle cx="${cx - r * 0.22}" cy="${cy - r * 0.26}" r="${r * 0.66}" fill="#8cbc74"/>`;
  }
  function lampSvg([x, y]) { // a park lamp: a dark post and a lantern
    const [hx, hy] = P(x, y, GZ + 2.45);
    return boxSvg({ x: x - 0.06, y: y - 0.06, w: 0.12, d: 0.12, h: 2.2, z: GZ, c: '#4f5359' }) + boxSvg({ x: x - 0.16, y: y - 0.16, w: 0.32, d: 0.32, h: 0.34, z: GZ + 2.2, c: '#f3e6b8' })
      + boxSvg({ x: x - 0.2, y: y - 0.2, w: 0.4, d: 0.4, h: 0.06, z: GZ + 2.54, c: '#43474d' })
      + `<circle class="oglow" cx="${hx}" cy="${hy + 16}" r="70" fill="url(#oglow)"/><circle cx="${hx}" cy="${hy + 9}" r="5" fill="#fff4cc"/>`;
  }
  function planterSvg([x, y, w, d]) {
    let s = boxSvg({ x, y, w, d, h: 0.42, z: GZ, c: '#b49c80' }) + area(x + 0.06, y + 0.06, x + w - 0.06, y + d - 0.06, '#7fae66', GZ + 0.43);
    for (let i = 0.35; i < Math.max(w, d) - 0.2; i += 0.55) { const [fx, fy] = P(w > d ? x + i : x + w / 2, w > d ? y + d / 2 : y + i, GZ + 0.5); s += `<circle cx="${fx}" cy="${fy}" r="5" fill="${['#f2b6c6', '#fff1a8', '#f7c9a0'][Math.round(i * 2) % 3]}"/>`; }
    return s;
  }
  function benchSvg([x, y, face]) { // a wooden park bench: the seat, and the backrest on the side you don't face
    const c = '#b07a4f';
    if (face === 'x') return boxSvg({ x, y, w: 0.1, d: 1.4, h: 0.85, z: GZ, c }) + boxSvg({ x: x + 0.1, y, w: 0.45, d: 1.4, h: 0.42, z: GZ, c });
    return boxSvg({ x, y, w: 1.4, d: 0.1, h: 0.85, z: GZ, c }) + boxSvg({ x, y: y + 0.1, w: 1.4, d: 0.45, h: 0.42, z: GZ, c });
  }
  function vendingSvg({ x, y, c }) { // a drinks machine: its front (toward +y) a lit window of bottles, the slot below
    const w = 0.95, d = 0.7, h = 1.9, fy = y + d, q = (x0, x1, z0, z1, f) => poly([[x0, fy, z0], [x1, fy, z0], [x1, fy, z1], [x0, fy, z1]], f);
    let s = boxSvg({ x, y, w, d, h, z: GZ, c }) + q(x + 0.08, x + w - 0.08, GZ + 0.85, GZ + 1.7, '#eef6fb');
    for (let r = 0; r < 3; r++) for (let k = 0; k < 5; k++) {
      const bx = x + 0.13 + k * 0.15, bz = GZ + 0.92 + r * 0.27;
      s += q(bx, bx + 0.09, bz, bz + 0.17, ['#e0574c', '#f2b13c', '#5aa469', '#4b86c9', '#f4f1e8'][(k + r * 2) % 5]);
    }
    return s + q(x + 0.08, x + w - 0.08, GZ + 1.74, GZ + 1.84, '#fff4cc') + q(x + 0.62, x + 0.8, GZ + 0.55, GZ + 0.75, '#3a3f47') + q(x + 0.12, x + w - 0.12, GZ + 0.12, GZ + 0.32, '#2b2f36');
  }
  function pavilionSvg({ x, y, w, d, h }) { // a wooden deck, four posts, benches along two sides, a shingled pyramid roof
    const z = GZ, post = '#8a5a3a', o = 0.35, top = z + 2.55, A = [x + w / 2, y + d / 2, z + h];
    const B = [[x - o, y - o, top], [x + w + o, y - o, top], [x + w + o, y + d + o, top], [x - o, y + d + o, top]];
    const posts = [[x + 0.15, y + 0.15], [x + w - 0.33, y + 0.15], [x + 0.15, y + d - 0.33], [x + w - 0.33, y + d - 0.33]].map(([px, py]) => ({ x: px, y: py, w: 0.18, d: 0.18, h: 2.3, z: z + 0.25, c: post }));
    let s = boxSvg({ x, y, w, d, h: 0.25, z, c: '#c39a6b' });
    s += boxSvg(posts[0]) + boxSvg(posts[1]) + boxSvg(posts[2]);
    s += boxSvg({ x: x + 0.3, y: y + 0.3, w: w - 0.6, d: 0.35, h: 0.42, z: z + 0.25, c: '#a8774c' }) + boxSvg({ x: x + 0.3, y: y + 0.65, w: 0.35, d: d - 0.95, h: 0.42, z: z + 0.25, c: '#a8774c' });
    s += boxSvg(posts[3]);
    s += poly([B[0], B[1], A], shade('#7a5444', 1.12)) + poly([B[0], B[3], A], shade('#7a5444', 1.05)); // the far slopes
    s += poly([B[3], B[2], A], shade('#7a5444', 0.9)) + poly([B[1], B[2], A], shade('#7a5444', 0.76)); // the near ones
    const [ax, ay] = P(...A);
    return s + `<circle cx="${ax}" cy="${ay - 4}" r="5" fill="#c9a24a"/>`;
  }
  function pondInner() { // in tiles (inside flat()): the water, a darker deep middle, a stone rim, lily pads
    const pt = (k, f = 1) => { const t = (k / 64) * 2 * Math.PI, r = f * (1 + 0.06 * Math.sin(3 * t + 1) + 0.04 * Math.sin(5 * t + 2));
      return `${(POND.x + POND.rx * r * Math.cos(t)).toFixed(3)},${(POND.y + POND.ry * r * Math.sin(t)).toFixed(3)}`; };
    const ring = (f) => Array.from({ length: 64 }, (_, k) => pt(k, f)).join(' ');
    let s = `<polygon points="${ring(1.06)}" fill="#cfc6b2"/><polygon points="${ring(1)}" fill="#8ccbdc"/><polygon points="${ring(0.6)}" fill="#74b6cc"/>`;
    for (const [dx, dy, r] of [[-2.6, 0.9, 0.36], [-2.1, 1.4, 0.26], [1.8, -1.5, 0.32], [2.4, 1.2, 0.3], [-0.6, -1.9, 0.24]])
      s += `<circle cx="${POND.x + dx}" cy="${POND.y + dy}" r="${r}" fill="#79ad5e"/>`;
    return s;
  }
  function pathsInner(edge, fill, paving = '#ddd3c2') { // in tiles: the paths (a darker kerb under each) and the paved plaza by the door
    const [x0, y0, x1, y1] = PLAZA;
    let s = `<rect x="${x0 - 0.08}" y="${y0}" width="${x1 - x0 + 0.16}" height="${y1 - y0 + 0.08}" rx="1.2" fill="${edge}"/>`;
    for (const [d, w] of PATHS) s += `<path d="${d}" fill="none" stroke="${edge}" stroke-width="${w + 0.16}" stroke-linecap="round"/>`;
    for (const [d, w] of PATHS) s += `<path d="${d}" fill="none" stroke="${fill}" stroke-width="${w}" stroke-linecap="round"/>`;
    return s + `<rect x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}" rx="1.1" fill="${paving}"/>`;
  }
  const isBack = (t) => t[1] < GD && (t[0] < 0 || t[1] < 0); // a tree behind the back walls: under the building
  // The flat part: the lawn, the paths and the plaza, the pond, the flower bed's soil, the step to the door. paint (for the art
  // tools): fills to use instead of the plain colours (lawn, path, kerb, plaza: e.g. url(#…) of patterns in tiles, given in
  // defs), and pond: false to leave the pond out (painted on its own).
  function parkGround(paint = {}) {
    const { lawn = '#cfe0b3', path = '#e6d8bd', kerb = '#cdbd9c', plaza = '#ddd3c2', defs = '', pond = true } = paint;
    return defs + flat(`<rect x="${-FAR}" y="${-FAR}" width="${2 * FAR + GW}" height="${2 * FAR + GD}" fill="${lawn}"/>`
      + pathsInner(kerb, path, plaza) + (pond ? pondInner() : '') + FLOWERS.map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r + 0.12}" fill="#b49c80"/><circle cx="${x}" cy="${y}" r="${r}" fill="#7fae66"/>`).join(''))
      + boxSvg({ x: 3, y: 18, w: 2, d: 0.45, h: 0.15, z: GZ, c: '#d9d2c4' });
  }
  function flowersSvg([x, y, r]) { // a round bed: its soil rim, leafy clumps back to front, a blossom or two on each
    const [cx, cy] = P(x, y, GZ), k = Math.SQRT2 * T, C = ['#f2b6c6', '#fff1a8', '#f7c9a0', '#e98fa6', '#fbe3a1', '#ffffff'];
    const clumps = [[-0.5, -0.3], [0.4, -0.5], [0.6, 0.4], [-0.3, 0.6], [0, 0], [-0.7, 0.25], [0.15, 0.75], [0.75, -0.05], [-0.15, -0.7], [-0.6, -0.65], [0.55, 0.8]]
      .filter(([dx, dy]) => dx * dx + dy * dy < 1).sort((a, b) => a[0] + a[1] - b[0] - b[1]);
    return `<ellipse cx="${cx}" cy="${cy}" rx="${(r + 0.12) * k}" ry="${(r + 0.12) * k / 2}" fill="#b49c80"/><ellipse cx="${cx}" cy="${cy}" rx="${r * k}" ry="${r * k / 2}" fill="#7fae66"/>`
      + clumps.map(([dx, dy], i) => {
        const [fx, fy] = P(x + dx * r * 0.8, y + dy * r * 0.8, GZ + 0.2);
        return `<ellipse cx="${fx}" cy="${fy - 4}" rx="31" ry="20" fill="${i % 2 ? '#5f9a52' : '#6fae5c'}"/><circle cx="${fx - 8}" cy="${fy - 10}" r="${8 + (i % 3)}" fill="${C[i % C.length]}"/>`
          + (i % 3 ? `<circle cx="${fx + 11}" cy="${fy - 4}" r="7" fill="${C[(i + 2) % C.length]}"/>` : '');
      }).join('');
  }
  // Everything standing in the park, back to front: what it is (kind; things of one kind look alike), where it stands, its
  // size (trees), whether it is behind the building (back), and its svg (shadow: the trees' round shadows on the ground).
  function parkThings(shadow = true) {
    const V = VENDING[0], last = VENDING[VENDING.length - 1];
    return [
      ...TREES.map((t, i) => ({ kind: 'tree', i, at: [t[0], t[1]], s: t[2], back: isBack(t), d: t[0] + t[1], svg: treeSvg(t, shadow) })),
      ...LAMPS.map((l) => ({ kind: 'lamp', at: l, d: l[0] + l[1], svg: lampSvg(l) })),
      ...PLANTERS.map((p) => ({ kind: p[2] > p[3] ? 'planter-x' : 'planter-y', at: [p[0], p[1]], d: p[0] + p[1] + (p[2] + p[3]) / 2, svg: planterSvg(p) })),
      ...BENCHES.map((b) => ({ kind: 'bench-' + b[2], at: [b[0], b[1]], d: b[0] + b[1] + 0.9, svg: benchSvg(b) })),
      { kind: 'vending', at: [V.x, V.y], d: V.x + V.y + 0.8, svg: VENDING.map(vendingSvg).join(''), foot: [V.x, V.y, last.x + 0.95 - V.x, 0.7] },
      { kind: 'pavilion', at: [PAVILION.x, PAVILION.y], d: PAVILION.x + PAVILION.y + 3, svg: pavilionSvg(PAVILION), foot: [PAVILION.x, PAVILION.y, PAVILION.w, PAVILION.d] },
      ...FLOWERS.map((f) => ({ kind: 'flowers', at: [f[0], f[1]], d: f[0] + f[1], svg: flowersSvg(f) })),
    ].sort((p, q) => p.d - q.d);
  }
  function envBackInner() {
    return GLOW_DEF + parkGround() + parkThings().filter((t) => t.back).map((t) => t.svg).join(''); // trees behind the back walls: their crowns show over the top
  }
  function envFrontInner() { // everything standing in front of the building
    return parkThings().filter((t) => !t.back).map((t) => t.svg).join('');
  }
  function groundInner({ lawn } = {}) { // under the painted surroundings (seen only past its edge): plain lawn
    return area(-FAR, -FAR, FAR + GW, FAR + GD, lawn || '#cfe0b3');
  }
  const GLOW_DEF = '<defs><radialGradient id="oglow"><stop offset="0" stop-color="#ffe7a3" stop-opacity=".75"/><stop offset="1" stop-color="#ffe7a3" stop-opacity="0"/></radialGradient></defs>';
  function glowInner(ground) { // over the painted surroundings: only the street lamps' light (seen at night), round the head and,
    // unless the night painting has its own pools of light, on the ground
    return GLOW_DEF + LAMPS.map(([x, y]) => {
      const [hx, hy] = P(x, y, GZ + 2.45), [gx, gy] = P(x, y, GZ);
      return (ground ? `<ellipse class="oglow" cx="${gx}" cy="${gy}" rx="105" ry="52" fill="url(#oglow)"/>` : '') + `<circle class="oglow" cx="${hx}" cy="${hy + 14}" r="58" fill="url(#oglow)"/>`;
    }).join('');
  }
  function pieceInner(p) { // a piece of furniture: its layer of the group's painting, else a box drawn by the code
    const art = p.g && ((p.v != null && SCENE?.furniture?.[`${p.g}~${p.v}`]) || SCENE?.furniture?.[p.g]);
    if (!art) return boxSvg(p);
    const l = art.find((x) => x.gi === p.gi), [ax, ay] = P(p.a[0], p.a[1]);
    return (l ? `<image href="${esc(l.src)}" x="${(ax + l.at[0]).toFixed(2)}" y="${(ay + l.at[1]).toFixed(2)}" width="${l.size[0]}" height="${l.size[1]}" preserveAspectRatio="none"/>` : '')
      + (p.rid ? `<g class="hit">${boxSvg(p)}</g>` : ''); // the box, unseen: still what you click
  }
  const svgAt = (cls, [x, y, w, h], inner, style = '') => `<svg class="${cls}" width="${w}" height="${h}" viewBox="${x} ${y} ${w} ${h}" style="left:${x}px;top:${y}px${style}">${inner}</svg>`;
  function buildScene() {
    const S = SCENE, root = $root(), [bx, by, bw, bh] = S?.box || [];
    const painting = (src, cls) => `<div class="opaint${cls}" style="left:${bx}px;top:${by}px;width:${bw}px;height:${bh}px;background-image:${cu(src)}"></div>`;
    let h = !S?.day ? svgAt('oenv', ENV, envBackInner()) : svgAt('oenv ground', ENV, groundInner(S.ground.day)) + painting(S.day, '')
      + (S.night ? svgAt('oenv ground night', ENV, groundInner(S.ground.night)) + painting(S.night, ' night') : ''); // the night ones fade in over the day ones
    h += svgAt('ofloor', [0, 0, W, H], floorInner());
    PIECES.forEach((p, n) => {
      h += `<svg class="op${p.mon != null ? ' mon' : ''}" data-n="${n}"${p.rid ? ` data-rid="${p.rid}"` : ''}${p.mon != null ? ` data-mon="${p.mon}"` : ''} style="z-index:${pieceDepth(p)}${p.op ? `;opacity:${p.op}` : ''}">${pieceInner(p)}${p.mon != null ? `<circle class="led" cx="${P(p.x + p.w / 2, p.y + p.d, p.z + 0.12)[0]}" cy="${P(p.x + p.w / 2, p.y + p.d, p.z + 0.12)[1]}" r="2.6"/>` : ''}</svg>`;
    });
    // nameplates on the partition behind each chair (the desk fronts are hidden by the next row's partitions)
    for (const d of DESKS) { const [sx, sy] = P(d.x + 0.3, d.y - 0.04, 1.42); h += `<div class="oplate" data-rid="desk:${d.i}" data-plate="${d.i}" style="left:${sx}px;top:${sy}px;width:${2.4 * T}px;height:${0.42 * T}px;z-index:${depth(d.x + 1.55, d.y - 0.125)}"></div>`; } // on the panel itself: people in front of it cover it, as they should (clicks are resolved in click())
    for (const b of BOARDS) { const [sx, sy] = P(0.22, b.y0, b.z); h += `<div class="${b.cls}" data-rid="${b.rid}" style="left:${sx}px;top:${sy}px;width:${(b.y0 - b.y1) * T}px;height:${b.h * T}px;z-index:${depth(0.2, (b.y0 + b.y1) / 2)}"></div>`; }
    if (S?.front.day) h += painting(S.front.day, S.front.night ? ' front dayonly' : ' front'); // the lamps' tops, over the building
    if (S?.front.night) h += painting(S.front.night, ' front night');
    h += S?.day ? svgAt('oenv front glow', ENV, glowInner(!S.night)) : svgAt('oenv front', ENV, envFrontInner());
    scene.innerHTML = h;
    // round the paintings: their edge colour (the night one dimmed like the rest, unless there is a night painting)
    root.classList.toggle('painted', !!S?.day);
    const day = S?.day && (S.edge.day || '#9bba6a');
    if (day) { root.style.setProperty('--paint-edge', day); root.style.setProperty('--paint-edge-night', (S.night && S.edge.night) || dimColor(day)); }
    else { root.style.removeProperty('--paint-edge'); root.style.removeProperty('--paint-edge-night'); }
  }
  // The whole still picture (surroundings, building, furniture; no people, nameplates or labels) as one svg: the
  // drawing a painter works over. box: the part of the world (px) to draw, [x, y, w, h]; size: the image's pixel width.
  // standing: false leaves out everything standing outside (the ground alone, with the lot), for painting the ground by itself
  function sceneSvg({ box = ENV_BOX, size = box[2], building = true, standing = true, paint } = {}) {
    const [x, y, w, h] = box, k = size / w;
    if (!building) { // the surroundings alone: where the building goes is left as a plain beige lot
      const lot = poly([[-0.4, -0.4, GZ], [GW + 0.2, -0.4, GZ], [GW + 0.2, GD + 0.2, GZ], [-0.4, GD + 0.2, GZ]], '#e9dfcf');
      return `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(size)}" height="${Math.round(h * k)}" viewBox="${x} ${y} ${w} ${h}">`
        + `<style>.oglow { display: none; }</style><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#cfe0b3"/>${standing ? envBackInner() : parkGround(paint)}${lot}${standing ? envFrontInner() : ''}</svg>`;
    }
    const parts = PIECES.map((p) => ({ d: pieceDepth(p), s: `<g${p.op ? ` opacity="${p.op}"` : ''}>${boxSvg(p)}</g>` }));
    for (const b of BOARDS) { // the lobby screen and the schedule board: plain panels on the wall (the page writes on them)
      const q = [[0.04, b.y0, b.z], [0.04, b.y1, b.z], [0.04, b.y1, b.z - b.h], [0.04, b.y0, b.z - b.h]];
      parts.push({ d: depth(0.2, (b.y0 + b.y1) / 2), s: poly(q, b.cls === 'oscreen' ? '#2a2f37' : '#f3eee2', ` stroke="${b.cls === 'oscreen' ? '#3a3f47' : '#b08a62'}" stroke-width="6"`) });
    }
    parts.sort((a, b) => a.d - b.d);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(size)}" height="${Math.round(h * k)}" viewBox="${x} ${y} ${w} ${h}">`
      + `<style>.oglow { display: none; }</style><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#cfe0b3"/>${envBackInner()}${floorInner()}${parts.map((p) => p.s).join('')}${envFrontInner()}</svg>`;
  }
  const hm = (t) => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  function whenText(t) { // a next run: "09:00" today, "明天 09:00", else "11/27 09:00"
    const d = new Date(t), day = (x) => new Date(x).setHours(0, 0, 0, 0), dd = Math.round((day(t) - day(Date.now())) / 864e5);
    return dd <= 0 ? hm(t) : dd === 1 ? `明天 ${hm(t)}` : `${d.getMonth() + 1}/${d.getDate()} ${hm(t)}`;
  }
  const nextRuns = () => SCHED.filter((s) => s.enabled && s.next_run).sort((a, b) => a.next_run - b.next_run);
  function updateScene() { // the parts that change: nameplates, screens on/off, the lobby screen, the schedule board
    const seats = seatMap(), byName = new Map(everyone().map((a) => [a.name, a]));
    for (const el of scene.querySelectorAll('[data-plate]')) {
      const s = seats.get(+el.dataset.plate), a = s && byName.get(s.name);
      el.textContent = s ? s.name : '空位';
      el.className = `oplate${s ? '' : ' free'}${s && !s.fixed ? ' temp' : ''}${a && kindOf(a) === 'off' ? ' off' : ''}${s?.name === me ? ' me' : ''}${dragFrom === +el.dataset.plate ? ' from' : ''}${flashPlate.i === +el.dataset.plate && flashPlate.until > Date.now() ? ' found' : ''}`;
      if (s) el.style.setProperty('--c', color(s.name)); else el.style.removeProperty('--c');
    }
    const boss = bossName();
    for (const el of scene.querySelectorAll('[data-mon]')) {
      const m = el.dataset.mon, s = m === 'boss' ? (boss && { name: boss }) : seats.get(+m), a = s && byName.get(s.name);
      el.classList.toggle('on', !!a && (kindOf(a) === 'work' || (a.kind === 'human' && kindOf(a) !== 'off')));
    }
    const all = people(), line = all.find((a) => a.working);
    const stat = (v, label) => `<div><b>${v}</b><span>${label}</span></div>`;
    const scr = scene.querySelector('.oscreen');
    if (scr) scr.innerHTML = `<div class="sc-s">${stat(all.filter((a) => a.online).length, '在线')}${stat(all.filter((a) => a.working).length, '工作中')}${stat(all.filter((a) => !a.working && a.continues?.length).length, '等额度')}</div>`
      + `<div class="sc-l">${line ? `▸ ${esc(line.name)} 正在处理 #${esc(line.working.channel)}` : '▸ 大家都在休息'}</div>`;
    const bd = scene.querySelector('.oboard');
    if (bd) {
      const list = nextRuns();
      bd.innerHTML = `<div class="sb-h">⏰ 日程</div>` + (list.length ? `<ol>${list.slice(0, 3).map((s) => `<li><time>${whenText(s.next_run)}</time>${esc(s.name)}</li>`).join('')}</ol>` : '<div class="none">还没有日程</div>');
    }
  }

  // ---------- people: one element each, kept between redraws so walking and animations keep going ----------
  // Positions are tiles (x, y, z above the floor); the element sits on the feet (a sprite's frame bottom is its feet,
  // or the mattress when sleeping).
  const chars = new Map(); // name -> { name, el, tag, x, y, z, pose, act, left, goal, gen, timer, path, arrive, leaving }
  let scene = null, layer = null;
  const SPEED = 2.2; // tiles per second
  function place(st) {
    const [sx, sy] = P(st.x, st.y, st.z || 0);
    st.el.style.left = sx.toFixed(1) + 'px'; st.el.style.top = sy.toFixed(1) + 'px';
    st.el.style.zIndex = depth(st.x, st.y) + (st.lift || 3);
  }
  let hlSet = null; // members the page picks out (a status pill, the team-list row under the mouse); everyone else fades
  function paint(st, a) {
    const pose = st.path?.length ? 'walk' : st.pose || 'idle';
    st.el.className = `bchar ${pose}${st.art ? ' bart' : ''}${st.name === me ? ' me' : ''}${st.act ? ` act-${st.act}${!st.art || st.art.anims[st.act] === st.art.anims.idle ? ' prop' : ''}` : ''}${st.left ? ' left' : ''}${hlSet ? (hlSet.has(st.name) ? ' hl' : ' dimmed') : ''}${st.found > Date.now() ? ' found' : ''}`;
    if (a) st.tag.innerHTML = tagHtml(a, st);
  }
  const SIGNS = { coffee: '☕ 喝咖啡', read: '📖 看书', snack: '🍪 吃点心', chat: '💬 聊天中', chatcoffee: '☕ 一起喝咖啡', chatsnack: '🍪 一起吃点心' };
  function tagHtml(a, st) {
    const k = kindOf(a), b = bubbles.get(a.name), sleep = a.continues?.[0], act = st.act;
    const sign = a.npc ? (act ? SIGNS[act] : { work: '🎭 假装在忙', sleep: '💤 偷懒中', idle: '🚶 闲逛中' }[k])
      : k === 'work' ? `⌨ 工作中 · #${a.working.channel} · ${mins(a.working.started)}` : k === 'sleep' ? `⏰ ${new Date(sleep.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} 继续`
      : k === 'wait' ? `📣 有人找 · #${calls.get(a.name)?.channel || ''}` : act ? SIGNS[act] : a.status || (a.kind === 'human' ? '💻 在线' : '🚶 闲逛中');
    const sc = a.npc ? 's-npc' : k === 'work' ? 's-work' : k === 'sleep' ? 's-sleep' : k === 'wait' ? 's-call' : a.status && !act ? '' : 's-idle';
    return `${b && b.until > Date.now() ? `<span class="bub ${b.until - 8000 > Date.now() - 600 ? 'pop' : ''}">${esc(b.text)}</span>` : ''}<b>${esc(a.npc ? a.npc.name : a.name)}${a.name === me ? '（你）' : ''}</b>${sign ? `<i class="${sc}">${esc(sign.length > 26 ? sign.slice(0, 26) + '…' : sign)}</i>` : ''}`;
  }
  function figHtml(art) { // the figure itself: CSS colour blocks, or the sprite sheet (+ colour layers)
    const zz = '<div class="zz">z</div>';
    if (!art) return `<div class="head"></div><div class="body"></div><div class="legs"></div>${zz}`;
    const m = (u, cls) => (u ? `<i class="bl ${cls}" style="-webkit-mask-image:${cu(u)};mask-image:${cu(u)}"></i>` : '');
    return `<div class="bspr"><div class="bstrip"><i class="bl" style="background-image:${cu(art.src)}"></i>${m(art.tint, 'bt')}${m(art.hair, 'bh')}</div></div>${zz}`;
  }
  const SPRITE_VARS = ['--dw', '--dh', '--cols', '--rows', ...ANIMS.flatMap((n) => [`--${n}-r`, `--${n}-n`, `--${n}-t`])];
  function setSpriteVars(el, art) {
    if (!art) { for (const v of SPRITE_VARS) el.style.removeProperty(v); return; }
    const s = (v, x) => el.style.setProperty(v, x);
    s('--dw', art.dw + 'px'); s('--dh', art.dh + 'px'); s('--cols', art.cols); s('--rows', art.rows);
    for (const n of ANIMS) { const a = art.anims[n]; s(`--${n}-r`, a.r); s(`--${n}-n`, a.n); s(`--${n}-t`, a.t + 's'); }
  }
  const nap = (st, ms) => new Promise((res) => { st.timer = setTimeout(res, ms); });
  function stop(st) { st.gen++; clearTimeout(st.timer); st.path = null; st.arrive = null; freeUse(st); st.act = null; if (st.meet) { st.meet.meet = null; st.meet = null; } }
  function go(st, to) { // walk there along the grid; resolves on arrival (never, if something else sends them elsewhere first)
    return new Promise((res) => {
      st.path = findPath([st.x, st.y], to); st.arrive = res; st.z = 0; st.lift = 3; st.act = null;
      if (!st.path.length) { st.path = null; st.arrive = null; res(); }
      paint(st);
    });
  }
  function face(st, look) { const dx = (look[0] - st.x) - (look[1] - st.y); if (Math.abs(dx) > 0.05) st.left = dx < 0; } // sprites are drawn facing right
  let lastT = 0;
  function tick(now) { // moves everyone who is walking
    const dt = Math.min(0.5, (now - (lastT || now)) / 1000); lastT = now;
    for (const st of chars.values()) {
      if (!st.path?.length) continue;
      let step = SPEED * dt;
      while (step > 0 && st.path.length) {
        const [tx, ty] = st.path[0], dx = tx - st.x, dy = ty - st.y, dist = Math.hypot(dx, dy);
        if (Math.abs(dx - dy) > 0.02 && st.left !== (dx - dy < 0)) { st.left = dx - dy < 0; st.el.classList.toggle('left', st.left); }
        if (dist <= step) { st.x = tx; st.y = ty; st.path.shift(); step -= dist; } else { st.x += dx / dist * step; st.y += dy / dist * step; step = 0; }
      }
      place(st);
      if (!st.path.length) { st.path = null; const r = st.arrive; st.arrive = null; paint(st); r?.(); }
    }
  }
  const frame = (now) => { tick(now); requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
  setInterval(() => { const now = performance.now(); if (now - lastT > 150) tick(now); }, 100); // no animation frames (a hidden pane, some webviews): keep walking anyway
  let firstSync = true;
  function syncChars() {
    const want = goals(), seen = new Set();
    for (const a of everyone()) {
      const g = want.get(a.name);
      if (!g) continue;
      seen.add(a.name);
      let st = chars.get(a.name), fresh = false;
      if (!st) {
        st = { name: a.name, el: document.createElement('div'), gen: 0, look: '', x: 0, y: 0, z: 0, pose: 'idle' };
        st.el.dataset.char = a.name; chars.set(a.name, st); layer.appendChild(st.el); fresh = true;
        if (firstSync) { const at = g.roam ? randomPoint() : g.at; st.x = at[0]; st.y = at[1]; } else { st.x = ENTRANCE[0]; st.y = ENTRANCE[1]; } // came in the door; } // came in the door
      }
      if (st.leaving) { st.leaving = false; stop(st); st.goal = null; } // came back on the way out
      st.art = charArt(a);
      const look = st.art?.key || '';
      if (st.look !== look || fresh) {
        st.look = look;
        st.el.innerHTML = `<div class="btag"></div>${figHtml(st.art)}`; // not .tag: the page styles that as a badge
        st.tag = st.el.firstChild;
        setSpriteVars(st.el, st.art);
      }
      const c = color(a.name);
      st.el.style.setProperty('--c', c); st.el.style.setProperty('--h', `color-mix(in srgb, ${c} 65%, #2b2140)`);
      const key = g.roam ? 'roam' : `${g.key}@${g.at}`;
      if (g.pose === 'sleep' && st.act) st.act = null; // a stale act keeps an old label (snack/chat) on the sleeper
      if (st.goalKey !== key) { // somewhere else to be: drop what they were doing and go
        stop(st); st.goal = g; st.goalKey = key; st.pose = 'idle';
        const gen = st.gen;
        if (g.roam) {
          if (fresh && firstSync) place(st);
          st.timer = setTimeout(() => roam(st, gen), fresh ? 400 + Math.random() * 2500 : 200);
        } else if (fresh && firstSync) { st.pose = g.pose; st.z = g.z || 0; st.lift = g.lift || 3; place(st); }
        else (async () => {
          await go(st, g.at); if (st.gen !== gen) return;
          st.pose = g.pose; st.z = g.z || 0; st.lift = g.lift || 3; st.left = false; place(st); paint(st, a);
        })();
      }
      if (fresh && !firstSync) place(st);
      paint(st, a);
    }
    for (const [n, st] of chars) if (!seen.has(n) && !st.leaving) { // gone offline: walk out the door, then disappear
      stop(st); st.leaving = true; st.goalKey = null;
      const gen = st.gen;
      const gone = () => { if (st.gen === gen && st.leaving) { st.el.remove(); if (chars.get(n) === st) chars.delete(n); } };
      go(st, ENTRANCE).then(gone);
      setTimeout(gone, 30000);
    }
    firstSync = false;
  }
  // ---------- idle: stroll about, use the lounge (coffee, a snack, a book), sit at your desk a while, chat with someone ----------
  const useBusy = new Map(); // spot id -> who is using it (or on the way)
  const freeUse = (st) => { if (st.use && useBusy.get(st.use) === st) useBusy.delete(st.use); st.use = null; };
  async function roam(st, gen) {
    const live = () => chars.get(st.name) === st && st.gen === gen && !st.leaving;
    while (live()) {
      const r = Math.random(), desk = st.goal?.desk;
      if (r < 0.2 && await meetUp(st, live)) { /* had a chat */ }
      else if (r < 0.6) {
        const sp = SPOTS.filter((s) => !useBusy.has(s.id) && !bedOfSpot(s.id));
        const s = sp[Math.floor(Math.random() * sp.length)];
        if (s) {
          useBusy.set(s.id, st); st.use = s.id;
          await go(st, s.at); if (!live()) return;
          face(st, s.look); st.act = s.act || null; paint(st, agentAny(st.name));
          await nap(st, 9000 + Math.random() * 14000); if (!live()) return;
          st.act = null; freeUse(st); paint(st, agentAny(st.name));
        }
      } else if (r < 0.75 && desk != null) { // back to their desk for a moment
        await go(st, DESKS[desk].seat); if (!live()) return;
        st.left = false; paint(st, agentAny(st.name));
        await nap(st, 8000 + Math.random() * 12000); if (!live()) return;
      } else {
        await go(st, randomPoint(Math.random() < 0.6 ? [st.x, st.y] : null)); if (!live()) return;
      }
      await nap(st, 2000 + Math.random() * 5000);
    }
  }
  const bedOfSpot = (id) => (id === 'sofa1' || id === 'sofa2') && [...bedOf.values()].includes(id === 'sofa1' ? 'sofa0' : 'sofa1'); // a sofa someone is napping on
  const agentAny = (name) => everyone().find((a) => a.name === name);
  const MEET_LINES = {
    chat: ['嗨～', '最近在忙什么？', '哈哈哈', '真的假的！', '对呀对呀', '下次一起去吧', '辛苦了～', '原来如此'],
    chatcoffee: ['这杯好香', '提神一下', '再来一杯？', '今天也加油', '哈哈', '咖啡续命中'],
    chatsnack: ['这个好好吃', '分你一块', '再一块就好', '嘿嘿', '超好吃的', '还有别的口味吗？'],
  };
  async function meetUp(st, live) { // two idle people walk up to each other, face each other and chat a while
    const c = [...chars.values()].filter((o) => o !== st && o.goal?.roam && !o.leaving && !o.path && !o.use && !o.meet && !o.act);
    if (!c.length) return false;
    const o = c[Math.floor(Math.random() * c.length)];
    o.gen++; clearTimeout(o.timer); // the partner drops whatever it had planned
    const og = o.gen, oLive = () => chars.get(o.name) === o && o.gen === og && o.goal?.roam && !o.leaving, both = () => live() && oLive();
    st.meet = o; o.meet = st;
    let a = null, b = null; // two free cells side by side, between the two of them
    for (let n = 0; n < 40 && !b; n++) {
      const p = randomPoint([(st.x + o.x) / 2, (st.y + o.y) / 2]), [i, j] = cellOf(p);
      for (const [di, dj] of [[2, -2], [-2, 2], [2, 0], [0, 2]]) if (free(i + di, j + dj) && clearLine(p, centre(i + di, j + dj))) { a = p; b = centre(i + di, j + dj); break; }
    }
    const act = Object.keys(MEET_LINES)[Math.floor(Math.random() * 3)];
    if (b) {
      const pa = go(st, a), pb = go(o, b);
      await Promise.race([Promise.all([pa, pb]), new Promise((r) => setTimeout(r, 20000))]);
      if (both() && !st.path && !o.path) {
        face(st, b); face(o, a); st.act = act; o.act = act; paint(st, agentAny(st.name)); paint(o, agentAny(o.name));
        const lines = MEET_LINES[act], end = Date.now() + 12000 + Math.random() * 12000;
        let who = Math.random() < 0.5;
        while (both() && Date.now() < end) {
          const n = (who ? st : o).name; who = !who;
          bubbles.set(n, { text: lines[Math.floor(Math.random() * lines.length)], until: Date.now() + 2600 }); renderSoon(); setTimeout(renderSoon, 2700);
          await new Promise((r) => setTimeout(r, 3000 + Math.random() * 1500));
        }
      }
    }
    for (const p of [st, o]) { if (p.meet) { p.act = null; p.meet = null; } }
    renderSoon();
    if (oLive()) o.timer = setTimeout(() => roam(o, og), 1500 + Math.random() * 3000); // the partner goes on wandering
    return true;
  }
  const NPC_LINES = { work: ['来工作了', '看起来很忙', '打打字…', '嗯嗯，有在做'], sleep: ['好困…', '休息一下', '先瞇一下'], idle: ['散步', '逛逛', '去走走'] };
  function npcTick() { // pick each wanderer's next thing when the current one is over
    if (!loaded || !L?.npcs?.length) return;
    const now = Date.now();
    let changed = false;
    for (const a of npcs()) {
      const s = a.sim;
      if (now < s.until) continue;
      const r = Math.random();
      s.mode = s.mode === 'idle' && r < 0.4 ? 'work' : s.mode === 'idle' && r < 0.6 ? 'sleep' : 'idle'; // goals() sends it back to idle when no desk / bed is free
      s.until = now + 1000 * (s.mode === 'work' ? 40 + Math.random() * 80 : s.mode === 'sleep' ? 30 + Math.random() * 60 : 25 + Math.random() * 50);
      changed = true;
      if (s.mode !== 'idle' || Math.random() < 0.3) {
        const lines = NPC_LINES[s.mode];
        bubbles.set(a.name, { text: lines[Math.floor(Math.random() * lines.length)], until: now + 5000 }); setTimeout(renderSoon, 5100);
      }
    }
    if (changed) renderSoon();
  }
  setInterval(npcTick, 4000);

  function save() { clearTimeout(saveTimer); if (visitorAccount()) return; saveTimer = setTimeout(() => api('POST', '/api/base-layout', L).catch(() => {}), 250); } // a visitor's window never writes the shared seats
  function render() {
    if (!loaded || !world) return;
    if (!L.npcs && !npcSeeded) { npcSeeded = true; L.npcs = NPC_DEFAULT(); save(); } // the two wanderers, once (rename them by clicking them)
    ensureDesks();
    updateScene();
    syncChars();
    $root().classList.toggle('editing', editing);
  }
  let pending = false;
  const renderSoon = () => { // next frame, or a moment later where there are no frames
    if (pending) return;
    pending = true;
    const run = () => { if (pending) { pending = false; render(); } };
    requestAnimationFrame(run); setTimeout(run, 120);
  };

  // ---------- camera ----------
  const apply = () => { if (world) world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`; };
  // Where the overview puts the building: the whole window between the top bar and the dock. The office is its own layer
  // under everything; the page's panels (team list, conversation, the dock) float over it and never move or resize it.
  function visibleArea() {
    const top = 60, bottom = innerHeight - 70;
    return { x: 0, y: top, w: Math.max(200, innerWidth), h: Math.max(100, bottom - top) };
  }
  const zoomed = () => view.k > minK * 1.01;
  function clamp() { // the overview: the floor centred. Zoomed in, you can look round the whole park outside (the painting's box), not
    // past it; along a side where that is smaller than the area, the floor stays centred
    const a = visibleArea(), k = view.k, [bx, by, bw, bh] = zoomed() ? (SCENE?.box || ENV_BOX) : [0, 0, W, H];
    const fit = (v, lo, span, start, size, own) => span * k <= size ? start + (size - own * k) / 2 : Math.min(start - lo * k, Math.max(start + size - (lo + span) * k, v));
    view.x = fit(view.x, bx, bw, a.x, a.w, W);
    view.y = fit(view.y, by, bh, a.y, a.h, H);
    $root().classList.toggle('zoomed', zoomed());
  }
  function relayout() { const a = visibleArea(); if (a.w < 100 || a.h < 100) return false; minK = Math.min(a.w / W, a.h / H); return true; }
  function fit() {
    if (!relayout()) return;
    view.k = minK; clamp(); apply();
  }
  function relayoutSoon() { // the window changed size: refit the overview, or keep the zoom and re-clamp
    if (!zoomed()) return fit();
    relayout(); view.k = Math.max(view.k, minK); clamp(); apply();
  }
  function lookAt(x, y, zoom) { // bring a point of the floor (tiles) into the middle of what you can see
    const a = visibleArea(), [sx, sy] = P(x, y, 1);
    if (zoom) view.k = Math.max(view.k, Math.min(minK * 3, 1.2));
    view.x = a.x + a.w / 2 - sx * view.k; view.y = a.y + a.h / 2 - sy * view.k;
    clamp(); apply();
  }
  function focus(ch, { zoom = false } = {}) { // someone working in this channel (or the lobby screen for #general, the board for #日程)
    if (!loaded) return;
    renderSoon();
    if (!zoom && !zoomed()) return; // the overview already shows everything
    const st = [...chars.values()].find((s) => agentAny(s.name)?.working?.channel === ch);
    if (st) return lookAt(st.x, st.y, zoom);
    if (ch === 'general') return lookAt(2, 12.8, zoom);
    if (ch === SCHED_CH) return lookAt(2, 16.3, zoom);
  }
  const toWorld = (cx, cy) => { const b = $root().getBoundingClientRect(); return { x: (cx - b.left - view.x) / view.k, y: (cy - b.top - view.y) / view.k }; };

  // ---------- pointer: pan, click, and (in edit mode) drag a nameplate to swap desks ----------
  let ptr = null, dragFrom = null;
  const deskAt = (cx, cy) => { const el = document.elementFromPoint(cx, cy)?.closest?.('#office [data-rid^="desk:"]'); return el ? +el.dataset.rid.slice(5) : null; };
  function onDown(e) {
    if (e.button !== 0 || e.target.closest('button')) return;
    const desk = e.target.closest('[data-rid^="desk:"]');
    if (editing && desk) {
      const i = +desk.dataset.rid.slice(5), s = seatMap().get(i);
      if (s?.fixed) { dragFrom = i; renderSoon(); }
    } else ptr = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false, target: e.target };
    $root().setPointerCapture(e.pointerId);
  }
  function onMove(e) {
    if (dragFrom != null) {
      const to = deskAt(e.clientX, e.clientY);
      scene.querySelectorAll('.oplate.drop').forEach((el) => el.classList.remove('drop'));
      if (to != null && to !== dragFrom) scene.querySelector(`[data-plate="${to}"]`)?.classList.add('drop');
      return;
    }
    if (!ptr) return;
    const dx = e.clientX - ptr.x, dy = e.clientY - ptr.y;
    if (!ptr.moved && Math.hypot(dx, dy) > 5) { ptr.moved = true; if (zoomed()) $root().classList.add('panning'); }
    if (ptr.moved && zoomed()) { view.x = ptr.vx + dx; view.y = ptr.vy + dy; clamp(); apply(); } // the overview itself never moves
  }
  function onUp(e) {
    $root().classList.remove('panning');
    if (dragFrom != null) {
      const from = dragFrom, to = deskAt(e.clientX, e.clientY);
      dragFrom = null;
      if (to != null && to !== from) { // swap: the other desk's owner (if any) takes this one
        const seats = seatMap(), a = seats.get(from), b = seats.get(to);
        if (a?.fixed && !(b && !b.fixed)) { L.desks[a.name] = to; if (b) L.desks[b.name] = from; save(); }
        else if (b && !b.fixed) alert(`${b.name} 是临时成员，正在用那张工位；等它离开再换。`);
      }
      render();
      return;
    }
    if (ptr && !ptr.moved) click(ptr.target, e.clientX, e.clientY);
    ptr = null;
  }
  const plateAt = (cx, cy) => { // a nameplate under the pointer: the plate is a UI label, so it wins over whatever deeper hit box lies under it
    for (const el of scene.querySelectorAll('.oplate')) {
      if (el.classList.contains('free')) continue;
      const r = el.getBoundingClientRect();
      if (cx >= r.left && cx <= r.right && cy >= r.top + r.height * 0.25 && cy <= r.bottom - r.height * 0.25) return +el.dataset.plate;
    }
    return null;
  };
  function click(t, cx, cy) { // a person: their card (the page's); a place: what it is for; the bare floor: close the card
    if (editing) return;
    const ch = t.closest('[data-char]');
    if (ch) return ch.dataset.char.startsWith('npc:') ? npcInfo(ch.dataset.char.slice(4)) : openMember(ch.dataset.char);
    const plate = cx != null && plateAt(cx, cy);
    if (plate != null) return openRoom('desk:' + plate);
    const r = t.closest('[data-rid]');
    if (r) openRoom(r.dataset.rid); else closeMember();
  }
  function openRoom(rid) { // what clicking a place does (also used by the menus)
    if (rid === 'lobby') return loadChannel('general');
    if (rid === 'sched') return openSheet('sched', { keep: true });
    if (rid === 'arc') return openSheet('notes', { keep: true });
    if (rid === 'dorm') return dormInfo();
    const owner = ownerOf(rid); // the corner office, a desk: whoever sits there
    if (owner) openMember(owner);
  }
  function onWheel(e) {
    e.preventDefault();
    const b = $root().getBoundingClientRect(), mx = e.clientX - b.left, my = e.clientY - b.top;
    const k = Math.max(minK, Math.min(Math.max(minK * 5, 1.6), view.k * Math.exp(-e.deltaY * 0.0015))); // never smaller than the overview
    view.x = mx - (mx - view.x) * k / view.k; view.y = my - (my - view.y) * k / view.k; view.k = k;
    if (!zoomed()) view.k = minK; // snapped back to the overview
    clamp(); apply();
  }

  // ---------- dialogs ----------
  function npcInfo(id) { // a wanderer: rename it, pick its chibi
    const n = L?.npcs?.find((x) => x.id === id);
    if (!n) return;
    const k = npcSim.get(id)?.mode || 'idle';
    const doing = k === 'work' ? '⌨ 在空的工位假装工作' : k === 'sleep' ? '😴 在休息舱偷懒' : '🚶 到处闲逛';
    openForm({
      title: `🚶 ${n.name}`, okText: '保存',
      fields: [{ key: 'info', type: 'html', html: `<div>${doing}</div><div class="st" style="margin-top:4px">闲逛人员：没有真的在工作，只会用没人用的工位和床。</div>` },
        { key: 'name', label: '名字', value: n.name, placeholder: '最多 20 字' }, ...lookField(null, n.look, '默认')],
      onSubmit: async (v) => {
        const nm = String(v.name || '').trim().slice(0, 20);
        if (nm) n.name = nm;
        if (v.look != null) n.look = v.look;
        save(); render();
      },
    });
  }
  // Which chibi a member looks like in the office: any sheet of the art set (art.json chars), shared by every window.
  function lookField(name, value = L?.looks?.[name], auto = '自动（依成员类型）') {
    const keys = Object.keys(ART?.chars || {});
    if (keys.length < 2) return [];
    return [{ key: 'look', type: 'select', label: '办公室小人形象', value: value || '',
      options: [{ value: '', label: auto }, ...keys.map((k) => ({ value: k, label: ART.chars[k].label || k }))] }];
  }
  function setLook(name, look) {
    if (look == null || !L || (L.looks?.[name] || '') === look) return;
    L.looks ||= {};
    if (look) L.looks[name] = look; else delete L.looks[name];
    save(); render();
  }
  function dormInfo() {
    const list = people().filter((a) => kindOf(a) === 'sleep');
    openForm({ title: '😴 休息舱', okText: '关闭', fields: [{ key: 'd', type: 'html', html: list.length ? list.map((a) => `<div class="card" style="margin:4px 0"><b>${esc(a.name)}</b>：额度用完，${esc(fmtTime(a.continues[0].at))} 在 #${esc(a.continues[0].channel)} 自动继续</div>`).join('') : '<div class="muted">现在没有人在休息。派员工额度用完、等重置时会来这里睡。</div>' }], onSubmit: async () => {} });
  }
  // ---------- public ----------
  async function init() {
    const root = $root();
    world = document.createElement('div'); world.className = 'world'; root.appendChild(world);
    world.style.width = W + 'px'; world.style.height = H + 'px';
    scene = document.createElement('div'); layer = document.createElement('div'); // the floor and furniture, the people
    scene.className = 'oscene'; layer.className = 'olayer';
    world.append(scene, layer);
    buildScene();
    root.addEventListener('pointerdown', onDown);
    root.addEventListener('pointermove', onMove);
    root.addEventListener('pointerup', onUp);
    root.addEventListener('pointercancel', onUp);
    root.addEventListener('wheel', onWheel, { passive: false });
    api('GET', '/api/schedules').then((d) => { SCHED = Array.isArray(d) ? d : []; renderSoon(); }).catch(() => {}); // the schedule board
    const [d, art, sc] = await Promise.all([api('GET', '/api/base-layout').catch(() => null), loadArt(), loadScene()]);
    L = d && typeof d === 'object' ? d : {}; ART = art;
    root.classList.toggle('bpix', !!ART?.pixelated);
    if (sc) { SCENE = sc; buildScene(); } // the painted scenery replaces the drawn one
    loaded = true;
    render(); fit();
    addEventListener('resize', relayoutSoon);
  }
  function setEditing(v) {
    editing = !!v; dragFrom = null;
    document.body.classList.toggle('base-edit', editing);
    render();
  }
  function reset() { // everyone back to the automatic seating (in the order the hub lists members)
    if (!confirm('重新自动分配所有工位？（依成员顺序，从 1 号开始）')) return;
    L.desks = {}; render(); save();
  }
  function onEvent(ev, d) {
    if (ev === 'base_layout') { if (dragFrom == null) { L = d && typeof d === 'object' ? d : {}; renderSoon(); } return; }
    if (ev === 'schedules') { SCHED = Array.isArray(d) ? d : []; renderSoon(); return; }
    if (ev === 'message' && d.kind !== 'system' && d.author !== 'system') {
      noteCall(d);
      const text = String(d.content || '').replace(/```[\s\S]*?```/g, '[代码]').replace(/[*_`>#]/g, '').split('\n').map((s) => s.trim()).find(Boolean) || (d.images?.length ? '[图片]' : '');
      if (text) { bubbles.set(d.author, { text: text.length > 60 ? text.slice(0, 60) + '…' : text, until: Date.now() + 8000 }); setTimeout(renderSoon, 8100); }
    }
    if (['message', 'agents', 'projects', 'channels', 'roles'].includes(ev)) renderSoon();
  }
  async function reloadArt() { // re-read art.json, scene.json and every image (for trying out new art without reloading the page)
    [ART, SCENE] = await Promise.all([loadArt(), loadScene()]); $root().classList.toggle('bpix', !!ART?.pixelated);
    buildScene();
    for (const st of chars.values()) st.look = null; // rebuild every figure
    render();
    return ART ? ART.name : '没有素材，小人用 CSS 样板';
  }
  function setPainted(on) { // the painted scenery on or off (this window only)
    try { if (on) localStorage.removeItem('hub.officePaint'); else localStorage.setItem('hub.officePaint', '0'); } catch {}
    return reloadArt();
  }
  function useArt(set) { // pick an art set folder under office-art/ ('' = office-art/art.json); remembered in this window
    try { if (set) localStorage.setItem('hub.officeArt', set); else localStorage.removeItem('hub.officeArt'); } catch {}
    return reloadArt();
  }
  setInterval(renderSoon, 30_000); // minutes on the tags, the schedule board
  const ownerOf = (rid) => (rid === 'boss' ? bossName() : rid?.startsWith('desk:') ? seatMap().get(+rid.slice(5))?.name || null : null); // who a desk belongs to (right-click menu)

  // ---------- for the page: pick people out, find someone, where they sit, how they look ----------
  function highlight(names) { // light up these members and fade the rest; null: everyone back to normal
    const next = names ? new Set(names) : null;
    if (!next && !hlSet) return;
    hlSet = next;
    for (const st of chars.values()) paint(st);
  }
  const flashPlate = { i: null, until: 0 };
  function locate(name, { zoom = true } = {}) { // bring a member into view and flash them (or their desk when they're out); false if nowhere
    if (!loaded) return false;
    const st = chars.get(name), here = st && !st.leaving;
    const di = deskOf(name), at = here ? [st.x, st.y] : bossName() === name ? BOSS_SEAT : di != null ? DESKS[di].seat : null;
    if (!at) return false;
    if (zoom || zoomed()) lookAt(at[0], at[1], zoom);
    if (here) { st.found = Date.now() + 2400; paint(st); setTimeout(() => paint(st), 2500); }
    else if (di != null) { flashPlate.i = di; flashPlate.until = Date.now() + 2400; updateScene(); setTimeout(renderSoon, 2500); }
    return true;
  }
  function seatOf(name) { // { desk: number or null, boss, temp }
    const a = agentOf(name);
    if (!loaded || !a) return null;
    return { desk: deskOf(name), boss: bossName() === name, temp: isTemp(a) };
  }
  const lookOptions = () => Object.entries(ART?.chars || {}).map(([k, c]) => ({ value: k, label: c.label || k }));
  const getLook = (name) => L?.looks?.[name] || '';
  // For the art tools: every group once (where its first one stands), its pieces relative to that spot, in the order made.
  function groupsInfo() {
    const out = {};
    for (const p of PIECES) {
      if (!p.g) continue;
      const G = (out[p.g] ||= { key: p.g, a: p.a, pieces: [] });
      if (G.a === p.a) G.pieces.push({ gi: p.gi, x: p.x - p.a[0], y: p.y - p.a[1], z: p.z, w: p.w, d: p.d, h: p.h, c: p.c, op: p.op || 1 });
    }
    return Object.values(out);
  }
  const parkPond = () => ({ at: [POND.x, POND.y], svg: flat(pondInner()) }); // the pond alone, for the art tools
  return { init, sceneSvg, groupsInfo, parkThings, parkPond, P, render: renderSoon, relayout: relayoutSoon, onEvent, fit, focus, openRoom, ownerOf, setEditing, reset, reloadArt, useArt, setPainted,
    highlight, locate, seatOf, lookOptions, getLook, setLook,
    getShowNpcs: () => L?.showNpcs !== false,
    setShowNpcs: (v) => { if (!L) return; L.showNpcs = !!v; save(); render(); }, npcInfo, get editing() { return editing; }, get hasPaint() { return hasPaint; }, get painted() { return !!SCENE; } };
})();
