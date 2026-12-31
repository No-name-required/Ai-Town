#!/usr/bin/env node
// ── Phase 2 live check (REAL run) ───────────────────────────────────────────
// Prepared for the moment OpenRouter's free daily allowance is available again.
// It runs ONE real agent task with ONE approved model and ONE harmless mock
// tool (get_village_status), through the deployed Village gateway, and checks:
//
//   1 real_request          a real model received the request
//   2 tool_selected         it asked for get_village_status
//   3 tool_result           the tool returned its read-only snapshot
//   4 model_received_result the model was given the tool result (2nd call)
//   5 final_answer          the model produced a final answer
//   6 recorded_real         the run is recorded as REAL, never as SIMULATED
//   7 budget_charged        the tokens are charged to this agent's own budget
//   8 single_execution      the tool ran exactly once (no duplicate execution)
//
// Usage:
//   node scripts/phase2-live-check.mjs [--model owner/model] [--budget 5000]
//                                      [--base https://ai-town.poopypantz52.workers.dev]
//
// The check uses an isolated in-memory town (it never touches the browser's
// saved village) and never retries a rate-limited call: on 429 it prints the
// provider's retry time and exits with code 2. Exit codes: 0 all checks pass,
// 1 a check failed or another error occurred, 2 rate limited (try later).

import { pathToFileURL } from 'node:url';
import { runAgentTask, applyRuntimeChanges, emptyModelUsage, budgetState } from '../src/agent-runtime.js';
import { normModelAssignment, MOCK_TOOL_DEF, MOCK_TOOL_RESULT, TOOL_PROMPT } from '../src/bench.js';
import { freshState } from '../src/store.js';

export const CHECK_TOOL_ID = 'get_village_status';
const PREFERRED_MODELS = ['google/gemma-4-31b-it:free', 'google/gemma-4-26b-a4b-it:free', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free'];

// Harmless read-only mock tool: same definition text and fixed snapshot as the
// Testing Centre's get_village_status mock. It cannot publish, pay or message.
export const CHECK_TOOL_DEF = {
  id: CHECK_TOOL_ID,
  name: 'Village status (mock)',
  icon: '🏘️',
  category: 'Test',
  runtime: 'browser-js',
  approval: 'auto',
  description: MOCK_TOOL_DEF.function.description,
  inputSchema: MOCK_TOOL_DEF.function.parameters,
  code: [
    "const area = args && typeof args.area === 'string' && args.area.trim() ? args.area.trim().slice(0, 60) : null;",
    `return { ...${JSON.stringify(MOCK_TOOL_RESULT)}, ...(area ? { area } : {}) };`,
  ].join('\n'),
  timeoutMs: 10000,
};

function parseArgs(argv) {
  const flag = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };
  const budget = Number(flag('budget', '5000'));
  return {
    base: String(flag('base', process.env.VILLAGE_BASE || 'https://ai-town.poopypantz52.workers.dev')).replace(/\/+$/, ''),
    model: flag('model', '') || '',
    budget: Number.isFinite(budget) && budget > 0 ? Math.round(budget) : 5000,
  };
}

async function pickModel(base, requested) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  let body;
  try {
    const res = await fetch(`${base}/api/models?provider=openrouter`, { headers: { Accept: 'application/json' }, signal: ctrl.signal });
    body = await res.json().catch(() => null);
    if (!res.ok || !body?.ok || !Array.isArray(body.models)) throw new Error(body?.message || `Model catalogue failed (${res.status}).`);
  } finally { clearTimeout(timer); }
  const models = body.models;
  if (requested) {
    const m = models.find((x) => x.id === requested);
    return { id: requested, name: m?.name || requested, tools: m ? m.tools !== false : null, note: m ? 'requested with --model' : 'requested with --model (not in the current live catalogue)' };
  }
  const freeTool = models.filter((m) => m && m.tools === true && (m.free === true || (Number(m.pricing?.prompt) === 0 && Number(m.pricing?.completion) === 0)) && m.id !== 'openrouter/free' && !/router/i.test(`${m.id} ${m.name || ''}`));
  const hit = PREFERRED_MODELS.map((id) => freeTool.find((m) => m.id === id)).find(Boolean) || freeTool[0];
  if (!hit) throw new Error('No free tool-capable model is in the live catalogue right now — pass --model owner/name explicitly.');
  return { id: hit.id, name: hit.name || hit.id, tools: true, note: 'first preferred free tool-capable model in the live catalogue' };
}

// Same request/response contract as src/gateway.js gatewayChat(), but with an
// absolute URL so it can run from Node. No Origin header ⇒ the Worker allows
// it (browser cross-origin pages are still rejected with 403).
export function makeLiveChat(base, timeoutMs = 65000) {
  return async (payload) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const t0 = Date.now();
    try {
      const res = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ provider: 'openrouter', ...payload }),
        signal: ctrl.signal,
      });
      let b = null; try { b = await res.json(); } catch { /* non-JSON */ }
      const ms = Date.now() - t0;
      if (res.ok && b?.ok) return { ok: true, data: b.data, ms: Number.isFinite(b.ms) ? b.ms : ms, provider: b.provider || 'openrouter' };
      return { ok: false, ms, error: { code: b?.error || `http_${res.status}`, message: b?.message || `The gateway returned ${res.status}.`, status: res.status, retryAfter: Number.isFinite(b?.retryAfter) ? b.retryAfter : null } };
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, error: { code: 'network', message: e?.name === 'AbortError' ? 'The gateway request timed out.' : 'Could not reach the Model Gateway.', status: 0, retryAfter: null } };
    } finally { clearTimeout(timer); }
  };
}

// Pure check runner — also used by the mock test of this script.
export function evaluate({ after, r, agent, budget }) {
  const checks = [];
  const add = (id, label, ok, detail) => checks.push({ id, label, ok: !!ok, detail: String(detail ?? '') });
  const usage = after?.modelUsage || emptyModelUsage();
  const ag = usage.agents?.[agent.id] || null;
  const bs = budgetState(agent, usage);
  const firstTry = r.attempts?.[0] || null;
  const tc = r.toolCalls?.[0] || null;
  const log = after?.toolLog || [];
  const okTools = (r.toolCalls || []).filter((c) => c.status === 'ok');

  add('real_request', 'A real model received the request',
    firstTry?.ok === true && r.okCalls >= 1,
    `attempts=${(r.attempts || []).map((a) => `${a.role}:${a.ok ? 'ok' : a.code}`).join(' → ') || 'none'}`);
  add('tool_selected', `The model selected ${CHECK_TOOL_ID}`,
    !!tc && tc.toolId === CHECK_TOOL_ID && tc.modelName === CHECK_TOOL_ID,
    tc ? `requested "${tc.modelName}" → tool "${tc.toolId}"` : 'no tool call was requested');
  add('tool_result', 'The tool returned its read-only snapshot',
    tc?.status === 'ok' && tc?.decision === 'run' && log.length >= 1 && log[0].status === 'ok' && /"awake":true/.test(tc?.resultPreview || ''),
    tc ? `status=${tc.status}, preview=${String(tc.resultPreview || '').slice(0, 110)}` : 'no tool call');
  add('model_received_result', 'The model received the tool result (a second model call answered)',
    (r.attempts || []).length >= 2 && r.attempts[1]?.ok === true && r.steps >= 2,
    `calls=${r.calls}, okCalls=${r.okCalls}, steps=${r.steps}`);
  add('final_answer', 'The model produced a final answer',
    r.status === 'done' && String(r.text || '').trim().length > 0,
    `status=${r.status}, text=${JSON.stringify(String(r.text || '').slice(0, 140))}`);
  add('recorded_real', 'The run is recorded as REAL (never simulated)',
    r.source === 'real' && r.simulated === false && usage.totals.real.runs === 1 && usage.totals.mock.runs === 0 &&
      usage.log[0]?.source === 'real' && usage.log[0]?.simulated === false && usage.log[0]?.status === 'done' && ag?.lastSource === 'real',
    `source=${r.source}, simulated=${r.simulated}, realRuns=${usage.totals.real.runs}, mockRuns=${usage.totals.mock.runs}, logSource=${usage.log[0]?.source}`);
  add('budget_charged', 'Usage is charged to this agent’s own budget cycle',
    r.usage.totalTokens > 0 && ag?.cycle.totalTokens === r.usage.totalTokens && ag?.lifetime.totalTokens === r.usage.totalTokens &&
      bs.used === r.usage.totalTokens && bs.remaining === Math.max(0, budget - r.usage.totalTokens),
    `runTokens=${r.usage.totalTokens}, agentCycle=${ag?.cycle.totalTokens}, used=${bs.used}/${bs.budget}, remaining=${bs.remaining}`);
  add('single_execution', 'The tool ran exactly once — no duplicate execution',
    okTools.length === 1 && log.length === 1 && okTools.every((c) => c.toolId === CHECK_TOOL_ID),
    `executed tool calls=${okTools.length}, tool log entries added=${log.length}`);
  return { checks, pass: checks.every((c) => c.ok) };
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  console.log('── Phase 2 live check — REAL run (not simulated) ─────────────────────────');
  console.log(`gateway: ${opts.base}`);

  let model;
  try { model = await pickModel(opts.base, opts.model); }
  catch (e) { console.error(`✘ Could not choose a model: ${e.message}`); return 1; }
  console.log(`model:   ${model.id} (${model.name}) — ${model.note}`);

  // Isolated in-memory town: one real villager, one approved assignment, one harmless tool.
  const town = freshState();
  const agent = town.agents[0];
  const now = Date.now();
  agent.modelAssignment = normModelAssignment({
    primary: { provider: 'openrouter', modelId: model.id, name: model.name },
    backup: null, usageBudgetTokens: opts.budget, approved: true, approvedAt: now, updatedAt: now,
  });
  agent.tools = { [CHECK_TOOL_ID]: { enabled: true, mode: 'auto' } };
  town.toolRegistry = { overrides: {}, custom: [CHECK_TOOL_DEF] };
  town.toolLog = []; town.toolPending = []; town.publishQueue = [];
  town.modelLab = { runs: [] };
  town.modelUsage = emptyModelUsage();
  const before = budgetState(agent, town.modelUsage);
  console.log(`agent:   ${agent.name} (${agent.id}) · approved budget ${before.budget} tokens · tool ${CHECK_TOOL_ID} (auto, mock, read-only)`);
  console.log('task:    ' + TOOL_PROMPT);
  console.log('');

  const r = await runAgentTask({ town, agentId: agent.id, task: TOOL_PROMPT, callChat: makeLiveChat(opts.base), source: 'real', maxSteps: 4, maxTokens: 400 });
  const after = applyRuntimeChanges(town, r);

  if (r.status === 'rate_limited') {
    const err = r.errors?.[0] || {};
    console.log('⏳ RATE LIMITED — the provider allowance is still used up. Nothing was retried.');
    console.log(`   ${err.message || 'rate limited'}`);
    if (r.retryAfter != null) console.log(`   provider retry-after: ${r.retryAfter} s (try again after that; do not loop).`);
    console.log(`   attempts: ${(r.attempts || []).map((a) => `${a.modelId}:${a.ok ? 'ok' : a.code}`).join(', ')}`);
    return 2;
  }

  console.log(`run:     status=${r.status} · source=${r.source}${r.simulated ? ' (SIMULATED!)' : ' (REAL)'} · steps=${r.steps} · calls=${r.calls} · ${r.ms} ms`);
  console.log(`attempts:${(r.attempts || []).map((a) => `\n   - ${a.role} ${a.modelId}: ${a.ok ? 'ok' : a.code} (${a.ms} ms)${a.ok ? '' : ' — ' + String(a.message || '').slice(0, 140)}`).join('')}`);
  console.log(`tokens:  prompt ${r.usage.promptTokens} + completion ${r.usage.completionTokens} = ${r.usage.totalTokens} (cost ${r.usage.costKnown ? '$' + r.usage.costUsd : 'not reported'})`);
  console.log(`tools:   ${(r.toolCalls || []).map((t) => `${t.toolId}:${t.status}`).join(', ') || 'none'}`);
  console.log(`answer:  ${JSON.stringify(String(r.text || '').slice(0, 400))}`);
  if (r.errors?.length) console.log(`errors:  ${r.errors.map((e) => `${e.code}: ${e.message}`).join(' | ')}`);
  console.log('');

  const { checks, pass } = evaluate({ after, r, agent, budget: opts.budget });
  for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.id.padEnd(22)} ${c.label}\n      ${c.detail}`);
  console.log('');
  console.log(pass ? `✅ ${checks.length}/${checks.length} live checks passed — real model + ${CHECK_TOOL_ID} through the gateway, recorded as REAL.`
    : `❌ ${checks.filter((c) => !c.ok).length} of ${checks.length} live checks failed — see the FAIL lines above.`);
  return pass ? 0 : 1;
}

const invokedDirectly = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code; }).catch((e) => { console.error('Live check crashed:', e?.message || e); process.exitCode = 1; });
}
