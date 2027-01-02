// Side Hustle crew panel — its own window, its own save (ai-hustle-v1).
// Nothing here touches the village state or the Channel Studio pipeline.
import React, { useEffect, useRef, useState } from 'react';
import * as H from './hustle.js';
import { stepHustle } from './hustle-loop.js';
import { loadHustle, saveHustle, makeHustleIo, fetchBufferChannels, fetchServiceStatus, deleteClipBytes } from './hustle-store.js';

const S = {
  section: { border: '2px dashed var(--line)', borderRadius: 14, padding: 12, marginTop: 12 },
  row: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  muted: { color: 'var(--muted)', fontWeight: 700, fontSize: 12 },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, marginTop: 10 },
  card: { border: '2px solid var(--line)', borderRadius: 12, padding: 10, background: '#fff' },
  textarea: { width: '100%', minHeight: 92, fontFamily: 'inherit', fontSize: 13, padding: 8, borderRadius: 10, border: '2px solid var(--line)' },
  input: { borderRadius: 10, border: '2px solid var(--line)', padding: '6px 10px', fontFamily: 'inherit' },
};
const AUTO_EVERY_MS = 20000;
const MIX_LABEL = { mix: 'all sources rotating', video: 'surah video only', audio: 'prayer audio only', oncam: 'Qari on camera only', haram: 'live Haram only' };
const NEXT_LABEL = { video: '🎬 surah video', audio: '🎧 prayer audio', oncam: '📹 Qari on camera', haram: '🕋 live Haram clip' };
const CANDIDATE_KIND = {
  audio: (c) => `🎧 Audio · haramain.info${c.prayer ? ` · ${c.prayer}` : ''}${c.passage ? ` · ${c.passage}` : ''}`,
  oncam: () => '📹 Qari on camera · Dailymotion',
  haram: () => '🕋 Live Masjid al-Haram · Aloula (Qur’an TV)',
  video: (c) => (c.source === 'qurankarim' ? '🎬 Video · quran-karim.org (verses shown)' : '🎬 YouTube'),
};
const CANDIDATE_LICENCE = { qurankarim: 'surah video (user-sourced)', haramain: 'audio recording (user-sourced)', dailymotion: 'on-camera video (user-sourced)', aloula: 'live broadcast footage (user-sourced)' };

function StagePill({ stage }) {
  const tone = stage === 'posted' ? '#1f7a3d' : stage === 'failed' || stage === 'rejected' ? '#a33' : stage === 'awaiting_approval' ? '#8a6d1f' : 'var(--ink)';
  return <span style={{ color: tone, fontWeight: 800 }}>{H.STAGE_LABEL[stage] || stage}</span>;
}

function CaptionEditor({ item, onSave, disabled }) {
  const kind = item?.candidate?.kind || 'video';
  const factual = kind !== 'video';
  const requireReference = !factual;
  const [reference, setReference] = useState(item.caption?.reference || '');
  const [text, setText] = useState(item.caption?.text || '');
  const [note, setNote] = useState('');
  const save = () => {
    const hashtags = (text.match(/#[A-Za-z0-9_]+/g) || []).join(' ');
    const r = onSave({ text, reference, translation: '', translationSource: '', hashtags });
    setNote(r.ok ? 'Caption saved — send for approval again.' : `⚠️ ${r.error}`);
  };
  const chk = H.checkCaption({ text, reference, translation: '', translationSource: '', hashtags: (text.match(/#[A-Za-z0-9_]+/g) || []).join(' ') }, { requireReference });
  return (
    <div style={{ marginTop: 8 }}>
      <label style={S.muted}>{factual
        ? 'Reference (optional — only when the source itself states a single passage, e.g. “Al-Anfal 8:20–34”)'
        : 'Reference (must match the real surah/ayah, e.g. “Ar-Rahman 55:1–13”)'}
        <input style={{ ...S.input, width: '100%', marginTop: 4 }} value={reference} onChange={(e) => setReference(e.target.value)} disabled={disabled} />
      </label>
      <label style={{ ...S.muted, display: 'block', marginTop: 6 }}>Caption (no Arabic script, max {H.CAPTION_MAX} characters, max 5 hashtags)
        <textarea style={{ ...S.textarea, marginTop: 4 }} value={text} onChange={(e) => setText(e.target.value)} disabled={disabled} />
      </label>
      <div style={{ ...S.row, marginTop: 6 }}>
        <button type="button" className="btn small" onClick={save} disabled={disabled || !chk.ok}>Save caption</button>
        <span style={S.muted}>{text.length}/{H.CAPTION_MAX}{chk.ok ? ' · rules pass ✓' : ` · ${chk.errors[0] || ''}`}{note ? ` · ${note}` : ''}</span>
      </div>
    </div>
  );
}

export function HustleModal({ onClose }) {
  const [state, setState] = useState(() => loadHustle());
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [auto, setAuto] = useState(true);
  const [title, setTitle] = useState('');
  const [channels, setChannels] = useState([]);
  const [services, setServices] = useState({ sources: null, buffer: null, error: null });
  const stateRef = useRef(state);
  const busyRef = useRef(false);

  const apply = (next) => { stateRef.current = next; setState(next); saveHustle(next); };
  useEffect(() => { saveHustle(state); }, [state]);
  useEffect(() => {
    let alive = true;
    fetchServiceStatus().then((s) => { if (alive) setServices(s); });
    return () => { alive = false; };
  }, []);
  useEffect(() => { stateRef.current = state; }, [state]);

  const loadChannels = async () => {
    const list = await fetchBufferChannels();
    setChannels(list);
    setMsg(list.length ? `Found ${list.length} Buffer channel(s).` : 'No Buffer channels found — check that BUFFER_API_KEY is set on the Worker.');
    return list;
  };

  // One Manager pass: performs actions until the crew needs the user or stops.
  const runOnce = async (quiet = false) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true);
    try {
      const io = makeHustleIo();
      let s = stateRef.current;
      for (let i = 0; i < 8; i++) {
        const r = await stepHustle(s, io, new Date());
        s = r.state; apply(s);
        if (!quiet && (r.error || r.note)) setMsg(r.error ? `⚠️ ${r.error}` : `ℹ️ ${r.note}`);
        if (r.done || r.stuck || r.needsReedit || !r.ok) break;
      }
    } finally {
      busyRef.current = false; setBusy(false);
    }
  };

  // Auto mode: while this window is open, check every 20 s. A full Buffer queue
  // is only re-checked when the Manager says the 24 h wait is over (check_queue).
  useEffect(() => {
    if (!auto) return undefined;
    const tick = () => {
      const a = H.nextAction(stateRef.current);
      if (a.type !== 'idle' && a.type !== 'await_approval' && a.type !== 'blocked' && a.type !== 'wait') runOnce(true);
    };
    const first = setTimeout(tick, 800);
    const id = setInterval(tick, AUTO_EVERY_MS);
    return () => { clearTimeout(first); clearInterval(id); };
  }, [auto]);

  const addTask = () => {
    const r = H.addTask(stateRef.current, { title: title.trim().slice(0, 80) });
    if (!r.ok) { setMsg(`⚠️ ${r.error}`); return; }
    apply(r.state); setTitle(''); setMsg(`Queued ${r.item.taskId}.`);
  };
  const setChannelsFor = (platform, channelId) => {
    const next = { ...(stateRef.current.channels || {}), [platform]: channelId || null };
    const r = H.setChannels(stateRef.current, next);
    if (r.ok) { apply(r.state); setMsg(`${H.PLATFORM_LABEL[platform]} channel ${channelId ? 'set' : 'cleared'}.`); }
  };
  const approve = (item) => {
    if (!window.confirm(`Approve “${item.candidate?.title || item.taskId}” for ${H.PLATFORM_LABEL.instagram}, ${H.PLATFORM_LABEL.tiktok} and ${H.PLATFORM_LABEL.pinterest}?`)) return;
    const r = H.decideApproval(stateRef.current, item.id, 'approved');
    if (!r.ok) { setMsg(`⚠️ ${r.error}`); return; }
    apply(r.state); setMsg('Approved ✓ — the Poster will schedule it.'); runOnce(true);
  };
  const reject = (item) => {
    const note = window.prompt('Reason for rejecting (optional):', '') ?? null;
    if (note === null) return;
    const r = H.decideApproval(stateRef.current, item.id, 'rejected', note);
    if (!r.ok) { setMsg(`⚠️ ${r.error}`); return; }
    apply(r.state); setMsg('Rejected — this clip will not be posted.');
  };
  const remake = async (item) => {
    if (!window.confirm('Make this clip again from the source recording? Nothing has been posted yet.')) return;
    await deleteClipBytes(item.id);
    const r = H.reopenForEdit(stateRef.current, item.id);
    if (!r.ok) { setMsg(`⚠️ ${r.error}`); return; }
    apply(r.state); setMsg('Sent back to the Editor.'); runOnce(true);
  };
  const retryItem = (item) => {
    const r = H.retryFailedPosts(stateRef.current, item.id);
    if (!r.ok) { setMsg(`⚠️ ${r.error}`); return; }
    apply(r.state); runOnce(true);
  };
  const saveCaption = (item, caption) => {
    const r = H.setCaption(stateRef.current, item.id, caption);
    if (r.ok) apply(r.state);
    return r;
  };
  const setMix = (mix) => {
    const r = H.setMix(stateRef.current, mix);
    if (r.ok) { apply(r.state); setMsg(`Content mix: ${MIX_LABEL[mix] || mix}.`); }
  };
  const resetAll = () => {
    if (!window.confirm('Clear the whole Side Hustle crew (queue, channels, history)? The village is not affected.')) return;
    const fresh = H.emptyHustleState();
    apply(fresh);
    setMsg('Side Hustle crew cleared.');
  };

  const crew = H.crewStatus(state);
  const queueNextAt = H.queueNextCheckAt(state);
  const report = H.managerReport(state);
  const items = state.items || [];
  const history = (state.history || []).slice(-12).reverse();
  const serviceText = (p) => channels.filter((c) => String(c.service || '').includes(p));

  return (
    <div className="drawer-backdrop center" onClick={onClose}>
      <section className="modal tool-modal" onClick={(e) => e.stopPropagation()} aria-label="Side Hustle crew" style={{ maxHeight: '92vh', overflowY: 'auto' }}>
        <button type="button" className="close" onClick={onClose} aria-label="Close">✕</button>
        <h3>🤖 Side Hustle crew <span className="muted small">· Qur’an recitation clips → TikTok · Instagram · Pinterest</span></h3>
        <p className="muted small">A separate crew from the village: a Manager runs the queue and three sub-agents do the work — Researcher (surah videos from quran-karim.org, prayer audio from haramain.info, reviewed on-camera Qari videos from Dailymotion and live Masjid al-Haram windows from Aloula / Qur’an TV, mixed so the feed varies), Editor (download + 30–60 s 9:16 clip on the runner: video with the Qari’s recitation, audio on a gradient with the factual caption, or a cut of the on-camera / live video) and Poster (Buffer upload + scheduling). Code does the rules; you approve every clip once before it is scheduled. No Arabic text is ever written and no reference, reciter or translation is invented — captions come only from the source page’s own metadata.</p>

        <div style={S.row}>
          <span style={{ ...S.muted, color: services.sources === false ? '#a33' : undefined }}>Sources (quran-karim.org · haramain.info · Dailymotion · Aloula): {services.sources === null ? 'checking…' : services.sources ? 'ready ✓' : 'not reachable ✗'}</span>
          <span style={{ ...S.muted, color: services.buffer === false ? '#a33' : undefined }}>Buffer: {services.buffer === null ? 'checking…' : services.buffer ? 'configured ✓' : 'not configured ✗'}</span>
          <span style={S.muted}>Schedule mode: Buffer queue (next free slot) · when all {H.SCHEDULED_CAP} slots are full, checks Buffer once every 24 h and fills the next free slot</span>
        </div>

        <div style={S.grid}>
          {H.CREW.map((c) => {
            const st = c.id === 'manager' ? null : crew[c.id];
            const working = c.id === 'manager' ? (busy ? 'working' : (crew.manager.current.type === 'idle' ? 'idle' : 'ready')) : st.state;
            return (
              <div key={c.id} style={S.card}>
                <b>{c.icon} {c.name}</b>
                <div style={S.muted}>{working === 'working' ? 'working…' : working === 'ready' ? 'has work ready' : 'idle'}</div>
                <div style={S.muted}>{c.duty}</div>
              </div>
            );
          })}
        </div>
        <p style={S.muted}>Manager report: {report.summary}{crew.manager.current.detail ? ` · ${crew.manager.current.detail}` : ''}</p>

        <div style={S.section}>
          <b>▶ Run the crew</b>
          <div style={{ ...S.row, marginTop: 8 }}>
            <button type="button" className="btn gold" onClick={() => runOnce()} disabled={busy}>{busy ? 'Working…' : 'Run next step'}</button>
            <label className="check"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Run automatically while this window is open (every 20 s)</label>
            <button type="button" className="btn ghost small" onClick={resetAll} disabled={busy}>Clear crew</button>
          </div>
          <div style={{ ...S.row, marginTop: 8 }}>
            <span style={S.muted}>Content mix:</span>
            {[['mix', '🔁 Mix (all sources rotating)'], ['video', '🎬 Video only (quran-karim.org)'], ['audio', '🎧 Audio only (haramain.info)'], ['oncam', '📹 Qari on camera (Dailymotion)'], ['haram', '🕋 Live Haram (Aloula)']].map(([m, label]) => (
              <button key={m} type="button" className={`btn small${(state.mix || 'mix') === m ? ' gold' : ' ghost'}`} onClick={() => setMix(m)} disabled={busy}>{label}</button>
            ))}
            <span style={S.muted}>Next up: {NEXT_LABEL[H.nextKind(state)] || NEXT_LABEL.video}</span>
          </div>
          {msg && <p className="muted small">ℹ️ {msg}</p>}
          <div style={{ ...S.row, marginTop: 8 }}>
            <input style={{ ...S.input, flex: 1, minWidth: 180 }} placeholder="Task note (optional), e.g. “Short clip for the evening”" value={title} onChange={(e) => setTitle(e.target.value)} />
            <button type="button" className="btn" onClick={addTask} disabled={busy || items.length >= H.MAX_ITEMS}>＋ Add clip task</button>
          </div>
        </div>

        <div style={S.section}>
          <b>📤 Buffer channels</b>
          <div style={{ ...S.row, marginTop: 8 }}>
            <button type="button" className="btn small" onClick={loadChannels} disabled={busy}>Load channels from Buffer</button>
            <span style={S.muted}>The Poster posts to the channel picked here for each platform. Buffer Free allows {H.SCHEDULED_CAP} scheduled posts per channel.</span>
          </div>
          <div style={{ ...S.row, marginTop: 8 }}>
            {H.PLATFORMS.filter((p) => state.channels?.[p]).map((p) => {
              const used = H.channelScheduled(state, state.channels[p]);
              const cap = state.bufferQueue?.cap || H.SCHEDULED_CAP;
              const full = used >= cap;
              return (
                <span key={p} style={{ ...S.muted, color: full ? '#a33' : '#1f7a3d' }}>
                  {H.PLATFORM_LABEL[p]}: {used}/{cap} slots{full ? ' · full' : ''}
                </span>
              );
            })}
            <span style={S.muted}>
              Queue check: {state.bufferQueue?.checkedAt ? String(state.bufferQueue.checkedAt).slice(0, 16).replace('T', ' ') + ' UTC' : 'never'}
              {queueNextAt ? ` · next ${String(queueNextAt).slice(0, 16).replace('T', ' ')} UTC` : ''}
              {state.bufferQueue?.error ? ` · ⚠️ ${state.bufferQueue.error}` : ''}
            </span>
          </div>
          <div style={{ ...S.row, marginTop: 8 }}>
            {H.PLATFORMS.map((p) => (
              <label key={p} style={S.muted}>{H.PLATFORM_LABEL[p]}
                {channels.length ? (
                  <select style={{ ...S.input, display: 'block', marginTop: 4 }} value={state.channels?.[p] || ''} onChange={(e) => setChannelsFor(p, e.target.value)}>
                    <option value="">— choose —</option>
                    {(serviceText(p).length ? serviceText(p) : channels).map((c) => <option key={c.id} value={c.id}>{c.name || c.displayName || c.id}{c.supported === false ? ' (not supported)' : ''}</option>)}
                  </select>
                ) : (
                  <input style={{ ...S.input, display: 'block', marginTop: 4, minWidth: 190 }} placeholder="channel id" value={state.channels?.[p] || ''} onChange={(e) => setChannelsFor(p, e.target.value.trim())} />
                )}
              </label>
            ))}
          </div>
        </div>

        <div style={S.section}>
          <b>🗂️ Queue ({items.length})</b>
          {!items.length && <p className="muted small">No tasks yet. Add a clip task, then press “Run next step”. The Researcher picks the next recording — surah video (quran-karim.org), prayer audio (haramain.info), Qari on camera (Dailymotion) or live Haram (Aloula), rotating for a mixed feed — the Editor makes the clip, a caption is drafted from the source page’s own metadata, and it waits for your approval.</p>}
          {items.map((item) => {
            const chk = H.clipChecks(item);
            const editableCaption = item.stage === 'clip_ready' || item.stage === 'awaiting_approval';
            const canRemake = ['approved', 'failed'].includes(item.stage) && !(item.posts || []).some((p) => ['scheduled', 'queued', 'draft', 'sent'].includes(p.status));
            const hasFailedPosts = (item.posts || []).some((p) => p.status === 'failed') && item.approval?.status === 'approved';
            return (
              <div key={item.id} style={{ ...S.card, marginTop: 10 }}>
                <div style={{ ...S.row, justifyContent: 'space-between' }}>
                  <b>{item.taskId} <span className="muted small">· {item.candidate?.title || 'no video yet'}</span></b>
                  <StagePill stage={item.stage} />
                </div>
                {item.candidate && (
                  <div style={S.muted}>
                    {(CANDIDATE_KIND[item.candidate.kind] || CANDIDATE_KIND.video)(item.candidate)} · {item.candidate.reciter || item.candidate.channelTitle || (item.candidate.kind === 'haram' ? 'Qur’an TV · Makkah' : '')} · {Math.round(item.candidate.durationSec)}s ·{' '}
                    {item.candidate.license === 'creativeCommon' ? 'Creative Commons ✓' : CANDIDATE_LICENCE[item.candidate.source] || 'source recording (user-sourced)'} ·{' '}
                    <a href={item.candidate.url} target="_blank" rel="noreferrer noopener">{item.candidate.source === 'youtube' || !item.candidate.source ? 'watch on YouTube ↗' : item.candidate.kind === 'haram' ? 'Aloula ↗' : 'source page ↗'}</a>
                  </div>
                )}
                {item.clip && !item.clip.base64 && (
                  <div style={S.muted}>Clip: {item.clip.width}×{item.clip.height}, {item.clip.durationSec}s, {(item.clip.bytes / (1024 * 1024)).toFixed(1)} MB · {item.clip.filename}{item.assetId ? ' · uploaded to Buffer ✓' : ''}</div>
                )}
                {item.error && <div style={{ ...S.muted, color: '#a33' }}>⚠️ {item.error}</div>}
                {editableCaption && <CaptionEditor item={item} onSave={(c) => saveCaption(item, c)} disabled={busy} />}
                {item.stage === 'clip_ready' && !chk.passed && (
                  <ul style={{ margin: '6px 0 0 18px', padding: 0, fontSize: 12.5 }}>
                    {chk.checks.map((c) => <li key={c.id} style={{ color: c.pass ? '#1f7a3d' : '#a33' }}>{c.pass ? '✓' : '✗'} {c.label}{!c.pass && c.detail ? ` — ${c.detail}` : ''}</li>)}
                  </ul>
                )}
                {item.stage === 'awaiting_approval' && (
                  <div style={{ ...S.row, marginTop: 8 }}>
                    <button type="button" className="btn gold small" onClick={() => approve(item)} disabled={busy}>Approve &amp; schedule ✓</button>
                    <button type="button" className="btn ghost small" onClick={() => reject(item)} disabled={busy}>Reject ✕</button>
                    <span style={S.muted}>One approval covers this clip on all three channels. Editing the caption asks again.</span>
                  </div>
                )}
                {(item.posts || []).length > 0 && (
                  <div style={{ marginTop: 6 }}>
                    {item.posts.map((p) => (
                      <div key={p.platform} style={S.muted}>
                        {H.PLATFORM_LABEL[p.platform]}: {p.status}{p.postId ? ` · ${p.postId}` : ''}{p.dueAt ? ` · due ${String(p.dueAt).slice(0, 16).replace('T', ' ')}` : ''}{p.error ? ` · ${p.error}` : ''}
                      </div>
                    ))}
                  </div>
                )}
                <div style={{ ...S.row, marginTop: 8 }}>
                  {hasFailedPosts && <button type="button" className="btn small" onClick={() => retryItem(item)} disabled={busy}>Retry failed channels</button>}
                  {canRemake && item.clip && <button type="button" className="btn ghost small" onClick={() => remake(item)} disabled={busy}>Re-make clip</button>}
                </div>
                {(item.history || []).length > 0 && (
                  <details style={{ marginTop: 6 }}>
                    <summary style={S.muted}>History ({item.history.length})</summary>
                    {item.history.slice(-8).reverse().map((h, i) => <div key={i} style={S.muted}>{String(h.at || '').slice(11, 16)} · {h.kind} · {h.text}</div>)}
                  </details>
                )}
              </div>
            );
          })}
        </div>

        <div style={S.section}>
          <b>📜 Crew log</b>
          {!history.length && <p className="muted small">Nothing logged yet.</p>}
          {history.map((h) => <div key={h.id || `${h.at}-${h.text}`} style={S.muted}>{String(h.at || '').slice(0, 16).replace('T', ' ')} · {h.kind} · {h.text}</div>)}
        </div>
        <p className="muted small">Saved separately on this device as “ai-hustle-v1” — the AI Village save is untouched. The crew only runs while this window is open and the tab is awake; after the 24 h wait is over, the next auto check (or “Run next step”) looks for a free Buffer slot.</p>
      </section>
    </div>
  );
}
