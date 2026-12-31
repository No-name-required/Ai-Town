import React, { useState } from 'react';
import { listTools, RUNTIMES, MODES, exampleArgs, exportToolPack, draftToCsv } from './tools.js';
import { roleOf } from './store.js';

function downloadText(filename, text, type = 'application/json') {
  try {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    return true;
  } catch { return false; }
}

const STATUS_ICON = { ok: '✅', error: '❌', denied: '🚫', pending: '🔔', timeout: '⏱️' };

// ── Agent drawer: which tools this villager may use ─────────────────────────
function AgentToolsPanel({ agent, town, onSetGrant }) {
  const tools = listTools(town);
  const mine = tools.filter(t => agent.tools?.[t.id]?.enabled);
  return (
    <section className="agent-tools" data-agent-tools>
      <h4>🧰 Tools assigned to {agent.name.split(' ')[0]} <span className="tool-count">{mine.length}/{tools.length}</span></h4>
      <p className="muted small">Tick a tool to let this villager use it. “Ask me” keeps every call waiting for your approval in the Tool Library. Tools are shared — the same tool can be given to any number of agents.</p>
      <div className="tool-grant-list">
        {tools.map(t => {
          const g = agent.tools?.[t.id];
          const on = !!g?.enabled;
          return (
            <div key={t.id} className={`tool-grant-row ${on ? 'on' : ''}`}>
              <label className="tool-grant-check">
                <input type="checkbox" checked={on} data-grant={t.id}
                  onChange={e => onSetGrant(t.id, e.target.checked ? { enabled: true, mode: g?.mode || 'default' } : null)} />
                <span>{t.icon} {t.name}</span>
              </label>
              {on && (
                <select value={g?.mode || 'default'} data-grant-mode={t.id} onChange={e => onSetGrant(t.id, { enabled: true, mode: e.target.value })}>
                  {Object.entries(MODES).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                </select>
              )}
              {t.runtime !== 'browser-js' && <span className="tool-runtime" title={RUNTIMES[t.runtime]?.note}>{RUNTIMES[t.runtime]?.icon} {RUNTIMES[t.runtime]?.label}</span>}
            </div>
          );
        })}
      </div>
      <p className="muted small">Models can request these tools during agent runs (each call still goes through the permission mode above), and you can test any granted tool from the 🧰 Tool Library. 🟢 Browser-JS tools run in this page; 🌐 HTTP and 🔌 MCP tools run server-side in the Worker’s tool runner when it offers them; 🐍 Python and 🎬 FFmpeg tools run on a separate runner host (fixed scripts and presets only) when the Worker is connected to one.</p>
    </section>
  );
}

// ── Tool Library modal ──────────────────────────────────────────────────────
function ToolLibraryModal({ town, onClose, onOverride, onUpsertTool, onRemoveTool, onSetGrant, onRunTool, onApprove, onDeny, onImportPack, onClearLog, onClearQueue, onRemoveDraft }) {
  const [tab, setTab] = useState('tools');
  const pending = town.toolPending || [];
  const log = town.toolLog || [];
  const queue = town.publishQueue || [];
  const tools = listTools(town);
  const tabs = [
    ['tools', `🧰 Tools (${tools.length})`],
    ['approvals', `🔔 Approvals${pending.length ? ` (${pending.length})` : ''}`],
    ['logs', `📜 Logs${log.length ? ` (${log.length})` : ''}`],
    ['queue', `📤 Publish queue${queue.length ? ` (${queue.length})` : ''}`],
    ['pack', '📦 Tool packs'],
  ];
  return (
    <div className="drawer-backdrop center" onClick={onClose}>
      <section className="modal tool-modal" onClick={e => e.stopPropagation()} aria-label="Tool Library">
        <button type="button" className="close" onClick={onClose} aria-label="Close">✕</button>
        <h3>🧰 Tool Library</h3>
        <p className="muted small">Shared tools that live outside any AI model: add, remove and configure them here, assign them to agents, and check every call in the log. 🟢 Browser-JS tools run right here in the page. 🌐 Runner HTTP (allowlisted URLs) and 🔌 MCP tools run server-side in the village Worker’s tool runner — available once the Worker is configured for them. 🐍 Python (fixed scripts) and 🎬 FFmpeg (allowlisted media, fixed presets) tools run on a separate runner host — available once the Worker is connected to it (RUNNER_HOST_URL + RUNNER_HOST_SECRET).</p>
        <nav className="tool-tabs" role="tablist">
          {tabs.map(([id, label]) => (
            <button key={id} type="button" role="tab" data-tool-tab={id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>
          ))}
        </nav>

        {tab === 'tools' && <ToolsTab town={town} tools={tools} onOverride={onOverride} onUpsertTool={onUpsertTool} onRemoveTool={onRemoveTool} onSetGrant={onSetGrant} onRunTool={onRunTool} />}
        {tab === 'approvals' && <ApprovalsTab pending={pending} onApprove={onApprove} onDeny={onDeny} />}
        {tab === 'logs' && <LogsTab log={log} onClearLog={onClearLog} />}
        {tab === 'queue' && <QueueTab queue={queue} onClearQueue={onClearQueue} onRemoveDraft={onRemoveDraft} />}
        {tab === 'pack' && <PackTab town={town} onImportPack={onImportPack} />}
      </section>
    </div>
  );
}

// ── Tools tab ───────────────────────────────────────────────────────────────
function ToolsTab({ town, tools: toolsProp, onOverride, onUpsertTool, onRemoveTool, onSetGrant, onRunTool }) {
  const tools = toolsProp || listTools(town);
  const agents = town.agents || [];
  const [tryToolId, setTryToolId] = useState(null);
  const [tryAgentId, setTryAgentId] = useState('');
  const [tryArgs, setTryArgs] = useState('{}');
  const [tryOut, setTryOut] = useState(null);
  const [tryBusy, setTryBusy] = useState(false);
  const [form, setForm] = useState(null); // null | custom tool draft (object)
  const [formErr, setFormErr] = useState('');

  const tryTool = tools.find(t => t.id === tryToolId) || null;
  const runnerInfo = town.toolRegistry?.runnerInfo || null;
  const runnerTools = tools.filter(t => t.runtime !== 'browser-js');

  function openTry(tool) {
    const granted = agents.find(a => a.tools?.[tool.id]?.enabled) || agents[0];
    setTryToolId(tool.id);
    setTryAgentId(granted ? granted.id : '');
    setTryArgs(JSON.stringify(exampleArgs(tool.inputSchema), null, 2));
    setTryOut(null);
  }

  async function runTry() {
    if (!tryTool) return;
    let args;
    try { args = tryArgs.trim() ? JSON.parse(tryArgs) : {}; } catch (e) { setTryOut({ status: 'error', message: 'Arguments must be valid JSON: ' + e.message }); return; }
    setTryBusy(true); setTryOut(null);
    try {
      const res = await onRunTool({ agentId: tryAgentId, toolId: tryTool.id, args });
      setTryOut(res);
    } catch (e) {
      setTryOut({ status: 'error', message: e.message });
    } finally { setTryBusy(false); }
  }

  function openAdd() {
    setForm({ id: '', name: '', icon: '🧩', category: 'Custom', description: '', approval: 'ask', inputSchema: '{\n  "type": "object",\n  "properties": {\n    "text": { "type": "string", "description": "Input text" }\n  },\n  "required": ["text"]\n}', code: "const text = String(args.text ?? '');\nreturn { length: text.length, upper: text.toUpperCase() };" });
    setFormErr('');
  }
  function openEdit(tool) {
    const def = (town.toolRegistry?.custom || []).find(t => t.id === tool.id);
    if (!def) return;
    setForm({ ...def, _editing: true, inputSchema: JSON.stringify(def.inputSchema || { type: 'object', properties: {} }, null, 2) });
    setFormErr('');
  }
  function saveForm() {
    if (!form) return;
    let schema;
    try { schema = form.inputSchema.trim() ? JSON.parse(form.inputSchema) : { type: 'object', properties: {} }; }
    catch (e) { setFormErr('Input schema is not valid JSON: ' + e.message); return; }
    const res = onUpsertTool({ ...form, runtime: 'browser-js', inputSchema: schema });
    if (res && res.ok === false) { setFormErr(res.error || 'Could not save that tool.'); return; }
    setForm(null); setFormErr('');
  }

  const grouped = {};
  for (const t of tools) { (grouped[t.category || 'Other'] ||= []).push(t); }

  return (
    <div className="tool-pane">
      <p className="muted small runner-status" data-runner-status>
        {runnerInfo?.connected
          ? <>🔌 Tool runner: <b>online</b> · 🌐 HTTP allowlist: {runnerInfo.httpHosts} host{runnerInfo.httpHosts === 1 ? '' : 's'}{runnerInfo.httpHosts ? '' : ' (not configured — set RUNNER_HTTP_ALLOW on the Worker)'} · 🔌 MCP servers: {runnerInfo.mcpServers} · {runnerTools.length} runner tool{runnerTools.length === 1 ? '' : 's'} offered right now</>
          : <>🔌 Tool runner: <b>offline</b> — the Worker’s tool catalog did not answer, so server-side tools (🌐 HTTP, 🔌 MCP, 🐍 Python, 🎬 FFmpeg) are unavailable right now. 🟢 Browser-JS tools still work.</>}
        {' '}· {runnerInfo?.runnerHostConfigured
          ? (runnerInfo.runnerHostOnline
            ? <>🐍 Python/FFmpeg host: <b>online</b> · {runnerInfo.runnerHostTools} tool{runnerInfo.runnerHostTools === 1 ? '' : 's'} offered right now</>
            : <>🐍 Python/FFmpeg host: <b>offline</b> — it is configured but did not answer the manifest request, so Python/FFmpeg tools are unavailable right now.</>)
          : <>🐍 Python/FFmpeg: not connected — set RUNNER_HOST_URL + RUNNER_HOST_SECRET on the Worker</>}
      </p>
      {tryTool && (
        <div className="tool-try" data-tool-try>
          <div className="tool-try-head">
            <b>{tryTool.icon} Try “{tryTool.name}”</b>
            <button type="button" className="btn ghost small" onClick={() => { setTryToolId(null); setTryOut(null); }}>Close</button>
          </div>
          <p className="muted small">Pick the agent who is asking. Calls are checked against that agent’s permissions first — anything it hasn’t been assigned is refused and logged.</p>
          <div className="tool-try-grid">
            <label>Agent
              <select value={tryAgentId} onChange={e => setTryAgentId(e.target.value)} data-try-agent>
                {agents.map(a => <option key={a.id} value={a.id}>{a.name} — {roleOf(a.roleId).name}{a.tools?.[tryTool.id]?.enabled ? ' · has tool' : ' · no access'}</option>)}
              </select>
            </label>
            <label>Arguments (JSON)
              <textarea rows={7} value={tryArgs} onChange={e => setTryArgs(e.target.value)} spellCheck={false} data-try-args />
            </label>
          </div>
          <div className="tool-try-actions">
            <button type="button" className="btn small" disabled={tryBusy} onClick={runTry} data-try-run>{tryBusy ? 'Running…' : '▶ Run with permissions'}</button>
            {tryTool.runtime !== 'browser-js' && (typeof tryTool.run === 'function'
              ? <span className="muted small">Runs server-side through the Worker’s tool runner — permission mode and agent grants are checked first, then the Worker validates the arguments and limits again.</span>
              : <span className="muted small">Runner offline — this tool is not offered by the Worker right now, so the call is refused and logged as “runner offline”.</span>)}
          </div>
          {tryOut && (
            <div className={`tool-result st-${tryOut.status}`} data-try-result>
              <b>{STATUS_ICON[tryOut.status] || '•'} {tryOut.status === 'ok' ? 'Result' : tryOut.status === 'pending' ? 'Waiting for approval' : tryOut.status === 'denied' ? 'Refused' : 'Failed'}{tryOut.ms ? ` · ${tryOut.ms} ms` : ''}</b>
              <span>{tryOut.message}</span>
              {tryOut.status === 'ok' && <pre>{tryOut.resultPreview || (typeof tryOut.result === 'string' ? tryOut.result : JSON.stringify(tryOut.result, null, 2))}</pre>}
            </div>
          )}
        </div>
      )}

      {form && (
        <div className="tool-form" data-tool-form>
          <b>{form._editing ? '✏️ Edit custom tool' : '＋ Add custom JavaScript tool'}</b>
          <p className="muted small">Runs in this browser page with <code>(args, helpers)</code>. You can use <code>helpers.queueDraft(draft)</code> to add to the publish queue. Custom code runs with the same trust as the app itself — only add code you understand.</p>
          <div className="tool-form-grid">
            <label>Tool id<input data-tf-id value={form.id} disabled={!!form._editing} onChange={e => setForm({ ...form, id: e.target.value.toLowerCase() })} placeholder="e.g. arabic.word_count" /></label>
            <label>Name<input data-tf-name value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="Arabic word count" /></label>
            <label className="narrow">Icon<input value={form.icon} onChange={e => setForm({ ...form, icon: e.target.value })} /></label>
            <label>Category<input value={form.category} onChange={e => setForm({ ...form, category: e.target.value })} /></label>
            <label>Default approval
              <select value={form.approval || 'ask'} onChange={e => setForm({ ...form, approval: e.target.value })}>
                <option value="auto">Auto — run immediately</option>
                <option value="ask">Ask me — wait for approval</option>
                <option value="deny">Deny — never run</option>
              </select>
            </label>
          </div>
          <label>Description<textarea data-tf-desc rows={2} value={form.description} onChange={e => setForm({ ...form, description: e.target.value })} placeholder="What the tool does, written so an agent could understand it." /></label>
          <label>Input schema (JSON Schema)<textarea data-tf-schema rows={6} value={form.inputSchema} onChange={e => setForm({ ...form, inputSchema: e.target.value })} spellCheck={false} /></label>
          <label>JavaScript code (async function body)<textarea data-tf-code rows={7} value={form.code} onChange={e => setForm({ ...form, code: e.target.value })} spellCheck={false} /></label>
          {formErr && <p className="tool-err">{formErr}</p>}
          <div className="tool-try-actions">
            <button type="button" className="btn small" data-save-tool onClick={saveForm}>{form._editing ? 'Save tool' : 'Add tool'}</button>
            <button type="button" className="btn ghost small" onClick={() => { setForm(null); setFormErr(''); }}>Cancel</button>
          </div>
        </div>
      )}

      <div className="tool-toolbar">
        <span className="muted small">{tools.length} tools · {tools.filter(t => t.enabled).length} enabled · {tools.filter(t => t.runtime === 'browser-js').length} runnable in the browser · {runnerTools.length} via the tool runner</span>
        {!form && <button type="button" className="btn small" data-add-tool onClick={openAdd}>＋ Add custom JS tool</button>}
      </div>

      {Object.entries(grouped).map(([cat, list]) => (
        <div key={cat} className="tool-group">
          <h4 className="drawer-sub">{cat}</h4>
          {list.map(t => {
            const assigned = agents.filter(a => a.tools?.[t.id]?.enabled);
            const isCustom = (town.toolRegistry?.custom || []).some(c => c.id === t.id);
            return (
              <article key={t.id} className={`tool-card ${t.enabled ? '' : 'off'}`} data-tool={t.id}>
                <div className="tool-card-head">
                  <span className="tool-ico">{t.icon}</span>
                  <div className="tool-title">
                    <b>{t.name}</b>
                    <small>{t.id}</small>
                  </div>
                  <span className={`tool-runtime rt-${t.runtime}`} title={RUNTIMES[t.runtime]?.note}>{RUNTIMES[t.runtime]?.icon} {RUNTIMES[t.runtime]?.label}</span>
                  <label className="tool-switch" title="Tool enabled for the whole village">
                    <input type="checkbox" checked={t.enabled !== false} data-tool-enabled={t.id} onChange={e => onOverride(t.id, { enabled: e.target.checked })} />
                    <span>{t.enabled !== false ? 'enabled' : 'disabled'}</span>
                  </label>
                </div>
                <p className="tool-desc">{t.description}</p>
                <div className="tool-card-actions">
                  <label className="tool-approval">Default approval
                    <select value={t.approval || 'auto'} data-tool-approval={t.id} onChange={e => onOverride(t.id, { approval: e.target.value })}>
                      <option value="auto">Auto — run immediately</option>
                      <option value="ask">Ask me — wait for approval</option>
                      <option value="deny">Deny — never run</option>
                    </select>
                  </label>
                  <button type="button" className="btn small" data-tool-try-btn={t.id} onClick={() => openTry(t)}>▶ Try it</button>
                  {isCustom && <button type="button" className="btn ghost small" onClick={() => { openEdit(t); }}>✏️ Edit</button>}
                  {isCustom && <button type="button" className="btn ghost small danger-inline" data-tool-remove={t.id} onClick={() => { if (window.confirm(`Remove the custom tool “${t.name}”? Agents lose their access to it.`)) onRemoveTool(t.id); }}>🗑 Remove</button>}
                </div>
                <details className="tool-assign">
                  <summary>👥 Assigned to {assigned.length} agent{assigned.length === 1 ? '' : 's'} {assigned.length ? `— ${assigned.slice(0, 4).map(a => a.name.split(' ')[0]).join(', ')}${assigned.length > 4 ? '…' : ''}` : ''}</summary>
                  <div className="tool-assign-list">
                    {agents.map(a => {
                      const g = a.tools?.[t.id];
                      const on = !!g?.enabled;
                      return (
                        <div key={a.id} className="tool-assign-row">
                          <label>
                            <input type="checkbox" checked={on} data-assign-agent={a.id} data-assign-tool={t.id}
                              onChange={e => onSetGrant(a.id, t.id, e.target.checked ? { enabled: true, mode: g?.mode || 'default' } : null)} />
                            <span>{a.name} <em>{roleOf(a.roleId).name}</em></span>
                          </label>
                          {on && (
                            <select value={g?.mode || 'default'} onChange={e => onSetGrant(a.id, t.id, { enabled: true, mode: e.target.value })}>
                              {Object.entries(MODES).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                            </select>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </details>
              </article>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// ── Approvals tab ───────────────────────────────────────────────────────────
function ApprovalsTab({ pending, onApprove, onDeny }) {
  const [busyId, setBusyId] = useState(null);
  if (!pending.length) return <p className="muted tool-empty">🔔 Nothing waiting. When an agent asks to use a tool set to “Ask me”, the request lands here until you approve or deny it.</p>;
  async function act(item, approve) {
    setBusyId(item.id);
    try { await (approve ? onApprove(item) : onDeny(item)); } finally { setBusyId(null); }
  }
  return (
    <div className="tool-pane">
      <p className="muted small">Requests from agents that need your go-ahead. Approved calls run once and are logged; denied calls are logged as refused and never execute.</p>
      {pending.map(p => (
        <article key={p.id} className="tool-pending" data-pending={p.id}>
          <b>🔔 {p.agentName} wants to use {p.toolName}</b>
          <small>{p.stamp} · <code>{p.toolId}</code></small>
          <pre>{JSON.stringify(p.args || {}, null, 2)}</pre>
          <div className="tool-try-actions">
            <button type="button" className="btn small" data-approve={p.id} disabled={busyId === p.id} onClick={() => act(p, true)}>{busyId === p.id ? 'Working…' : '✅ Approve & run'}</button>
            <button type="button" className="btn ghost small" data-deny={p.id} disabled={busyId === p.id} onClick={() => act(p, false)}>🚫 Deny</button>
          </div>
        </article>
      ))}
    </div>
  );
}

// ── Logs tab ────────────────────────────────────────────────────────────────
function LogsTab({ log, onClearLog }) {
  const [filter, setFilter] = useState('all');
  const statuses = ['all', 'ok', 'error', 'timeout', 'denied', 'pending'];
  const list = log.filter(e => filter === 'all' || e.status === filter);
  return (
    <div className="tool-pane">
      <div className="tool-toolbar">
        <label className="tool-filter">Show
          <select value={filter} onChange={e => setFilter(e.target.value)} data-log-filter>
            {statuses.map(s => <option key={s} value={s}>{s === 'all' ? `All (${log.length})` : `${s} (${log.filter(e => e.status === s).length})`}</option>)}
          </select>
        </label>
        {log.length > 0 && <button type="button" className="btn ghost small" onClick={() => { if (window.confirm('Clear the execution log? This cannot be undone.')) onClearLog(); }}>Clear log</button>}
      </div>
      {!list.length
        ? <p className="muted tool-empty">📜 No tool calls yet. Try a tool from the Tools tab and it will show up here — every allowed, refused, failed and pending call is recorded.</p>
        : <ul className="tool-log-list">
            {list.map(e => (
              <li key={e.id} className={`tool-log-item st-${e.status}`}>
                <details>
                  <summary>
                    <span className={`tool-status st-${e.status}`}>{STATUS_ICON[e.status] || '•'} {e.status}</span>
                    <b>{e.toolName}</b>
                    <span className="tool-log-who">{e.agentName}</span>
                    <span className="tool-log-meta">{e.stamp}{e.ms != null ? ` · ${e.ms} ms` : ''}{e.approvedBy ? ' · approved by you' : ''}</span>
                  </summary>
                  <div className="tool-log-body">
                    <span className="tool-log-label">Arguments</span>
                    <pre>{JSON.stringify(e.args || {}, null, 2)}</pre>
                    {e.error && <><span className="tool-log-label">Error / reason</span><p className="tool-err">{e.error}</p></>}
                    {e.resultPreview && <><span className="tool-log-label">Result (preview)</span><pre>{e.resultPreview}</pre></>}
                    <small className="muted">run {e.id} · runtime {e.runtime || 'browser-js'}{e.mode ? ` · mode ${e.mode}` : ''}</small>
                  </div>
                </details>
              </li>
            ))}
          </ul>}
    </div>
  );
}

// ── Publish queue tab (Buffer fallback) ─────────────────────────────────────
function QueueTab({ queue, onClearQueue, onRemoveDraft }) {
  if (!queue.length) return (
    <div className="tool-pane">
      <p className="muted tool-empty">📤 The publish queue is empty. Nothing is posted automatically — this is the Buffer fallback: the <code>publish.queue_draft</code> tool adds validated drafts here, then you export them as JSON or CSV and schedule them yourself.</p>
    </div>
  );
  return (
    <div className="tool-pane">
      <div className="tool-toolbar">
        <span className="muted small">{queue.length} draft{queue.length === 1 ? '' : 's'} queued · manual export only, nothing is published</span>
        <span className="tool-queue-btns">
          <button type="button" className="btn small" data-export-queue-json onClick={() => downloadText('publish-queue.json', JSON.stringify(queue, null, 2))}>⬇ Export JSON</button>
          <button type="button" className="btn ghost small" data-export-queue-csv onClick={() => downloadText('publish-queue.csv', draftToCsv(queue), 'text/csv')}>⬇ Export CSV</button>
          <button type="button" className="btn ghost small" onClick={() => { if (window.confirm('Clear every draft from the publish queue?')) onClearQueue(); }}>Clear</button>
        </span>
      </div>
      {queue.map(d => (
        <article key={d.id} className="tool-draft" data-draft={d.id}>
          <div className="tool-card-head">
            <span className="tool-ico">📤</span>
            <div className="tool-title"><b>{d.title}</b><small>{d.platform || 'buffer'} · queued {d.stamp || ''}{d.by ? ` by ${d.by}` : ''}{d.scheduledFor ? ` · for ${d.scheduledFor}` : ''}</small></div>
            <button type="button" className="btn ghost small" onClick={() => onRemoveDraft(d.id)}>Remove</button>
          </div>
          <p className="tool-draft-caption">{d.caption}</p>
          {d.mediaUrl && <p className="muted small">Media: {d.mediaUrl}</p>}
        </article>
      ))}
    </div>
  );
}

// ── Tool packs tab ──────────────────────────────────────────────────────────
function PackTab({ town, onImportPack }) {
  const [text, setText] = useState('');
  const [result, setResult] = useState(null);
  function doExport() {
    const pack = exportToolPack(town);
    downloadText('ai-village-toolpack.json', JSON.stringify(pack, null, 2));
    setResult({ ok: true, message: `Exported ${pack.tools.length} custom tool${pack.tools.length === 1 ? '' : 's'}, ${Object.keys(pack.overrides).length} setting${Object.keys(pack.overrides).length === 1 ? '' : 's'} and grants for ${pack.grants.length} agent${pack.grants.length === 1 ? '' : 's'}.` });
  }
  function doImport(raw) {
    const res = onImportPack(raw);
    if (!res.ok) { setResult({ ok: false, message: res.error || 'Import failed.' }); return; }
    const s = res.summary || {};
    const warn = s.warnings && s.warnings.length ? ` Warnings: ${s.warnings.join(' ')}` : '';
    setResult({ ok: true, message: `Imported: ${s.toolsAdded || 0} new tool(s), ${s.toolsUpdated || 0} updated, ${s.overridesApplied || 0} setting(s), ${s.grantsApplied || 0} grant(s).${warn}` });
    setText('');
  }
  function onFile(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => doImport(String(reader.result || ''));
    reader.onerror = () => setResult({ ok: false, message: 'Could not read that file.' });
    reader.readAsText(file);
    e.target.value = '';
  }
  return (
    <div className="tool-pane">
      <p className="muted small">A tool pack is a small JSON file with your custom tools, enabled/approval settings and agent assignments. Export it to back up your library or move it to another town or device — importing never touches your agents, areas or saved town beyond tool grants.</p>
      <div className="tool-try-actions">
        <button type="button" className="btn small" data-export-pack onClick={doExport}>⬇ Export tool pack</button>
        <label className="btn ghost small tool-file-btn">⬆ Import from file
          <input type="file" accept="application/json,.json" data-import-pack-file onChange={onFile} />
        </label>
      </div>
      <label>…or paste pack JSON
        <textarea rows={5} value={text} onChange={e => setText(e.target.value)} placeholder='{ "format": "ai-village-toolpack", "version": 1, … }' spellCheck={false} data-import-pack-text />
      </label>
      <div className="tool-try-actions">
        <button type="button" className="btn small" data-import-pack disabled={!text.trim()} onClick={() => doImport(text)}>Import pasted pack</button>
      </div>
      {result && <div className={`tool-result ${result.ok ? 'st-ok' : 'st-error'}`} data-pack-result><b>{result.ok ? '✅' : '❌'} {result.message}</b></div>}
    </div>
  );
}

export { AgentToolsPanel, ToolLibraryModal };
