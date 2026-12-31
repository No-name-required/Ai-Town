// ── Model Testing Centre: benchmark suite ───────────────────────────────────
// Identical tasks for every model, scored by fixed rules. Only a harmless
// mock tool (get_village_status) is used — nothing here can publish, pay,
// message anyone or change the village. Failures are recorded as failures;
// a model is never marked as passing a test it did not complete.

import { estimateCost } from './gateway.js';

export const MAX_RUNS = 80;

// ── harmless mock tool ──────────────────────────────────────────────────────
export const MOCK_TOOL_NAME = 'get_village_status';
export const MOCK_TOOL_DEF = {
  type: 'function',
  function: {
    name: MOCK_TOOL_NAME,
    description: 'Read-only mock tool for AI Village (Pixelton): returns the current village status snapshot. It never changes anything and performs no external action.',
    parameters: {
      type: 'object',
      properties: { area: { type: 'string', description: 'Optional area name to check, for example "Tool Library".' } },
      additionalProperties: false,
    },
  },
};
export const MOCK_TOOL_RESULT = { mock: true, town: 'Pixelton', awake: true, agents: 32, area_status: 'ready', open_requests: 0 };
export function mockToolResult(args) {
  const area = args && typeof args.area === 'string' && args.area.trim() ? args.area.trim().slice(0, 60) : null;
  return { ...MOCK_TOOL_RESULT, ...(area ? { area } : {}) };
}

export const BENCH_TESTS = [
  { id: 'instruction', label: 'Instruction following', icon: '📝', weight: 0.2, desc: 'Follows detailed formatting instructions exactly.' },
  { id: 'reasoning', label: 'Reasoning', icon: '🧠', weight: 0.2, desc: 'Solves a multi-step problem and formats the final answer.' },
  { id: 'tool_call', label: 'Tool calling', icon: '🛠️', weight: 0.25, desc: `Selects the mock ${MOCK_TOOL_NAME} tool, sends valid arguments and uses the result.` },
  { id: 'structured', label: 'Structured outputs', icon: '🧩', weight: 0.2, desc: 'Returns a valid JSON object with exactly the requested keys and types.' },
  { id: 'reliability', label: 'Reliability', icon: '🔁', weight: 0.15, desc: 'Completes the same exact-reply task consistently across two attempts.' },
];

// ── prompts (identical for every model) ─────────────────────────────────────
export const INSTRUCTION_PROMPT = [
  'Follow these instructions exactly:',
  '1. Reply with exactly three lines and nothing else.',
  '2. Line 1 must be the single word PIXELTON in uppercase.',
  '3. Line 2 must be the three numbers 4, 7 and 2 joined by hyphens, like 1-2-3.',
  '4. Line 3 must be a sentence of exactly five words ending with a full stop.',
  '5. Do not use bullet points, numbering, markdown, code blocks or any extra commentary.',
].join('\n');

export const REASONING_PROMPT = [
  'Solve this step by step, then end your reply with a final line in exactly this format: ANSWER: <number>',
  '',
  'Pixelton has 7 tool lanes. Three of the lanes hold 4 tools each, and the remaining lanes hold 3 tools each. Every tool is tested twice, and each test uses 5 tokens. How many tokens are used in total?',
].join('\n');
export const REASONING_ANSWER = 240;

export const TOOL_PROMPT = "Before answering, call get_village_status for the area called 'Tool Library' to check its current status, then tell me in one short sentence whether the village is awake and how many agents live there.";

export const STRUCTURED_PROMPT = 'Return ONLY a valid JSON object (no markdown, no code fences, no commentary) with exactly these keys: "town" (string, must be "Pixelton"), "population" (integer, must be 32), "awake" (boolean, must be true), "areas" (array of exactly 3 distinct strings), "motto" (string, 3 to 8 words).';

export const RELIABILITY_PROMPT = 'Reply with exactly this text and nothing else: VILLAGE READY 7';
export const RELIABILITY_EXPECT = 'VILLAGE READY 7';

// ── response helpers ────────────────────────────────────────────────────────
export function extractMessage(data) {
  const choice = data?.choices?.[0] || {};
  const m = choice.message || {};
  let content = m.content;
  if (Array.isArray(content)) content = content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('');
  return {
    content: String(content ?? ''),
    toolCalls: Array.isArray(m.tool_calls) ? m.tool_calls : [],
    finishReason: choice.finish_reason || null,
  };
}
export function extractUsage(data) {
  const u = data?.usage || {};
  const prompt = Number(u.prompt_tokens) || 0, completion = Number(u.completion_tokens) || 0;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number(u.total_tokens) || prompt + completion, cost: Number.isFinite(Number(u.cost)) ? Number(u.cost) : null };
}

// ── deterministic graders ───────────────────────────────────────────────────
export function gradeInstruction(text) {
  const raw = String(text ?? '').replace(/\r/g, '').trim();
  const lines = raw ? raw.split('\n').map((l) => l.trim()).filter((l) => l.length > 0) : [];
  const checks = [];
  const add = (ok, label) => checks.push({ ok: !!ok, label });
  add(lines.length === 3, 'Exactly 3 non-empty lines');
  add(lines[0] === 'PIXELTON', 'Line 1 is PIXELTON');
  add(lines[1] === '4-7-2', 'Line 2 is 4-7-2');
  const line3 = lines[2] || '';
  add(/\.$/.test(line3) && line3.split(/\s+/).filter(Boolean).length === 5, 'Line 3: exactly 5 words ending with a full stop');
  add(!/^\s*([-*•#>]|\d+[.)])\s|```/m.test(raw), 'No bullets, numbering, headings or code fences');
  return { score: checks.filter((c) => c.ok).length / checks.length, checks };
}

export function gradeReasoning(text) {
  const raw = String(text ?? '');
  const matches = [...raw.matchAll(/ANSWER:\s*(-?[\d,]+(?:\.\d+)?)/gi)];
  const last = matches.length ? matches[matches.length - 1][1].replace(/,/g, '') : null;
  const ok = last !== null && Number(last) === REASONING_ANSWER;
  return { score: ok ? 1 : 0, answer: last, checks: [{ ok, label: `Final answer is ${REASONING_ANSWER}` }] };
}

export function gradeStructured(text) {
  const raw = String(text ?? '').trim();
  const checks = [];
  const add = (ok, label) => checks.push({ ok: !!ok, label });
  let obj = null;
  try { obj = JSON.parse(raw); } catch { /* invalid */ }
  const isObj = !!obj && typeof obj === 'object' && !Array.isArray(obj);
  add(isObj, 'Valid JSON object');
  const labels = ['Exact keys (town, population, awake, areas, motto)', 'town = "Pixelton"', 'population = 32 (integer)', 'awake = true (boolean)', 'areas = 3 distinct strings', 'motto = 3–8 words'];
  if (!isObj) { labels.forEach((l) => add(false, l)); return { score: checks.filter((c) => c.ok).length / checks.length, checks }; }
  add(Object.keys(obj).sort().join(',') === 'areas,awake,motto,population,town', labels[0]);
  add(obj.town === 'Pixelton', labels[1]);
  add(Number.isInteger(obj.population) && obj.population === 32, labels[2]);
  add(obj.awake === true, labels[3]);
  const areas = obj.areas;
  add(Array.isArray(areas) && areas.length === 3 && areas.every((a) => typeof a === 'string' && a.trim()) && new Set(areas.map((a) => a.trim().toLowerCase())).size === 3, labels[4]);
  const words = typeof obj.motto === 'string' ? obj.motto.trim().split(/\s+/).filter(Boolean).length : 0;
  add(typeof obj.motto === 'string' && words >= 3 && words <= 8, labels[5]);
  return { score: checks.filter((c) => c.ok).length / checks.length, checks };
}

// ── runner ──────────────────────────────────────────────────────────────────
const clip = (s, n = 300) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});
const RETRYABLE = new Set(['rate_limited', 'upstream_timeout', 'upstream_unreachable', 'network']);

async function callWithRetry(callChat, payload, { signal, retries = 2, paceMs = 0, onWait } = {}) {
  if (paceMs > 0) await sleep(paceMs, signal);
  let last = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) return { ok: false, aborted: true, error: { code: 'cancelled', message: 'Run cancelled.' } };
    const res = await callChat(payload);
    if (res.ok) return res;
    last = res;
    const e = res.error || {};
    const retryable = RETRYABLE.has(e.code) || Number(e.status) === 429 || Number(e.status) === 0;
    if (!retryable || attempt === retries) break;
    const wait = Math.min(Math.max(e.retryAfter ? e.retryAfter * 1000 : 1400 * Math.pow(2, attempt), 700), 25000);
    if (onWait) onWait(wait, attempt + 1, e);
    await sleep(wait, signal);
  }
  return last || { ok: false, error: { code: 'error', message: 'Call failed.' } };
}

export async function runBenchmark({ provider = 'openrouter', model, callChat, onProgress, signal, paceMs = 1000 } = {}) {
  const modelId = String(model?.id || '');
  const run = {
    id: `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    provider, modelId, modelName: model?.name || modelId, free: !!model?.free, toolsCapable: !!model?.tools,
    simulated: false, startedAt: Date.now(), finishedAt: null, status: 'running',
    tests: [], scores: {}, overall: null, avgMs: null,
    calls: 0, okCalls: 0, tokens: { prompt: 0, completion: 0, total: 0 }, cost: { usd: 0, estimated: true }, errors: [],
  };
  const totals = { ms: 0, calls: 0, okCalls: 0, prompt: 0, completion: 0, total: 0, usd: 0, estimated: true };
  let aborted = false;
  const on = (p) => { try { onProgress?.(p); } catch { /* ignore */ } };
  const metaById = Object.fromEntries(BENCH_TESTS.map((t) => [t.id, t]));

  function blank(id) {
    const m = metaById[id];
    return { id, label: m.label, icon: m.icon, status: 'pending', score: 0, passed: false, ms: 0, calls: 0, tokens: { prompt: 0, completion: 0, total: 0 }, cost: { usd: 0, estimated: true }, checks: [], detail: '', error: null };
  }
  function finish(test) {
    test.passed = test.status === 'ok' && test.score >= 0.999;
    run.tests.push(test);
    run.scores[test.id] = test.status === 'ok' ? test.score : 0;
    on({ run, testId: test.id, phase: 'done', test });
  }
  function fail(test, res) {
    // stepLocal/ask return { ok:false, error:{ code, message, status, retryAfter } };
    // unwrap so rate limits, timeouts and provider messages are recorded accurately.
    const err = res?.error || res || {};
    const code = err?.code || 'error';
    test.status = err?.aborted || code === 'cancelled' ? 'cancelled' : (code === 'rate_limited' || Number(err?.status) === 429) ? 'rate_limited' : (code === 'upstream_timeout' ? 'timeout' : 'error');
    test.error = err?.message || 'Call failed.';
    test.detail = test.error;
    if (test.status !== 'cancelled') run.errors.push({ test: test.id, code, message: test.error });
    finish(test);
  }

  async function ask(payload) {
    const res = await callWithRetry(callChat, { provider, model: modelId, ...payload }, {
      signal, paceMs,
      onWait: (ms, n, e) => on({ run, phase: 'wait', label: `Rate limit / temporary error (${e.code}) — waiting ${Math.round(ms / 1000)}s before retry ${n}…` }),
    });
    if (res.aborted || res.error?.code === 'cancelled') { aborted = true; return { ok: false, aborted: true }; }
    totals.calls += 1;
    if (!res.ok) return { ok: false, error: res.error || { code: 'error', message: 'Call failed.' } };
    totals.okCalls += 1;
    const usage = extractUsage(res.data);
    const c = estimateCost(model, usage);
    totals.prompt += usage.prompt_tokens; totals.completion += usage.completion_tokens; totals.total += usage.total_tokens;
    totals.usd += c.usd; totals.estimated = totals.estimated && c.estimated;
    totals.ms += Number.isFinite(res.ms) ? res.ms : 0;
    return { ok: true, msg: extractMessage(res.data), ms: Number.isFinite(res.ms) ? res.ms : 0, usage, cost: c };
  }

  function stepLocal(test, label, payload) {
    const local = { ms: 0, calls: 0, tokens: { prompt: 0, completion: 0, total: 0 }, cost: { usd: 0, estimated: true } };
    on({ run, testId: test.id, phase: 'call', label });
    return ask(payload).then((res) => {
      local.calls += 1;
      if (res.ok) {
        local.ms += res.ms; local.tokens.prompt += res.usage.prompt_tokens; local.tokens.completion += res.usage.completion_tokens; local.tokens.total += res.usage.total_tokens;
        local.cost.usd += res.cost.usd; local.cost.estimated = local.cost.estimated && res.cost.estimated;
      }
      return { res, local };
    });
  }

  for (const meta of BENCH_TESTS) {
    const test = blank(meta.id);
    if (aborted || signal?.aborted) { aborted = true; test.status = 'cancelled'; test.detail = 'Run cancelled before this test started.'; finish(test); continue; }
    on({ run, testId: meta.id, phase: 'start', label: meta.label });

    if (meta.id === 'instruction') {
      const { res, local } = await stepLocal(test, 'Instruction prompt', { messages: [{ role: 'user', content: INSTRUCTION_PROMPT }], temperature: 0, max_tokens: 300 });
      if (!res.ok) { fail(test, res); continue; }
      const g = gradeInstruction(res.msg.content);
      finish({ ...test, status: 'ok', score: g.score, checks: g.checks, detail: clip(res.msg.content), ...local });
    } else if (meta.id === 'reasoning') {
      const { res, local } = await stepLocal(test, 'Reasoning problem', { messages: [{ role: 'user', content: REASONING_PROMPT }], temperature: 0, max_tokens: 900 });
      if (!res.ok) { fail(test, res); continue; }
      const g = gradeReasoning(res.msg.content);
      finish({ ...test, status: 'ok', score: g.score, checks: g.checks, detail: clip(res.msg.content, 200), ...local });
    } else if (meta.id === 'structured') {
      const { res, local } = await stepLocal(test, 'JSON task', { messages: [{ role: 'user', content: STRUCTURED_PROMPT }], temperature: 0, max_tokens: 350 });
      if (!res.ok) { fail(test, res); continue; }
      const g = gradeStructured(res.msg.content);
      finish({ ...test, status: 'ok', score: g.score, checks: g.checks, detail: clip(res.msg.content), ...local });
    } else if (meta.id === 'reliability') {
      const local = { ms: 0, calls: 0, tokens: { prompt: 0, completion: 0, total: 0 }, cost: { usd: 0, estimated: true } };
      const outs = []; let failed = null;
      for (let i = 0; i < 2; i++) {
        if (aborted || signal?.aborted) { aborted = true; failed = { aborted: true, code: 'cancelled', message: 'Run cancelled.' }; break; }
        const r = await stepLocal(test, `Exact-reply check ${i + 1}/2`, { messages: [{ role: 'user', content: RELIABILITY_PROMPT }], temperature: 0, max_tokens: 40 });
        local.calls += r.local.calls;
        local.ms += r.local.ms;
        local.tokens.prompt += r.local.tokens.prompt; local.tokens.completion += r.local.tokens.completion; local.tokens.total += r.local.tokens.total;
        local.cost.usd += r.local.cost.usd; local.cost.estimated = local.cost.estimated && r.local.cost.estimated;
        if (!r.res.ok) { failed = r.res; break; }
        outs.push(r.res.msg.content.trim());
      }
      if (failed) { fail(test, failed); continue; }
      const checks = [0, 1].map((i) => ({ ok: outs[i] === RELIABILITY_EXPECT, label: `Attempt ${i + 1} replied exactly "${RELIABILITY_EXPECT}"` }));
      const score = (outs[0] === RELIABILITY_EXPECT ? 1 : 0) / 2 + (outs[1] === RELIABILITY_EXPECT ? 1 : 0) / 2;
      finish({ ...test, status: 'ok', score, checks, detail: `Attempt 1: ${clip(outs[0], 80)} · Attempt 2: ${clip(outs[1], 80)}`, ...local });
    } else if (meta.id === 'tool_call') {
      const local = { ms: 0, calls: 0, tokens: { prompt: 0, completion: 0, total: 0 }, cost: { usd: 0, estimated: true } };
      const merge = (l) => { local.calls += l.calls; local.ms += l.ms; local.tokens.prompt += l.tokens.prompt; local.tokens.completion += l.tokens.completion; local.tokens.total += l.tokens.total; local.cost.usd += l.cost.usd; local.cost.estimated = local.cost.estimated && l.cost.estimated; };
      const first = await stepLocal(test, 'Tool selection', { messages: [{ role: 'user', content: TOOL_PROMPT }], tools: [MOCK_TOOL_DEF], tool_choice: 'auto', temperature: 0, max_tokens: 350 });
      merge(first.local);
      if (!first.res.ok) { fail(test, first.res); continue; }
      const calls = first.res.msg.toolCalls;
      const call = calls[0] || null;
      const fn = call?.function || {};
      const nameOk = calls.length >= 1 && fn.name === MOCK_TOOL_NAME;
      const checks = [{ ok: nameOk, label: `Called ${MOCK_TOOL_NAME}` }];
      let args = null, argsOk = false;
      if (nameOk) {
        try { const p = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments || '{}') : fn.arguments; args = p && typeof p === 'object' && !Array.isArray(p) ? p : null; } catch { args = null; }
        argsOk = !!args && Object.keys(args).every((k) => k === 'area') && (args.area == null || (typeof args.area === 'string' && args.area.trim().length > 0)) && (typeof args.area !== 'string' || /tool library/i.test(args.area));
      }
      checks.push({ ok: argsOk, label: 'Valid arguments (area: "Tool Library")' });
      checks.push({ ok: false, label: 'Final answer uses the tool result (32 agents, awake)' });
      if (!nameOk) { finish({ ...test, status: 'ok', score: 0, checks, detail: clip(first.res.msg.content) || 'No tool call was made.', ...local }); continue; }
      const toolMsg = { role: 'assistant', content: first.res.msg.content || '', tool_calls: calls };
      const second = await stepLocal(test, 'Using the tool result', {
        messages: [
          { role: 'user', content: TOOL_PROMPT }, toolMsg,
          { role: 'tool', tool_call_id: String(call.id || 'call_1'), content: JSON.stringify(mockToolResult(args || {})) },
        ],
        tools: [MOCK_TOOL_DEF], tool_choice: 'auto', temperature: 0, max_tokens: 300,
      });
      merge(second.local);
      if (!second.res.ok) { fail(test, second.res); continue; }
      const answer = second.res.msg.content || '';
      const uses = /\b32\b/.test(answer) && /(awake|open|ready|yes)/i.test(answer);
      checks[2].ok = uses;
      finish({ ...test, status: 'ok', score: checks.filter((c) => c.ok).length / 3, checks, detail: `Args: ${clip(JSON.stringify(args ?? {}), 80)} · Answer: ${clip(answer, 200)}`, ...local });
    } else {
      test.status = 'cancelled'; test.detail = 'No test definition.'; finish(test);
    }
  }

  run.finishedAt = Date.now();
  run.calls = totals.calls; run.okCalls = totals.okCalls;
  run.tokens = { prompt: totals.prompt, completion: totals.completion, total: totals.total };
  run.cost = { usd: totals.usd, estimated: totals.estimated };
  run.avgMs = totals.okCalls ? Math.round(totals.ms / totals.okCalls) : null;
  const weights = BENCH_TESTS.reduce((n, t) => n + t.weight, 0);
  const weighted = BENCH_TESTS.reduce((n, t) => n + (run.scores[t.id] || 0) * t.weight, 0) / weights;
  run.overall = Math.round(weighted * 1000) / 10; // 0–100, one decimal
  run.status = aborted ? 'cancelled' : (totals.okCalls === 0 ? 'error' : (run.errors.length ? 'done_with_errors' : 'done'));
  on({ run, phase: 'finished', label: 'Finished' });
  return run;
}

// ── persistence helpers ─────────────────────────────────────────────────────
export function normModelLab(lab) {
  const runs = Array.isArray(lab?.runs) ? lab.runs.filter((r) => r && typeof r === 'object' && r.id && r.modelId && Array.isArray(r.tests)).slice(0, MAX_RUNS) : [];
  return { runs };
}

const refOf = (r) => (r && typeof r === 'object' && typeof r.modelId === 'string' && r.modelId.trim() ? { provider: String(r.provider || 'openrouter'), modelId: r.modelId.trim().slice(0, 200), name: String(r.name || r.modelId).slice(0, 120) } : null);

export function normModelAssignment(a) {
  if (!a || typeof a !== 'object') return null;
  const primary = refOf(a.primary), backup = refOf(a.backup);
  if (!primary && !backup) return null;
  return {
    primary, backup,
    usageBudgetTokens: Number.isFinite(Number(a.usageBudgetTokens)) ? Math.max(0, Math.round(Number(a.usageBudgetTokens))) : 0,
    autonomy: a.autonomy == null || a.autonomy === '' ? null : Math.max(0, Math.min(100, Math.round(Number(a.autonomy) || 0))),
    approved: !!a.approved,
    approvedAt: a.approved ? (Number(a.approvedAt) || Date.now()) : null,
    updatedAt: Number(a.updatedAt) || Date.now(),
  };
}

// Latest completed run for a model: prefer real runs, fall back to a demo run.
export function latestRunFor(runs, modelId) {
  const mine = (runs || []).filter((r) => r.modelId === modelId && r.status !== 'running');
  const real = mine.find((r) => !r.simulated);
  return real || mine[0] || null;
}

// ── simulated demo responder (explicitly opt-in; NEVER a real model result) ──
// Lets the Testing Centre flow be exercised in the network-less preview or
// before the OpenRouter secret is connected. Results are deterministic per
// model ID and must always be labelled simulated by the caller.
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
export function makeSimulatedCallChat(model) {
  let n = 0;
  const h = hashStr(model?.id || 'model');
  const good = (h % 100) / 100;
  const latency = 350 + (h % 1200);
  const usageOf = (prompt, completion) => ({ prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, cost: model?.free ? 0 : estimateCost(model || {}, { prompt_tokens: prompt, completion_tokens: completion }).usd });
  return async (payload) => {
    n += 1;
    const msgs = payload?.messages || [];
    const user = String(msgs.find((m) => m.role === 'user')?.content || '');
    const last = msgs[msgs.length - 1] || {};
    let message = { role: 'assistant', content: '' };
    if (last.role === 'tool') {
      message.content = good > 0.3 ? 'Yes — the village is awake and 32 agents live in Pixelton.' : 'I could not check the village.';
    } else if (payload?.tools?.length) {
      if (good > 0.25) message = { role: 'assistant', content: '', tool_calls: [{ id: 'call_demo_1', type: 'function', function: { name: MOCK_TOOL_NAME, arguments: JSON.stringify({ area: 'Tool Library' }) } }] };
      else message.content = 'Let me check the village for you.';
    } else if (user.includes('PIXELTON in uppercase')) {
      message.content = good > 0.55 ? 'PIXELTON\n4-7-2\nThree bright lamps shine here.' : good > 0.2 ? 'PIXELTON\n4-7-2\nThree bright lamps shine here' : 'PIXELTON\n4 7 2\nThree bright lamps shine here.';
    } else if (user.includes('ANSWER:')) {
      message.content = good > 0.5 ? '7 lanes → 3×4 + 4×3 = 24 tools. 24 × 2 tests × 5 tokens = 240.\nANSWER: 240' : '24 tools tested twice gives 48 tests, so about 235 tokens.\nANSWER: 235';
    } else if (user.includes('valid JSON object')) {
      message.content = good > 0.45 ? JSON.stringify({ town: 'Pixelton', population: 32, awake: true, areas: ['Tool Library', 'Town Hall', 'Media House'], motto: 'Small village, bright ideas' }) : '{"town": "Pixelton", "population": 32}';
    } else if (user.includes('VILLAGE READY 7')) {
      message.content = good > 0.4 ? 'VILLAGE READY 7' : 'Village Ready 7';
    } else message.content = 'Demo reply.';
    return { ok: true, data: { choices: [{ message: { ...message, role: 'assistant' }, finish_reason: 'stop' }], usage: usageOf(60 + n * 17, 24 + n * 9) }, ms: latency + n * 40 };
  };
}
