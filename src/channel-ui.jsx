import React, { useState } from 'react';
import {
  HOUSES, STAGES, STAGE_LABEL, PLATFORMS, TEXT_LIMITS, MAX_HASHTAGS, SCHEDULED_CAP, QC_ITEMS,
  SURAH_NAMES, surahName, surahAyahs, referenceOf, newProject, confirmPassage, setDraft, setProduction, attachAsset,
  setQcManual, recordQc, requestApproval, decideApproval, setSourcePermission, addSource, canSchedule, recordPost,
  setBufferChannels, scheduledCount, runAutoQc, checkWriting, validateSource, validatePassage,
  RENDER_PRESET, probeFacts, planRender, checkRenderProbe, assetFromRender,
} from './channel.js';
import {
  approvedAgents, buildCaptionPrompt, buildQcPrompt, buildDiscoveryPrompt,
  parseCaptionProposal, parseQcReview, parseDiscoveryCandidates, makeProposal,
  addProjectProposal, applyCaptionProposal, rejectProposal, acceptQcItem,
  addDiscoveryProposal, dismissDiscoveryProposal, markDiscoveryCandidateUsed,
} from './channel-agents.js';

async function api(path, init = {}) {
  const res = await fetch(path, { ...init, headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers || {}) } });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, ok: res.ok && json?.ok !== false };
}

const S = { section: { border: '2px dashed var(--line)', borderRadius: 14, padding: 12, marginTop: 12 }, row: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }, muted: { color: 'var(--muted)', fontWeight: 700, fontSize: 12 } };
const Field = ({ label, children }) => <label>{label}{children}</label>;

// Shared agent controls (Stage 3): only agents with an approved model
// assignment are offered; "Simulated (mock)" runs are marked everywhere.
function AgentControls({ agents, agentId, setAgentId, sim, setSim, busy, label, onRun, disabled }) {
  return (
    <div style={S.row}>
      <Field label="Agent"><select value={agentId} onChange={e => setAgentId(e.target.value)} disabled={disabled || !agents.length}>
        {!agents.length && <option value="">No agent with an approved model assignment</option>}
        {agents.map(a => <option key={a.id} value={a.id}>{a.name} · {a.model}</option>)}
      </select></Field>
      <label className="check" style={{ marginTop: 18 }}><input type="checkbox" checked={sim} onChange={e => setSim(e.target.checked)} /> Simulated (mock)</label>
      <button type="button" className="btn small" style={{ marginTop: 18 }} disabled={disabled || busy || !agentId} onClick={onRun}>{busy ? 'Running…' : label}</button>
    </div>
  );
}
function proposalWho(prop) {
  return `${prop.agentName}${prop.model?.name ? ` · ${prop.model.name}` : ''}${prop.simulated ? ' · SIMULATED (not a real model reply)' : ''} · ${String(prop.at || '').slice(0, 16).replace('T', ' ')}`;
}
function runFailureReason(res) {
  if (res.status === 'not_assigned' || res.status === 'not_approved') return 'Approve a model assignment for this agent first (Agent assignments tab).';
  if (res.status === 'rate_limited') return 'Provider rate limit — nothing was retried; try again later.';
  if (res.status === 'budget_exhausted') return 'Usage budget reached for this agent.';
  return res.error || res.status || 'unknown error';
}

// ── Buffer tab ───────────────────────────────────────────────────────────────
function BufferTab({ channel, onChange }) {
  const [status, setStatus] = useState(null);
  const [sched, setSched] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const buf = channel.buffer || {};

  async function refresh() {
    setBusy(true); setMsg('');
    try {
      const st = await api('api/buffer/status');
      if (!st.ok) { setMsg(`${st.json?.error || 'error'}: ${st.json?.message || ''}`); setStatus({ configured: false }); return; }
      setStatus(st.json);
      if (st.json.configured) {
        const ch = await api('api/buffer/channels' + (channel.buffer?.orgId ? `?organizationId=${encodeURIComponent(channel.buffer.orgId)}` : ''));
        if (ch.ok) onChange(setBufferChannels(channel, ch.json.channels, { organizationId: ch.json.organizationId }));
        else setMsg(`${ch.json?.error || 'error'}: ${ch.json?.message || ''}`);
        const sc = await api('api/buffer/scheduled' + (channel.buffer?.orgId ? `?organizationId=${encodeURIComponent(channel.buffer.orgId)}` : ''));
        if (sc.ok) setSched(sc.json);
      }
    } catch (e) { setMsg(String(e?.message || e)); }
    finally { setBusy(false); }
  }

  return (
    <div>
      <p className="muted small">Publishing House connects to Buffer’s current GraphQL API (api.buffer.com). The Buffer API key is a Worker secret (<code>BUFFER_API_KEY</code>) — it is never shown here or stored in this village.</p>
      <div style={S.row}>
        <button type="button" className="btn small" disabled={busy} onClick={refresh}>{busy ? 'Checking…' : 'Check Buffer'}</button>
        {status && <span style={S.muted}>{status.configured ? 'Buffer is connected' : 'Buffer is not connected yet'}</span>}
      </div>
      {msg && <p className="muted small">⚠️ {msg}</p>}
      {status && !status.configured && (
        <p className="muted small">To connect: create an API key in Buffer (Settings → API, with the assets:write scope), then add it in Cloudflare as the Worker secret <code>BUFFER_API_KEY</code>. Optionally set <code>BUFFER_ORG_ID</code> when your account has more than one organization.</p>
      )}
      {status?.configured && (status.organizations || []).length > 1 && !status.orgConfigured && (
        <div style={S.section}><p className="muted small">This account has {status.organizations.length} organizations. Set <code>BUFFER_ORG_ID</code> in Cloudflare to one of: {status.organizations.map(o => o.id).join(', ')}.</p></div>
      )}
      <h4 style={{ marginTop: 14 }}>Connected channels ({buf.channels?.length || 0})</h4>
      {!(buf.channels || []).length && <p className="muted small">No channels loaded yet. Press “Check Buffer”.</p>}
      {(buf.channels || []).map(c => (
        <div key={c.id} style={{ ...S.section, marginTop: 8 }}>
          <b>{c.service === 'instagram' ? '📸' : c.service === 'tiktok' ? '🎵' : c.service === 'pinterest' ? '📌' : '🔗'} {c.displayName || c.name}</b>
          <span style={S.muted}> · {c.service} · {c.supported ? 'supported' : 'not used in Phase 4'}{c.isQueuePaused ? ' · queue paused' : ''}</span>
          <div style={S.muted}>Scheduled now: {sched?.perChannel?.[c.id] ?? scheduledCount(channel, c.id)} / {SCHEDULED_CAP} (Buffer Free)</div>
        </div>
      ))}
    </div>
  );
}

// ── Discovery tab: record a source and open a project ────────────────────────
function DiscoveryTab({ channel, onChange, onOpen, agents = [], onRunAgent = null }) {
  const [f, setF] = useState({ title: '', reciter: '', url: '', surah: 1, ayahFrom: 1, ayahTo: 1, permission: 'pending', permissionNote: '', attribution: '' });
  const [err, setErr] = useState([]);
  const set = (k, v) => setF(x => ({ ...x, [k]: v }));
  const max = surahAyahs(Number(f.surah));
  const approved = approvedAgents(agents);
  const [agentId, setAgentId] = useState(approved[0]?.id || '');
  const [sim, setSim] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [agentMsg, setAgentMsg] = useState('');
  const suggestions = channel.discoverySuggestions || [];

  async function runResearch() {
    if (!onRunAgent) { setAgentMsg('Agents are not available here.'); return; }
    setBusy(true); setAgentMsg('');
    try {
      const res = await onRunAgent(agentId, buildDiscoveryPrompt(query), sim);
      if (res.status !== 'done' || !res.text) { setAgentMsg(`Agent run failed: ${runFailureReason(res)}`); return; }
      const parsed = parseDiscoveryCandidates(res.text);
      const prop = makeProposal({ kind: 'discovery_research', agent: { id: agentId, name: res.agentName }, model: res.model, simulated: res.simulated, raw: res.text, parsed });
      if (!prop) { setAgentMsg('Could not record the agent run.'); return; }
      const added = addDiscoveryProposal(channel, prop);
      if (added.ok) onChange(added.state);
      setAgentMsg(parsed.ok
        ? `${res.agentName}${res.simulated ? ' (simulated)' : ''} suggested ${parsed.items.length} candidate${parsed.items.length === 1 ? '' : 's'} — unverified, check each link before using it.`
        : `${res.agentName}${res.simulated ? ' (simulated)' : ''}: ${(parsed.errors || []).join(' ')}`);
    } catch (e) { setAgentMsg(String(e?.message || e)); }
    finally { setBusy(false); }
  }

  function openCandidate(prop, cand) {
    const src = { title: cand.title, reciter: cand.reciter, url: cand.url, surah: cand.surah, ayahFrom: cand.ayahFrom, ayahTo: cand.ayahTo, permission: 'pending', permissionNote: '', attribution: cand.attribution, foundBy: prop.agentName };
    const v = validateSource(src);
    if (!v.ok) { setAgentMsg(v.errors.join(' ')); return; }
    const r = newProject(channel, { title: cand.title, source: src });
    if (!r.ok) { setAgentMsg(r.errors.join(' ')); return; }
    onChange(markDiscoveryCandidateUsed(r.state, prop.id, cand.index, r.project.id));
    onOpen(r.project.id);
  }
  function submit(e) {
    e.preventDefault();
    const src = { title: f.title, reciter: f.reciter, url: f.url, surah: Number(f.surah), ayahFrom: Number(f.ayahFrom), ayahTo: Number(f.ayahTo), permission: f.permission, permissionNote: f.permissionNote, attribution: f.attribution, foundBy: 'Discovery House' };
    const v = validateSource(src);
    if (!v.ok) { setErr(v.errors); return; }
    setErr([]);
    const r = newProject(channel, { title: f.title, source: src });
    if (!r.ok) { setErr(r.errors); return; }
    onChange(r.state);
    onOpen(r.project.id);
  }
  return (
    <form onSubmit={submit}>
      <p className="muted small">Discovery House records a candidate recitation. A project can be opened while permission is pending, but Production cannot start until you record the source as <b>allowed</b> with a note saying how permission was obtained.</p>
      <div style={S.row}>
        <Field label="Title"><input value={f.title} onChange={e => set('title', e.target.value)} placeholder="e.g. Surah Ar-Rahman 1–13" /></Field>
        <Field label="Reciter"><input value={f.reciter} onChange={e => set('reciter', e.target.value)} placeholder="Reciter name" /></Field>
      </div>
      <Field label="Source URL (public https link to the audio/video file)"><input value={f.url} onChange={e => set('url', e.target.value)} placeholder="https://…/recitation.mp4" /></Field>
      <div style={S.row}>
        <Field label="Surah"><select value={f.surah} onChange={e => set('surah', Number(e.target.value))}>{SURAH_NAMES.map((n, i) => <option key={n} value={i + 1}>{i + 1}. {n} ({surahAyahs(i + 1)} ayahs)</option>)}</select></Field>
        <Field label="From ayah"><input type="number" min="1" max={max} value={f.ayahFrom} onChange={e => set('ayahFrom', Number(e.target.value))} style={{ width: 80 }} /></Field>
        <Field label="To ayah"><input type="number" min="1" max={max} value={f.ayahTo} onChange={e => set('ayahTo', Number(e.target.value))} style={{ width: 80 }} /></Field>
      </div>
      <div style={S.row}>
        <Field label="Permission"><select value={f.permission} onChange={e => set('permission', e.target.value)}>
          <option value="pending">Pending — not decided</option><option value="allowed">Allowed — I have permission</option><option value="denied">Denied — do not use</option>
        </select></Field>
        <Field label="Permission note (how it was obtained)"><input value={f.permissionNote} onChange={e => set('permissionNote', e.target.value)} placeholder="e.g. Reciter gave written permission on 2027-01-01" /></Field>
      </div>
      <Field label="Attribution to display"><input value={f.attribution} onChange={e => set('attribution', e.target.value)} placeholder="e.g. Recitation: Mishary Rashid Alafasy — source: …" /></Field>
      {err.length > 0 && <p className="muted small">⚠️ {err.join(' ')}</p>}
      <button type="submit" className="btn small" style={{ marginTop: 10 }}>Open project in Discovery House</button>

      <div style={{ ...S.section, marginTop: 14 }}>
        <b>🤖 Ask an agent to research candidates</b>
        <div style={S.muted}>An approved town agent suggests possible recitation links. Its answer is unverified: check the link, reciter and reference yourself before opening a project. Suggestions are never recorded as sources and permission always starts as <b>pending</b>.</div>
        <div style={S.row}>
          <Field label="What are you looking for? (optional)"><input value={query} onChange={e => setQuery(e.target.value)} placeholder="e.g. Ar-Rahman 1–13, short clip" /></Field>
        </div>
        <AgentControls agents={approved} agentId={agentId} setAgentId={setAgentId} sim={sim} setSim={setSim} busy={busy} label="Run research agent" onRun={runResearch} />
        {!approved.length && <p className="muted small">No agent has an approved model assignment yet — approve one in the Agent assignments tab (Town Hall) to let agents help here.</p>}
        {agentMsg && <p className="muted small">ℹ️ {agentMsg}</p>}
        {suggestions.map(prop => (
          <div key={prop.id} style={{ ...S.section, marginTop: 8 }}>
            <b>🔎 {prop.agentName}</b> <span style={S.muted}>· {proposalWho(prop)} · {prop.status === 'used' ? 'used' : 'unverified suggestion'}</span>
            {(prop.errors || []).length > 0 && <p className="muted small">⚠️ {prop.errors.join(' ')}</p>}
            {(prop.items || []).map(c => (
              <div key={c.index} style={{ ...S.section, marginTop: 6 }}>
                <b>{c.title}</b> <span style={S.muted}>· {c.reciter} · {referenceOf(c)}</span>
                <div style={S.muted}><a href={c.url} target="_blank" rel="noreferrer noopener">{c.url.slice(0, 80)}</a></div>
                {c.attribution && <div style={S.muted}>Credit: {c.attribution}</div>}
                {c.note && <div style={S.muted}>Agent note: {c.note}</div>}
                <div style={{ ...S.row, marginTop: 6 }}>
                  {c.usedProjectId ? <span style={S.muted}>Opened as a project ✅</span> : <button type="button" className="btn small" onClick={() => openCandidate(prop, c)}>Open project from this candidate</button>}
                </div>
              </div>
            ))}
            {(prop.rejected || []).length > 0 && <div style={S.muted}>Rejected by the rules: {(prop.rejected || []).map((r, i) => <span key={i}>“{r.title}” — {(r.reasons || []).join(' ')} </span>)}</div>}
            <details style={{ marginTop: 6 }}><summary className="muted small">Raw agent reply</summary><pre style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{prop.raw}</pre></details>
            <button type="button" className="btn ghost small" style={{ marginTop: 6 }} onClick={() => onChange(dismissDiscoveryProposal(channel, prop.id))}>Dismiss suggestions</button>
          </div>
        ))}
      </div>
    </form>
  );
}

// ── project detail ───────────────────────────────────────────────────────────
function ProjectView({ channel, project, onChange, onBack, runnerTools = [], runnerInfo = null, agents = [], onRunAgent = null }) {
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  // Stage 3: writing / QC agents. Only agents with an approved assignment are
  // offered; every reply becomes a pending proposal the user applies himself.
  const approved = approvedAgents(agents);
  const [agentId, setAgentId] = useState(approved[0]?.id || '');
  const [sim, setSim] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  const [capMsg, setCapMsg] = useState('');
  const [qcMsg, setQcMsg] = useState('');
  const [platform, setPlatform] = useState('instagram');
  const [assetForm, setAssetForm] = useState({ mimeType: 'video/mp4', width: 1080, height: 1920, durationSec: 30, bytes: 0, base64: '', sourceRef: project.source.url });
  const [pub, setPub] = useState({ channelId: '', mode: 'draft', dueAt: '', platform: 'instagram', text: '', thumbOffset: 0 });
  const [permNote, setPermNote] = useState(project.source.permissionNote || '');
  const p = project;
  // Production House (Stage 2): media ids come from the runner host's own
  // allowlist (via the tool catalog), never typed as URLs. The presets are fixed.
  const probeTool = runnerTools.find(t => t.id === 'ffmpeg.probe');
  const transTool = runnerTools.find(t => t.id === 'ffmpeg.transcode');
  const mediaIds = probeTool?.inputSchema?.properties?.media?.enum || [];
  const verticalOk = !!transTool && (transTool.inputSchema?.properties?.preset?.enum || []).includes(RENDER_PRESET.id);
  const [mediaId, setMediaId] = useState(p.production.mediaId || '');
  const [startSec, setStartSec] = useState(Number.isInteger(p.production.startSec) ? p.production.startSec : 0);
  const [probe, setProbe] = useState(null);
  const [rendering, setRendering] = useState(false);
  const [renderMsg, setRenderMsg] = useState('');
  const facts = probe ? probeFacts(probe) : null;

  async function probeSource() {
    setRenderMsg('');
    if (!mediaIds.includes(mediaId)) { setRenderMsg('Pick an allowlisted media source first.'); return null; }
    const r = await api('api/tools/run', { method: 'POST', body: JSON.stringify({ toolId: 'ffmpeg.probe', args: { media: mediaId } }) });
    if (!r.ok) { setProbe(null); setRenderMsg(`Probe failed: ${r.json?.error || r.status} — ${r.json?.message || ''}`); return null; }
    const f = probeFacts(r.json.result);
    setProbe(r.json.result);
    setRenderMsg(f.ok
      ? `Source “${mediaId}”: ${f.durationSec ?? '?'}s, ${f.width ?? '?'}×${f.height ?? '?'}${f.videoCodec ? ` ${f.videoCodec}` : ''}, ${f.hasAudio ? 'audio present' : 'NO audio stream'}.`
      : (f.errors || []).join(' '));
    return r.json.result;
  }

  async function renderClip() {
    setRenderMsg('');
    const plan = planRender(p, mediaId, startSec);
    if (!plan.ok) { setRenderMsg(plan.errors.join(' ')); return; }
    if (!verticalOk) { setRenderMsg(`The runner host does not offer the ${RENDER_PRESET.id} preset yet — redeploy the runner with the latest code.`); return; }
    if (!window.confirm(`Render a real 9:16 clip (${RENDER_PRESET.width}×${RENDER_PRESET.height}, up to ${RENDER_PRESET.maxSeconds}s) from “${plan.mediaId}” starting at ${plan.startSec}s on the FFmpeg runner?`)) return;
    setRendering(true);
    try {
      if (!Number.isInteger(startSec)) { setStartSec(plan.startSec); }
      onChange(setProduction(channel, p.id, { mediaId: plan.mediaId, startSec: plan.startSec, status: 'rendering' }));
      let pr = probe && probe.media === plan.mediaId ? probe : await probeSource();
      if (!pr) { onChange(setProduction(channel, p.id, { status: 'failed' })); return; }
      const f = probeFacts(pr);
      const chk = checkRenderProbe(f, plan.startSec);
      if (!chk.ok) { onChange(setProduction(channel, p.id, { status: 'failed' })); setRenderMsg(chk.errors.join(' ')); return; }
      const r = await api('api/tools/run', { method: 'POST', body: JSON.stringify({ toolId: 'ffmpeg.transcode', args: { media: plan.mediaId, preset: RENDER_PRESET.id, startSec: plan.startSec } }) });
      if (!r.ok) { onChange(setProduction(channel, p.id, { status: 'failed' })); setRenderMsg(`Render failed: ${r.json?.error || r.status} — ${r.json?.message || ''}`); return; }
      const made = assetFromRender({ project: p, mediaId: plan.mediaId, startSec: plan.startSec, facts: f, result: r.json.result });
      if (!made.ok) { onChange(setProduction(channel, p.id, { status: 'failed' })); setRenderMsg(made.errors.join(' ')); return; }
      const res = attachAsset(channel, p.id, made.asset);
      if (res.ok === false) { onChange(setProduction(channel, p.id, { status: 'failed' })); setRenderMsg((res.errors || []).join(' ')); return; }
      onChange(res.state);
      setRenderMsg(`✅ Rendered a real 9:16 clip: ${made.asset.width}×${made.asset.height} MP4, ~${made.asset.durationSec}s, ${made.asset.bytes} B (${r.json.ms} ms on the runner) and attached it.`);
    } catch (e) { setRenderMsg(String(e?.message || e)); }
    finally { setRendering(false); }
  }
  const ref = referenceOf(p.passage);
  const auto = runAutoQc(p);
  const writing = checkWriting(p);
  const channels = (channel.buffer?.channels || []).filter(c => c.supported);
  const editable = p.approval.status !== 'approved';

  function apply(result, okText) { if (result.ok === false) { setMsg((result.errors || [result.error]).join(' ')); return false; } onChange(result.state); setMsg(okText || ''); return true; }

  async function runAgentTask(taskText, setLocal) {
    if (!onRunAgent) { setLocal('Agents are not available here.'); return null; }
    if (!agentId) { setLocal('Approve a model assignment for an agent first (Agent assignments tab).'); return null; }
    setAgentBusy(true); setLocal('');
    try {
      const res = await onRunAgent(agentId, taskText, sim);
      if (res.status !== 'done' || !res.text) { setLocal(`Agent run failed: ${runFailureReason(res)}`); return null; }
      return res;
    } catch (e) { setLocal(String(e?.message || e)); return null; }
    finally { setAgentBusy(false); }
  }

  async function runCaptionAgent() {
    const res = await runAgentTask(buildCaptionPrompt(p, platform), setCapMsg);
    if (!res) return;
    const parsed = parseCaptionProposal(res.text, { project: p, platform });
    const prop = makeProposal({ kind: 'caption_draft', agent: { id: agentId, name: res.agentName }, model: res.model, simulated: res.simulated, raw: res.text, parsed, platform });
    if (!prop) { setCapMsg('Could not record the agent run.'); return; }
    const added = addProjectProposal(channel, p.id, prop);
    if (added.ok) onChange(added.state);
    setCapMsg(parsed.ok
      ? `${res.agentName}${res.simulated ? ' (simulated)' : ''} proposed ${parsed.items.length} caption option${parsed.items.length === 1 ? '' : 's'} for ${platform} — review and apply below.`
      : `${res.agentName}${res.simulated ? ' (simulated)' : ''}: ${(parsed.errors || []).join(' ')}`);
  }

  async function runQcAgent() {
    const res = await runAgentTask(buildQcPrompt(p), setQcMsg);
    if (!res) return;
    const parsed = parseQcReview(res.text, p);
    const prop = makeProposal({ kind: 'qc_review', agent: { id: agentId, name: res.agentName }, model: res.model, simulated: res.simulated, raw: res.text, parsed });
    if (!prop) { setQcMsg('Could not record the agent run.'); return; }
    const added = addProjectProposal(channel, p.id, prop);
    if (added.ok) onChange(added.state);
    setQcMsg(parsed.ok
      ? `${res.agentName}${res.simulated ? ' (simulated)' : ''} answered ${parsed.items.length} checklist item${parsed.items.length === 1 ? '' : 's'} — its answers are advisory; you decide what to tick.`
      : `${res.agentName}${res.simulated ? ' (simulated)' : ''}: ${(parsed.errors || []).join(' ')}`);
  }

  function acceptAgentQc(prop, item) {
    const r = acceptQcItem(channel, p.id, prop.id, item.id);
    if (r.ok === false) { setQcMsg((r.errors || []).join(' ')); return; }
    onChange(r.state);
    setQcMsg(`✅ Ticked “${item.label}” from ${prop.agentName}${prop.simulated ? ' (simulated)' : ''}’s answer. The agent note is kept on the item.`);
  }
  const proposals = p.agentProposals || [];
  const captionProps = proposals.filter(x => x.kind === 'caption_draft');
  const qcProps = proposals.filter(x => x.kind === 'qc_review');

  function confirmPass(e) {
    e.preventDefault();
    apply(confirmPassage(channel, p.id), 'Passage confirmed.');
  }

  async function doPublish() {
    if (p.approval.status !== 'approved') { setMsg('This project is not approved yet.'); return; }
    const ch = channels.find(c => c.id === pub.channelId);
    if (!ch) { setMsg('Pick a connected Buffer channel.'); return; }
    const text = pub.text.trim();
    const dueAt = pub.mode === 'custom' ? pub.dueAt : '';
    const chk = canSchedule(channel, p.id, ch.id, text, dueAt ? new Date(dueAt).toISOString() : '');
    if (!chk.ok) { setMsg(chk.error); return; }
    if (!window.confirm(pub.mode === 'draft' ? `Create a Buffer DRAFT for ${ch.displayName}? (Nothing is published.)` : `Schedule this post on ${ch.displayName} through Buffer?`)) return;
    setBusy(true); setMsg('');
    try {
      let assets = [];
      const a = p.production.asset;
      if (a?.base64) {
        const up = await api('api/buffer/upload', { method: 'POST', body: JSON.stringify({ filename: a.filename || (a.mimeType.includes('video') ? 'clip.mp4' : 'image.png'), base64: a.base64 }) });
        if (!up.ok) { setMsg(`Upload failed: ${up.json?.error || up.status} ${up.json?.message || ''}`); recordPost(channel, p.id, { channelId: ch.id, platform: ch.service, service: ch.service, status: 'failed', caption: text, error: up.json?.error || 'upload_failed', dedupeKey: '' }); return; }
        assets = [{ kind: a.mimeType.startsWith('video') ? 'video' : 'image', id: up.json.asset.id, thumbnailOffset: Number(pub.thumbOffset) || 0 }];
      }
      const body = { channelId: ch.id, text, mode: pub.mode, assets, ...(pub.mode === 'custom' ? { dueAt: new Date(dueAt).toISOString() } : {}) };
      const r = await api('api/buffer/posts', { method: 'POST', body: JSON.stringify(body) });
      if (!r.ok) {
        const st = recordPost(channel, p.id, { channelId: ch.id, platform: ch.service, service: ch.service, status: 'failed', caption: text, error: r.json?.error || 'buffer_error', dedupeKey: chk.dedupeKey });
        if (st.state) onChange(st.state);
        setMsg(`Buffer refused: ${r.json?.error || r.status} — ${r.json?.message || ''}`);
        return;
      }
      const rec = recordPost(channel, p.id, { channelId: ch.id, platform: ch.service, service: ch.service, postId: r.json.post.id, status: r.json.post.status || (pub.mode === 'draft' ? 'draft' : 'scheduled'), dueAt: r.json.post.dueAt || null, caption: text, dedupeKey: chk.dedupeKey, bufferAssetId: assets[0]?.id || null });
      if (rec.state) onChange(rec.state);
      setMsg(`✅ Buffer ${r.json.post.status || pub.mode}: ${r.json.post.id}`);
    } catch (e) { setMsg(String(e?.message || e)); }
    finally { setBusy(false); }
  }

  return (
    <div>
      <button type="button" className="btn ghost small" onClick={onBack}>← All projects</button>
      <h4 style={{ marginTop: 10 }}>{p.title} <span className="muted small">· {p.taskId}</span></h4>
      <div style={S.muted}>{STAGES.map((s, i) => <span key={s} style={{ opacity: STAGES.indexOf(p.stage) >= i ? 1 : 0.45 }}>{i ? ' → ' : ''}{STAGE_LABEL[s]}</span>)}</div>
      {msg && <p className="muted small">ℹ️ {msg}</p>}

      <div style={S.section}>
        <b>🔎 Discovery House</b>
        <div style={S.muted}>{p.source.reciter} · {ref || 'reference?'} · <a href={p.source.url} target="_blank" rel="noreferrer noopener">{p.source.url.slice(0, 60)}…</a></div>
        <div style={S.row}>
          <Field label="Permission"><select disabled={!editable} value={p.source.permission} onChange={e => onChange(setSourcePermission(channel, p.source.id, e.target.value, permNote))}>
            <option value="pending">Pending</option><option value="allowed">Allowed</option><option value="denied">Denied</option>
          </select></Field>
          <Field label="Permission note"><input disabled={!editable} value={permNote} onChange={e => setPermNote(e.target.value)} onBlur={() => onChange(setSourcePermission(channel, p.source.id, p.source.permission, permNote))} /></Field>
        </div>
        <form onSubmit={confirmPass} style={{ ...S.row, marginTop: 8 }}>
          <Field label="Surah"><select disabled={!editable} value={p.passage.surah} onChange={e => onChange(confirmPassage(channel, p.id, { ...p.passage, surah: Number(e.target.value), ayahFrom: 1, ayahTo: 1 }))}>{SURAH_NAMES.map((n, i) => <option key={n} value={i + 1}>{i + 1}. {n}</option>)}</select></Field>
          <Field label="From"><input type="number" disabled={!editable} value={p.passage.ayahFrom} onChange={e => onChange(confirmPassage(channel, p.id, { ...p.passage, ayahFrom: Number(e.target.value) }))} style={{ width: 70 }} /></Field>
          <Field label="To"><input type="number" disabled={!editable} value={p.passage.ayahTo} onChange={e => onChange(confirmPassage(channel, p.id, { ...p.passage, ayahTo: Number(e.target.value) }))} style={{ width: 70 }} /></Field>
          <button type="submit" className="btn small" disabled={!editable || !validatePassage(p.passage).ok}>Confirm passage</button>
          <span style={S.muted}>{p.passage.approved ? `Confirmed: ${ref}` : 'Not confirmed'}</span>
        </form>
      </div>

      <div style={S.section}>
        <b>🎬 Production House</b>
        <div style={S.muted}>Uses the existing FFmpeg runner (9:16, trim, audio level). Only an approved source may be produced. Never synthesise or alter the recitation’s meaning.</div>
        <div style={S.row}>
          <Field label="Status"><select disabled={!editable} value={p.production.status} onChange={e => onChange(setProduction(channel, p.id, { status: e.target.value }))}>
            {['not_started', 'planning', 'rendering', 'ready', 'failed'].map(s => <option key={s} value={s}>{s}</option>)}
          </select></Field>
          <Field label="Plan / notes"><input disabled={!editable} value={p.production.plan} onChange={e => onChange(setProduction(channel, p.id, { plan: e.target.value }))} placeholder="e.g. trim 0:12–0:42, 1080×1920, loudnorm" /></Field>
        </div>
        <div style={S.muted}>{p.production.asset ? `Asset: ${p.production.asset.mimeType} ${p.production.asset.width}×${p.production.asset.height}, ${p.production.asset.durationSec}s, ${p.production.asset.bytes} B${p.production.asset.base64 ? ' (base64 attached for Buffer upload)' : ''}${p.production.asset.preset ? ` · ${p.production.asset.preset}${p.production.asset.mediaId ? ` · media ${p.production.asset.mediaId}` : ''}${p.production.asset.startSec ? ` · from ${p.production.asset.startSec}s` : ''}` : ''}` : 'No exported asset attached yet.'}</div>

        {editable && (
          <div style={{ ...S.section, marginTop: 8 }}>
            <b>Render a real 9:16 clip (FFmpeg runner)</b>
            <div style={S.muted}>The clip is made on the runner host from a media source on its allowlist with the fixed <code>{RENDER_PRESET.id}</code> preset ({RENDER_PRESET.width}×{RENDER_PRESET.height}, up to {RENDER_PRESET.maxSeconds}s, source letterboxed — never cropped or altered). No URL, filter or codec is ever sent from here.</div>
            {runnerInfo && runnerInfo.runnerHostConfigured === false && (
              <p className="muted small">⚠️ The runner host is not connected: set <code>RUNNER_HOST_URL</code> and <code>RUNNER_HOST_SECRET</code> on the Worker.</p>
            )}
            {runnerInfo && runnerInfo.runnerHostConfigured === true && runnerInfo.runnerHostOnline === false && (
              <p className="muted small">⚠️ The runner host is configured but not answering right now (the Render free instance may be waking up — try again in a minute).</p>
            )}
            {mediaIds.length === 0
              ? <p className="muted small">No media sources are allowlisted on the runner host yet. Add <code>RUNNER_MEDIA_ALLOW</code> on the Render service as <code>id=https://…/recitation.mp4</code> (one or more, comma separated), redeploy or restart it, then reload this page.</p>
              : (
                <div style={S.row}>
                  <Field label="Media source (allowlisted id)"><select value={mediaId} onChange={e => { setMediaId(e.target.value); setProbe(null); onChange(setProduction(channel, p.id, { mediaId: e.target.value })); }}>
                    <option value="">— pick —</option>
                    {mediaIds.map(id => <option key={id} value={id}>{id}</option>)}
                  </select></Field>
                  <Field label={`Start at (seconds, 0–${3600})`}><input type="number" min="0" max="3600" step="1" value={startSec} onChange={e => setStartSec(e.target.value === '' ? '' : Number(e.target.value))} style={{ width: 90 }} /></Field>
                  <button type="button" className="btn small" disabled={!mediaId} onClick={probeSource}>Probe source</button>
                  <button type="button" className="btn small" disabled={rendering || !mediaId || !verticalOk} onClick={renderClip}>{rendering ? 'Rendering…' : 'Render 9:16 clip'}</button>
                </div>
              )}
            {probe && facts?.ok && (
              <div style={S.muted}>Probe “{probe.media}”: {facts.durationSec ?? '?'}s · {facts.width ?? '?'}×{facts.height ?? '?'}{facts.frameRate ? ` @ ${facts.frameRate}` : ''} · {facts.hasAudio ? 'audio ✓' : 'audio ✗'} · {facts.sizeBytes ? `${Math.round(facts.sizeBytes / 1024)} KB` : ''}</div>
            )}
            {renderMsg && <p className="muted small">ℹ️ {renderMsg}</p>}
          </div>
        )}
        {editable && (
          <details style={{ marginTop: 8 }}><summary className="muted small">Attach exported asset record</summary>
            <div style={S.row}>
              <Field label="MIME"><select value={assetForm.mimeType} onChange={e => setAssetForm({ ...assetForm, mimeType: e.target.value })}><option value="video/mp4">video/mp4</option><option value="video/webm">video/webm</option><option value="image/png">image/png</option><option value="image/jpeg">image/jpeg</option></select></Field>
              <Field label="Width"><input type="number" value={assetForm.width} onChange={e => setAssetForm({ ...assetForm, width: Number(e.target.value) })} style={{ width: 80 }} /></Field>
              <Field label="Height"><input type="number" value={assetForm.height} onChange={e => setAssetForm({ ...assetForm, height: Number(e.target.value) })} style={{ width: 80 }} /></Field>
              <Field label="Seconds"><input type="number" value={assetForm.durationSec} onChange={e => setAssetForm({ ...assetForm, durationSec: Number(e.target.value) })} style={{ width: 80 }} /></Field>
              <Field label="Bytes"><input type="number" value={assetForm.bytes} onChange={e => setAssetForm({ ...assetForm, bytes: Number(e.target.value) })} style={{ width: 100 }} /></Field>
            </div>
            <Field label="Base64 file (optional — needed to upload to Buffer)"><input value={assetForm.base64} onChange={e => setAssetForm({ ...assetForm, base64: e.target.value })} placeholder="paste base64 or leave empty" /></Field>
            <button type="button" className="btn small" style={{ marginTop: 6 }} onClick={() => { const r = attachAsset(channel, p.id, assetForm); if (!apply(r, 'Asset attached.')) return; }}>Save asset</button>
          </details>
        )}
      </div>

      <div style={S.section}>
        <b>✍️ Writing House</b>
        <div style={S.muted}>Each caption must include the exact reference “{ref}”. Arabic text is only accepted when marked as copied from a trusted source. Translation needs its source. Limits: IG {TEXT_LIMITS.instagram}, TikTok {TEXT_LIMITS.tiktok}, Pinterest {TEXT_LIMITS.pinterest} chars; hashtags ≤ {MAX_HASHTAGS.instagram}/{MAX_HASHTAGS.tiktok}/{MAX_HASHTAGS.pinterest}.</div>
        {PLATFORMS.map(platform => {
          const d = p.writing?.[platform] || { caption: '', translation: '', translationSource: '', arabicSource: '' };
          return (
            <div key={platform} style={{ marginTop: 10 }}>
              <b style={{ textTransform: 'capitalize' }}>{platform}</b>
              <textarea disabled={!editable} rows={3} style={{ width: '100%' }} value={d.caption} placeholder={`Caption including “${ref}”…`} onChange={e => onChange(setDraft(channel, p.id, platform, { caption: e.target.value }))} />
              <div style={S.row}>
                <Field label="Translation (optional)"><input disabled={!editable} value={d.translation} onChange={e => onChange(setDraft(channel, p.id, platform, { translation: e.target.value }))} /></Field>
                <Field label="Translation source"><input disabled={!editable} value={d.translationSource} onChange={e => onChange(setDraft(channel, p.id, platform, { translationSource: e.target.value }))} placeholder="e.g. Sahih International" /></Field>
                <label className="check" style={{ marginTop: 18 }}><input type="checkbox" disabled={!editable} checked={d.arabicSource === 'trusted-copy'} onChange={e => onChange(setDraft(channel, p.id, platform, { arabicSource: e.target.checked ? 'trusted-copy' : '' }))} /> Arabic is copied from a trusted source</label>
              </div>
            </div>
          );
        })}
        {!writing.ok && <p className="muted small">⚠️ {writing.errors.slice(0, 3).join(' ')}</p>}

        {editable && (
          <div style={{ ...S.section, marginTop: 8 }}>
            <b>🤖 Ask an agent to draft captions</b>
            <div style={S.muted}>The agent proposes captions for one platform. It may not write Arabic, Qur’anic text, other verse references or an unattributed translation — such captions are rejected. Nothing is written into the project until you press “Apply”.</div>
            <div style={S.row}>
              <Field label="Platform"><select value={platform} onChange={e => setPlatform(e.target.value)}>{PLATFORMS.map(pf => <option key={pf} value={pf}>{pf}</option>)}</select></Field>
            </div>
            <AgentControls agents={approved} agentId={agentId} setAgentId={setAgentId} sim={sim} setSim={setSim} busy={agentBusy} label="Ask for captions" onRun={runCaptionAgent} />
            {!approved.length && <p className="muted small">No agent has an approved model assignment yet — approve one in the Agent assignments tab (Town Hall).</p>}
            {capMsg && <p className="muted small">ℹ️ {capMsg}</p>}
            {captionProps.slice(0, 3).map(prop => (
              <div key={prop.id} style={{ ...S.section, marginTop: 8 }}>
                <b>✍️ {prop.platform} · {prop.agentName}</b> <span style={S.muted}>· {proposalWho(prop)} · {prop.status}</span>
                {(prop.errors || []).length > 0 && <p className="muted small">⚠️ {prop.errors.join(' ')}</p>}
                {(prop.items || []).map(item => (
                  <div key={item.index} style={{ ...S.section, marginTop: 6 }}>
                    <div style={{ whiteSpace: 'pre-wrap' }}>{item.caption}</div>
                    {item.translation && <div style={S.muted}>Translation: “{item.translation}” — {item.translationSource}</div>}
                    <div style={{ ...S.row, marginTop: 6 }}>
                      {prop.status === 'pending' && <button type="button" className="btn small" onClick={() => { const r = applyCaptionProposal(channel, p.id, prop.id, item.index); if (r.ok === false) setCapMsg((r.errors || []).join(' ')); else { onChange(r.state); setCapMsg(`Applied the agent’s caption for ${prop.platform} — edit it above if needed.`); } }}>Apply to {prop.platform}</button>}
                      {prop.status === 'applied' && prop.appliedItem === item.index && <span style={S.muted}>Applied ✅</span>}
                    </div>
                  </div>
                ))}
                {(prop.rejected || []).length > 0 && <div style={S.muted}>Rejected by the writing rules: {(prop.rejected || []).map((r, i) => <div key={i}>“{r.caption}” — {(r.reasons || []).join(' ')}</div>)}</div>}
                <details style={{ marginTop: 4 }}><summary className="muted small">Raw agent reply</summary><pre style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{prop.raw}</pre></details>
                {prop.status === 'pending' && <button type="button" className="btn ghost small" style={{ marginTop: 6 }} onClick={() => { const r = rejectProposal(channel, p.id, prop.id); if (r.ok !== false) onChange(r.state); }}>Dismiss proposal</button>}
              </div>
            ))}
          </div>
        )}
      </div>

      <div style={S.section}>
        <b>✅ Quality Control House</b>
        <div style={S.muted}>Auto checks ({auto.checks.filter(c => c.pass).length}/{auto.checks.length} pass)</div>
        {auto.checks.map(c => <div key={c.id} style={S.muted}>{c.pass ? '✅' : '❌'} {c.label}{c.detail ? ` — ${c.detail}` : ''}</div>)}
        <div style={{ marginTop: 6 }}>{QC_ITEMS.map(i => (
          <div key={i.id}>
            <label className="check" style={{ marginTop: 4 }}><input type="checkbox" disabled={!editable} checked={!!p.qc?.manual?.[i.id]} onChange={e => onChange(setQcManual(channel, p.id, i.id, e.target.checked))} /> {i.label}</label>
            {p.qc?.manualSource?.[i.id] && <div style={{ ...S.muted, marginLeft: 26 }}>↳ ticked from {p.qc.manualSource[i.id].agentName}{p.qc.manualSource[i.id].simulated ? ' (simulated)' : ''}’s answer: “{p.qc.manualSource[i.id].note}”</div>}
          </div>
        ))}</div>
        <button type="button" className="btn small" style={{ marginTop: 8 }} disabled={!editable} onClick={() => { const r = recordQc(channel, p.id); if (r.state) onChange(r.state); setMsg(r.passed ? 'Quality control passed.' : `QC failed: ${[...(r.failedDetails || []), ...(r.manualLeft || [])].slice(0, 3).join('; ')}`); }}>Run quality control</button>
        {p.qc?.result && <span style={S.muted}> · last result: {p.qc.result}</span>}

        {editable && (
          <div style={{ ...S.section, marginTop: 8 }}>
            <b>🤖 Ask an agent to review the checklist</b>
            <div style={S.muted}>The agent sees the project records above and gives a second opinion per item (pass / fail / unclear). Its answers are advisory and shown with its name and model; ticking an item is still your click, and the agent’s reason is kept on that item. Audio and video quality usually come back “unclear” — check those yourself.</div>
            <AgentControls agents={approved} agentId={agentId} setAgentId={setAgentId} sim={sim} setSim={setSim} busy={agentBusy} label="Ask for QC review" onRun={runQcAgent} />
            {qcProps.slice(0, 2).map(prop => (
              <div key={prop.id} style={{ ...S.section, marginTop: 8 }}>
                <b>✅ {prop.agentName}</b> <span style={S.muted}>· {proposalWho(prop)} · {prop.status}</span>
                {(prop.errors || []).length > 0 && <p className="muted small">⚠️ {prop.errors.join(' ')}</p>}
                {(prop.items || []).map(it => (
                  <div key={it.id} style={{ marginTop: 6 }}>
                    <div>{it.verdict === 'pass' ? '✅' : it.verdict === 'fail' ? '❌' : '❓'} <b>{it.label}</b> <span style={S.muted}>— agent says {it.verdict}{it.note ? `: “${it.note}”` : ''}</span></div>
                    {it.verdict === 'pass' && !p.qc?.manual?.[it.id] && <button type="button" className="btn small" style={{ marginTop: 4 }} onClick={() => acceptAgentQc(prop, it)}>Accept this pass and tick it ✓</button>}
                    {it.accepted && <span style={S.muted}> · accepted ✓</span>}
                  </div>
                ))}
                {(prop.items || []).length === 0 && <p className="muted small">No checklist items were answered.</p>}
                {(prop.missing || []).length > 0 && <div style={S.muted}>Not answered by the agent: {prop.missing.map(id => QC_ITEMS.find(q => q.id === id)?.label || id).join('; ')}</div>}
                <details style={{ marginTop: 4 }}><summary className="muted small">Raw agent reply</summary><pre style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{prop.raw}</pre></details>
                {prop.status === 'pending' && <button type="button" className="btn ghost small" style={{ marginTop: 6 }} onClick={() => { const r = rejectProposal(channel, p.id, prop.id); if (r.ok !== false) onChange(r.state); }}>Dismiss review</button>}
              </div>
            ))}
            {qcMsg && <p className="muted small">ℹ️ {qcMsg}</p>}
          </div>
        )}
      </div>

      <div style={S.section}>
        <b>🖐️ Approval</b>
        <div style={S.muted}>Status: {p.approval.status}{p.approval.note ? ` — ${p.approval.note}` : ''}. Nothing reaches Buffer without your approval.</div>
        <div style={S.row}>
          <button type="button" className="btn small" disabled={!editable || p.approval.status === 'requested'} onClick={() => apply(requestApproval(channel, p.id), 'Sent for your approval.')}>Request approval</button>
          <button type="button" className="btn gold small" disabled={p.approval.status !== 'requested'} onClick={() => { if (window.confirm('Approve this project for scheduling?')) apply(decideApproval(channel, p.id, 'approved'), 'Approved ✅'); }}>Approve ✓</button>
          <button type="button" className="btn ghost small" disabled={p.approval.status !== 'requested'} onClick={() => { if (window.confirm('Reject this project? You can reopen it later.')) apply(decideApproval(channel, p.id, 'rejected'), 'Rejected.'); }}>Reject ✕</button>
        </div>
      </div>

      <div style={S.section}>
        <b>📤 Publishing House — Buffer</b>
        {p.approval.status !== 'approved' ? <p className="muted small">Scheduling unlocks after you approve the project.</p> : !channels.length ? <p className="muted small">No Instagram, TikTok or Pinterest channels loaded. Open the Buffer tab and press “Check Buffer”.</p> : (
          <>
            <div style={S.row}>
              <Field label="Channel"><select value={pub.channelId} onChange={e => setPub({ ...pub, channelId: e.target.value })}><option value="">Pick channel…</option>{channels.map(c => <option key={c.id} value={c.id}>{c.service} · {c.displayName} ({scheduledCount(channel, c.id)}/{SCHEDULED_CAP} scheduled)</option>)}</select></Field>
              <Field label="Mode"><select value={pub.mode} onChange={e => setPub({ ...pub, mode: e.target.value })}><option value="draft">Draft (not scheduled)</option><option value="queue">Add to queue (next slot)</option><option value="custom">Schedule for a time</option></select></Field>
              {pub.mode === 'custom' && <Field label="When (local time)"><input type="datetime-local" value={pub.dueAt} onChange={e => setPub({ ...pub, dueAt: e.target.value })} /></Field>}
            </div>
            <Field label="Post caption"><textarea rows={3} style={{ width: '100%' }} value={pub.text} onChange={e => setPub({ ...pub, text: e.target.value })} placeholder={`Use the approved caption including “${ref}”`} /></Field>
            <div style={S.row}>
              <button type="button" className="btn small" disabled={busy} onClick={() => setPub(x => ({ ...x, text: (p.writing?.[channels.find(c => c.id === x.channelId)?.service] || p.writing?.instagram)?.caption || '' }))}>Use written caption</button>
              <button type="button" className="btn gold small" disabled={busy} onClick={doPublish}>{busy ? 'Working…' : pub.mode === 'draft' ? 'Create Buffer draft' : 'Schedule through Buffer'}</button>
            </div>
          </>
        )}
        {(p.posts || []).length > 0 && <div style={{ marginTop: 8 }}>{p.posts.map(x => <div key={x.id} style={S.muted}>{x.status === 'failed' ? '❌' : '📌'} {x.platform} · {x.status}{x.postId ? ` · ${x.postId}` : ''}{x.dueAt ? ` · ${x.dueAt}` : ''}{x.error ? ` · ${x.error}` : ''}</div>)}</div>}
      </div>

      <div style={S.section}>
        <b>📜 History</b>
        {(p.history || []).slice(0, 8).map(h => <div key={h.at + h.text} style={S.muted}>{String(h.at).slice(0, 16).replace('T', ' ')} · {h.text}</div>)}
      </div>
    </div>
  );
}

// ── modal ────────────────────────────────────────────────────────────────────
export function ChannelStudioModal({ channel, onClose, onChange, runnerTools = [], runnerInfo = null, agents = [], onRunAgent = null }) {
  const [tab, setTab] = useState('projects');
  const [selId, setSelId] = useState(null);
  const state = channel;
  const projects = state.projects || [];
  const sel = projects.find(p => p.id === selId) || null;
  const awaiting = projects.filter(p => p.approval.status === 'requested');
  return (
    <div className="drawer-backdrop center" onClick={onClose}>
      <section className="modal tool-modal" onClick={e => e.stopPropagation()} aria-label="Channel Studio">
        <button type="button" className="close" onClick={onClose} aria-label="Close">✕</button>
        <h3>🕌 Channel Studio <span className="muted small">· Islamic content pipeline</span></h3>
        <p className="muted small">Town Hall coordinates Discovery → Passage → Production → Writing → Quality Control → your approval → Buffer. Approved town agents can research candidates, draft captions and review the QC checklist — every agent answer is a proposal you review and apply yourself. You approve before anything is scheduled. Nothing here fabricates recitations, Arabic text, references or translations.</p>
        <nav className="tool-tabs" role="tablist">
          {[['projects', `🗂️ Projects (${projects.length})`], ['discovery', '🔎 Discovery House'], ['approvals', `🖐️ Approvals${awaiting.length ? ` (${awaiting.length})` : ''}`], ['buffer', '📤 Buffer'], ['houses', '🏘️ Houses']].map(([id, label]) => (
            <button key={id} type="button" role="tab" className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>
          ))}
        </nav>
        {tab === 'discovery' && <DiscoveryTab channel={state} onChange={onChange} onOpen={(id) => { setSelId(id); setTab('projects'); }} agents={agents} onRunAgent={onRunAgent} />}
        {tab === 'buffer' && <BufferTab channel={state} onChange={onChange} />}
        {tab === 'approvals' && (
          <div>
            {!awaiting.length && <p className="muted small">Nothing is waiting for approval. A project appears here once quality control passes and it is sent for approval.</p>}
            {awaiting.map(p => (
              <div key={p.id} style={S.section}>
                <b>{p.title}</b> <span className="muted small">· {p.taskId} · {referenceOf(p.passage)}</span>
                <div style={S.muted}>{Object.entries(p.writing || {}).filter(([, d]) => d.caption).map(([k, d]) => `${k}: “${d.caption}”`).join(' · ') || 'No captions yet.'}</div>
                <div style={{ ...S.row, marginTop: 8 }}>
                  <button type="button" className="btn small" onClick={() => { setSelId(p.id); setTab('projects'); }}>Open project</button>
                  <button type="button" className="btn gold small" onClick={() => { if (window.confirm(`Approve “${p.title}” for scheduling?`)) onChange(decideApproval(state, p.id, 'approved')); }}>Approve ✓</button>
                  <button type="button" className="btn ghost small" onClick={() => { if (window.confirm(`Reject “${p.title}”?`)) onChange(decideApproval(state, p.id, 'rejected')); }}>Reject ✕</button>
                </div>
              </div>
            ))}
          </div>
        )}
        {tab === 'projects' && (sel
          ? <ProjectView channel={state} project={sel} onChange={onChange} onBack={() => setSelId(null)} runnerTools={runnerTools} runnerInfo={runnerInfo} agents={agents} onRunAgent={onRunAgent} />
          : (
            <div>
              {!projects.length && <p className="muted small">No projects yet. Start in 🔎 Discovery House: record a recitation source (link, reciter, surah and ayahs), then open it as a project.</p>}
              {projects.map(p => (
                <div key={p.id} style={{ ...S.section, cursor: 'pointer' }} onClick={() => setSelId(p.id)}>
                  <b>{p.title}</b> <span className="muted small">· {p.taskId} · {referenceOf(p.passage)}</span>
                  <div style={S.muted}>{STAGE_LABEL[p.stage]} · permission: {p.source.permission} · approval: {p.approval.status} · posts: {(p.posts || []).length}</div>
                </div>
              ))}
            </div>
          ))}
        {tab === 'houses' && (
          <div>{HOUSES.map(h => (
            <div key={h.id} style={S.section}>
              <b>{h.icon} {h.name}{h.optional ? ' (optional)' : ''}</b> <span className="muted small">— {h.duty}</span>
              <div style={S.muted}>May: {h.may.join('; ')}.</div>
              <div style={S.muted}>Must not: {h.mustNot.join('; ')}.</div>
            </div>
          ))}</div>
        )}
      </section>
    </div>
  );
}
