import React, { useEffect, useMemo, useRef, useState } from 'react';
import { fetchProviders, fetchModels, gatewayChat, fmtUsd, fmtTokens, fmtMs, fmtContext, pricePerMillion, fmtWhen } from './gateway.js';
import { MAX_RUNS, MOCK_TOOL_NAME, runBenchmark, normModelAssignment, makeSimulatedCallChat } from './bench.js';
import { runRuntimeSelfTests, draftAssignmentsFromRuns, budgetState } from './agent-runtime.js';
import { roleOf } from './store.js';

// ── small helpers ───────────────────────────────────────────────────────────
const pct = (s) => (s == null ? '—' : `${Math.round(s * 100)}%`);
const tone = (s) => (s == null ? 'na' : s >= 0.8 ? 'good' : s >= 0.5 ? 'mid' : 'low');
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});
function downloadJson(filename, data) {
  try {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch { /* ignore */ }
}
const RUN_BADGE = { done: '✅ completed', done_with_errors: '⚠️ completed with errors', error: '❌ failed', cancelled: '⏹ cancelled', rate_limited: '⏳ rate limited' };
const TEST_STATUS = { ok: '✓', error: '✕', timeout: '⏱', rate_limited: '⏳', cancelled: '⏹', pending: '…' };

// ── score chip ──────────────────────────────────────────────────────────────
function Score({ value, title }) {
  if (value == null) return <span className="mc-score na" title={title || 'Not tested yet'}>—</span>;
  return <span className={`mc-score ${tone(value)}`} title={title}>{pct(value)}</span>;
}

function RunSummary({ run, simulatedNote = true }) {
  if (!run) return <span className="muted small">Not tested yet</span>;
  return (
    <span className="mc-run-sim">
      {run.simulated && simulatedNote && <span className="mc-badge sim" title="Simulated demo — not a real model result">SIMULATED</span>}
      <span className={`mc-badge st-${run.status}`}>{RUN_BADGE[run.status] || run.status}</span>
    </span>
  );
}

// ── run progress ────────────────────────────────────────────────────────────
function RunProgress({ running, onCancel }) {
  if (!running) return null;
  return (
    <div className="mc-progress" role="status" aria-live="polite">
      <div className="mc-progress-head">
        <b>⏳ Testing {running.index + 1}/{running.total}: {running.model.name || running.model.id}</b>
        <button className="btn ghost small" onClick={onCancel}>⏹ Stop</button>
      </div>
      <div className="muted small">{running.simulated ? '🧪 Simulated demo — no API calls are made.' : 'Real call through the Model Gateway · sequential, with pacing and retry on rate limits.'}</div>
      <div className="muted small">Now: {running.label}</div>
      {running.tests?.length > 0 && (
        <div className="mc-progress-tests">
          {running.tests.map((t) => <span key={t.id} className={`mc-test-pill st-${t.status}`}>{t.icon} {t.label} {TEST_STATUS[t.status] || ''}</span>)}
        </div>
      )}
    </div>
  );
}

// ── dashboard row details ───────────────────────────────────────────────────
function ModelDetails({ model, run, onRun, busy, simulated }) {
  return (
    <div className="mc-details" data-model-details={model.id}>
      <div className="mc-detail-grid">
        <div><span className="stat-label">Exact model ID</span><code>{model.id}</code></div>
        <div><span className="stat-label">Provider</span><b>{model.provider}</b> · {model.vendor}</div>
        <div><span className="stat-label">Price</span>{pricePerMillion(model.pricing)} <span className="muted small">({model.free ? 'free tier' : 'paid'})</span></div>
        <div><span className="stat-label">Context</span>{fmtContext(model.contextLength)} tokens</div>
        <div><span className="stat-label">Capabilities</span>
          {[model.tools && '🛠️ tool calling', model.structured && '🧩 structured output', model.reasoning && '🧠 reasoning', model.vision && '🖼️ image input', model.audio && '🔊 audio input', model.video && '🎬 video input'].filter(Boolean).join(' · ') || '—'}
        </div>
        <div><span className="stat-label">Latest test</span><RunSummary run={run} /> {run && <span className="muted small">· {fmtWhen(run.finishedAt || run.startedAt)}</span>}</div>
      </div>
      {model.description && <p className="muted small">{model.description}</p>}
      {run && run.tests?.length > 0 && (
        <table className="mc-table mc-mini">
          <thead><tr><th>Test</th><th>Status</th><th>Score</th><th>Calls</th><th>Time</th><th>Tokens</th><th>What happened</th></tr></thead>
          <tbody>
            {run.tests.map((t) => (
              <tr key={t.id}>
                <td>{t.icon} {t.label}</td>
                <td><span className={`mc-badge st-${t.status}`}>{t.status}</span></td>
                <td><Score value={t.status === 'ok' ? t.score : null} /></td>
                <td>{t.calls ?? '—'}</td>
                <td>{fmtMs(t.ms)}</td>
                <td>{fmtTokens(t.tokens?.total || 0)}</td>
                <td>
                  {t.checks?.length > 0 && <div className="mc-checks">{t.checks.map((c, i) => <span key={i} className={c.ok ? 'ok' : 'no'}>{c.ok ? '✓' : '✗'} {c.label}</span>)}</div>}
                  {t.error && <div className="tool-err">{t.error}</div>}
                  {t.detail && <div className="mc-raw">{t.detail}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {run?.errors?.length > 0 && <div className="tool-err">Errors: {run.errors.map((e, i) => <span key={i}>[{e.test}] {e.message}</span>)}</div>}
      <div className="tool-try-actions">
        <button className="btn small" disabled={!!busy} onClick={() => onRun(model, simulated)}>▶ {simulated ? 'Run simulated demo for this model' : 'Run test'}</button>
        <span className="muted small">Only the mock {MOCK_TOOL_NAME} tool is sent. Free-tier limits depend on the provider and model.</span>
      </div>
    </div>
  );
}

// ── assignments ─────────────────────────────────────────────────────────────
const modelLabel = (m) => `${m.name || m.id}${m.free ? ' · free' : ''}`;
function modelRef(modelId, models) {
  if (!modelId) return null;
  const m = models.find((x) => x.id === modelId);
  return { provider: m?.provider || 'openrouter', modelId, name: m?.name || modelId };
}

function AssignmentRow({ agent, areaName, models, runs, onSave }) {
  const a = agent.modelAssignment || null;
  const [open, setOpen] = useState(false);
  const draftFrom = (v) => ({ primaryId: v?.primary?.modelId || '', backupId: v?.backup?.modelId || '', usageBudgetTokens: v?.usageBudgetTokens || 0, autonomy: v?.autonomy == null ? '' : String(v.autonomy) });
  const [draft, setDraft] = useState(() => draftFrom(a));
  // Re-sync the editor whenever the saved assignment changes (e.g. Approve all drafts, or another tab saved it).
  const stamp = a ? `${a.updatedAt || 0}|${a.approved ? 1 : 0}|${a.primary?.modelId || ''}|${a.backup?.modelId || ''}|${a.usageBudgetTokens || 0}|${a.autonomy ?? ''}` : 'none';
  useEffect(() => { setDraft(draftFrom(a)); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [stamp]);
  const tested = useMemo(() => {
    const ids = new Set((runs || []).filter((r) => !r.simulated).map((r) => r.modelId));
    return models.filter((m) => ids.has(m.id));
  }, [models, runs]);
  const free = useMemo(() => models.filter((m) => m.free), [models]);
  const rest = useMemo(() => { const seen = new Set([...tested.map((m) => m.id), ...free.map((m) => m.id)]); return models.filter((m) => !seen.has(m.id)); }, [models, tested, free]);
  const granted = Object.values(agent.tools || {}).filter((g) => g?.enabled).length;
  const status = !a ? 'none' : (a.approved ? 'approved' : 'draft');
  const brain = agent.live && agent.cfg ? `${agent.cfg.provider || 'provider'} · ${agent.cfg.model || 'model'}` : 'simulated villager (no live model)';

  function build(approved) {
    const base = normModelAssignment({
      primary: modelRef(draft.primaryId, models), backup: modelRef(draft.backupId, models),
      usageBudgetTokens: draft.usageBudgetTokens, autonomy: draft.autonomy === '' ? null : Number(draft.autonomy),
      approved, approvedAt: approved ? Date.now() : null, updatedAt: Date.now(),
    });
    return base;
  }
  function saveDraft() { const v = build(false); if (!v) return; onSave(agent.id, v); setOpen(false); }
  function approve() { const v = build(true); if (!v) return; onSave(agent.id, v); setOpen(false); }
  function revoke() { if (a) onSave(agent.id, { ...a, approved: false, approvedAt: null, updatedAt: Date.now() }); }

  const optGroups = (
    <>
      <option value="">— none —</option>
      {tested.length > 0 && <optgroup label="Tested models">{tested.map((m) => <option key={m.id} value={m.id}>{modelLabel(m)}</option>)}</optgroup>}
      {free.length > 0 && <optgroup label="Free models (live catalogue)">{free.map((m) => <option key={m.id} value={m.id}>{modelLabel(m)}</option>)}</optgroup>}
      {rest.length > 0 && <optgroup label={`All other models (${rest.length})`}>{rest.map((m) => <option key={m.id} value={m.id}>{modelLabel(m)}</option>)}</optgroup>}
    </>
  );

  return (
    <div className={`mc-assign ${status}`} data-assign-agent={agent.id}>
      <div className="mc-assign-head">
        <span className="mc-assign-name">{agent.emoji} <b>{agent.name}</b> <span className="muted small">{roleOf(agent.roleId).name} · {areaName || 'no area'}</span></span>
        <span className="muted small">Brain: {brain} · 🧰 {granted} tool{granted === 1 ? '' : 's'}</span>
        <span className={`mc-badge as-${status}`}>{status === 'approved' ? `Approved ✓${a?.approvedAt ? ' · ' + fmtWhen(a.approvedAt) : ''}` : status === 'draft' ? 'Draft — awaiting approval' : 'Not reviewed'}</span>
        <button className="btn ghost small" onClick={() => { if (!open) setDraft(draftFrom(a)); setOpen((v) => !v); }}>{open ? 'Close' : 'Review'}</button>
      </div>
      {!open && a && (
        <div className="muted small mc-assign-sum">
          Primary: {a.primary ? <code>{a.primary.modelId}</code> : '—'} · Backup: {a.backup ? <code>{a.backup.modelId}</code> : '—'} · Budget: {a.usageBudgetTokens ? `${fmtTokens(a.usageBudgetTokens)} tokens` : 'no limit'} · Autonomy: {a.autonomy == null ? 'town default' : `${a.autonomy}%`}
        </div>
      )}
      {open && (
        <div className="mc-assign-edit">
          <div className="tool-try-grid">
            <label>Primary model
              <select value={draft.primaryId} onChange={(e) => setDraft((d) => ({ ...d, primaryId: e.target.value }))}>{optGroups}</select>
            </label>
            <label>Backup model
              <select value={draft.backupId} onChange={(e) => setDraft((d) => ({ ...d, backupId: e.target.value }))}>{optGroups}</select>
            </label>
            <label>Usage budget (tokens, 0 = no limit)
              <input type="number" min="0" step="1000" value={draft.usageBudgetTokens} onChange={(e) => setDraft((d) => ({ ...d, usageBudgetTokens: Math.max(0, Number(e.target.value) || 0) }))} />
            </label>
            <label>Autonomy level (0–100%, blank = town default)
              <input type="number" min="0" max="100" step="5" placeholder="town default" value={draft.autonomy} onChange={(e) => setDraft((d) => ({ ...d, autonomy: e.target.value === '' ? '' : Math.max(0, Math.min(100, Number(e.target.value) || 0)) }))} />
            </label>
          </div>
          <p className="muted small">Tool permissions stay in the shared Tool Library (currently {granted} tool{granted === 1 ? '' : 's'} granted to {agent.name.split(' ')[0]}). Approving only stores this model assignment on the agent — the current brain connection is not changed and nothing starts calling a model by itself.</p>
          {a && a.approved && <p className="muted small">⚠️ This assignment is already approved. Save draft to edit it — the new version needs approval again.</p>}
          <div className="tool-try-actions">
            <button className="btn ghost small" disabled={!draft.primaryId && !draft.backupId} onClick={saveDraft}>Save draft</button>
            <button className="btn small gold" disabled={!draft.primaryId && !draft.backupId} onClick={approve}>Approve ✓</button>
            {a && a.approved && <button className="btn ghost small danger-inline" onClick={revoke}>Revoke approval</button>}
            {a && <button className="btn ghost small danger-inline" onClick={() => { onSave(agent.id, null); setOpen(false); }}>Remove</button>}
          </div>
        </div>
      )}
    </div>
  );
}

// ── agent runtime: usage, budgets, real/mock runs, self-tests (Phase 2) ─────
const RT_STATUS = {
  done: ['✅ done', 'st-done'], error: ['❌ failed', 'st-error'], rate_limited: ['⏳ rate limited', 'st-rate_limited'],
  cancelled: ['⏹ cancelled', 'st-cancelled'], budget_exhausted: ['💸 budget reached', 'st-done_with_errors'],
  not_assigned: ['not assigned', 'as-none'], not_approved: ['draft not approved', 'as-draft'],
};
const RT_TOOL_STATUS = { ok: '✓ ran', denied: '🚫 denied', pending: '🔔 awaiting approval', error: '✕ error', timeout: '⏱ timeout' };

export function AgentRuntimePane({ town, configured, providerLabel, onRunTask, onResetBudget, onApplyDrafts }) {
  const agents = town.agents || [];
  const usage = town.modelUsage || {};
  const approved = agents.filter((a) => a.modelAssignment?.approved);
  const [agentId, setAgentId] = useState(() => (approved[0] || agents[0] || {}).id || '');
  const [task, setTask] = useState('In one short paragraph, say what you are working on today and name one next step.');
  const [simulated, setSimulated] = useState(false);
  const [failPrimary, setFailPrimary] = useState(false);
  const [callTool, setCallTool] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState(null);
  const [msg, setMsg] = useState('');
  const [tests, setTests] = useState(null);
  const [testing, setTesting] = useState(false);
  const [sugMsg, setSugMsg] = useState('');

  const agent = agents.find((a) => a.id === agentId) || null;
  const totals = usage.totals || {};
  const real = totals.real || {};
  const mock = totals.mock || {};
  const log = usage.log || [];
  const pendingDrafts = agents.filter((a) => a.modelAssignment && !a.modelAssignment.approved).length;
  const noAssignment = agents.filter((a) => !a.modelAssignment).length;
  const aState = agent ? budgetState(agent, usage) : null;
  const assign = agent?.modelAssignment || null;
  let runNote;
  if (!assign) {
    runNote = agent?.modelAssignment
      ? '⚠️ This assignment is a draft — approve it in Agent assignments before running.'
      : '⚠️ This agent has no assignment yet. Prepare one in Agent assignments (review + approve). Nothing is assigned automatically.';
  } else if (!assign.approved) {
    runNote = '⚠️ This assignment is a draft — approve it in Agent assignments before running.';
  } else {
    runNote = (
      <>
        Will use <b>{assign.primary ? assign.primary.modelId : '—'}</b>{assign.backup ? <> then backup <b>{assign.backup.modelId}</b></> : ' (no backup)'}.
        {' '}Budget: {aState?.budget ? `${fmtTokens(aState.used)} / ${fmtTokens(aState.budget)} tokens this cycle` : 'no limit'}.{' '}
        {simulated
          ? 'Simulated run: mock tokens are never charged to the budget.'
          : (configured
            ? 'Real run through the Model Gateway — one call at a time; a 429 is shown with its retry time, not retried.'
            : `⚠️ ${providerLabel} is not connected, so a real run will fail with a configuration error. Tick “Simulated” to try the flow.`)}
      </>
    );
  }

  async function run() {
    if (running || !agent || !task.trim()) return;
    setMsg(''); setResult(null); setRunning(true);
    try {
      const r = await onRunTask({ agentId, task: task.trim(), simulated, failPrimary, callTool });
      setResult(r);
      if (r.status === 'rate_limited') {
        setMsg(`The provider rate-limited this call${r.retryAfter ? ` (retry after ~${Math.round(r.retryAfter)}s)` : ''}: ${r.error || 'try again later'}. Nothing was retried automatically — free-model quotas reset on the provider’s schedule.`);
      } else if (!r.simulated && r.status !== 'done') {
        setMsg(`Run ended with “${(RT_STATUS[r.status] || [r.status])[0]}”: ${r.error || 'see details below.'}`);
      }
    } catch (e) {
      setMsg('Run failed unexpectedly: ' + (e?.message || String(e)));
    }
    setRunning(false);
  }

  async function selfTest() {
    if (testing) return;
    setTesting(true); setTests(null);
    await sleep(30);
    try { setTests(await runRuntimeSelfTests()); }
    catch (e) { setMsg('Self-tests could not run: ' + (e?.message || String(e))); }
    setTesting(false);
  }

  function suggest() {
    try {
      const drafts = draftAssignmentsFromRuns(town);
      if (!drafts.length) {
        setSugMsg('No suggestions right now: this needs completed REAL benchmark runs in Test history, and at least one agent with no assignment yet (existing drafts and approvals are never overwritten).');
        return;
      }
      onApplyDrafts(drafts);
      setSugMsg(`Saved ${drafts.length} unapproved draft${drafts.length === 1 ? '' : 's'} — open “Agent assignments” to review and press Approve ✓. Nothing is active until you approve it.`);
    } catch (e) { setSugMsg('Could not build suggestions: ' + (e?.message || String(e))); }
  }

  return (
    <div className="tool-pane" data-agent-runtime>
      <div className="mc-actions-row" style={{ flexWrap: 'wrap' }}>
        <span className="muted small">Phase 2 agent runtime: only <b>approved</b> assignments run. Each run tries the <b>primary</b> model, then the <b>backup</b> once if it fails — no retry loops; rate limits are surfaced with the provider’s message and retry time. Budgets count <b>real tokens</b> per agent per cycle; simulated runs are badged <span className="mc-badge sim">SIMULATED</span> and never spend budget. Approved {approved.length}/{agents.length} · drafts awaiting approval {pendingDrafts} · not reviewed {noAssignment}.</span>
        <button className="btn ghost small" onClick={() => onResetBudget(null)} data-rt-reset-all>↺ Reset all budget cycles</button>
      </div>

      <div className="mc-detail-grid" data-usage-totals>
        <div><span className="stat-label">Real runs · calls</span><b>{real.runs || 0}</b> runs · {real.calls || 0} calls ({real.okCalls || 0} ok, {real.failedCalls || 0} failed)</div>
        <div><span className="stat-label">Real tokens</span><b>{fmtTokens(real.totalTokens || 0)}</b> <span className="muted small">({fmtTokens(real.promptTokens || 0)} in / {fmtTokens(real.completionTokens || 0)} out)</span></div>
        <div><span className="stat-label">Real cost</span><b>{fmtUsd(real.costUsd || 0)}</b> <span className="muted small">{real.costUnknownCalls ? `+ ${real.costUnknownCalls} call(s) where the provider gave no cost` : 'as reported by the provider'}</span></div>
        <div><span className="stat-label">Simulated runs (mock)</span><span className="mc-badge sim">SIMULATED</span> <b>{mock.runs || 0}</b> runs · {fmtTokens(mock.totalTokens || 0)} mock tokens <span className="muted small">— never counted in real totals or budgets</span></div>
      </div>

      <div className="mc-assign" style={{ marginTop: 10 }}>
        <div className="mc-assign-head"><span className="mc-assign-name">▶ Run a task as one agent</span></div>
        <div className="mc-assign-edit">
          <div className="tool-try-grid">
            <label>Agent
              <select value={agentId} onChange={(e) => { setAgentId(e.target.value); setResult(null); setMsg(''); }} data-rt-agent>
                {agents.map((a) => <option key={a.id} value={a.id}>{a.emoji} {a.name} — {!a.modelAssignment ? 'no assignment' : a.modelAssignment.approved ? `approved: ${a.modelAssignment.primary?.modelId || a.modelAssignment.backup?.modelId}${a.modelAssignment.backup ? ` → ${a.modelAssignment.backup.modelId}` : ''}` : 'draft (not approved)'}</option>)}
              </select>
            </label>
            <label>Task
              <textarea rows={2} value={task} onChange={(e) => setTask(e.target.value)} placeholder="What should this agent do?" style={{ minHeight: 54 }} data-rt-task />
            </label>
          </div>
          <div className="tool-try-actions" style={{ flexWrap: 'wrap' }}>
            <label className="mc-check"><input type="checkbox" checked={simulated} onChange={(e) => setSimulated(e.target.checked)} data-rt-sim /> Simulated (mock response — no API call)</label>
            {simulated && <label className="mc-check"><input type="checkbox" checked={failPrimary} onChange={(e) => setFailPrimary(e.target.checked)} /> Pretend the primary is down (demo fallback)</label>}
            {simulated && <label className="mc-check"><input type="checkbox" checked={callTool} onChange={(e) => setCallTool(e.target.checked)} /> Ask to call the first offered tool</label>}
          </div>
          <p className="muted small">{runNote}</p>
          <div className="tool-try-actions">
            <button className="btn small gold" disabled={running || !agent || !task.trim()} onClick={run} data-rt-run>{running ? '⏳ Running…' : simulated ? '▶ Run simulated (mock)' : '▶ Run with real model'}</button>
            {running && <span className="muted small">{simulated ? 'Mock responder — no network call.' : 'Waiting for the model… the request times out after 55s on the gateway.'}</span>}
          </div>
          {msg && <div className="mc-msg" role="alert">{msg} <button className="btn ghost small" onClick={() => setMsg('')}>Dismiss</button></div>}
        </div>
      </div>

      {result && (
        <div className="mc-assign" data-rt-result>
          <div className="mc-assign-head">
            <span className="mc-assign-name">Result for {result.agentName}</span>
            {result.simulated
              ? <span className="mc-badge sim">SIMULATED — mock responder, no model was called</span>
              : <span className="mc-badge st-done">REAL — model response via {result.model?.provider || 'gateway'}</span>}
            <span className={`mc-badge ${(RT_STATUS[result.status] || ['', ''])[1]}`}>{(RT_STATUS[result.status] || [result.status])[0]}</span>
          </div>
          <div className="muted small mc-assign-sum">
            Model: {result.model ? <code>{result.model.provider} / {result.model.modelId}</code> : '—'} · Calls: {result.calls} ({result.okCalls} ok) · Tokens: {fmtTokens(result.usage?.totalTokens || 0)} · {fmtMs(result.ms)}
          </div>
          {result.attempts?.length > 0 && (
            <div className="muted small">Attempts: {result.attempts.map((a, i) => <span key={i}>{i > 0 ? ' → ' : ''}<b>{a.role}</b> <code>{a.modelId}</code> {a.ok ? '✓' : `✕ ${a.code}${a.retryAfter ? ` (retry after ~${Math.round(a.retryAfter)}s)` : ''}`}</span>)}</div>
          )}
          {result.text && <div className="mc-raw">{result.text}</div>}
          {result.toolCalls?.length > 0 && (
            <ul className="muted small" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {result.toolCalls.map((t, i) => <li key={i}>🛠️ <code>{t.toolId}</code> — {RT_TOOL_STATUS[t.status] || t.status}{t.error ? `: ${t.error}` : ''}{t.resultPreview ? <span> → {t.resultPreview}</span> : ''}</li>)}
            </ul>
          )}
          {result.errors?.length > 0 && <div className="tool-err">{result.errors.map((e, i) => <span key={i}>[{e.code}] {e.message} </span>)}</div>}
          <div className="muted small">{result.simulated ? 'Mock tokens are tracked separately and never charged to the agent’s budget.' : 'Recorded in the central usage tracker and the agent’s budget cycle. This was a real model response.'}</div>
        </div>
      )}

      <h4 className="tool-title" style={{ marginTop: 12 }}>📈 Usage &amp; budgets per agent</h4>
      <div className="mc-table-wrap">
        <table className="mc-table mc-mini" data-usage-table>
          <thead><tr><th>Agent</th><th>Assignment</th><th>Real · this cycle</th><th>Mock (simulated)</th><th>Lifetime real</th><th>Last run</th><th></th></tr></thead>
          <tbody>
            {agents.map((a) => {
              const u = usage.agents?.[a.id];
              const b = budgetState(a, usage);
              const as = a.modelAssignment;
              return (
                <tr key={a.id}>
                  <td>{a.emoji} <b>{a.name}</b><div className="muted small">{roleOf(a.roleId).name}</div></td>
                  <td>
                    {!as ? <span className="mc-badge as-none">not reviewed</span> : (
                      <>
                        {as.approved ? <span className="mc-badge as-approved">approved ✓</span> : <span className="mc-badge as-draft">draft — not approved</span>}
                        <div className="muted small">{as.primary ? <code>{as.primary.modelId}</code> : '—'}{as.backup ? <> → <code>{as.backup.modelId}</code></> : ''}</div>
                      </>
                    )}
                  </td>
                  <td>{b.budget > 0 ? <>{fmtTokens(b.used)} / {fmtTokens(b.budget)} <span className="muted small">({b.pct}%)</span>{b.limited ? <div className="tool-err">Budget reached — real runs blocked</div> : null}</> : <>{fmtTokens(u?.cycle?.totalTokens || 0)} <span className="muted small">· no limit</span></>}</td>
                  <td><span className="mc-badge sim">SIM</span> {fmtTokens(u?.mock?.totalTokens || 0)} <span className="muted small">· {u?.mock?.runs || 0} runs</span></td>
                  <td>{fmtTokens(u?.lifetime?.totalTokens || 0)} <span className="muted small">· {u?.lifetime?.calls || 0} calls</span></td>
                  <td>{u?.lastRunAt ? <>{fmtWhen(u.lastRunAt)}<div className="muted small">{u.lastSource === 'real' ? 'REAL' : 'SIMULATED'} · {u.lastStatus}</div></> : <span className="muted small">never</span>}</td>
                  <td>{u?.cycle?.totalTokens > 0 && <button className="btn ghost small" onClick={() => onResetBudget(a.id)} title="Start a new budget cycle for this agent (lifetime totals are kept)">↺ Reset cycle</button>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mc-actions-row" style={{ marginTop: 10, flexWrap: 'wrap' }}>
        <button className="btn small" disabled={testing} onClick={selfTest} data-rt-selftest>{testing ? '⏳ Running…' : '🧪 Run mock self-tests (assignment, fallback, budget, tools)'}</button>
        <button className="btn ghost small" onClick={suggest} data-rt-suggest>✨ Suggest drafts from real test results</button>
        <span className="muted small">Self-tests use fake model responders <span className="mc-badge sim">SIMULATED</span> — no API calls, and saved data is never touched. Suggestions are unapproved drafts only.</span>
      </div>
      {sugMsg && <div className="mc-msg" role="status">{sugMsg}</div>}
      {tests && (
        <div className="mc-assign" data-rt-tests>
          <div className="mc-assign-head">
            <span className="mc-assign-name">Mock self-tests</span>
            <span className="mc-badge sim">SIMULATED — mock responders, no real model</span>
            <span className={`mc-badge ${tests.passed === tests.total ? 'st-done' : 'st-error'}`}>{tests.passed}/{tests.total} passed</span>
          </div>
          <table className="mc-table mc-mini">
            <thead><tr><th>Case</th><th>Result</th><th>What happened</th></tr></thead>
            <tbody>
              {tests.cases.map((c) => (
                <tr key={c.id}>
                  <td><code>{c.id}</code></td>
                  <td><span className={`mc-badge ${c.ok ? 'st-done' : 'st-error'}`}>{c.ok ? '✓ PASS' : '✗ FAIL'}</span></td>
                  <td><div>{c.label}</div><div className="muted small mc-raw">{c.detail}</div></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h4 className="tool-title" style={{ marginTop: 12 }}>🧾 Recent agent runs (central usage log)</h4>
      {!log.length ? <p className="muted small">No agent runs recorded yet. Run a task above (or the mock self-tests, which never write to the log) to see entries here.</p> : (
        <div className="mc-table-wrap">
          <table className="mc-table mc-mini" data-usage-log>
            <thead><tr><th>When</th><th>Agent</th><th>Source</th><th>Status</th><th>Model</th><th>Calls</th><th>Tokens</th><th>Tools</th><th>Error</th></tr></thead>
            <tbody>
              {log.slice(0, 14).map((e) => (
                <tr key={e.id}>
                  <td>{fmtWhen(e.at)}</td>
                  <td>{e.agentName}</td>
                  <td>{e.source === 'real' ? <span className="mc-badge st-done">REAL</span> : <span className="mc-badge sim">SIMULATED</span>}</td>
                  <td><span className={`mc-badge ${(RT_STATUS[e.status] || ['', ''])[1]}`}>{(RT_STATUS[e.status] || [e.status])[0]}</span></td>
                  <td>{e.modelId ? <code>{e.modelId}</code> : '—'}</td>
                  <td>{e.calls}{e.calls ? ` (${e.okCalls} ok)` : ''}</td>
                  <td>{fmtTokens(e.totalTokens)}</td>
                  <td>{e.tools?.length ? e.tools.map((t) => `${t.toolId}:${t.status}`).join(', ') : '—'}</td>
                  <td>{e.error ? <span className="tool-err">{String(e.error).slice(0, 140)}</span> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── main modal ──────────────────────────────────────────────────────────────
// The Testing Centre is free-models-only: paid models are filtered out of the
// catalogue the moment it arrives (live list or offline snapshot), so they are
// never listed, testable or assignable from here.
export const freeCatalogue = (list) => (list || []).filter((m) => m && m.free === true);

export function ModelCentreModal({ town, onClose, onAddRun, onClearRuns, onSetAssignment, onRunTask, onResetBudget, onApplyDrafts }) {
  const [tab, setTab] = useState('dashboard');
  const [providerId] = useState('openrouter');
  const [providers, setProviders] = useState(null);
  const [cat, setCat] = useState({ loading: true, models: [], source: null, error: null, fetchedAt: null });
  const [q, setQ] = useState('');
  const [vendor, setVendor] = useState('all');
  const [freeOnly, setFreeOnly] = useState(false);
  const [toolsOnly, setToolsOnly] = useState(false);
  const [compareIds, setCompareIds] = useState([]);
  const [expanded, setExpanded] = useState(null);
  const [demo, setDemo] = useState(false);
  const [running, setRunning] = useState(null);
  const [msg, setMsg] = useState('');
  const abortRef = useRef(null);
  const runs = town?.modelLab?.runs || [];

  useEffect(() => {
    let dead = false;
    (async () => {
      const [p, c] = await Promise.all([fetchProviders(), fetchModels(providerId)]);
      if (dead) return;
      setProviders(p);
      setCat({ loading: false, models: freeCatalogue(c.models), source: c.source, error: c.error, fetchedAt: c.fetchedAt });
    })();
    return () => { dead = true; abortRef.current?.abort(); };
  }, [providerId]);

  async function refreshCatalogue() {
    setCat((c) => ({ ...c, loading: true }));
    const c = await fetchModels(providerId, { fresh: true });
    setCat({ loading: false, models: freeCatalogue(c.models), source: c.source, error: c.error, fetchedAt: c.fetchedAt });
  }

  const openrouter = providers?.providers?.find((p) => p.id === providerId) || null;
  const configured = !!openrouter?.configured;
  const latestByModel = useMemo(() => { const map = new Map(); runs.forEach((r) => { const cur = map.get(r.modelId); const better = !cur || (cur.simulated && !r.simulated) || (cur.simulated === !!r.simulated && (r.startedAt || 0) > (cur.startedAt || 0)); if (better) map.set(r.modelId, r); }); return map; }, [runs]);
  const vendors = useMemo(() => [...new Set(cat.models.map((m) => m.vendor).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [cat.models]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return cat.models.filter((m) => {
      if (freeOnly && !m.free) return false;
      if (toolsOnly && !m.tools) return false;
      if (vendor !== 'all' && m.vendor !== vendor) return false;
      if (!needle) return true;
      return m.id.toLowerCase().includes(needle) || m.name.toLowerCase().includes(needle) || String(m.vendor || '').toLowerCase().includes(needle);
    });
  }, [cat.models, q, vendor, freeOnly, toolsOnly]);

  function toggleCompare(id) {
    setCompareIds((ids) => ids.includes(id) ? ids.filter((x) => x !== id) : (ids.length >= 4 ? ids : [...ids, id]));
  }

  async function runQueue(models, simulated) {
    if (running) return;
    const queue = (models || []).filter(Boolean).slice(0, 6);
    if (!queue.length) { setMsg('Select a model first.'); return; }
    if (!simulated && !configured) {
      setMsg('OpenRouter is not connected yet — add the OPENROUTER_API_KEY secret to the Worker in Cloudflare, or tick “Simulated demo” to try the flow without real API calls.');
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setMsg('');
    for (let i = 0; i < queue.length; i++) {
      if (ctrl.signal.aborted) break;
      if (i > 0) await sleep(simulated ? 150 : 1600, ctrl.signal);
      if (ctrl.signal.aborted) break;
      const model = queue[i];
      setRunning({ index: i, total: queue.length, model, simulated, label: 'Starting…', tests: [] });
      const run = await runBenchmark({
        provider: model.provider || providerId, model,
        callChat: simulated ? makeSimulatedCallChat(model) : gatewayChat,
        signal: ctrl.signal, paceMs: simulated ? 40 : 1100,
        onProgress: (p) => setRunning((r) => r ? { ...r, label: p.label || (p.test ? `${p.test.icon} ${p.test.label}` : r.label), tests: p.run.tests.map((t) => ({ id: t.id, label: t.label, icon: t.icon, status: t.status })) } : r),
      });
      run.simulated = !!simulated;
      onAddRun(run);
      if (!simulated && run.status === 'error' && run.errors?.[0]) {
        setMsg(`Test failed for ${model.name || model.id}: ${run.errors[0].message}`);
        break;
      }
    }
    setRunning(null);
    abortRef.current = null;
  }
  function stopRuns() { abortRef.current?.abort(); setRunning((r) => r ? { ...r, label: 'Stopping after the current call…' } : r); }

  const selectedModels = useMemo(() => compareIds.map((id) => cat.models.find((m) => m.id === id)).filter(Boolean), [compareIds, cat.models]);
  const testedModels = useMemo(() => { const ids = [...new Set(runs.filter((r) => !r.simulated).map((r) => r.modelId))]; return ids.map((id) => cat.models.find((m) => m.id === id) || { id, name: id, provider: 'openrouter', free: false, tools: false }).slice(0, 4); }, [runs, cat.models]);
  const compareList = useMemo(() => { const list = selectedModels.length >= 2 ? selectedModels.slice(0, 4) : testedModels; return list; }, [selectedModels, testedModels]);
  const agents = town.agents || [];
  const areas = town.areas || [];
  const pendingDrafts = agents.filter((a) => a.modelAssignment && !a.modelAssignment.approved);
  const approvedCount = agents.filter((a) => a.modelAssignment?.approved).length;

  const tabs = [
    { id: 'dashboard', label: `📊 Dashboard${cat.models.length ? ` (${cat.models.length})` : ''}` },
    { id: 'compare', label: `⚖️ Compare${compareList.length ? ` (${compareList.length})` : ''}` },
    { id: 'history', label: `🕘 Test history (${runs.length})` },
    { id: 'assign', label: `🎯 Agent assignments (${approvedCount}/${agents.length})` },
    { id: 'runtime', label: `⚙️ Agent runs · usage${town?.modelUsage?.log?.length ? ` (${town.modelUsage.log.length})` : ''}` },
  ];

  return (
    <div className="drawer-backdrop center" onClick={(e) => { if (e.target === e.currentTarget && !running) onClose(); }}>
      <div className="modal mc-modal" data-model-centre role="dialog" aria-label="Village Model Testing Centre">
        <button className="close" onClick={onClose} disabled={!!running} aria-label="Close">✕</button>
        <h3>🧪 Village Model Testing Centre</h3>
        <p className="muted small">Discover models, run the same benchmark on each, compare real results and prepare model assignments for your villagers. Tests only ever use the harmless mock tool <code>{MOCK_TOOL_NAME}</code> — nothing is published, paid for, messaged or changed. API keys stay in Cloudflare, never in this page.</p>

        <div className={`mc-banner ${providers?.gateway && configured ? 'ok' : providers && !providers.gateway ? 'err' : 'warn'}`} data-gateway-status>
          {!providers ? 'Checking the Model Gateway…'
            : !providers.gateway ? `⚠️ Model Gateway offline (${providers.error || 'unreachable'}). Open the published site to run real tests.`
            : configured ? `✅ ${openrouter.label} connected through the Model Gateway — the ${openrouter.keyEnv} secret stays in Cloudflare and is never sent to the browser.`
            : `🔑 ${openrouter.label} is not connected yet: add the secret ${openrouter.keyEnv} in Cloudflare → Worker “ai-town” → Settings → Variables and Secrets, then redeploy. Model discovery works without a key; running real tests needs it.`}
        </div>

        <div className="mc-catline">
          {cat.loading ? 'Loading model catalogue…' : (
            <>
              {cat.source === 'live'
                ? <span>📡 <b>Live catalogue</b> from {providerId} · fetched {fmtWhen(cat.fetchedAt)} · {cat.models.length} free models ({cat.models.filter((m) => m.tools).length} tool-capable) · <b>free models only</b> — paid models are hidden here</span>
                : <span title={cat.error || ''}>🗂️ <b>Offline snapshot</b> from {fmtWhen(cat.fetchedAt)} · {cat.models.length} free models · <b>free models only</b> — paid models are hidden here. Live catalogue unavailable{cat.error ? ` (${String(cat.error).slice(0, 110)}${String(cat.error).length > 110 ? '…' : ''})` : ''}. The Testing Centre always prefers the live list.</span>}
              <button className="btn ghost small" onClick={refreshCatalogue} disabled={cat.loading}>↻ Refresh</button>
            </>
          )}
        </div>

        <div className="tool-tabs mc-tabs">
          {tabs.map((t) => <button key={t.id} className={tab === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>{t.label}</button>)}
        </div>

        <RunProgress running={running} onCancel={stopRuns} />
        {msg && <div className="mc-msg" role="alert">{msg} <button className="btn ghost small" onClick={() => setMsg('')}>Dismiss</button></div>}

        {tab === 'dashboard' && (
          <div className="tool-pane">
            <div className="mc-toolbar">
              <input className="mc-search" type="search" placeholder="Search models, IDs or developers…" value={q} onChange={(e) => setQ(e.target.value)} data-mc-search />
              <select value={vendor} onChange={(e) => setVendor(e.target.value)} aria-label="Filter by developer">
                <option value="all">All developers</option>
                {vendors.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
              <label className="mc-check"><input type="checkbox" checked={freeOnly} onChange={(e) => setFreeOnly(e.target.checked)} data-mc-free /> Free models only</label>
              <label className="mc-check"><input type="checkbox" checked={toolsOnly} onChange={(e) => setToolsOnly(e.target.checked)} /> Tool calling</label>
              <label className="mc-check"><input type="checkbox" checked={demo} onChange={(e) => setDemo(e.target.checked)} data-mc-demo /> Simulated demo</label>
            </div>
            <div className="mc-actions-row">
              <button className="btn" disabled={!filtered.length || !!running} onClick={() => runQueue(filtered.slice(0, 6), demo)} data-mc-run-filtered>▶ Run test on the first {Math.min(6, filtered.length)} filtered</button>
              <button className="btn ghost" disabled={compareIds.length < 2} onClick={() => setTab('compare')} data-mc-compare-btn>⚖️ Compare models ({compareIds.length})</button>
              <span className="muted small">Tick “Simulated demo” for fake results when no key is connected — simulated runs are always badged and never count as real model results. Runs are sequential to respect rate limits; max 6 models per batch.</span>
            </div>
            <div className="mc-table-wrap">
              <table className="mc-table">
                <thead>
                  <tr>
                    <th>Model (provider)</th><th>Free / Paid</th><th>Tools</th><th>Reasoning</th><th>Structured</th><th>Tool use</th><th>Overall</th><th>Avg time</th><th>Tokens</th><th>Est. cost</th><th>Actions</th><th>Compare</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((m) => {
                    const run = latestByModel.get(m.id) || null;
                    const open = expanded === m.id;
                    return (
                      <React.Fragment key={m.id}>
                        <tr className={open ? 'mc-row open' : 'mc-row'} data-model-row={m.id}>
                          <td>
                            <div className="mc-model-name">{m.name} {m.free && <span className="mc-badge free">FREE</span>}</div>
                            <code>{m.id}</code>
                            <div className="muted small">{m.provider} · {m.vendor} · ctx {fmtContext(m.contextLength)}</div>
                          </td>
                          <td>{m.free ? <span className="mc-badge free">Free</span> : <span className="mc-badge paid">Paid</span>}</td>
                          <td>{m.tools ? '✓' : '—'}{m.structured ? <div className="muted small">JSON ✓</div> : null}</td>
                          <td><Score value={run && run.status !== 'error' ? run.scores?.reasoning : null} /></td>
                          <td><Score value={run && run.status !== 'error' ? run.scores?.structured : null} /></td>
                          <td><Score value={run && run.status !== 'error' ? run.scores?.tool_call : null} /></td>
                          <td><Score value={run ? run.overall / 100 : null} title={run?.simulated ? 'Simulated demo — not a real model result' : 'Weighted score across all benchmark tests'} />{run?.simulated && <span className="mc-sim-mark">sim</span>}<div className="muted small">{run ? RUN_BADGE[run.status] || run.status : ''}</div></td>
                          <td>{run ? fmtMs(run.avgMs) : '—'}</td>
                          <td>{run ? fmtTokens(run.tokens?.total) : '—'}</td>
                          <td>{run ? `${fmtUsd(run.cost?.usd ?? 0)}${run.cost?.estimated ? '*' : ''}` : '—'}</td>
                          <td>
                            <div className="mc-row-actions">
                              <button className="btn small" disabled={!!running || (!demo && !configured)} onClick={() => runQueue([m], demo)} title={!demo && !configured ? 'Connect OpenRouter first, or tick Simulated demo' : 'Run the benchmark on this model'}>▶ Run test</button>
                              <button className="btn ghost small" onClick={() => setExpanded(open ? null : m.id)}>{open ? 'Hide' : 'Details'}</button>
                            </div>
                          </td>
                          <td><input type="checkbox" checked={compareIds.includes(m.id)} onChange={() => toggleCompare(m.id)} aria-label={`Compare ${m.name}`} /></td>
                        </tr>
                        {open && (
                          <tr className="mc-row-details"><td colSpan={12}><ModelDetails model={m} run={run} busy={running} simulated={demo} onRun={(mm, sim) => runQueue([mm], sim)} /></td></tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                  {!filtered.length && <tr><td colSpan={12}><p className="muted">No models match these filters.</p></td></tr>}
                </tbody>
              </table>
            </div>
            <p className="muted small">* Estimated cost uses the provider-reported cost when available, otherwise token counts × the catalogue price. Free models may still have provider rate limits. A model is only shown as passing a test if the response actually passed the automatic checks.</p>
          </div>
        )}

        {tab === 'compare' && (
          <div className="tool-pane">
            <p className="muted small">Tick 2–4 models in the Dashboard to compare them here (or compare the latest tested models). Only real runs count as results; simulated runs are labelled.</p>
            {compareList.length === 0 ? (
              <div className="tool-empty">No models selected yet. Go to the <b>Dashboard</b>, tick “Compare” on two or more models, then come back — or run a test first.</div>
            ) : (
              <div className="mc-table-wrap">
                <table className="mc-table mc-compare">
                  <thead><tr><th>Metric</th>{compareList.map((m) => <th key={m.id}><div className="mc-model-name">{m.name}</div><code>{m.id}</code></th>)}</tr></thead>
                  <tbody>
                    {(() => {
                      const rows = [
                        ['Provider', (m) => m.provider, (m) => m.provider],
                        ['Free / Paid', (m) => (m.free ? 'Free' : 'Paid'), (m) => (m.free ? 'Free' : 'Paid')],
                        ['Tool calling support', (m) => (m.tools ? '✓' : '—'), (m) => (m.tools ? '✓' : '—')],
                        ['Structured output support', (m) => (m.structured ? '✓' : '—'), (m) => (m.structured ? '✓' : '—')],
                        ['Context window', (m) => fmtContext(m.contextLength), (m) => fmtContext(m.contextLength)],
                        ['Overall score', (m, r) => (r ? `${r.overall.toFixed(1)}%${r.simulated ? ' (sim)' : ''}` : '—'), (m, r) => r ? r.overall : null, 'max'],
                        ['Instruction following', (m, r) => (r ? pct(r.scores?.instruction ?? 0) : '—'), (m, r) => r?.scores?.instruction ?? null, 'max'],
                        ['Reasoning', (m, r) => (r ? pct(r.scores?.reasoning ?? 0) : '—'), (m, r) => r?.scores?.reasoning ?? null, 'max'],
                        ['Tool calling', (m, r) => (r ? pct(r.scores?.tool_call ?? 0) : '—'), (m, r) => r?.scores?.tool_call ?? null, 'max'],
                        ['Structured outputs', (m, r) => (r ? pct(r.scores?.structured ?? 0) : '—'), (m, r) => r?.scores?.structured ?? null, 'max'],
                        ['Reliability', (m, r) => (r ? pct(r.scores?.reliability ?? 0) : '—'), (m, r) => r?.scores?.reliability ?? null, 'max'],
                        ['Avg response time', (m, r) => (r ? fmtMs(r.avgMs) : '—'), (m, r) => r?.avgMs ?? null, 'min'],
                        ['Calls / tokens', (m, r) => (r ? `${r.calls} calls · ${fmtTokens(r.tokens?.total)} tok` : '—'), null],
                        ['Estimated cost', (m, r) => (r ? fmtUsd(r.cost?.usd ?? 0) : '—'), (m, r) => r?.cost?.usd ?? null, 'min'],
                        ['Status', (m, r) => (r ? `${RUN_BADGE[r.status] || r.status}${r.simulated ? ' · SIMULATED' : ''}` : 'Not tested'), null],
                        ['Last tested', (m, r) => (r ? fmtWhen(r.finishedAt || r.startedAt) : '—'), null],
                      ];
                      return rows.map(([label, fmt, val, best]) => {
                        const vals = compareList.map((m) => val(m, latestByModel.get(m.id) || null));
                        const nums = vals.filter((v) => typeof v === 'number' && Number.isFinite(v));
                        const bestVal = best === 'max' ? Math.max(...nums) : best === 'min' ? Math.min(...nums) : null;
                        return (
                          <tr key={label}>
                            <td><b>{label}</b></td>
                            {compareList.map((m) => {
                              const r = latestByModel.get(m.id) || null;
                              const v = val(m, r);
                              const win = bestVal != null && typeof v === 'number' && v === bestVal && nums.length > 1;
                              return <td key={m.id} className={win ? 'mc-win' : ''}>{fmt(m, r)}{win ? ' 🏆' : ''}</td>;
                            })}
                          </tr>
                        );
                      });
                    })()}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {tab === 'history' && (
          <div className="tool-pane">
            <div className="mc-actions-row">
              <button className="btn ghost small" disabled={!runs.length} onClick={() => downloadJson('ai-village-model-tests.json', { exportedAt: new Date().toISOString(), runs })}>⬇ Export history (JSON)</button>
              <button className="btn ghost small danger-inline" disabled={!runs.length || !!running} onClick={() => { if (window.confirm(`Delete all ${runs.length} saved test runs? This cannot be undone.`)) onClearRuns(); }}>🗑 Clear history</button>
              <span className="muted small">History is saved with your town on this device (latest {MAX_RUNS} runs). Errors are recorded too.</span>
            </div>
            {!runs.length ? <div className="tool-empty">No test runs yet. Open the Dashboard, pick a model (or tick Simulated demo) and press ▶ Run test.</div> : (
              <ul className="tool-log-list mc-history">
                {runs.map((r) => (
                  <li key={r.id} className="tool-log-item">
                    <details>
                      <summary>
                        <b>{r.modelName || r.modelId}</b>
                        {r.simulated && <span className="mc-badge sim">SIMULATED</span>}
                        <span className={`mc-badge st-${r.status}`}>{RUN_BADGE[r.status] || r.status}</span>
                        <span className="tool-status">Overall {r.overall != null ? `${r.overall}%` : '—'}</span>
                        <span className="tool-log-who">{fmtWhen(r.finishedAt || r.startedAt)}</span>
                        <span className="tool-log-meta">{fmtMs(r.avgMs)} · {fmtTokens(r.tokens?.total)} tok · {fmtUsd(r.cost?.usd ?? 0)}</span>
                      </summary>
                      <div className="tool-log-body">
                        <span className="tool-log-label">Model ID</span><code>{r.modelId}</code>
                        {r.errors?.length > 0 && <div className="tool-err">{r.errors.map((e, i) => <div key={i}>[{e.test}] {e.code}: {e.message}</div>)}</div>}
                        <table className="mc-table mc-mini">
                          <thead><tr><th>Test</th><th>Status</th><th>Score</th><th>Calls</th><th>Time</th><th>Tokens</th><th>Checks / details</th></tr></thead>
                          <tbody>
                            {(r.tests || []).map((t) => (
                              <tr key={t.id}>
                                <td>{t.icon} {t.label}</td>
                                <td><span className={`mc-badge st-${t.status}`}>{t.status}</span></td>
                                <td><Score value={t.status === 'ok' ? t.score : null} /></td>
                                <td>{t.calls ?? '—'}</td>
                                <td>{fmtMs(t.ms)}</td>
                                <td>{fmtTokens(t.tokens?.total || 0)}</td>
                                <td>
                                  {t.checks?.length > 0 && <div className="mc-checks">{t.checks.map((c, i) => <span key={i} className={c.ok ? 'ok' : 'no'}>{c.ok ? '✓' : '✗'} {c.label}</span>)}</div>}
                                  {t.error && <div className="tool-err">{t.error}</div>}
                                  {t.detail && <div className="mc-raw">{t.detail}</div>}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </details>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {tab === 'runtime' && (
          <AgentRuntimePane town={town} configured={configured} providerLabel={openrouter?.label || providerId}
            onRunTask={onRunTask} onResetBudget={onResetBudget} onApplyDrafts={onApplyDrafts} />
        )}

        {tab === 'assign' && (
          <div className="tool-pane">
            <div className="mc-actions-row">
              <span className="muted small">Prepare each villager’s <b>primary model</b>, <b>backup model</b>, <b>usage budget</b> and <b>autonomy level</b>. Nothing changes automatically: save a draft, review it, then press <b>Approve ✓</b>. Approved assignments are stored on the agent for the Model Gateway. Existing live-brain connections and tool permissions are left exactly as they are.</span>
              {pendingDrafts.length > 0 && (
                <button className="btn small gold" onClick={() => { pendingDrafts.forEach((a) => onSetAssignment(a.id, { ...a.modelAssignment, approved: true, approvedAt: Date.now() })); }} data-approve-all>Approve all drafts ({pendingDrafts.length})</button>
              )}
            </div>
            <div className="mc-assign-list">
              {agents.map((ag) => <AssignmentRow key={ag.id} agent={ag} areaName={(areas.find((ar) => ar.id === ag.areaId) || {}).name} models={cat.models} runs={runs} onSave={(id, v) => onSetAssignment(id, v)} />)}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
