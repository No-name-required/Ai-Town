import { ROLES, makeAgents, buildAreas } from './data.js';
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
  return out.filter(a => a.memberIds.length > 0);
}

function freshState() {
  const agents = makeAgents();
  const { areas, agentArea } = buildAreas(agents, null);
  agents.forEach(a => { a.areaId = agentArea[a.id]; });
  return {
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
    // Areas: restore saved ones, otherwise (re)build from current villagers
    s.areas = normAreas(s.areas, s.agents);
    const savedAreas = {};
    s.areas.forEach(ar => { savedAreas[ar.id] = ar; });
    const covered = new Set(s.areas.flatMap(ar => ar.memberIds));
    if (!s.areas.length || s.agents.some(a => !covered.has(a.id))) {
      const { areas, agentArea } = buildAreas(s.agents, Object.keys(savedAreas).length ? savedAreas : null);
      // keep any saved areas the builder didn't recreate (e.g. user-renamed ones)
      s.areas = areas;
      s.agents = s.agents.map(a => ({ ...a, areaId: agentArea[a.id] || a.areaId }));
    }
    // make sure every agent points at an area that actually contains them
    s.agents = s.agents.map(a => {
      const ar = s.areas.find(x => x.memberIds.includes(a.id));
      return { ...a, areaId: ar ? ar.id : (s.areas[0]?.id || null) };
    });
    // basic numeric guards (older saves may miss fields added later)
    ['tokensLeft', 'tokenBudget', 'tokensUsed', 'day', 'hour', 'revenue', 'goal', 'adSpent', 'adBudget', 'cardLimit', 'views', 'posts', 'shirtSales', 'autonomy'].forEach(k => {
      if (!Number.isFinite(s[k])) s[k] = freshState()[k];
    });
    s.feed = Array.isArray(s.feed) ? s.feed.filter(f => f && typeof f.text === 'string') : [];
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

// house positions: cluster by area (2–3 houses on one doorstep), areas spread
// around the island on a golden-angle spiral
function layout(agents, areas) {
  const byId = new Map(agents.map(a => [a.id, a]));
  const list = areas && areas.length ? areas : null;
  if (!list) {
    const order = ['bank', 'manager', 'research', 'writer', 'creator', 'merch', 'ads'];
    const sorted = [...agents].sort((a, b) => order.indexOf(a.roleId) - order.indexOf(b.roleId));
    const n = sorted.length;
    sorted.forEach((a, i) => {
      const theta = i * 137.508 * Math.PI / 180;
      const r = 42 * Math.sqrt((i + 0.5) / n);
      a.x = Math.max(7, Math.min(93, 50 + r * Math.cos(theta) * 0.94));
      a.y = Math.max(13, Math.min(81, 46 + r * 0.74 * Math.sin(theta)));
    });
    return agents;
  }
  const n = list.length;
  list.forEach((area, ai) => {
    const theta = ai * 137.508 * Math.PI / 180 + 0.5;
    // keep every area a clear distance from the Town Hall in the middle
    const r = 15 + 29 * Math.sqrt((ai + 0.5) / n);
    const cx = 50 + r * Math.cos(theta) * 0.94;
    const cy = 46 + r * 0.72 * Math.sin(theta);
    area.cx = Math.max(12, Math.min(88, cx));
    area.cy = Math.max(18, Math.min(76, cy));
    // place members tightly around the area centre (doorstep cluster)
    const members = (area.memberIds || []).map(id => byId.get(id)).filter(Boolean);
    members.forEach((a, mi) => {
      if (members.length === 1) { a.x = area.cx; a.y = area.cy; }
      else {
        const ang = mi * (2 * Math.PI / members.length) - Math.PI / 2;
        a.x = Math.max(6, Math.min(94, area.cx + 4.4 * Math.cos(ang)));
        a.y = Math.max(12, Math.min(82, area.cy + 3.7 * Math.sin(ang)));
      }
    });
  });
  return agents;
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
    target = areas.filter(ar => ar.memberIds.length < 3).sort((x, y) => x.memberIds.length - y.memberIds.length)[0];
    if (!target) { target = newArea(); areas.push(target); }
  }
  target.memberIds.push(agent.id);
  if (!target.leaderId || !target.memberIds.includes(target.leaderId)) target.leaderId = target.memberIds[0];
  const withAgent = [...t.agents, { ...agent, areaId: target.id }];
  const laid = layout(withAgent.map(a => ({ ...a })), areas);
  const byId = new Map(laid.map(a => [a.id, a]));
  const agents = withAgent.map(a => { const p = byId.get(a.id); return p ? { ...a, x: p.x, y: p.y } : a; });
  const text = `🏡 <b>${escapeHtmlLite(agent.name)}</b> moved into ${roleOf(agent.roleId).name} · ${escapeHtmlLite(target.name)}${agent.live ? ' — powered by a live AI model 🤖' : ' (simulated villager — connect a model anytime from their house)'}.`;
  const feed = [{ id: Date.now() + Math.random(), t: `Day ${t.day} · ${t.hour}:00`, text, kind: 'live' }, ...(t.feed || [])];
  return { ...t, agents, areas, feed: feed.slice(0, 60) };
}

export { LS_KEY, rand, pick, roleOf, brainReady, isDemo, escapeHtmlLite, firstName, normAgents, normAreas, freshState, loadState, layout, placeNewAgent };
