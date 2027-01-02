import React, { useState } from 'react';
import { ROLES, CREW_HOMES, fmt, money } from './data.js';
import { PROVIDERS, ROLE_PERSONAS, askAgent } from './brain.js';
import { roleOf, roleLabel, crewHomeOf, brainReady, isDemo, firstName, MAP_CIRCLE } from './store.js';
import { AgentToolsPanel } from './tools-ui.jsx';

function Stat({ label, value, sub, pulse }) {
  return <div className="stat"><span className="stat-label">{label}</span><span className={`stat-value ${pulse ? 'pulse' : ''}`}>{value}</span><span className="stat-sub">{sub}</span></div>;
}

function TownMap({ town, selectedId, selectedAreaId, onSelect, onSelectArea, onOpenHall }) {
  const W = 100, H = 78;
  const areas = town.areas || [];
  return (
    <svg className="map" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Map of the Side Hustle crew village, grouped into areas">
      <defs>
        <radialGradient id="grass" cx="50%" cy="46%" r="55%">
          <stop offset="0%" stopColor="#8fe388" /><stop offset="70%" stopColor="#5ec96a" /><stop offset="100%" stopColor="#3aa655" />
        </radialGradient>
      </defs>
      <rect x="0" y="0" width="100" height="78" fill="#7ec8e3" />
      {/* the grey dotted circle — every area and house sits inside it */}
      <circle cx={MAP_CIRCLE.cx} cy={MAP_CIRCLE.cy} r={MAP_CIRCLE.r} fill="url(#grass)" stroke="#6b7280" strokeWidth="0.85" strokeDasharray="1.8 1.3" strokeLinecap="round" />
      {/* area clusters (2–3 houses each) */}
      {areas.map(ar => {
        if (ar.cx == null) return null;
        const sel = selectedAreaId === ar.id;
        // areas with 4+ houses (e.g. the crew HQ, which holds the bigger Manager house) get a wider ring
        const nHouses = (ar.memberIds || []).length;
        const erx = nHouses >= 4 ? 9 : 7.8, ery = nHouses >= 4 ? 9.6 : 6.5, etop = nHouses >= 4 ? 3 : 1;
        return (
          <g key={'area' + ar.id} className="area-cluster" onClick={() => onSelectArea && onSelectArea(sel ? null : ar.id)} style={{ cursor: 'pointer' }}>
            <ellipse cx={ar.cx} cy={ar.cy - etop} rx={erx} ry={ery} fill={sel ? 'rgba(255,214,10,.28)' : 'rgba(255,255,255,.18)'} stroke={sel ? '#fff' : 'rgba(255,255,255,.85)'} strokeWidth="0.45" strokeDasharray={sel ? 'none' : '1.6 1.1'} />
            <text x={ar.cx} y={ar.cy - etop - ery - 1} fontSize="1.6" textAnchor="middle" fontWeight="900" fill="#0e3319" stroke="#eaffea" strokeWidth="0.3" paintOrder="stroke">{ar.name}</text>
            {nHouses === 0 && <text x={ar.cx} y={ar.cy - 0.4} fontSize="1.4" textAnchor="middle" fontWeight="800" fill="#29502f" stroke="#eaffea" strokeWidth="0.25" paintOrder="stroke">empty area</text>}
          </g>
        );
      })}
      {/* paths from centre */}
      {town.agents.map(a => <line key={'p' + a.id} x1="50" y1="42" x2={a.x} y2={a.y * 0.78 + 8} stroke="#e8d8a8" strokeWidth="1.1" opacity="0.7" />)}
      {/* centre hall — Town Hall */}
      <g transform="translate(46.2,36)" className="town-hall" onClick={() => onOpenHall && onOpenHall()} style={{ cursor: 'pointer' }}>
        <title>Town Hall — the Manager reports here · click to see area reports</title>
        <rect x="0" y="2.2" width="7.6" height="4.6" rx="0.6" fill="#fffaf0" stroke="#8a6d3b" strokeWidth="0.25" />
        <path d="M-0.6 2.4 L3.8 -1 L8.2 2.4 Z" fill="#ef6461" stroke="#8a6d3b" strokeWidth="0.25" />
        <text x="3.8" y="5.6" fontSize="1.5" textAnchor="middle">🏛️</text>
        <text x="3.8" y="-1.9" fontSize="1.7" textAnchor="middle" fontWeight="900" fill="#7a2d1b" stroke="#fff3d6" strokeWidth="0.3" paintOrder="stroke">TOWN HALL</text>
      </g>
      <text x="50" y="44.6" fontSize="1.45" textAnchor="middle" fontWeight="900" fill="#12331b" stroke="#eaffea" strokeWidth="0.3" paintOrder="stroke">🏛️ Town Hall · manager reports here</text>
      {/* message / report lines */}
      {town.xfers.slice(0, 20).map(x => {
        const a = town.agents.find(v => v.id === x.from);
        if (!a) return null;
        const isReport = x.to === '__hall__';
        const b = isReport ? null : town.agents.find(v => v.id === x.to);
        const tx = isReport ? 50 : b?.x, ty = isReport ? 42 : (b ? b.y * 0.78 + 8 : null);
        if (tx == null) return null;
        return <path key={x.id} d={`M ${a.x} ${a.y * 0.78 + 8} Q ${(a.x + tx) / 2} ${Math.min(a.y * 0.78 + 8, ty) - (isReport ? 5 : 2)} ${tx} ${ty}`} fill="none" stroke={isReport ? '#ffd60a' : '#7ef0ff'} strokeWidth={isReport ? 0.85 : 0.55} strokeDasharray="1.6 1.2" opacity="0.95">
          <animate attributeName="stroke-dashoffset" from="10" to="0" dur="0.9s" repeatCount="indefinite" />
        </path>;
      })}
      {/* houses */}
      {town.agents.map(a => {
        const r = roleOf(a.roleId);
        const home = crewHomeOf(a);
        const sel = selectedId === a.id;
        const sleeping = town.sleeping;
        // the Manager's house is drawn a bit larger than the sub-agents' houses
        const hs = home && home.big ? 1.38 : 1;
        return (
          <g key={a.id} transform={`translate(${a.x},${a.y * 0.78 + 6.6}) scale(${hs}) translate(-2.4,-2.6)`} className={'house' + (home && home.big ? ' house-big' : '')} data-crew={home ? home.id : undefined} onClick={() => onSelect(sel ? null : a.id)} style={{ cursor: 'pointer' }}>
            {sel && <circle cx="2.4" cy="2.6" r="3.6" fill="none" stroke="#fff" strokeWidth="0.5" strokeDasharray="0.8 0.6" />}
            {a.live && <circle cx="2.4" cy="-0.9" r="1" fill="#7ef0ff" stroke="#fff" strokeWidth="0.22" />}
            <rect x="0.4" y="1.9" width="4" height="3" rx="0.35" fill={r.wall} stroke="#5b4a2f" strokeWidth="0.22" />
            <path d="M-0.1 2 L2.4 0 L4.9 2 Z" fill={r.roof} stroke="#5b4a2f" strokeWidth="0.22" />
            <rect x="2" y="3.2" width="0.9" height="1.7" rx="0.2" fill="#7a5230" />
            {a.status === 'working' && <circle cx="4.4" cy="0.4" r="0.55" fill="#ffd60a" stroke="#fff" strokeWidth="0.18"><animate attributeName="r" values="0.4;0.65;0.4" dur="1s" repeatCount="indefinite" /></circle>}
            {sleeping && <text x="4.2" y="0.6" fontSize="1.6">💤</text>}
            <text x="2.4" y="6.4" fontSize="1.55" textAnchor="middle" fill="#17351f" fontWeight="700" stroke="#d9ffd9" strokeWidth="0.14" paintOrder="stroke">{firstName(a.name)}</text>
          </g>
        );
      })}
      <text x="50" y="75.5" fontSize="2" textAnchor="middle" fill="#eaffea" fontWeight="700">{town.townName} — {town.agents.length} house{town.agents.length === 1 ? '' : 's'} · {areas.length} area{areas.length === 1 ? '' : 's'} · goal: {money(town.goal)}</text>
    </svg>
  );
}

function AgentDrawer({ agent, town, onClose, onRename, onSaveCfg, onRemove, onMoveArea, onSetGrant }) {
  const r = roleOf(agent.roleId);
  const home = crewHomeOf(agent);
  const [name, setName] = React.useState(agent.name);
  React.useEffect(() => setName(agent.name), [agent.id, agent.name]);
  const myArea = (town.areas || []).find(ar => (ar.memberIds || []).includes(agent.id)) || (town.areas || []).find(ar => ar.id === agent.areaId);
  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" onClick={e => e.stopPropagation()} aria-label={`Agent ${agent.name}`}>
        <button className="close" onClick={onClose} aria-label="Close">✕</button>
        <div className="drawer-emoji" style={{ background: r.roof }}>{agent.emoji}</div>
        <h3>{agent.name}{agent.live ? <> <span className="live-pill">{isDemo(agent) ? '🎭 demo brain' : '🤖 live AI'}</span></> : ''}</h3>
        <p className="muted">{home ? `${home.name} (${home.big ? 'Side Hustle crew manager' : 'Side Hustle crew sub-agent'}) — ${home.duty}` : `${r.name} — ${r.blurb}`}</p>
        <dl>
          <div><dt>Status</dt><dd>{agent.status}{agent.currentTask ? ` · ${agent.currentTask}` : ''}</dd></div>
          <div><dt>Posts / views</dt><dd>{agent.posts} posts · {fmt(agent.views)} views</dd></div>
          <div><dt>Tokens used</dt><dd>{fmt(agent.tokens)}</dd></div>
          <div><dt>Revenue brought in</dt><dd>{money(agent.earned)}</dd></div>
          <div><dt>Mood</dt><dd>{'😊'.repeat(Math.max(1, Math.round(agent.mood / 25)))}</dd></div>
          {agent.lastOutput && <div className="last-output"><dt>Last thing they said / did</dt><dd>“{agent.lastOutput}”</dd></div>}
        </dl>
        {myArea && (
          <section className="my-area">
            <h4>🏘️ Their area: {myArea.name}</h4>
            <p className="muted small">Area task: “{myArea.task || '—'}” · Leader: {town.agents.find(a => a.id === myArea.leaderId)?.name || '—'}</p>
            {onMoveArea && (
              <label>Move to a different area
                <select value={myArea.id} data-move-area onChange={e => { if (e.target.value === myArea.id) return; onMoveArea(e.target.value); }}>
                  {(town.areas || []).map(ar => {
                    const count = (ar.memberIds || []).length;
                    return <option key={ar.id} value={ar.id}>{ar.name} ({count} house{count === 1 ? '' : 's'})</option>;
                  })}
                </select>
                <span className="muted small">Move this house into any area — add a new area with “＋ Add Area” below the map.</span>
              </label>
            )}
          </section>
        )}
        <BrainPanel agent={agent} onSaveCfg={onSaveCfg} />
        {onSetGrant && <AgentToolsPanel agent={agent} town={town} onSetGrant={onSetGrant} />}
        <label className="rename">
          Rename villager
          <span><input value={name} onChange={e => setName(e.target.value)} />
          <button className="btn small" onClick={() => { if (name.trim()) onRename(name.trim()); }}>Save name</button></span>
        </label>
        <p className="muted small">Agents mostly choose their own tasks at {town.autonomy}% autonomy. Send the town an order from the control panel and the Manager will hand it out.</p>
        {onRemove && <button className="btn ghost danger" data-delete-house onClick={onRemove}>🗑 Delete this house — move out of the village</button>}
      </aside>
    </div>
  );
}

// ── Areas strip under the map ───────────────────────────────────────────────
function AreasPanel({ town, selectedAreaId, onSelectArea, onSelectAgent, onSetTask, onSetLeader, onSetName, onReport, reporting, onShuffle, onDeleteArea, onAddArea }) {
  const areas = town.areas || [];
  const byId = new Map(town.agents.map(a => [a.id, a]));
  return (
    <section className="areas-strip">
      <div className="areas-head">
        <h3>🏘️ Areas — one house per crew sub-agent, each area with its own task</h3>
        <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {onAddArea && <button type="button" className="btn small" data-add-area-btn onClick={() => onAddArea()}>＋ Add Area</button>}
          <button type="button" className="btn ghost small" onClick={onShuffle}>↻ Reshuffle areas</button>
        </span>
      </div>
      <p className="muted small">Click an area card (or its cluster on the map) to open it. Set its task, pick its leader, then hit <b>Report to Town Hall</b> — reports land in the Hall inbox and the town feed. “＋ Add Area” drops a brand-new empty area on the map; move a house into it from the house’s drawer.</p>
      <div className="area-cards">
        {areas.map(ar => {
          const members = (ar.memberIds || []).map(id => byId.get(id)).filter(Boolean);
          const leader = members.find(m => m.id === ar.leaderId) || members[0];
          const views = members.reduce((n, m) => n + (m.views || 0), 0);
          const sel = selectedAreaId === ar.id;
          return (
            <article key={ar.id} className={`area-card ${sel ? 'on' : ''}`}>
              <button type="button" className="area-card-head" data-area-head={ar.id} onClick={() => onSelectArea(sel ? null : ar.id)}>
                <span className="area-name">{ar.name}</span>
                <span className="area-meta">{members.length} house{members.length === 1 ? '' : 's'} · {fmt(views)} views</span>
              </button>
              <p className="area-task">🎯 “{ar.task || 'No task yet — set one below'}”</p>
              <p className="area-leader">👑 Leader: <b>{leader ? leader.name : '—'}</b>{ar.lastReportAt ? <> · last report {ar.lastReportAt}</> : ''}</p>
              <div className="area-members">
                {members.map(m => (
                  <button key={m.id} type="button" className="area-member" data-member={m.id} onClick={() => onSelectAgent(m.id)}>
                    {m.id === ar.leaderId ? '👑 ' : ''}{m.emoji} {m.name}{m.live ? ' 🤖' : ''} <span>{roleLabel(m)}</span>
                  </button>
                ))}
                {members.length === 0 && <span className="muted small">No houses in this area yet — move a house in from its drawer.</span>}
              </div>
              {ar.note && <p className="area-note">🏛️ Latest: “{ar.note}”</p>}
              <button type="button" className="btn small" disabled={!leader || (reporting && reporting.has(ar.id))} onClick={() => onReport(ar.id)}>{!leader ? '🏛️ Report to Town Hall (no houses yet)' : reporting && reporting.has(ar.id) ? `${leader && isDemo(leader) ? '🎭' : '🤖'} Writing live report…` : leader && brainReady(leader) ? (isDemo(leader) ? '🎭 Report to Town Hall (demo brain)' : '🤖 Report to Town Hall (live AI)') : '🏛️ Report to Town Hall'}</button>
              <button type="button" className="btn ghost small" onClick={() => { const n = window.prompt('Rename this area:', ar.name); if (n && n.trim()) onSetName(ar.id, n.trim()); }}>✏️ Rename area</button>
              {onDeleteArea && <button type="button" className="btn ghost small danger" data-delete-area={ar.id} title={`Delete ${ar.name} and its ${members.length} house${members.length === 1 ? '' : 's'}`} onClick={() => onDeleteArea(ar.id)}>🗑 Delete area</button>}
            </article>
          );
        })}
      </div>
    </section>
  );
}

// ── Area drawer ─────────────────────────────────────────────────────────────
function AreaDrawer({ area, town, onClose, onSelectAgent, onSetTask, onSetLeader, onSetName, onReport, reporting, onDeleteArea }) {
  const [task, setTask] = React.useState(area.task || '');
  const [name, setName] = React.useState(area.name || '');
  React.useEffect(() => setTask(area.task || ''), [area.id, area.task]);
  React.useEffect(() => setName(area.name || ''), [area.id, area.name]);
  const byId = new Map(town.agents.map(a => [a.id, a]));
  const members = (area.memberIds || []).map(id => byId.get(id)).filter(Boolean);
  const leader = members.find(m => m.id === area.leaderId) || members[0];
  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" onClick={e => e.stopPropagation()} aria-label={`Area ${area.name}`}>
        <button className="close" onClick={onClose} aria-label="Close">✕</button>
        <div className="drawer-emoji area-emoji">🏘️</div>
        <h3>{area.name}</h3>
        <p className="muted">{members.length === 0 ? 'No houses in this area yet — move one in from a house’s drawer.' : `${members.length} house${members.length === 1 ? '' : 's'}`} · leader {leader ? leader.name : '—'}{leader && brainReady(leader) ? (isDemo(leader) ? ' 🎭 (demo brain — writes its own reports)' : ' 🤖 (live AI — writes its own reports)') : ''} reports to the Town Hall 🏛️</p>
        <label className="rename" style={{ marginTop: 14 }}>
          Area name
          <span>
            <input data-area-name value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Cat Corner" maxLength={32} />
            <button className="btn small" data-rename-area onClick={() => onSetName(area.id, name)}>Rename</button>
          </span>
        </label>
        <label className="rename" style={{ marginTop: 12 }}>
          This area’s task
          <span>
            <input value={task} onChange={e => setTask(e.target.value)} placeholder="e.g. Post 3 cat videos today" />
            <button className="btn small" data-set-task onClick={() => onSetTask(area.id, task)}>Set task</button>
          </span>
        </label>
        <label className="rename" style={{ marginTop: 12 }}>
          Area leader (reports to the Hall)
          <select className="leader-select" value={area.leaderId || ''} onChange={e => onSetLeader(area.id, e.target.value)} disabled={members.length === 0}>
            {members.length === 0 && <option value="">No houses yet</option>}
            {members.map(m => <option key={m.id} value={m.id}>{m.name} — {roleLabel(m)}</option>)}
          </select>
        </label>
        <h4 className="drawer-sub">Houses in this area</h4>
        <div className="area-members column">
          {members.map(m => (
            <button key={m.id} type="button" className="area-member" onClick={() => onSelectAgent(m.id)}>
              {m.id === area.leaderId ? '👑 ' : ''}<b>{m.emoji} {m.name}</b>{m.live ? ' 🤖' : ''} <span>{roleLabel(m)} · {m.status}{m.currentTask ? ` · ${m.currentTask}` : ''}</span>
            </button>
          ))}
        </div>
        <button className="btn" data-report-now style={{ width: '100%', marginTop: 14 }} disabled={!leader || (reporting && reporting.has(area.id))} onClick={() => onReport(area.id)}>{reporting && reporting.has(area.id) ? `${leader && isDemo(leader) ? '🎭' : '🤖'} Writing live report…` : leader && brainReady(leader) ? (isDemo(leader) ? '🎭 Ask leader to write a demo report' : '🤖 Ask leader to write a live report') : '🏛️ Report to Town Hall now'}</button>
        {onDeleteArea && <button className="btn ghost small danger" data-delete-area={area.id} style={{ width: '100%', marginTop: 10 }} title="The area is removed — its houses move to another area" onClick={() => onDeleteArea(area.id)}>🗑 Delete this area{members.length ? ` (its ${members.length} house${members.length === 1 ? '' : 's'} move to another area)` : ''}</button>}
        {area.note && <p className="muted small" style={{ marginTop: 10 }}>Latest report: “{area.note}”</p>}
        {area.reports?.length > 0 && (
          <>
            <h4 className="drawer-sub">Past reports</h4>
            <ul className="report-list">
              {area.reports.slice(0, 6).map(r => <li key={r.id}><small>{r.stamp} · {r.fromName}{r.live ? (r.demo ? ' · 🎭 demo brain' : ' · 🤖 live AI') : ''}</small><span>“{r.text}”</span></li>)}
            </ul>
          </>
        )}
      </aside>
    </div>
  );
}

// ── Town Hall inbox ─────────────────────────────────────────────────────────
function HallModal({ town, onClose, onSelectArea, onSelectAgent, onReport, reporting }) {
  const areas = town.areas || [];
  const all = areas.flatMap(ar => (ar.reports || []).map(r => ({ ...r, areaId: ar.id, areaName: ar.name })))
    .sort((a, b) => String(b.stamp).localeCompare(String(a.stamp)));
  const totalReports = areas.reduce((n, a) => n + (a.reports?.length || 0), 0);
  return (
    <div className="drawer-backdrop center" onClick={onClose}>
      <section className="modal hall-modal" onClick={e => e.stopPropagation()} aria-label="Town Hall reports">
        <button type="button" className="close" onClick={onClose} aria-label="Close">✕</button>
        <h3>🏛️ Town Hall — reports inbox</h3>
        <p className="muted small">Every area’s leader reports here. {totalReports} report{totalReports === 1 ? '' : 's'} filed · {areas.length} areas. Leaders connected to a real AI write their own reports 🤖. Ask an area to report again any time.</p>
        <div className="hall-areas">
          {areas.map(ar => {
            const leader = town.agents.find(a => a.id === ar.leaderId);
            return (
              <div key={ar.id} className="hall-area">
                <button type="button" className="hall-area-name" onClick={() => onSelectArea(ar.id)}>{ar.name}</button>
                <span className="muted small">👑 {leader?.name || '—'} · “{ar.task || 'no task'}”</span>
                <button type="button" className="btn ghost small" disabled={reporting && reporting.has(ar.id)} onClick={() => onReport(ar.id)}>{reporting && reporting.has(ar.id) ? `${leader && isDemo(leader) ? '🎭' : '🤖'} Writing…` : leader && brainReady(leader) ? (isDemo(leader) ? '🎭 Ask for demo report' : '🤖 Ask for live report') : 'Ask for report'}</button>
              </div>
            );
          })}
        </div>
        <h4 className="drawer-sub">Latest reports</h4>
        {all.length === 0
          ? <p className="muted">No reports yet. Leaders file them on their own from time to time — or use “Report to Town Hall” on any area card.</p>
          : <ul className="report-list">
              {all.slice(0, 20).map(r => (
                <li key={r.id}>
                  <small>{r.stamp} · {r.areaName} · {r.fromName}{r.live ? (r.demo ? ' · 🎭 demo brain' : ' · 🤖 live AI') : ''}</small>
                  <button type="button" className="report-text" onClick={() => onSelectAgent(r.from)}>“{r.text}”</button>
                </li>
              ))}
            </ul>}
      </section>
    </div>
  );
}

// ── Connect a real AI model to one house ────────────────────────────────────
function BrainPanel({ agent, onSaveCfg }) {
  const cfg0 = agent.cfg || {};
  const [provider, setProvider] = useState(cfg0.provider || 'demo');
  const [model, setModel] = useState(cfg0.model || PROVIDERS.demo.models[0]);
  const [apiKey, setApiKey] = useState(cfg0.apiKey || '');
  const [baseUrl, setBaseUrl] = useState(cfg0.baseUrl || '');
  const [persona, setPersona] = useState(cfg0.persona || ROLE_PERSONAS[agent.roleId] || '');
  const [remember, setRemember] = useState(!!cfg0.remember);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const prov = PROVIDERS[provider];

  function buildCfg() {
    return { provider, model: model.trim(), apiKey: apiKey.trim(), baseUrl: baseUrl.trim(), persona: persona.trim(), remember, roleId: agent.roleId };
  }

  async function testAndSave() {
    const cfg = buildCfg();
    setBusy(true); setMsg('');
    try {
      const { text } = await askAgent(cfg, 'Reply with just: hello from ' + agent.name);
      onSaveCfg(cfg, true);
      setMsg(`✅ Connected! ${prov.label} replied: “${(text || '').slice(0, 80)}”`);
    } catch (e) {
      onSaveCfg(cfg, true); // save anyway — the town falls back gracefully until the key/service is fixed
      setMsg(`⚠️ Saved, but the test call failed: ${e.message} The villager will fall back to simulation until the connection works.`);
    } finally { setBusy(false); }
  }

  function disconnect() {
    onSaveCfg(null, false);
    setApiKey('');
    setMsg('Disconnected — this house goes back to a simulated villager.');
  }

  return (
    <section className="brain">
      <h4>🤖 Connect a real AI brain</h4>
      <p className="muted small">
        {agent.live
          ? 'This house is powered by a live model. Change the settings below, or disconnect to return to a simulated villager.'
          : 'Right now this is a simulated villager. Add a model and its own words start appearing in the town feed. The demo brain needs no key and works offline.'}
      </p>
      <label>Provider
        <select value={provider} onChange={e => { setProvider(e.target.value); const ms = PROVIDERS[e.target.value].models; if (ms.length) setModel(ms[0]); }}>
          {Object.entries(PROVIDERS).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
        </select>
      </label>
      {provider === 'custom' && (
        <label>Base URL
          <input value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" />
        </label>
      )}
      <label>Model
        <input value={model} onChange={e => setModel(e.target.value)} placeholder={prov.models[0] || 'model name'} list={`models-${provider}`} />
        <datalist id={`models-${provider}`}>{prov.models.map(m => <option key={m} value={m} />)}</datalist>
      </label>
      {provider === 'demo' ? (
        <p className="muted small">🎭 Demo brain: replies are generated locally in your browser — no key, no network. Perfect for testing live reports and jobs anywhere (including previews). Not a real AI model.</p>
      ) : provider !== 'ollama' ? (
        <label>API key
          <input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder="Paste your key here — never in chat" autoComplete="off" />
          <small>{prov.hint}. The key is only used in your browser, straight to {prov.label}.</small>
        </label>
      ) : (
        <p className="muted small">No key needed. {prov.hint}</p>
      )}
      <label>Personality
        <textarea value={persona} onChange={e => setPersona(e.target.value)} rows={3} />
      </label>
      {provider !== 'ollama' && provider !== 'demo' && (
        <label className="check">
          <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />
          Remember key on this device (otherwise it lasts this tab only)
        </label>
      )}
      {msg && <p className="brain-msg">{msg}</p>}
      <div className="brain-actions">
        <button className="btn small" data-connect-brain disabled={busy} onClick={testAndSave}>{busy ? 'Testing…' : agent.live ? 'Save & test' : 'Connect & test'}</button>
        {agent.live && <button className="btn ghost small" onClick={disconnect}>Disconnect</button>}
      </div>
    </section>
  );
}

// ── Add your own agent ──────────────────────────────────────────────────────
function AddAgentModal({ areas, onClose, onAdd }) {
  const [name, setName] = useState('');
  const [roleId, setRoleId] = useState('creator');
  // Where the new villager lives: 'auto' (smallest area, or a new lane when
  // every area has 3+ houses), any existing area id, or 'new' for a new lane.
  const [areaChoice, setAreaChoice] = useState('auto');
  const [live, setLive] = useState(false);
  const [provider, setProvider] = useState('demo');
  const [model, setModel] = useState(PROVIDERS.demo.models[0]);
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [persona, setPersona] = useState(ROLE_PERSONAS.creator);
  const [remember, setRemember] = useState(false);
  const prov = PROVIDERS[provider];

  function submit(e) {
    e.preventDefault();
    const role = roleOf(roleId);
    const cfg = live ? { provider, model: model.trim(), apiKey: apiKey.trim(), baseUrl: baseUrl.trim(), persona: persona.trim(), remember, roleId } : null;
    onAdd({
      id: `mine-${Date.now()}`,
      name: name.trim() || `New ${role.name}`,
      roleId, emoji: role.emoji,
      areaId: areaChoice === 'auto' ? null : areaChoice,
      status: 'idle', currentTask: null,
      posts: 0, views: 0, tokens: 0, earned: 0, mood: 75,
      live, cfg, lastOutput: null, x: 0, y: 0,
    });
  }

  return (
    <div className="drawer-backdrop center" onClick={onClose}>
      <form className="modal" onClick={e => e.stopPropagation()} onSubmit={submit} aria-label="Add your own AI agent">
        <button type="button" className="close" onClick={onClose} aria-label="Close">✕</button>
        <h3>🏡 Add your own AI agent</h3>
        <p className="muted small">Give them a name and a job-house. Leave the brain on <b>Simulated villager</b> for a playful townsperson, or switch to a <b>real model</b> with your own API key.</p>
        <label>Name<input value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Captain Clip" /></label>
        <label>Job house
          <select value={roleId} onChange={e => { setRoleId(e.target.value); setPersona(ROLE_PERSONAS[e.target.value] || ''); }}>
            {ROLES.map(r => <option key={r.id} value={r.id}>{r.emoji} {r.name}</option>)}
          </select>
        </label>
        <label>Home area — where their house goes
          <select data-add-area value={areaChoice} onChange={e => setAreaChoice(e.target.value)}>
            <option value="auto">Auto — join the area with the fewest houses</option>
            {(areas || []).map(ar => {
              const n = (ar.memberIds || []).length;
              return <option key={ar.id} value={ar.id}>{ar.name} ({n} house{n === 1 ? '' : 's'})</option>;
            })}
            <option value="new">➕ New area — start a brand-new area</option>
          </select>
        </label>
        <label>Brain
          <select value={!live ? 'sim' : provider === 'demo' ? 'demo' : 'real'} onChange={e => { if (e.target.value === 'sim') setLive(false); else if (e.target.value === 'demo') { setLive(true); setProvider('demo'); setModel(PROVIDERS.demo.models[0]); } else { setLive(true); if (provider === 'demo') { setProvider('openai'); setModel(PROVIDERS.openai.models[0]); } } }}>
            <option value="sim">Simulated villager (no key, free)</option>
            <option value="demo">Demo brain (no key, works offline) 🎭</option>
            <option value="real">Real AI model (your API key)</option>
          </select>
        </label>
        {live && (<>
          <label>Provider
            <select value={provider} onChange={e => { setProvider(e.target.value); const ms = PROVIDERS[e.target.value].models; if (ms.length) setModel(ms[0]); }}>
              {Object.entries(PROVIDERS).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
            </select>
          </label>
          {provider === 'custom' && (
            <label>Base URL<input value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" /></label>
          )}
          <label>Model
            <input value={model} onChange={e => setModel(e.target.value)} placeholder={prov.models[0] || 'model name'} list="add-models" />
            <datalist id="add-models">{prov.models.map(m => <option key={m} value={m} />)}</datalist>
          </label>
          {provider === 'demo' ? (
            <p className="muted small">🎭 Demo brain: replies generated locally in your browser — no key, no network. Great for testing reports & jobs in previews.</p>
          ) : provider !== 'ollama' ? (
            <label>API key
              <input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder="Paste your key here — never in chat" autoComplete="off" />
              <small>{prov.hint}. It is only used in your browser, straight to {prov.label}.</small>
            </label>
          ) : <p className="muted small">No key needed. {prov.hint}</p>}
          <label>Personality<textarea value={persona} onChange={e => setPersona(e.target.value)} rows={3} /></label>
          {provider !== 'ollama' && provider !== 'demo' && (
            <label className="check"><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} /> Remember key on this device (otherwise this tab only)</label>
          )}
        </>)}
        <button className="btn" type="submit">Move them into the village 🏡</button>
      </form>
    </div>
  );
}


export { Stat, TownMap, AgentDrawer, AreasPanel, AreaDrawer, HallModal, BrainPanel, AddAgentModal };
