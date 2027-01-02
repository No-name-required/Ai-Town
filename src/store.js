import { ROLES, makeAgents, buildAreas, makeCrewAgents, makeCrewArea, CREW_AREA, crewHomeOf, STARTER_IDS } from './data.js';
import { normToolRegistry, normGrantMap, normToolLog, normToolPending, normQueue } from './tools.js';
import { normModelLab, normModelAssignment } from './bench.js';
import { emptyModelUsage, normModelUsage } from './agent-runtime.js';
import { emptyChannelState, normChannelState } from './channel.js';

const LS_KEY = 'ai-village-v1';
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const roleOf = (id) => ROLES.find(r => r.id === id) || ROLES[0];
// A "live-capable" agent can produce its own words: a real provider with a key
// (or no-key Ollama), or the built-in demo brain which answers locally with
// no network — lets previews (no keys, no internet) exercise live-AI paths.
const brainReady = (a) => !!(a && a.live && a.cfg && (a.cfg.provider === 'demo' || a.cfg.provider === 'ollama' || (a.cfg.apiKey || '').trim()));
const isDemo = (a) => !!(a && a.cfg && a.cfg.provider === 'demo');
const escapeHtmlLite = (s) => String(s ?? '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const firstName = (name) => String(name || 'Villager').trim().split(/\s+/)[0] || 'Villager';
// Crew houses show their sub-agent job (“Researcher”, “Editor”, “Poster”);
// every other agent falls back to its role name.
const roleLabel = (a) => { const h = crewHomeOf(a); return h ? h.name : roleOf(a?.roleId).name; };

// ── saved-state normalisation ───────────────────────────────────────────────
// Older saves (or hand-edited/broken ones) must never crash the town. Every
// restored agent and area gets safe defaults, and anything unusable is dropped
// or rebuilt rather than trusted.
function normAgents(list) {
  const roles = new Set(ROLES.map(r => r.id));
  const out = [];
  (Array.isArray(list) ? list : []).forEach(a => {
    if (!a || typeof a !== 'object' || !a.id) return;
    out.push({
      ...a,
      name: String(a.name || 'Villager'),
      roleId: roles.has(a.roleId) ? a.roleId : 'creator',
      emoji: a.emoji || roleOf(a.roleId).emoji,
      status: ['idle', 'working', 'messaging', 'resting'].includes(a.status) ? a.status : 'idle',
      currentTask: a.currentTask ?? null,
      posts: Number.isFinite(a.posts) ? a.posts : 0,
      views: Number.isFinite(a.views) ? a.views : 0,
      tokens: Number.isFinite(a.tokens) ? a.tokens : 0,
      earned: Number.isFinite(a.earned) ? a.earned : 0,
      mood: Number.isFinite(a.mood) ? Math.max(0, Math.min(100, a.mood)) : 70,
      x: Number.isFinite(a.x) ? a.x : 50,
      y: Number.isFinite(a.y) ? a.y : 46,
      tools: normGrantMap(a.tools),
      // Model Testing Centre: approved/pending gateway model assignment.
      // null unless the user has saved one — existing assignments are never changed automatically.
      modelAssignment: normModelAssignment(a.modelAssignment),
    });
  });
  return out;
}
function normAreas(list, agents) {
  const ids = new Set(agents.map(a => a.id));
  const out = [];
  (Array.isArray(list) ? list : []).forEach(ar => {
    if (!ar || typeof ar !== 'object') return;
    const memberIds = [...new Set((Array.isArray(ar.memberIds) ? ar.memberIds : []).filter(id => ids.has(id)))];
    out.push({
      ...ar,
      id: String(ar.id || `area-${out.length}`),
      name: String(ar.name || 'New Lane').slice(0, 40) || 'New Lane',
      task: typeof ar.task === 'string' ? ar.task : '',
      memberIds,
      leaderId: memberIds.includes(ar.leaderId) ? ar.leaderId : (memberIds[0] || null),
      note: typeof ar.note === 'string' ? ar.note : '',
      reports: Array.isArray(ar.reports) ? ar.reports.filter(r => r && typeof r.text === 'string') : [],
      lastReportAt: ar.lastReportAt ?? null,
      cx: Number.isFinite(ar.cx) ? ar.cx : 50,
      cy: Number.isFinite(ar.cy) ? ar.cy : 46,
    });
  });
  // Empty areas are kept: “Add Area” creates an area before any house moves in.
  return out;
}

function freshState() {
  // The dashboard village holds the Side Hustle crew's houses: the bigger
  // Manager house plus the three sub-agents (Researcher, Editor, Poster) in
  // “Side Hustle HQ”. Sub-agents report to the Manager; the Manager reports to the Town Hall.
  const agents = makeCrewAgents();
  const areas = [makeCrewArea()];
  return {
    crewHomes: true, crewManagerHome: true,
    day: 1, hour: 9, running: true, sleeping: false, sleepLeft: 0,
    tokenBudget: 100000, tokensLeft: 100000, tokensUsed: 0,
    balance: 0, revenue: 0, spent: 0, adBudget: 100, adSpent: 0, cardLimit: 200,
    views: 0, posts: 0, shirts: 0, shirtSales: 0,
    goal: 1000, autonomy: 70, // % of actions agents choose themselves
    agents, areas, feed: [], shirtsList: [], ledger: [], xfers: [],
    townName: 'Pixelton',
    brainLog: [],
    // Shared tool library (Phase 1): custom tool defs + overrides, per-call
    // execution log, calls waiting for approval, and the local publish queue.
    toolRegistry: { overrides: {}, custom: [], runner: [], runnerInfo: null },
    toolLog: [], toolPending: [], publishQueue: [],
    // Model Testing Centre: benchmark runs (real and simulated) saved on this device.
    modelLab: { runs: [] },
    // Agent runtime (Phase 2): central usage tracking — totals, per-agent
    // budget cycles / lifetime, per-model counts and a bounded run log.
    modelUsage: emptyModelUsage(),
    // Islamic Channel Studio (Phase 4): projects, sources, QC and Buffer records.
    channel: emptyChannelState(),
  };
}

function loadState() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return freshState();
    const s = JSON.parse(raw);
    if (!s || !Array.isArray(s.agents) || s.agents.length === 0) return freshState();
    // Restore any remembered keys, then wipe keys from the persisted copy so
    // non-remembered keys live only in memory for this tab (see save effect).
    const savedKeys = {};
    try { Object.entries(JSON.parse(sessionStorage.getItem('ai-village-keys') || '{}')).forEach(([id, cfg]) => { savedKeys[id] = cfg; }); } catch {}
    s.agents = normAgents(s.agents).map(a => {
      const cfg = savedKeys[a.id] || (a.cfg?.remember ? a.cfg : null);
      return { live: false, cfg: null, lastOutput: null, ...a, cfg: cfg ? { ...cfg } : null, live: !!cfg && (cfg.provider === 'demo' || cfg.provider === 'ollama' || !!(cfg.apiKey || '').trim()) ? !!a.live : false };
    });
    if (!s.agents.length) return freshState();
    // Old untouched starter village (the 9 role villagers) moves over to the
    // crew houses once; towns the user customised are left as they are.
    if (!s.crewHomes && s.agents.every(a => STARTER_IDS.includes(a.id))) {
      s.agents = makeCrewAgents();
      s.areas = [makeCrewArea()];
      s.crewHomes = true;
    }
    // Areas: keep every saved area (even empty ones made with “Add Area”);
    // only build areas when none exist, and tuck any house without an area
    // into its own area or the first one.
    s.areas = normAreas(s.areas, s.agents);
    if (!s.areas.length) {
      const { areas, agentArea } = buildAreas(s.agents, null);
      s.areas = areas;
      s.agents = s.agents.map(a => ({ ...a, areaId: agentArea[a.id] || a.areaId }));
    }
    const covered = new Set(s.areas.flatMap(ar => ar.memberIds));
    s.agents.forEach(a => {
      if (covered.has(a.id)) return;
      const target = s.areas.find(ar => ar.id === a.areaId) || s.areas[0];
      target.memberIds.push(a.id);
      if (!target.leaderId) target.leaderId = a.id;
      covered.add(a.id);
    });
    // make sure every agent points at an area that actually contains them
    s.agents = s.agents.map(a => {
      const ar = s.areas.find(x => x.memberIds.includes(a.id));
      return { ...a, areaId: ar ? ar.id : (s.areas[0]?.id || null) };
    });
    // Saves made after the crew-houses switch but before the Manager had a
    // house hold exactly the 3 sub-agent houses — add the bigger Manager house
    // once (it becomes the area leader, so reports go sub-agents → Manager → Hall).
    const CREW3 = ['crew-researcher', 'crew-editor', 'crew-poster'];
    if (s.crewHomes && !s.crewManagerHome && s.agents.length === 3 && CREW3.every(id => s.agents.some(a => a.id === id))) {
      const mgr = makeCrewAgents().find(a => a.id === 'crew-manager');
      s.agents = [mgr, ...s.agents];
      const ar = s.areas.find(x => x.id === CREW_AREA.id);
      if (ar) { ar.memberIds = ['crew-manager', ...(ar.memberIds || []).filter(id => id !== 'crew-manager')]; ar.leaderId = 'crew-manager'; }
      s.crewManagerHome = true;
    }
    // basic numeric guards (older saves may miss fields added later)
    ['tokensLeft', 'tokenBudget', 'tokensUsed', 'day', 'hour', 'revenue', 'goal', 'adSpent', 'adBudget', 'cardLimit', 'views', 'posts', 'shirtSales', 'autonomy'].forEach(k => {
      if (!Number.isFinite(s[k])) s[k] = freshState()[k];
    });
    // Timestamps are real clock time now; relabel old simulated “Day N · HH:00” ones
    s.feed = Array.isArray(s.feed) ? s.feed.filter(f => f && typeof f.text === 'string').map(f => (FAKE_STAMP.test(String(f.t || '')) ? { ...f, t: 'earlier' } : f)) : [];
    s.ledger = Array.isArray(s.ledger) ? s.ledger.filter(x => x && typeof x.text === 'string').map(x => (FAKE_STAMP.test(String(x.stamp || '')) ? { ...x, stamp: 'earlier' } : x)) : [];
    if (Array.isArray(s.areas)) s.areas = s.areas.map(ar => ({
      ...ar,
      lastReportAt: FAKE_STAMP.test(String(ar.lastReportAt || '')) ? 'earlier' : ar.lastReportAt,
      reports: Array.isArray(ar.reports) ? ar.reports.map(r => (r && FAKE_STAMP.test(String(r.stamp || '')) ? { ...r, stamp: 'earlier' } : r)) : [],
    }));
    s.xfers = Array.isArray(s.xfers) ? s.xfers.filter(x => x && x.from) : [];
    s.shirtsList = Array.isArray(s.shirtsList) ? s.shirtsList.filter(x => x && x.quote) : [];
    s.ledger = Array.isArray(s.ledger) ? s.ledger.filter(x => x && x.text) : [];
    // Shared tool library: old saves simply get an empty registry, log and queue
    s.toolRegistry = normToolRegistry(s.toolRegistry);
    // Runner tools are per-visit: the app fetches a fresh catalog from GET /api/tools.
    s.toolRegistry.runner = [];
    s.toolRegistry.runnerInfo = null;
    s.toolLog = normToolLog(s.toolLog);
    s.toolPending = normToolPending(s.toolPending);
    s.publishQueue = normQueue(s.publishQueue);
    // Model Testing Centre: old saves get an empty history
    s.modelLab = normModelLab(s.modelLab);
    // Agent runtime usage: old saves get empty, corrupt counters are zeroed
    s.modelUsage = normModelUsage(s.modelUsage);
    // Phase 4 channel studio: older saves get an empty (safe) state
    s.channel = normChannelState(s.channel);
    return { ...freshState(), ...s, running: true, sleeping: false };
  } catch { return freshState(); }
}

// house positions: cluster by area (houses on one doorstep), areas spread
// around the Town Hall on a golden-angle spiral — everything stays inside the
// grey dotted circle drawn on the map (centre 50,43 · radius 33.5 SVG units).
// Real clock stamp for the feed / reports / ledger (NOT the simulated day-hour):
// “2027-01-02 11:42” in the viewer’s local time. Sorts chronologically as text.
const FAKE_STAMP = /^Day \d+/;
function realStamp(ms = Date.now()) {
  const d = new Date(ms), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
export const MAP_CIRCLE = { cx: 50, cy: 43, r: 33.5 };
const HOUSE_LIMIT = 28.5; // furthest a house anchor may sit from the circle centre
// screen position of a house anchor (agent y is drawn at y * 0.78 + 8)
const screenY = (y) => y * 0.78 + 8;
const agentY = (sy) => (sy - 8) / 0.78;
function clampToCircle(sx, sy, limit) {
  const dx = sx - MAP_CIRCLE.cx, dy = sy - MAP_CIRCLE.cy;
  const d = Math.hypot(dx, dy);
  if (d <= limit) return [sx, sy];
  const k = limit / d;
  return [MAP_CIRCLE.cx + dx * k, MAP_CIRCLE.cy + dy * k];
}
// doorstep offsets (screen units) for 1..4+ houses around an area centre
const DOORSTEP = [[0, 0], [[-4.6, 0], [4.6, 0]], [[0, -3.1], [-4.7, 2.2], [4.7, 2.2]], [[-5.6, -4.6], [5.6, -4.6], [-5.6, 5.0], [5.6, 5.0]]];
function doorstep(n, mi) {
  if (n === 1) return DOORSTEP[0];
  if (n <= 4) return DOORSTEP[n - 1][mi] || [0, 0];
  const ang = mi * (2 * Math.PI / n) - Math.PI / 2;
  return [5.6 * Math.cos(ang), 3.4 * Math.sin(ang)];
}

function layout(agents, areas) {
  const byId = new Map(agents.map(a => [a.id, a]));
  const list = areas && areas.length ? areas : null;
  if (!list) {
    const order = ['bank', 'manager', 'research', 'writer', 'creator', 'merch', 'ads'];
    const sorted = [...agents].sort((a, b) => order.indexOf(a.roleId) - order.indexOf(b.roleId));
    const n = sorted.length;
    sorted.forEach((a, i) => {
      const theta = (i * 137.508 + 90) * Math.PI / 180;
      const r = n === 1 ? 19 : 9 + 13 * Math.sqrt((i + 0.5) / n);
      const [sx, sy] = clampToCircle(MAP_CIRCLE.cx + r * Math.cos(theta), MAP_CIRCLE.cy + r * Math.sin(theta), HOUSE_LIMIT);
      a.x = sx; a.y = agentY(sy);
    });
    return agents;
  }
  const n = list.length;
  list.forEach((area, ai) => {
    // keep every area clear of the Town Hall at the centre; first area sits below it
    const theta = (ai * 137.508 + 90) * Math.PI / 180;
    const r = n === 1 ? 19 : 10 + 12 * Math.sqrt((ai + 0.5) / n);
    const [acx, acy] = clampToCircle(MAP_CIRCLE.cx + r * Math.cos(theta), MAP_CIRCLE.cy + r * Math.sin(theta), 20.5);
    area.cx = acx; area.cy = acy;
    // place members tightly around the area centre (doorstep cluster)
    const members = (area.memberIds || []).map(id => byId.get(id)).filter(Boolean);
    members.forEach((a, mi) => {
      const [dx, dy] = doorstep(members.length, mi);
      const [sx, sy] = clampToCircle(acx + dx, acy + dy, HOUSE_LIMIT);
      a.x = sx; a.y = agentY(sy);
    });
  });
  // houses that sit in no area (shouldn't happen) still go inside the circle
  agents.forEach(a => {
    if (Number.isFinite(a.x) && Number.isFinite(a.y) && Math.hypot(a.x - MAP_CIRCLE.cx, screenY(a.y) - MAP_CIRCLE.cy) <= HOUSE_LIMIT + 0.01) return;
    const [sx, sy] = clampToCircle(Number.isFinite(a.x) ? a.x : MAP_CIRCLE.cx, Number.isFinite(a.y) ? screenY(a.y) : MAP_CIRCLE.cy, HOUSE_LIMIT);
    a.x = sx; a.y = agentY(sy);
  });
  return agents;
}

// Re-run layout on a town copy (areas + agents) — returns a new town object.
function relayout(t) {
  const areas = (t.areas || []).map(ar => ({ ...ar, memberIds: [...(ar.memberIds || [])], reports: [...(ar.reports || [])] }));
  const copies = (t.agents || []).map(a => ({ ...a }));
  const laid = layout(copies, areas);
  const byId = new Map(laid.map(a => [a.id, a]));
  return { ...t, areas, agents: (t.agents || []).map(a => { const p = byId.get(a.id); return p ? { ...a, x: p.x, y: p.y } : a; }) };
}

// “Add Area” — a brand-new empty area laid out inside the circle, ready to be
// named, given a task, and filled with houses.
function addArea(t, name) {
  const id = `area-${Date.now()}`;
  const area = {
    id, name: String(name || '').trim().slice(0, 32) || 'New Area', task: '',
    memberIds: [], leaderId: null, note: '', reports: [], lastReportAt: null, cx: 50, cy: 43,
  };
  return { town: relayout({ ...t, areas: [...(t.areas || []), area] }), areaId: id };
}

// Add a newly created villager to the town. Their `areaId` picks where they
// live: an existing area id (moved into that area, whatever its size), 'new'
// (start a brand-new lane), or empty/'auto' (join the smallest area under 3
// houses, otherwise start a new lane). Pure — returns a new town object.
function placeNewAgent(t, agent) {
  const areas = (t.areas || []).map(ar => ({ ...ar, memberIds: [...(ar.memberIds || [])] }));
  const newArea = () => ({
    id: `area-${Date.now()}`, name: 'New Lane', task: `${roleOf(agent.roleId).name} work`,
    memberIds: [], leaderId: agent.id, note: '', reports: [], lastReportAt: null,
  });
  const want = agent.areaId;
  let target = null;
  if (want === 'new') { target = newArea(); areas.push(target); }
  else if (want && want !== 'auto') target = areas.find(ar => ar.id === want) || null;
  if (!target) {
    target = [...areas].sort((x, y) => x.memberIds.length - y.memberIds.length)[0];
    if (!target) { target = newArea(); areas.push(target); }
  }
  target.memberIds.push(agent.id);
  if (!target.leaderId || !target.memberIds.includes(target.leaderId)) target.leaderId = target.memberIds[0];
  const withAgent = [...t.agents, { ...agent, areaId: target.id }];
  const laid = layout(withAgent.map(a => ({ ...a })), areas);
  const byId = new Map(laid.map(a => [a.id, a]));
  const agents = withAgent.map(a => { const p = byId.get(a.id); return p ? { ...a, x: p.x, y: p.y } : a; });
  const text = `🏡 <b>${escapeHtmlLite(agent.name)}</b> moved into ${escapeHtmlLite(roleLabel(agent))} · ${escapeHtmlLite(target.name)}${agent.live ? ' — powered by a live AI model 🤖' : ''}.`;
  const feed = [{ id: Date.now() + Math.random(), at: Date.now(), t: realStamp(), text, kind: 'live' }, ...(t.feed || [])];
  return { ...t, agents, areas, feed: feed.slice(0, 60) };
}

export { LS_KEY, rand, pick, roleOf, roleLabel, crewHomeOf, realStamp, brainReady, isDemo, escapeHtmlLite, firstName, normAgents, normAreas, freshState, loadState, layout, relayout, addArea, placeNewAgent };
