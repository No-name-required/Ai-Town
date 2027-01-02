// ── Agent Runtime (Phase 2) ─────────────────────────────────────────────────
// Provider-independent runtime that turns an *approved* model assignment into
// a real agent run:
//
//   approved assignment → primary model (→ backup model on failure)
//     → provider-independent chat call (Model Gateway in the browser, mock in tests)
//       → approved tools only, every call through checkToolCall()
//         → results → Town Hall / Tool Library log + central usage tracking
//
// Rules baked in here:
//   • Nothing is ever auto-assigned. No assignment, or an unapproved draft,
//     means the run refuses with not_assigned / not_approved.
//   • Assignments are plain data on the agent, so models can be changed (and
//     shared between agents) without touching this file. Adding a provider is
//     a gateway/worker change only — the runtime just passes { provider, model }.
//   • No retry storms: one try per model per step; a rate-limited call falls
//     back to the backup once and then surfaces the provider's real error and
//     retryAfter. Nothing is retried in a loop.
//   • Budgets count REAL calls only, per agent, per budget cycle. Mock runs are
//     tracked separately and are always marked simulated:true.
//   • Every tool request goes through checkToolCall(): auto → runs, ask →
//     pending approval queue, deny/ungranted → refused and logged. Only
//     granted, enabled, runnable tools are ever offered to a model — browser-JS
//     tools, plus runner tools (HTTP / MCP) when the Worker's tool runner
//     currently offers them (Phase 3A).
//   • Pure state transitions: runAgentTask() returns the tool log entries,
//     pending calls, drafts and usage record it produced; applyRuntimeChanges()
//     merges them into the latest town without clobbering simulation ticks.

import { realStamp } from './store.js';
import { checkToolCall, executeToolCall, makeLogEntry, appendToolLog, addPendingCall, appendDraft, getTool as getRegistryTool } from './tools.js';
import { extractMessage, extractUsage, normModelAssignment, MOCK_TOOL_NAME, MOCK_TOOL_DEF, mockToolResult } from './bench.js';

export const MAX_USAGE_LOG = 80;
export const MAX_BY_MODEL = 60;
export const MAX_STEPS = 6;
export const DEFAULT_MAX_TOKENS = 700;

const clip = (s, n = 300) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const n0 = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
const uid = (p) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

// ── model chain (data only — never reads agent logic) ───────────────────────
const refKey = (r) => (r ? `${r.provider || 'openrouter'}::${r.modelId || ''}` : '');
const modelKey = (provider, modelId) => `${provider || 'openrouter'}::${modelId || ''}`;

// Resolve the approved primary → backup chain. Duplicate refs are skipped so
// a backup that is the same model never causes a second identical call.
export function resolveModelChain(agent) {
  const a = normModelAssignment(agent?.modelAssignment);
  if (!a || (!a.primary && !a.backup)) {
    return { ok: false, code: 'not_assigned', message: 'No model assignment exists for this agent yet — review and approve one in Agent assignments first.' };
  }
  if (!a.approved) {
    return { ok: false, code: 'not_approved', message: 'This model assignment is still a draft — approve it before running.' };
  }
  const chain = [];
  if (a.primary) chain.push({ ...a.primary, role: 'primary' });
  if (a.backup && refKey(a.backup) !== refKey(a.primary)) chain.push({ ...a.backup, role: 'backup' });
  if (!chain.length) return { ok: false, code: 'not_assigned', message: 'No usable model in this agent’s assignment.' };
  return { ok: true, chain, assignment: a };
}

// ── central usage tracking ──────────────────────────────────────────────────
const emptyStat = () => ({ runs: 0, calls: 0, okCalls: 0, failedCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0, costUnknownCalls: 0 });
const emptyMini = () => ({ calls: 0, okCalls: 0, failedCalls: 0, totalTokens: 0, costUsd: 0 });

function normStat(s) {
  const o = emptyStat();
  if (!s || typeof s !== 'object') return o;
  for (const k of Object.keys(o)) o[k] = k === 'costUsd' ? (Number.isFinite(Number(s[k])) ? Math.max(0, Number(s[k])) : 0) : Math.round(n0(s[k]));
  return o;
}
function normMini(s) {
  const o = emptyMini();
  if (!s || typeof s !== 'object') return o;
  o.calls = Math.round(n0(s.calls)); o.okCalls = Math.round(n0(s.okCalls)); o.failedCalls = Math.round(n0(s.failedCalls));
  o.totalTokens = Math.round(n0(s.totalTokens)); o.costUsd = Number.isFinite(Number(s.costUsd)) ? Math.max(0, Number(s.costUsd)) : 0;
  return o;
}
const addStat = (dst, src) => { for (const k of Object.keys(dst)) dst[k] += src[k] || 0; return dst; };

export function emptyModelUsage() {
  return { version: 1, totals: { real: emptyStat(), mock: emptyStat() }, agents: {}, log: [] };
}

export function normModelUsage(u) {
  const out = emptyModelUsage();
  if (!u || typeof u !== 'object') return out;
  out.totals.real = normStat(u.totals?.real);
  out.totals.mock = normStat(u.totals?.mock);
  let n = 0;
  for (const [id, a] of Object.entries(u.agents && typeof u.agents === 'object' ? u.agents : {})) {
    if (n++ >= 500) break;
    if (!a || typeof a !== 'object' || !id) continue;
    const byModel = {};
    let m = 0;
    for (const [k, v] of Object.entries(a.byModel && typeof a.byModel === 'object' ? a.byModel : {})) {
      if (m++ >= MAX_BY_MODEL) break;
      if (!v || typeof v !== 'object') continue;
      byModel[k] = { provider: String(v.provider || 'openrouter').slice(0, 40), modelId: String(v.modelId || '').slice(0, 200), name: String(v.name || v.modelId || '').slice(0, 120), real: normMini(v.real), mock: normMini(v.mock) };
    }
    out.agents[id] = {
      cycle: normStat(a.cycle), cycleSince: Number(a.cycleSince) || null,
      lifetime: normStat(a.lifetime), mock: normStat(a.mock),
      byModel,
      lastRunAt: Number(a.lastRunAt) || null,
      lastStatus: typeof a.lastStatus === 'string' ? a.lastStatus.slice(0, 40) : null,
      lastSource: a.lastSource === 'real' ? 'real' : (a.lastSource === 'mock' ? 'mock' : null),
    };
  }
  const seen = new Set();
  out.log = (Array.isArray(u.log) ? u.log : []).filter((e) => e && typeof e === 'object' && e.id && !seen.has(e.id) && (seen.add(e.id), true)).slice(0, MAX_USAGE_LOG).map((e) => ({
    id: String(e.id), at: Number(e.at) || 0, agentId: String(e.agentId || ''), agentName: String(e.agentName || '').slice(0, 80), task: clip(e.task, 160),
    source: e.source === 'real' ? 'real' : 'mock', simulated: e.source !== 'real',
    status: String(e.status || 'error').slice(0, 40), provider: String(e.provider || '').slice(0, 40), modelId: String(e.modelId || '').slice(0, 200), modelName: String(e.modelName || '').slice(0, 120),
    calls: Math.round(n0(e.calls)), okCalls: Math.round(n0(e.okCalls)), totalTokens: Math.round(n0(e.totalTokens)),
    promptTokens: Math.round(n0(e.promptTokens)), completionTokens: Math.round(n0(e.completionTokens)), costUsd: Number.isFinite(Number(e.costUsd)) ? Math.max(0, Number(e.costUsd)) : null,
    tools: Array.isArray(e.tools) ? e.tools.slice(0, 12).map((t) => ({ toolId: String(t?.toolId || ''), status: String(t?.status || '') })) : [],
    error: e.error ? clip(e.error, 300) : null, retryAfter: Number.isFinite(Number(e.retryAfter)) ? Number(e.retryAfter) : null, ms: Math.round(n0(e.ms)),
  }));
  return out;
}

// Per-agent budget state. usageBudgetTokens 0 = no limit. Budgets only count
// real calls in the current cycle (see resetBudgets to start a new cycle).
export function budgetState(agent, usage) {
  const limit = Math.max(0, Math.round(Number(agent?.modelAssignment?.usageBudgetTokens) || 0));
  const ag = usage?.agents?.[agent?.id] || null;
  const u = normStat(ag?.cycle);
  const used = u.totalTokens;
  const remaining = limit > 0 ? Math.max(0, limit - used) : null;
  return { budget: limit, used, remaining, limited: limit > 0 && remaining <= 0, pct: limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0, cycleSince: ag?.cycleSince || null };
}

// Start a new budget cycle for one agent (id) or all agents (null).
export function resetBudgets(town, agentId = null) {
  const usage = normModelUsage(town?.modelUsage);
  const now = Date.now();
  const agents = { ...usage.agents };
  for (const id of Object.keys(agents)) {
    if (agentId && id !== agentId) continue;
    agents[id] = { ...agents[id], cycle: emptyStat(), cycleSince: now };
  }
  if (agentId && !agents[agentId]) agents[agentId] = { cycle: emptyStat(), cycleSince: now, lifetime: emptyStat(), mock: emptyStat(), byModel: {}, lastRunAt: null, lastStatus: null, lastSource: null };
  return { ...town, modelUsage: { ...usage, agents } };
}

// Record one finished run into the usage structure (pure, returns a new one).
export function recordUsage(usage, rec) {
  const u = normModelUsage(usage);
  const src = rec.source === 'real' ? 'real' : 'mock';
  const sim = { ...emptyStat() };
  sim.runs = 1; sim.calls = rec.calls || 0; sim.okCalls = rec.okCalls || 0; sim.failedCalls = Math.max(0, (rec.calls || 0) - (rec.okCalls || 0));
  sim.promptTokens = rec.usage?.promptTokens || 0; sim.completionTokens = rec.usage?.completionTokens || 0; sim.totalTokens = rec.usage?.totalTokens || 0;
  sim.costUsd = rec.usage?.costKnown ? (rec.usage.costUsd || 0) : 0;
  sim.costUnknownCalls = rec.okCalls > 0 && !rec.usage?.costKnown ? rec.okCalls : 0;

  addStat(u.totals[src], sim);

  const now = rec.at || Date.now();
  const prev = u.agents[rec.agentId] || { cycle: emptyStat(), cycleSince: now, lifetime: emptyStat(), mock: emptyStat(), byModel: {}, lastRunAt: null, lastStatus: null, lastSource: null };
  const ag = { ...prev, cycle: { ...prev.cycle }, lifetime: { ...prev.lifetime }, mock: { ...prev.mock }, byModel: { ...(prev.byModel || {}) } };
  if (!ag.cycleSince) ag.cycleSince = now;
  addStat(ag.lifetime, sim);
  if (src === 'real') addStat(ag.cycle, sim); else addStat(ag.mock, sim);
  if (rec.model?.modelId) {
    const k = modelKey(rec.model.provider, rec.model.modelId);
    const bm = ag.byModel[k] || { provider: rec.model.provider || 'openrouter', modelId: rec.model.modelId, name: rec.model.name || rec.model.modelId, real: emptyMini(), mock: emptyMini() };
    const mini = { ...bm[src] };
    mini.calls += sim.calls; mini.okCalls += sim.okCalls; mini.failedCalls += sim.failedCalls; mini.totalTokens += sim.totalTokens; mini.costUsd += sim.calls > 0 ? sim.costUsd : 0;
    ag.byModel[k] = { ...bm, [src]: mini };
    const keys = Object.keys(ag.byModel);
    if (keys.length > MAX_BY_MODEL) delete ag.byModel[keys[0]];
  }
  ag.lastRunAt = now; ag.lastStatus = rec.status || null; ag.lastSource = src;
  u.agents[rec.agentId] = ag;

  const logEntry = {
    id: rec.id || uid('use'), at: now, agentId: rec.agentId, agentName: rec.agentName || '', task: clip(rec.task, 160),
    source: src, simulated: src !== 'real', status: rec.status, provider: rec.model?.provider || '', modelId: rec.model?.modelId || '', modelName: rec.model?.name || '',
    calls: sim.calls, okCalls: sim.okCalls, totalTokens: sim.totalTokens, promptTokens: sim.promptTokens, completionTokens: sim.completionTokens,
    costUsd: rec.usage?.costKnown ? (rec.usage.costUsd || 0) : null,
    tools: (rec.toolCalls || []).map((t) => ({ toolId: t.toolId, status: t.status })),
    error: rec.error || null, retryAfter: Number.isFinite(Number(rec.retryAfter)) ? Number(rec.retryAfter) : null, ms: rec.ms || 0,
  };
  u.log = [logEntry, ...u.log].slice(0, MAX_USAGE_LOG);
  return u;
}

// ── tools offered to the model ──────────────────────────────────────────────
// Only granted + enabled + runnable tools are offered: browser-js tools, and
// runner tools (HTTP / MCP) that the Worker's tool runner currently lists (they
// carry a handler that calls /api/tools/run). 'auto' tools run immediately,
// 'ask' tools go to the Approvals queue, 'deny' tools are hidden — runner and
// browser tools alike.
// Provider APIs need simple function names, so "text.stats" → "text_stats";
// nameToId maps the model's reply back to the real tool ID.
export function toolNameFor(toolId) {
  return String(toolId || '').replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+/, '').slice(0, 64) || 'tool';
}

function buildOfferedTools(town, agent, getTool) {
  const offered = [];
  const nameToId = new Map();
  const used = new Set();
  for (const [toolId, grant] of Object.entries(agent?.tools || {})) {
    if (offered.length >= 16) break; // the Model Gateway accepts at most 16 tools
    if (!grant || grant.enabled !== true) continue;
    const tool = getTool(town, toolId);
    if (!tool || tool.enabled === false || typeof tool.run !== 'function') continue;
    const mode = grant.mode && grant.mode !== 'default' ? grant.mode : tool.approval;
    if (mode !== 'auto' && mode !== 'ask') continue;
    let name = toolNameFor(toolId);
    for (let i = 2; used.has(name); i++) name = `${toolNameFor(toolId).slice(0, 58)}_${i}`;
    used.add(name);
    nameToId.set(name, toolId);
    const props = tool.inputSchema?.properties && typeof tool.inputSchema.properties === 'object' ? tool.inputSchema.properties : {};
    const parameters = {
      type: 'object',
      properties: Object.fromEntries(Object.entries(props).slice(0, 20).map(([k, v]) => [k, { type: String(v?.type || 'string'), description: clip(v?.description || '', 200), ...(Array.isArray(v?.enum) ? { enum: v.enum.slice(0, 20) } : {}) }])),
      ...(Array.isArray(tool.inputSchema?.required) && tool.inputSchema.required.length ? { required: tool.inputSchema.required.slice(0, 20) } : {}),
    };
    offered.push({
      type: 'function',
      function: {
        name,
        description: clip(`${tool.description || tool.name || toolId}${mode === 'ask' ? ' (requires the user’s approval — it will NOT run until approved)' : ''}`, 500),
        parameters,
      },
    });
  }
  return { offered, nameToId };
}

// Keep the conversation within the Model Gateway's 24-message limit: always
// keep the system + task messages, drop the oldest complete tool round first.
function fitMessages(messages, max = 22) {
  if (messages.length <= max) return messages;
  const head = messages.slice(0, 2);
  let rest = messages.slice(2);
  while (head.length + rest.length > max) {
    const i = rest.findIndex((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    if (i < 0) break;
    let j = i + 1;
    while (j < rest.length && rest[j].role === 'tool') j++;
    rest = rest.slice(j);
  }
  return [...head, ...rest].slice(-max);
}

// ── the run loop ────────────────────────────────────────────────────────────

function systemPrompt(agent, town, offeredCount) {
  const roleName = agent.roleId ? String(agent.roleId) : 'villager';
  return [
    `You are ${agent.name}, a ${roleName} in the tiny AI village "${town?.townName || 'Pixelton'}" (day ${town?.day ?? 1}, ${town?.hour ?? 9}:00).`,
    'Answer as this villager in plain text: practical, honest, concise (at most about 120 words unless the task asks for more).',
    'Never invent tool results. Only state facts you were given or that a tool returned.',
    offeredCount > 0 ? 'You may call the provided tools when they genuinely help. Tools marked as requiring approval will NOT run until the user approves them.' : 'No tools are available for this task — answer directly.',
  ].join(' ');
}

/**
 * Run one task as one agent.
 *
 * Required: town (snapshot), agentId, task, callChat
 *   callChat(payload) → { ok:true, data, ms } | { ok:false, error:{ code, message, status, retryAfter }, ms }
 *   Use gatewayChat() in the browser; a fake function in tests (responses are MOCK).
 * Optional: source = 'real' | 'mock' (mock never touches budgets), signal,
 *   maxSteps, maxTokens, system, getTool / listTools (injectable for tests),
 *   onEvent(evt).
 *
 * Returns { ...summary, logEntries, pendingCalls, drafts } where the last three
 * are the state changes to apply with applyRuntimeChanges(town, result).
 */
export async function runAgentTask(opts = {}) {
  const { town, agentId, task, callChat, getTool, listTools, signal, maxSteps = MAX_STEPS, maxTokens = DEFAULT_MAX_TOKENS, onEvent } = opts;
  const source = opts.source === 'mock' ? 'mock' : 'real';
  const simulated = source === 'mock';
  const startedAt = Date.now();
  const agent = (town?.agents || []).find((a) => a.id === agentId) || null;
  const emit = (e) => { try { onEvent?.(e); } catch { /* ignore */ } };
  const base = {
    id: uid('run'), at: startedAt, finishedAt: null, agentId: agent?.id || agentId || '', agentName: agent?.name || 'Unknown agent', task: clip(task, 2000),
    source, simulated, model: null, attempts: [], toolCalls: [], errors: [], steps: 0, text: '',
    calls: 0, okCalls: 0, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0, costKnown: false },
    retryAfter: null, ms: 0, logEntries: [], pendingCalls: [], drafts: [],
  };
  const done = (extra) => {
    const res = { ...base, ...extra, finishedAt: Date.now(), ms: Date.now() - startedAt };
    emit({ type: 'finished', result: res });
    return res;
  };
  const record = (extra) => {
    // Fill in the fields recordUsage() reads: the model that actually answered
    // (or the first one tried) and the first error message, if any.
    const res = done(extra);
    if (!res.model) {
      const a = res.attempts?.find((x) => x.ok) || res.attempts?.[0] || null;
      res.model = a ? { provider: a.provider, modelId: a.modelId, name: a.modelName, role: a.role } : null;
    }
    res.error = res.errors?.[0]?.message || null;
    return res;
  };

  if (!agent) return record({ status: 'error', errors: [{ code: 'unknown_agent', message: 'That agent does not exist in this town.' }] });
  if (typeof callChat !== 'function') return record({ status: 'error', errors: [{ code: 'no_runner', message: 'No model caller was provided.' }] });

  // 1) Approved assignment only — never auto-assign.
  const chainRes = resolveModelChain(agent);
  if (!chainRes.ok) return record({ status: chainRes.code, errors: [{ code: chainRes.code, message: chainRes.message }] });
  const chain = chainRes.chain;

  // 2) Budget (real runs only). 0 = unlimited.
  const usageBefore = normModelUsage(town?.modelUsage);
  const budgetBefore = budgetState(agent, usageBefore);
  const budgeted = source === 'real' && budgetBefore.budget > 0;
  let remainingBudget = budgetBefore.remaining;
  if (source === 'real' && budgetBefore.limited) {
    return record({ status: 'budget_exhausted', errors: [{ code: 'budget_exhausted', message: `Usage budget reached (${budgetBefore.used.toLocaleString()} / ${budgetBefore.budget.toLocaleString()} tokens this cycle). Raise the budget or reset the cycle.` }] });
  }

  // 3) Offer only granted, enabled, runnable tools (browser-js, or runner tools the Worker currently offers).
  const lookup = typeof getTool === 'function' ? getTool : (t, id) => getRegistryTool(t, id) || (listTools ? listTools(t).find((x) => x.id === id) : null) || null;
  const { offered, nameToId } = buildOfferedTools(town, agent, lookup);

  // 4) Conversation state.
  const messages = [
    { role: 'system', content: opts.system || systemPrompt(agent, town, offered.length) },
    { role: 'user', content: String(task ?? '').slice(0, 8000) },
  ];
  const helperFns = {
    queueDraft: async (draft) => { const id = uid('draft'); base.drafts.push({ id, ...draft, at: Date.now() }); return { id, queueLength: base.drafts.length }; },
    now: () => new Date().toISOString(),
  };

  let totalPrompt = 0, totalCompletion = 0, totalTokens = 0, totalCost = 0, costKnown = true, anyCost = false;
  let finalText = '';
  let stoppedForBudget = false;
  let step = 0;

  while (step < maxSteps) {
    if (signal?.aborted) return record({ status: 'cancelled', errors: [{ code: 'cancelled', message: 'Run cancelled.' }], model: base.model });

    // Budget check before every model call (real only).
    let capTokens = Math.max(16, Math.round(Number(maxTokens) || DEFAULT_MAX_TOKENS));
    if (budgeted) {
      const rem = Math.max(0, budgetBefore.budget - (budgetBefore.used + totalTokens));
      if (rem <= 0) { stoppedForBudget = true; break; }
      capTokens = Math.max(1, Math.min(capTokens, rem));
    }

    // Try primary, then backup (once each, no retry loop).
    const payloadBase = {
      messages: fitMessages(messages, 22).map((m) => ({ ...m })),
      temperature: 0.2,
      max_tokens: capTokens,
      ...(offered.length ? { tools: offered, tool_choice: 'auto' } : {}),
    };
    let winner = null, lastErr = null;
    for (const ref of chain) {
      if (signal?.aborted) return record({ status: 'cancelled', errors: [{ code: 'cancelled', message: 'Run cancelled.' }], model: base.model });
      emit({ type: 'attempt', role: ref.role, modelId: ref.modelId });
      let res;
      const t0 = Date.now();
      try { res = await callChat({ provider: ref.provider || 'openrouter', model: ref.modelId, ...payloadBase }); }
      catch (e) { res = { ok: false, error: { code: 'network', message: e?.message || String(e) } }; }
      const ms = Date.now() - t0;
      if (res && res.ok) {
        const att = { role: ref.role, provider: ref.provider || 'openrouter', modelId: ref.modelId, modelName: ref.name || ref.modelId, ok: true, ms };
        base.attempts.push(att);
        winner = { ref, data: res.data, ms };
        base.calls += 1; base.okCalls += 1;
        base.model = { provider: att.provider, modelId: ref.modelId, name: att.modelName, role: ref.role };
        break;
      }
      const err = res?.error || { code: 'error', message: 'Call failed.' };
      const code = err.code || 'error';
      const att = { role: ref.role, provider: ref.provider || 'openrouter', modelId: ref.modelId, modelName: ref.name || ref.modelId, ok: false, ms, code, message: clip(err.message || 'Call failed.', 300), status: Number(err.status) || null, retryAfter: Number.isFinite(Number(err.retryAfter)) ? Number(err.retryAfter) : null };
      base.attempts.push(att);
      base.calls += 1;
      base.errors.push({ code, message: att.message, modelId: ref.modelId, role: ref.role, status: att.status, retryAfter: att.retryAfter });
      if (att.retryAfter != null && base.retryAfter == null) base.retryAfter = att.retryAfter;
      lastErr = { code, message: att.message, status: att.status, retryAfter: att.retryAfter };
      if (code === 'cancelled' || err.aborted) return record({ status: 'cancelled', errors: base.errors.slice(), model: base.model });
      // Any other failure falls through to the backup model.
    }
    if (!winner) {
      const status = lastErr && (lastErr.code === 'rate_limited' || Number(lastErr.status) === 429) ? 'rate_limited' : 'error';
      return record({ status, errors: base.errors.slice(), model: base.model });
    }

    // Usage of this successful call.
    const u = extractUsage(winner.data);
    totalPrompt += u.prompt_tokens; totalCompletion += u.completion_tokens; totalTokens += u.total_tokens;
    if (u.cost == null) costKnown = false; else { anyCost = true; totalCost += u.cost; }
    base.usage = { promptTokens: totalPrompt, completionTokens: totalCompletion, totalTokens, costUsd: anyCost ? totalCost : 0, costKnown: costKnown && anyCost };
    base.steps = step + 1;

    const msg = extractMessage(winner.data);
    const calls = msg.toolCalls.slice(0, 4);
    if (!calls.length) {
      finalText = msg.content || '';
      break;
    }

    // The model asked for tool(s). Only the final step's text (if any) is kept.
    if (msg.content) finalText = msg.content;
    const normalizedCalls = calls.map((c, i) => {
      const fn = c?.function || {};
      return { id: String(c?.id || `call_${step + 1}_${i + 1}`).slice(0, 80), name: String(fn.name || ''), rawArgs: fn.arguments };
    });
    messages.push({ role: 'assistant', content: msg.content || null, tool_calls: normalizedCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: typeof c.rawArgs === 'string' ? c.rawArgs : JSON.stringify(c.rawArgs ?? {}) } })) });

    for (const c of normalizedCalls) {
      const toolId = nameToId.get(c.name) || c.name;
      let args = {}, badJson = false;
      if (typeof c.rawArgs === 'string') { const s = c.rawArgs.trim(); if (s) { try { args = JSON.parse(s); } catch { badJson = true; } } }
      else if (c.rawArgs && typeof c.rawArgs === 'object') args = c.rawArgs;
      if (!args || typeof args !== 'object' || Array.isArray(args)) { args = {}; badJson = true; }

      const stamp = realStamp();
      const tc = { toolId, modelName: c.name, args, decision: 'deny', status: 'denied', code: null, error: null, ms: null, resultPreview: '' };
      const baseLog = { agentId: agent.id, agentName: agent.name, toolId, toolName: toolId, runtime: 'browser-js', args, stamp };
      const toolMsg = (obj) => ({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(obj).slice(0, 4000) });

      if (badJson) {
        tc.code = 'invalid_json'; tc.error = 'The model sent arguments that are not valid JSON.';
        const entry = makeLogEntry({ ...baseLog, status: 'denied', error: `Invalid arguments from the model (not valid JSON).`, mode: null });
        base.logEntries.push(entry);
        base.toolCalls.push(tc);
        emit({ type: 'tool', toolCall: tc });
        messages.push(toolMsg({ ok: false, error: 'Arguments must be a valid JSON object. The tool was NOT run.' }));
        continue;
      }

      const gate = checkToolCall(town, { agentId: agent.id, toolId, args, approved: false });
      if (gate.tool) { baseLog.toolName = gate.tool.name; baseLog.runtime = gate.tool.runtime; }
      if (gate.decision === 'deny') {
        tc.decision = 'deny'; tc.code = gate.code; tc.error = gate.reason;
        const entry = makeLogEntry({ ...baseLog, status: 'denied', error: gate.reason, mode: gate.mode });
        base.logEntries.push(entry);
        base.toolCalls.push(tc);
        emit({ type: 'tool', toolCall: tc });
        messages.push(toolMsg({ ok: false, error: gate.reason, note: 'The tool was NOT run.' }));
        continue;
      }
      if (gate.decision === 'pending') {
        const pend = { id: uid('pend'), at: Date.now(), stamp, agentId: agent.id, agentName: agent.name, toolId, toolName: baseLog.toolName, args };
        base.pendingCalls.push(pend);
        tc.decision = 'pending'; tc.status = 'pending'; tc.code = gate.code;
        base.toolCalls.push(tc);
        emit({ type: 'tool', toolCall: tc });
        messages.push(toolMsg({ ok: false, pending_approval: true, message: 'Waiting for the user to approve this call. It has NOT run yet — do not claim it ran.' }));
        continue;
      }
      // decision === 'run'
      try {
        const { result, ms } = await executeToolCall(gate.tool, args, helperFns);
        tc.decision = 'run'; tc.status = 'ok'; tc.ms = ms;
        const entry = makeLogEntry({ ...baseLog, status: 'ok', ms, result, mode: gate.mode, approvedBy: null });
        tc.resultPreview = entry.resultPreview;
        base.logEntries.push(entry);
        base.toolCalls.push(tc);
        emit({ type: 'tool', toolCall: tc });
        messages.push(toolMsg({ ok: true, result }));
      } catch (e) {
        const errMsg = e?.message || String(e);
        const timedOut = /timed out/i.test(errMsg);
        tc.decision = 'run'; tc.status = timedOut ? 'timeout' : 'error'; tc.code = timedOut ? 'timeout' : 'tool_error'; tc.error = errMsg;
        const entry = makeLogEntry({ ...baseLog, status: timedOut ? 'timeout' : 'error', error: errMsg, mode: gate.mode });
        base.logEntries.push(entry);
        base.toolCalls.push(tc);
        emit({ type: 'tool', toolCall: tc });
        messages.push(toolMsg({ ok: false, error: errMsg }));
      }
    }
    step += 1;
    if (step >= maxSteps) {
      finalText = finalText || 'I reached the tool-step limit before finishing.';
      break;
    }
  }

  // 5) Wrap up.
  if (stoppedForBudget) {
    return record({ status: 'budget_exhausted', text: finalText, errors: base.errors.concat([{ code: 'budget_exhausted', message: 'Usage budget reached during the run — stopped before the next model call.' }]), model: base.model });
  }
  const status = 'done';
  return record({ status, text: finalText, errors: base.errors.slice(), model: base.model });
}

// Merge a finished run into the latest town (pure): tool log entries, pending
// calls, publish-queue drafts and the central usage record.
export function applyRuntimeChanges(town, result) {
  if (!town || !result) return town;
  let t = { ...town };
  for (const entry of result.logEntries || []) t = appendToolLog(t, entry);
  for (const p of result.pendingCalls || []) t = addPendingCall(t, p);
  for (const d of result.drafts || []) t = appendDraft(t, d);
  const usage = normModelUsage(t.modelUsage);
  t = { ...t, modelUsage: recordUsage(usage, { ...result, usage: result.usage || {}, toolCalls: result.toolCalls || [], errors: result.errors || [] }) };
  return t;
}

// ── review-first suggestions (drafts only — never auto-assigned) ───────────
// Build unapproved draft assignments from REAL stored benchmark runs. Agents
// that already have any assignment are left alone. Approval stays manual.
export function draftAssignmentsFromRuns(town) {
  const runs = (town?.modelLab?.runs || []).filter((r) => r && !r.simulated && (r.status === 'done' || r.status === 'done_with_errors') && Number.isFinite(Number(r.overall)) && r.modelId);
  const best = new Map();
  for (const r of runs) {
    const cur = best.get(r.modelId);
    const score = Number(r.overall) + (r.scores?.tool_call != null ? Number(r.scores.tool_call) * 0.01 : 0);
    if (!cur || score > cur.score) best.set(r.modelId, { score, run: r });
  }
  const ranked = [...best.values()].map((b) => b.run).sort((a, b) => (Number(b.overall) - Number(a.overall)) || (Number(b.scores?.tool_call || 0) - Number(a.scores?.tool_call || 0)));
  if (!ranked.length) return [];
  const refOfRun = (r) => ({ provider: r.provider || 'openrouter', modelId: r.modelId, name: r.modelName || r.modelId });
  const now = Date.now();
  const out = [];
  for (const agent of town?.agents || []) {
    if (agent.modelAssignment) continue; // never overwrite existing drafts or approvals
    const hasTools = Object.values(agent.tools || {}).some((g) => g && g.enabled);
    const usable = ranked.filter((r) => !hasTools || r.toolsCapable !== false);
    const list = usable.length ? usable : ranked;
    const primary = list[0];
    const backup = list.find((r) => r.modelId !== primary.modelId) || null;
    const assignment = normModelAssignment({ primary: refOfRun(primary), backup: backup ? refOfRun(backup) : null, usageBudgetTokens: 0, autonomy: null, approved: false, approvedAt: null, updatedAt: now });
    if (assignment) out.push({ agentId: agent.id, assignment });
  }
  return out;
}

// ── simulated responder for the Testing Centre’s “Simulated” runs ───────────
// Deterministic, no network. Every reply says SIMULATED, and the run result is
// marked simulated:true / source:'mock' so it is never counted as a real call.
function mockArgsFromSchema(params, task) {
  const props = params?.properties || {};
  const req = Array.isArray(params?.required) && params.required.length ? params.required : Object.keys(props);
  const out = {};
  for (const k of req.slice(0, 12)) {
    const p = props[k] || {};
    if (Array.isArray(p.enum) && p.enum.length) out[k] = p.enum[0];
    else if (p.type === 'number' || p.type === 'integer') out[k] = 1;
    else if (p.type === 'boolean') out[k] = true;
    else if (p.type === 'array') out[k] = [];
    else if (p.type === 'object') out[k] = {};
    else out[k] = (task || 'sample text').slice(0, 120);
  }
  return out;
}

// Returns a fake callChat(payload) for runAgentTask({ source:'mock' }).
// Options: callFirstTool — ask for the first offered tool (to demo the tool loop);
//          failPrimary — the primary model pretends to be down so the backup answers.
export function makeMockAgentCallChat(agent, { callFirstTool = false, failPrimary = false } = {}) {
  const primaryId = agent?.modelAssignment?.primary?.modelId || null;
  const name = agent?.name || 'the agent';
  let n = 0;
  return async (payload) => {
    n += 1;
    if (failPrimary && primaryId && payload?.model === primaryId) {
      return errRes('upstream_error', 'SIMULATED primary failure (mock responder) — the backup should answer.', { status: 503 });
    }
    const msgs = payload?.messages || [];
    const last = msgs[msgs.length - 1] || {};
    const task = String(msgs.find((m) => m.role === 'user')?.content || '');
    if (last.role === 'tool') {
      let p = null; try { p = JSON.parse(last.content || 'null'); } catch { /* ignore */ }
      const content = p?.pending_approval
        ? `SIMULATED reply from ${name}: the tool is waiting for the user’s approval and has NOT run. (Mock run — no real model was called.)`
        : p?.ok
          ? `SIMULATED reply from ${name}: the tool returned a result, so I can answer the task from it. (Mock run — no real model was called.)`
          : `SIMULATED reply from ${name}: the tool was not run — ${clip(p?.error || 'unknown reason', 140)}. (Mock run — no real model was called.)`;
      return okRes(okData(content, { prompt: 42, completion: 24, cost: 0 }));
    }
    const tools = Array.isArray(payload?.tools) ? payload.tools : [];
    if (callFirstTool && tools.length && n === 1) {
      const fn = tools[0].function || {};
      return okRes(okData('', { toolCalls: [{ id: `mockcall_${n}`, type: 'function', function: { name: fn.name, arguments: JSON.stringify(mockArgsFromSchema(fn.parameters, task)) } }], prompt: 44, completion: 18, cost: 0 }));
    }
    return okRes(okData(`SIMULATED — ${name}: here is a mock answer to “${clip(task, 100)}”. (Mock run — no real model was called.)`, { prompt: 30 + n * 5, completion: 20 + n * 4, cost: 0 }));
  };
}

// ── mock self-tests (no network, no real model, never touches saved data) ───
const okData = (content, { toolCalls, prompt = 20, completion = 10, cost = null } = {}) => ({
  choices: [{ message: { role: 'assistant', content: content ?? '', ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: toolCalls ? 'tool_calls' : 'stop' }],
  usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, ...(cost != null ? { cost } : {}) },
});
const okRes = (data) => ({ ok: true, data, ms: 4 });
const errRes = (code, message, extra = {}) => ({ ok: false, ms: 3, error: { code, message, status: extra.status ?? null, retryAfter: extra.retryAfter ?? null } });
const toolCallMsg = (name, args, id = 'call_1') => [{ id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } }];

function miniTown(agents, extra = {}) {
  return {
    townName: 'Pixelton', day: 1, hour: 9, agents,
    toolRegistry: { overrides: {}, custom: [] }, toolLog: [], toolPending: [], publishQueue: [],
    modelUsage: emptyModelUsage(), modelLab: { runs: [] }, ...extra,
  };
}
const miniAgent = (id, name, assignment, tools = {}) => ({ id, name, roleId: 'writer', tools, modelAssignment: assignment });
const miniAssign = (primaryId, backupId, extra = {}) => normModelAssignment({
  primary: primaryId ? { provider: 'mockprov', modelId: primaryId, name: primaryId } : null,
  backup: backupId ? { provider: 'mockprov', modelId: backupId, name: backupId } : null,
  approved: true, approvedAt: 1, updatedAt: 1, ...extra,
});
// A harmless custom browser-js tool registered in the test town's own registry,
// so the self-tests exercise the real gate, registry and executor end-to-end.
const MOCK_CUSTOM_DEF = {
  id: 'mock.echo', name: 'Mock echo', icon: '🧪', category: 'Test', runtime: 'browser-js', approval: 'auto',
  description: 'Echo text back (mock self-test tool — changes nothing).',
  inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string', description: 'text to echo' } } },
  code: 'return { echoed: String(args.text), mock: true };',
};
const REG = { overrides: {}, custom: [MOCK_CUSTOM_DEF] };

// Accepts an optional list of scenarios (ids) to run; default = all.
export async function runRuntimeSelfTests(only = null) {
  const cases = [];
  const want = (id) => !only || only.includes(id);
  const add = (id, label, ok, detail) => cases.push({ id, label, ok: !!ok, detail: String(detail ?? ''), simulated: true });

  // 1 — primary succeeds, backup unused
  if (want('primary_ok')) {
    const calls = [];
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', 'p/two'))]);
    const chat = async (pl) => { calls.push(pl); return okRes(okData('Primary answered.', { prompt: 40, completion: 12 })); };
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Say hi', callChat: chat, source: 'mock' });
    const t = applyRuntimeChanges(town, r);
    const ok = r.status === 'done' && r.text === 'Primary answered.' && r.attempts.length === 1 && r.model.modelId === 'p/one' && t.modelUsage.agents.a1.mock.totalTokens === 52 && t.modelUsage.agents.a1.cycle.totalTokens === 0 && t.modelUsage.totals.mock.runs === 1 && t.modelUsage.totals.real.calls === 0;
    add('primary_ok', 'Primary model answers · mock is tracked separately from the budget', ok, `status=${r.status}, attempts=${r.attempts.length}, model=${r.model?.modelId}, mockTokens=${t.modelUsage.agents.a1?.mock.totalTokens}, cycleTokens=${t.modelUsage.agents.a1?.cycle.totalTokens}`);
  }

  // 2 — primary fails → backup answers
  if (want('fallback_ok')) {
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', 'p/two'))]);
    const seen = [];
    const chat = async (pl) => { seen.push(pl.model); return pl.model === 'p/one' ? errRes('upstream_error', 'Primary is down.', { status: 502 }) : okRes(okData('Backup answered.')); };
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Say hi', callChat: chat, source: 'mock' });
    const ok = r.status === 'done' && r.text === 'Backup answered.' && r.attempts.length === 2 && r.attempts[0].ok === false && r.attempts[1].ok === true && r.model.modelId === 'p/two' && r.model.role === 'backup' && r.calls === 2 && r.okCalls === 1 && r.errors.length === 1 && seen.join(',') === 'p/one,p/two';
    add('fallback_ok', 'Primary fails → backup answers', ok, `status=${r.status}, attempts=${r.attempts.map((a) => `${a.role}:${a.ok ? 'ok' : a.code}`).join(' → ')}, text=${JSON.stringify(r.text)}`);
  }

  // 3 — backup identical to primary is skipped (no duplicate call)
  if (want('same_backup_skipped')) {
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', 'p/one'))]);
    let calls = 0;
    const chat = async () => { calls += 1; return errRes('upstream_error', 'Down.', { status: 500 }); };
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Say hi', callChat: chat, source: 'mock' });
    const ok = r.status === 'error' && calls === 1 && r.attempts.length === 1 && r.errors[0].code === 'upstream_error' && r.errors[0].message === 'Down.';
    add('same_backup_skipped', 'Backup identical to primary is skipped', ok, `status=${r.status}, calls=${calls}, attempts=${r.attempts.length}`);
  }

  // 4 — both models rate-limited: no retry storm, provider message + retryAfter preserved
  if (want('rate_limited')) {
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', 'p/two'))]);
    const msg429 = 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day.';
    let calls = 0;
    const chat = async () => { calls += 1; return errRes('rate_limited', msg429, { status: 429, retryAfter: 3600 }); };
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Say hi', callChat: chat, source: 'mock' });
    const ok = r.status === 'rate_limited' && calls === 2 && r.attempts.length === 2 && r.retryAfter === 3600 && r.errors[0].message === msg429 && r.errors[1].message === msg429 && r.okCalls === 0;
    add('rate_limited', 'Rate-limited: one try per model, real message kept, no retry storm', ok, `status=${r.status}, calls=${calls}, retryAfter=${r.retryAfter}`);
  }

  // 5 — unapproved draft refuses
  if (want('not_approved')) {
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', null, { approved: false }))]);
    let calls = 0;
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Say hi', callChat: async () => { calls += 1; return okRes(okData('x')); }, source: 'mock' });
    const ok = r.status === 'not_approved' && calls === 0 && r.calls === 0 && r.errors[0].code === 'not_approved';
    add('not_approved', 'Draft assignment is refused until approved', ok, `status=${r.status}, calls=${calls}`);
  }

  // 6 — no assignment refuses (never auto-assigns)
  if (want('not_assigned')) {
    const town = miniTown([miniAgent('a1', 'Ada', null)]);
    let calls = 0;
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Say hi', callChat: async () => { calls += 1; return okRes(okData('x')); }, source: 'mock' });
    const ok = r.status === 'not_assigned' && calls === 0 && r.errors[0].code === 'not_assigned';
    add('not_assigned', 'No assignment → refused (nothing is auto-assigned)', ok, `status=${r.status}, calls=${calls}`);
  }

  // 7 — budget already used: real run refused; mock run still allowed and not charged
  if (want('budget_exhausted')) {
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', null, { usageBudgetTokens: 100 }))]);
    town.modelUsage.agents.a1 = { cycle: { ...emptyStat(), totalTokens: 100, calls: 1, okCalls: 1 }, cycleSince: 1, lifetime: emptyStat(), mock: emptyStat(), byModel: {}, lastRunAt: 1, lastStatus: 'done', lastSource: 'real' };
    let calls = 0;
    const chat = async () => { calls += 1; return okRes(okData('Answered.')); };
    const rReal = await runAgentTask({ town, agentId: 'a1', task: 'Say hi', callChat: chat, source: 'real' });
    const rMock = await runAgentTask({ town, agentId: 'a1', task: 'Say hi', callChat: chat, source: 'mock' });
    const ok = rReal.status === 'budget_exhausted' && rReal.calls === 0 && calls === 1 && rMock.status === 'done' && rMock.calls === 1;
    add('budget_exhausted', 'Real run blocked at budget limit; mock run still allowed', ok, `real=${rReal.status} (calls ${rReal.calls}), mock=${rMock.status} (calls ${rMock.calls})`);
  }

  // 8 — budget caps max_tokens and is charged only for real calls
  if (want('budget_cap')) {
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', null, { usageBudgetTokens: 100 }))]);
    town.modelUsage.agents.a1 = { cycle: { ...emptyStat(), totalTokens: 70, calls: 1, okCalls: 1 }, cycleSince: 1, lifetime: emptyStat(), mock: emptyStat(), byModel: {}, lastRunAt: 1, lastStatus: 'done', lastSource: 'real' };
    let sent = null;
    const chat = async (pl) => { sent = pl; return okRes(okData('Done.', { prompt: 8, completion: 4 })); };
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Say hi', callChat: chat, source: 'real', maxTokens: 600 });
    const t = applyRuntimeChanges(town, r);
    const ok = r.status === 'done' && sent?.max_tokens === 30 && t.modelUsage.agents.a1.cycle.totalTokens === 82 && budgetState(town.agents[0], t.modelUsage).remaining === 18;
    add('budget_cap', 'Budget caps max_tokens and charges real calls only', ok, `sent max_tokens=${sent?.max_tokens}, cycle=${t.modelUsage.agents.a1.cycle.totalTokens}/100, remaining=${budgetState(town.agents[0], t.modelUsage).remaining}`);
  }

  // 9 — auto tool: offered under a safe name, runs through the gate, result returned to the model, logged
  if (want('tool_auto')) {
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', null), { 'mock.echo': { enabled: true, mode: 'auto' } })], { toolRegistry: REG });
    const payloads = [];
    const chat = async (pl) => {
      payloads.push(pl);
      const last = pl.messages[pl.messages.length - 1];
      if (last.role === 'tool') return okRes(okData('The tool echoed: it works.', { prompt: 30, completion: 10 }));
      return okRes(okData('', { toolCalls: toolCallMsg('mock_echo', { text: 'it works' }) }));
    };
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Echo something', callChat: chat, source: 'mock' });
    const t = applyRuntimeChanges(town, r);
    const offeredNames = payloads[0]?.tools?.map((x) => x.function.name) || [];
    const toolMsg = payloads[1]?.messages?.find((m) => m.role === 'tool');
    let toolContent = null; try { toolContent = JSON.parse(toolMsg?.content || 'null'); } catch { /* ignore */ }
    const ok = r.status === 'done' && r.steps === 2 && r.calls === 2 && r.toolCalls.length === 1 && r.toolCalls[0].decision === 'run' && r.toolCalls[0].status === 'ok' && r.toolCalls[0].toolId === 'mock.echo' && offeredNames.join(',') === 'mock_echo' && toolContent?.ok === true && toolContent?.result?.echoed === 'it works' && t.toolLog.length === 1 && t.toolLog[0].status === 'ok' && r.usage.totalTokens === 70;
    add('tool_auto', 'Auto tool: offered with safe name → runs via gate → result goes back to the model → logged', ok, `status=${r.status}, offered=[${offeredNames}], tool=${r.toolCalls[0]?.toolId}/${r.toolCalls[0]?.status}, log=${t.toolLog.length}`);
  }

  // 10 — ask-mode tool: goes to the approval queue, is NOT run, model is told so
  if (want('tool_ask_pending')) {
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', null), { 'mock.echo': { enabled: true, mode: 'ask' } })], { toolRegistry: REG });
    const payloads = [];
    const chat = async (pl) => {
      payloads.push(pl);
      const last = pl.messages[pl.messages.length - 1];
      if (last.role === 'tool') return okRes(okData('It needs approval first.'));
      return okRes(okData('', { toolCalls: toolCallMsg('mock_echo', { text: 'please approve' }) }));
    };
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Echo something', callChat: chat, source: 'mock' });
    const t = applyRuntimeChanges(town, r);
    let toolContent = null; try { toolContent = JSON.parse(payloads[1]?.messages?.find((m) => m.role === 'tool')?.content || 'null'); } catch { /* ignore */ }
    const ok = r.status === 'done' && r.toolCalls[0]?.decision === 'pending' && r.toolCalls[0]?.status === 'pending' && t.toolPending.length === 1 && t.toolPending[0].toolId === 'mock.echo' && t.toolLog.length === 0 && toolContent?.pending_approval === true && toolContent?.ok === false;
    add('tool_ask_pending', 'Ask-mode tool: queued for approval, not executed, model told it has not run', ok, `decision=${r.toolCalls[0]?.decision}, pending=${t.toolPending.length}, log=${t.toolLog.length}`);
  }

  // 11 — deny-mode / ungranted tool: not offered; a forced call is denied and logged, never executed
  if (want('tool_denied')) {
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', null), { 'mock.echo': { enabled: true, mode: 'deny' } })], { toolRegistry: REG });
    const payloads = [];
    const chat = async (pl) => {
      payloads.push(pl);
      const last = pl.messages[pl.messages.length - 1];
      if (last.role === 'tool') return okRes(okData('I could not use that tool.'));
      return okRes(okData('', { toolCalls: [...toolCallMsg('mock.echo', { text: 'hi' }, 'c1'), ...toolCallMsg('text.stats', { text: 'hi' }, 'c2')] }));
    };
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Try tools', callChat: chat, source: 'mock' });
    const t = applyRuntimeChanges(town, r);
    const ok = r.status === 'done' && (payloads[0]?.tools || []).length === 0 && r.toolCalls.length === 2 && r.toolCalls.every((c) => c.decision === 'deny') && r.toolCalls.some((c) => c.code === 'mode_deny') && r.toolCalls.some((c) => c.code === 'not_assigned') && t.toolLog.length === 2 && t.toolLog.every((e) => e.status === 'denied') && t.toolPending.length === 0;
    add('tool_denied', 'Deny-mode / ungranted tools are hidden; forced calls are denied and logged, never run', ok, `offered=${(payloads[0]?.tools || []).length}, denied=${r.toolCalls.filter((c) => c.decision === 'deny').length} (${r.toolCalls.map((c) => c.code).join(', ')}), log=${t.toolLog.length}`);
  }

  // 12 — a real tool-loop run (text.stats) with a shared model between two agents
  if (want('shared_model_and_real_tool')) {
    const mk = () => miniTown([miniAgent('a1', 'Ada', miniAssign('m/shared', null), { 'text.stats': { enabled: true, mode: 'auto' } }), miniAgent('a2', 'Bo', miniAssign('m/shared', null), { 'text.stats': { enabled: true, mode: 'auto' } })]);
    const runOne = async (town, id) => {
      const calls = [];
      const chat = async (pl) => {
        calls.push(pl);
        const last = pl.messages[pl.messages.length - 1];
        if (last.role === 'tool') return okRes(okData('The text has 11 characters.'));
        return okRes(okData('', { toolCalls: toolCallMsg('text_stats', { text: 'Hello world' }) }));
      };
      const r = await runAgentTask({ town, agentId: id, task: 'Measure "Hello world"', callChat: chat, source: 'mock' });
      return { r, t: applyRuntimeChanges(town, r), offered: (calls[0]?.tools || []).map((x) => x.function.name) };
    };
    const t0 = mk();
    const one = await runOne(t0, 'a1');
    const two = await runOne(one.t, 'a2');
    const ok = one.r.status === 'done' && one.r.toolCalls[0]?.toolId === 'text.stats' && one.r.toolCalls[0]?.status === 'ok' && one.offered.join(',') === 'text_stats' && one.r.text === 'The text has 11 characters.' && two.r.status === 'done' && two.r.model.modelId === 'm/shared' && two.t.modelUsage.agents.a1.mock.totalTokens === 60 && two.t.modelUsage.agents.a2.mock.totalTokens === 60 && two.t.toolLog.length === 2;
    add('shared_model_and_real_tool', 'Two agents share one model; real text.stats tool runs through the gate', ok, `a1=${one.r.status}/${one.r.toolCalls[0]?.status}, a2=${two.r.status}, log=${two.t.toolLog.length}, tokens a1=${two.t.modelUsage.agents.a1?.mock.totalTokens} a2=${two.t.modelUsage.agents.a2?.mock.totalTokens}`);
  }

  // 13 — suggestions only: drafts from REAL test runs, never approved, never overwriting
  if (want('drafts_only')) {
    const town = miniTown([
      miniAgent('a1', 'Ada', null),
      miniAgent('a2', 'Bo', miniAssign('m/existing', null), { 'text.stats': { enabled: true, mode: 'auto' } }),
    ]);
    town.modelLab = { runs: [
      { id: 'r1', modelId: 'm/good', modelName: 'Good', provider: 'mockprov', simulated: false, status: 'done', overall: 90, toolsCapable: true, scores: { tool_call: 1 } },
      { id: 'r2', modelId: 'm/ok', modelName: 'OK', provider: 'mockprov', simulated: false, status: 'done', overall: 70, toolsCapable: false, scores: { tool_call: 0 } },
      { id: 'r3', modelId: 'm/sim', modelName: 'Sim', provider: 'mockprov', simulated: true, status: 'done', overall: 100, toolsCapable: true, scores: { tool_call: 1 } },
    ] };
    const drafts = draftAssignmentsFromRuns(town);
    const forA1 = drafts.find((d) => d.agentId === 'a1');
    const ok = drafts.length === 1 && forA1 && forA1.assignment.approved === false && forA1.assignment.primary.modelId === 'm/good' && forA1.assignment.backup?.modelId === 'm/ok' && !drafts.some((d) => d.agentId === 'a2');
    add('drafts_only', 'Suggestions are unapproved drafts from real runs only; existing assignments untouched', ok, `drafts=${drafts.length}, primary=${forA1?.assignment.primary?.modelId}, backup=${forA1?.assignment.backup?.modelId}, approved=${forA1?.assignment.approved}`);
  }

  // 14 — budget runs out mid-run: the tool from step 1 ran, the next model call is blocked
  if (want('budget_mid_run')) {
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', null, { usageBudgetTokens: 100 }), { 'mock.echo': { enabled: true, mode: 'auto' } })], { toolRegistry: REG });
    let calls = 0;
    const chat = async () => { calls += 1; return okRes(okData('', { toolCalls: toolCallMsg('mock_echo', { text: 'big' }), prompt: 80, completion: 25 })); };
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Echo', callChat: chat, source: 'real' });
    const t = applyRuntimeChanges(town, r);
    const ok = r.status === 'budget_exhausted' && calls === 1 && r.calls === 1 && r.toolCalls.length === 1 && r.toolCalls[0].status === 'ok' && t.toolLog.length === 1 && t.modelUsage.agents.a1.cycle.totalTokens === 105;
    add('budget_mid_run', 'Budget exhausted mid-run: later model calls blocked, earlier tool still logged', ok, `status=${r.status}, calls=${calls}, tool=${r.toolCalls[0]?.status}, cycle=${t.modelUsage.agents.a1?.cycle.totalTokens}/100`);
  }

  // 15 — a tool that throws: recorded as an error, model is told, run still finishes
  if (want('tool_error')) {
    const boom = { ...MOCK_CUSTOM_DEF, id: 'mock.boom', name: 'Mock boom', code: 'throw new Error("boom!");' };
    const town = miniTown([miniAgent('a1', 'Ada', miniAssign('p/one', null), { 'mock.boom': { enabled: true, mode: 'auto' } })], { toolRegistry: { overrides: {}, custom: [boom] } });
    const payloads = [];
    const chat = async (pl) => {
      payloads.push(pl);
      const last = pl.messages[pl.messages.length - 1];
      if (last.role === 'tool') return okRes(okData('The tool failed, sorry.'));
      return okRes(okData('', { toolCalls: toolCallMsg('mock_boom', { text: 'x' }) }));
    };
    const r = await runAgentTask({ town, agentId: 'a1', task: 'Try it', callChat: chat, source: 'mock' });
    const t = applyRuntimeChanges(town, r);
    let toolContent = null; try { toolContent = JSON.parse(payloads[1]?.messages?.find((m) => m.role === 'tool')?.content || 'null'); } catch { /* ignore */ }
    const ok = r.status === 'done' && r.text === 'The tool failed, sorry.' && r.toolCalls[0]?.status === 'error' && r.toolCalls[0]?.code === 'tool_error' && toolContent?.ok === false && /boom!/.test(toolContent?.error || '') && t.toolLog.length === 1 && t.toolLog[0].status === 'error';
    add('tool_error', 'A tool that throws is logged as an error and reported back to the model', ok, `status=${r.status}, tool=${r.toolCalls[0]?.status}/${r.toolCalls[0]?.code}, log=${t.toolLog[0]?.status}, text=${JSON.stringify(r.text)}`);
  }

  return { at: Date.now(), simulated: true, passed: cases.filter((c) => c.ok).length, total: cases.length, cases };
}

export { MOCK_TOOL_NAME, MOCK_TOOL_DEF, mockToolResult };
