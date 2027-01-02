import React, { useMemo, useState } from 'react';
import './index.css';
import { ROLES, CREW_HOMES, CREW_MANAGER, TOPICS, SHIRT_QUOTES, makeAgents, buildAreas, fmt, money } from './data.js';
import { PROVIDERS, ROLE_PERSONAS, askAgent, escapeHtml } from './brain.js';
import { LS_KEY, rand, pick, roleOf, roleLabel, crewHomeOf, realStamp, brainReady, isDemo, escapeHtmlLite, firstName, normAgents, normAreas, freshState, loadState, layout, relayout, addArea, placeNewAgent } from './store.js';
import { Stat, TownMap, AgentDrawer, AreasPanel, AreaDrawer, HallModal, BrainPanel, AddAgentModal } from './components.jsx';
import { ToolLibraryModal } from './tools-ui.jsx';
import { ModelCentreModal } from './testing-ui.jsx';
import { ChannelStudioModal } from './channel-ui.jsx';
import { HustleModal } from './hustle-ui.jsx';
import { MAX_RUNS } from './bench.js';
import { runAgentTask, applyRuntimeChanges, makeMockAgentCallChat, resetBudgets } from './agent-runtime.js';

// Reports travel up the chain: when an area's leader is the Manager house, the
// other houses in that area report to the Manager first, then the Manager to the Hall.
function reportChain(leader, members) {
  const isMgr = !!(crewHomeOf(leader) && crewHomeOf(leader).big);
  return isMgr ? members.filter(m => m.id !== leader.id) : [];
}
import { gatewayChat } from './gateway.js';
import {
  checkToolCall, executeToolCall, makeLogEntry, previewResult, appendToolLog, addPendingCall, removePendingCall,
  setToolOverride, upsertCustomTool, removeCustomTool, setAgentGrant, appendDraft, importToolPack, setRunnerTools,
} from './tools.js';

// Top-level guard: if anything in the village throws while rendering, show a
// friendly recovery screen (reload / start a fresh town) instead of a blank page.
class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { console.error('Village crashed:', error, info); }
  resetTown() {
    try { localStorage.removeItem(LS_KEY); sessionStorage.removeItem('ai-village-keys'); } catch {}
    window.location.reload();
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="crash-screen">
        <h1>🏡 Oops — the village hit a snag</h1>
        <p>Something in your saved town confused the app ({String(this.state.error.message || this.state.error)}).</p>
        <p>Reloading usually fixes it. If not, start a fresh town — your saved village on this device will be cleared.</p>
        <div className="crash-actions">
          <button className="btn" onClick={() => window.location.reload()}>Reload the village</button>
          <button className="btn ghost" onClick={() => this.resetTown()}>Reset saved town & reload</button>
        </div>
      </div>
    );
  }
}

export default function App() {
  return (
    <ErrorBoundary>
      <Village />
    </ErrorBoundary>
  );
}

function Village() {
  const [town, setTown] = useState(() => {
    const s = loadState();
    // De-duplicate any legacy/duplicate names from older saves
    const seen = new Set();
    s.agents.forEach(a => {
      if (seen.has(a.name) || /^Agent \d+$/.test(a.name) || /^Amos/.test(a.name)) {
        const pool = ['Wren','Otto','Mabel','Iris','Felix','Ruby','Hana','Cyrus','Tess','Amos','Opal','Derek','Nadia','Silas','Vera','Emil','Karl','Faye','Rocco','Inez','Bram','Lotte','Yuki','Pavel','Maren','Dario','Sable','Oren','Tilda','Jasper','Noel','Alba'];
        let k = 0;
        while (seen.has(pool[k % pool.length])) k++;
        a.name = pool[k % pool.length];
      }
      seen.add(a.name);
    });
    s.agents = layout(s.agents, s.areas);
    return s;
  });
  const [selectedId, setSelectedId] = useState(null);
  const [selectedAreaId, setSelectedAreaId] = useState(null);
  const [showHall, setShowHall] = useState(false);
  const [directive, setDirective] = useState('');
  const [reporting, setReporting] = useState(() => new Set());
  const [toast, setToast] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [showCentre, setShowCentre] = useState(false);
  const [showChannel, setShowChannel] = useState(false);
  const [showHustle, setShowHustle] = useState(false);
  const liveBusy = React.useRef(new Set());
  const townRef = React.useRef(town);
  townRef.current = town;

  React.useEffect(() => {
    try {
      // Persist the town WITHOUT keys, except agents the user ticked "Remember".
      const remember = {};
      const agents = town.agents.map(a => {
        if (a.cfg) {
          if (a.cfg.remember) remember[a.id] = a.cfg;
          else { try { const m = JSON.parse(sessionStorage.getItem('ai-village-keys') || '{}'); m[a.id] = a.cfg; sessionStorage.setItem('ai-village-keys', JSON.stringify(m)); } catch {} }
          return a.cfg.remember ? a : { ...a, cfg: null };
        }
        return a;
      });
      localStorage.setItem(LS_KEY, JSON.stringify({ ...town, agents }));
    } catch {}
  }, [town]);

  const stats = useMemo(() => ({
    agents: town.agents.length,
    working: town.agents.filter(a => a.status === 'working').length,
    live: town.agents.filter(a => brainReady(a)).length,
    areas: (town.areas || []).length,
    reports: (town.areas || []).reduce((n, a) => n + (a.reports?.length || 0), 0),
  }), [town]);

  // Phase 3A: ask the Worker's tool runner for its catalog (HTTP / MCP tools it
  // can run right now). Kept in memory only — every page load asks again.
  React.useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch('api/tools', { headers: { Accept: 'application/json' } });
        const data = res.ok ? await res.json() : null;
        if (!alive) return;
        if (data && data.ok === true && Array.isArray(data.tools)) setTown(t => setRunnerTools(t, data.tools, data.info || {}));
        else setTown(t => setRunnerTools(t, [], null));
      } catch {
        if (alive) setTown(t => setRunnerTools(t, [], null));
      }
    })();
    return () => { alive = false; };
  }, []);

  const selected = town.agents.find(a => a.id === selectedId) || null;
  const selectedArea = (town.areas || []).find(a => a.id === selectedAreaId) || null;
  const areaOf = (agent) => (town.areas || []).find(ar => ar.id === (agent?.areaId || '')) || null;

  // Feed entries are always stamped with the real clock (not the simulated day/hour).
  function pushFeed(_sim, text, kind = 'info') {
    const at = Date.now();
    return { id: at + Math.random(), at, t: realStamp(at), text, kind };
  }

  // ── one simulation tick (called by the clock) ─────────────────────────────
  function tick(prev) {
    if (!prev.running) return prev;
    let s = { ...prev, agents: prev.agents.map(a => ({ ...a })), areas: (prev.areas || []).map(a => ({ ...a, memberIds: [...(a.memberIds || [])], reports: [...(a.reports || [])] })), feed: [...prev.feed], shirtsList: [...prev.shirtsList], ledger: [...prev.ledger], xfers: [...prev.xfers] };

    // sleep / wake
    if (s.sleeping) {
      s.sleepLeft -= 1;
      s.agents.forEach(a => { a.status = 'resting'; a.currentTask = 'Sleeping — token limit reached'; });
      if (s.sleepLeft <= 0) {
        s.sleeping = false;
        s.tokensLeft = s.tokenBudget;
        s.hour = 9;
        s.day += 1;
        s.feed.unshift(pushFeed(`Day ${s.day}`, `☀️ The town wakes up — tokens refilled. Day ${s.day} begins.`, 'wake'));
        s.agents.forEach(a => { a.status = 'idle'; a.currentTask = null; });
      }
      s.feed = s.feed.slice(0, 60);
      return s;
    }

    s.hour += 1;
    if (s.hour >= 18 || s.tokensLeft <= 0) {
      s.sleeping = true; s.sleepLeft = 3;
      s.feed.unshift(pushFeed(`Day ${s.day} · ${s.hour}:00`, '🌙 Token / hour limit reached — the whole town goes to sleep.', 'sleep'));
      s.feed = s.feed.slice(0, 60);
      return s;
    }

    const stamp = realStamp();
    const spendTokens = (n, agent) => {
      const used = Math.min(n, Math.max(s.tokensLeft, 0));
      s.tokensLeft -= used; s.tokensUsed += used;
      if (agent) agent.tokens += used;
      return used;
    };
    const addFeed = (text, kind) => s.feed.unshift(pushFeed(stamp, text, kind));
    const mine = (roleId) => s.agents.filter(a => a.roleId === roleId);

    // everyone idles down a touch
    s.agents.forEach(a => { if (a.status === 'working' && Math.random() < 0.4) { a.status = 'idle'; a.currentTask = null; } });

    // 1) Research → finds a topic
    const researcher = pick(mine('research'));
    if (researcher) {
      const topic = pick(TOPICS);
      researcher.status = 'working'; researcher.currentTask = `Researching: ${topic.t}`;
      spendTokens(Math.round(rand(800, 2400)), researcher);
      addFeed(`🔍 <b>${researcher.name}</b> (Research) found a trend: ${topic.t}`, 'research');
      s._topic = topic;
    }
    const topic = s._topic || pick(TOPICS);

    // 2) Writer drafts, Creator posts — more views if agents are autonomous & skilled
    const writer = pick(mine('writer'));
    const creator = pick(mine('creator')) || pick(s.agents);
    if (creator && (!writer || creator !== writer)) {
      if (writer) {
        writer.status = 'working'; writer.currentTask = `Drafting hook for “${topic.t}”`;
        spendTokens(Math.round(rand(600, 1800)), writer);
      }
      creator.status = 'working'; creator.currentTask = `Posting: ${topic.t}`;
      spendTokens(Math.round(rand(900, 2600)), creator);

      const viral = Math.random() < 0.12;
      const views = viral ? Math.round(rand(9000, 22000)) : Math.round(rand(120, 2600) * (0.6 + s.autonomy / 100));
      creator.posts += 1; creator.views += views;
      s.posts += 1; s.views += views;
      addFeed(`🎬 <b>${creator.name}</b> posted “${topic.t}” — <b>${fmt(views)} views</b>${viral ? ' 🔥 SEMI-VIRAL!' : ''}`, viral ? 'viral' : 'post');

      // occasional merch from a popular post
      if (views > 4000 && Math.random() < 0.65) {
        const merch = pick(mine('merch'));
        if (merch) {
          const quote = pick(SHIRT_QUOTES);
          const shirt = { id: Date.now() + Math.random(), quote, topic: topic.t, views, price: 24, by: merch.name, sold: 0 };
          s.shirtsList.unshift(shirt);
          merch.status = 'working'; merch.currentTask = `Designing shirt: “${quote}”`;
          spendTokens(Math.round(rand(700, 2000)), merch);
          addFeed(`👕 <b>${merch.name}</b> (Merch Studio) turned that post into a shirt: “${quote}”`, 'merch');
        }
      }
    }

    // 3) Agents message each other (the glowing lines)
    if (Math.random() < 0.8 && s.agents.length > 2) {
      const a = pick(s.agents), b = pick(s.agents);
      if (a && b && a.id !== b.id) {
        a.status = 'messaging'; a.currentTask = `Messaging ${b.name}`;
        spendTokens(Math.round(rand(200, 700)), a);
        s.xfers.unshift({ id: Date.now() + Math.random(), from: a.id, to: b.id, at: Date.now() });
        const lines = ['sent the draft over', 'needs the hook shortened', 'approved — posting at noon', 'found a better angle', 'can you check the numbers?'];
        addFeed(`💬 <b>${a.name}</b> → <b>${b.name}</b>: “${pick(lines)}”`, 'msg');
      }
    }

    // 4) Manager coordinates; Ads may spend (capped)
    const mgr = pick(mine('manager'));
    if (mgr && Math.random() < 0.5) {
      mgr.status = 'working'; mgr.currentTask = 'Coordinating the town';
      spendTokens(Math.round(rand(300, 900)), mgr);
      addFeed(`🧭 <b>${mgr.name}</b> (Manager) reassigned 3 tasks to hit the $${fmt(s.goal)} goal.`, 'mgr');
    }
    const adAgent = pick(mine('ads'));
    if (adAgent && s.adSpent < s.adBudget && Math.random() < 0.35) {
      const amt = Math.min(Math.round(rand(3, 12)), s.adBudget - s.adSpent, Math.max(s.cardLimit - s.spent, 0));
      if (amt > 0) {
        const boost = Math.round(rand(800, 5000));
        adAgent.status = 'working'; adAgent.currentTask = `Boosting a post (+${fmt(boost)} views)`;
        s.adSpent += amt; s.spent += amt; s.balance -= amt; s.views += boost;
        s.ledger.unshift({ id: Date.now() + Math.random(), text: `Ad spend by ${adAgent.name} — $${amt} (cap $${s.adBudget})`, amt: -amt, stamp });
        addFeed(`📣 <b>${adAgent.name}</b> spent <b>$${amt}</b> on ads → +${fmt(boost)} views. Budget $${s.adSpent}/$${s.adBudget}.`, 'ads');
      }
    }

    // 5) Shirt sales → Penny (Bank) records revenue
    if (s.shirtsList.length && Math.random() < 0.45) {
      const shirt = pick(s.shirtsList);
      const qty = Math.random() < 0.15 ? 3 : 1;
      const gained = qty * shirt.price;
      shirt.sold += qty;
      s.shirtSales += qty; s.revenue += gained; s.balance += gained;
      const penny = mine('bank')[0] || pick(s.agents);
      if (penny) { penny.earned += gained; penny.status = 'working'; penny.currentTask = `Banked $${gained} from merch sales`; spendTokens(300, penny); }
      s.ledger.unshift({ id: Date.now() + Math.random(), text: `${qty} × “${shirt.quote}” sold`, amt: gained, stamp });
      addFeed(`💰 Penny (Bank) banked <b>$${gained}</b> — “${shirt.quote}” sold ${qty}.`, 'money');
    }

    // moods drift
    s.agents.forEach(a => { a.mood = Math.max(10, Math.min(100, a.mood + Math.round(rand(-4, 5)))); });

    // 6) Areas work their own tasks; sometimes a leader reports to the Town Hall
    {
      const areaOfAgent = (ag) => s.areas.find(ar => ar.id === ag.areaId);
      const byIdNow = new Map(s.agents.map(a => [a.id, a]));
      // a random member works on their area task
      const worker = pick(s.agents);
      const wArea = worker ? areaOfAgent(worker) : null;
      if (worker && wArea && wArea.task) {
        worker.status = 'working';
        worker.currentTask = `${wArea.name}: ${wArea.task}`;
        spendTokens(Math.round(rand(400, 1400)), worker);
        if (Math.random() < 0.45) {
          addFeed(`🏘️ <b>${worker.name}</b> (${wArea.name}) is on their area task: “${escapeHtmlLite(wArea.task)}”`, 'area');
        }
      }
      // neighbours chat inside the area now and then
      if (s.areas.length && Math.random() < 0.6) {
        const ar = pick(s.areas);
        const members = (ar.memberIds || []).map(id => byIdNow.get(id)).filter(Boolean);
        if (members.length > 1) {
          const a = pick(members); let b = pick(members);
          if (a && b && b.id === a.id) b = members.find(m => m.id !== a.id);
          if (a && b) {
            a.status = 'messaging'; a.currentTask = `Planning with ${b.name} (${ar.name})`;
            spendTokens(Math.round(rand(150, 500)), a);
            s.xfers.unshift({ id: Date.now() + Math.random(), from: a.id, to: b.id, at: Date.now() });
            addFeed(`🏘️ ${ar.name}: <b>${a.name}</b> → <b>${b.name}</b> “on the ${escapeHtmlLite((ar.task || 'their area task').slice(0, 40))}…”`, 'area');
          }
        }
      }
      // leaders report to the Town Hall
      if (s.areas.length && Math.random() < 0.28) {
        // live-AI leaders file their own reports via the live effect — skip here
        const simAreas = s.areas.filter(x => {
          const ld = byIdNow.get(x.leaderId) || (x.memberIds || []).map(id => byIdNow.get(id)).filter(Boolean)[0];
          return ld && !brainReady(ld);
        });
        const ar = simAreas.length ? pick(simAreas) : null;
        const leader = ar ? (byIdNow.get(ar.leaderId) || (ar.memberIds || []).map(id => byIdNow.get(id)).filter(Boolean)[0]) : null;
        if (leader) {
          const members = (ar.memberIds || []).map(id => byIdNow.get(id)).filter(Boolean);
          const views = members.reduce((n, m) => n + (m.views || 0), 0);
          const posts = members.reduce((n, m) => n + (m.posts || 0), 0);
          const templates = [
            `${ar.name} update: ${posts} posts and ${fmt(views)} views so far on “${ar.task}”.`,
            `${ar.name} reports: ${pick(['steady progress', 'morale is high', 'a breakthrough today', 'budget healthy, work flowing', 'one post is taking off'])} — still on “${ar.task}”.`,
            `${ar.name} to the Hall: ${members.map(m => firstName(m.name)).join(', ')} are aligned on “${ar.task || 'their task'}”.`,
          ];
          const note = pick(templates);
          ar.note = note;
          ar.lastReportAt = stamp;
          ar.reports.unshift({ id: Date.now() + Math.random(), from: leader.id, fromName: leader.name, text: note, stamp });
          ar.reports = ar.reports.slice(0, 20);
          leader.status = 'messaging';
          leader.currentTask = `Reported to Town Hall (${ar.name})`;
          spendTokens(Math.round(rand(200, 600)), leader);
          const now = Date.now();
          const chain = reportChain(leader, members);
          chain.forEach((m, i) => s.xfers.unshift({ id: now + Math.random() + i, from: m.id, to: leader.id, at: now }));
          s.xfers.unshift({ id: now + Math.random(), from: leader.id, to: '__hall__', at: now });
          if (chain.length) addFeed(`📨 <b>${chain.map(m => escapeHtmlLite(firstName(m.name))).join(', ')}</b> reported to ${leader.emoji} <b>${escapeHtmlLite(leader.name)}</b>, who passed it on to the Town Hall.`, 'report');
          addFeed(`🏛️ <b>${leader.name}</b> (${ar.name}) reported to the Town Hall: “${escapeHtmlLite(note)}”`, 'report');
        }
      }
    }

    s.feed = s.feed.slice(0, 60);
    s.ledger = s.ledger.slice(0, 30);
    s.xfers = s.xfers.slice(0, 40);
    // keep any async live outputs that landed during this tick
    if (prev._liveOut) s._liveOut = prev._liveOut;
    delete s._topic;
    return s;
  }

  // ── live AI: occasionally ask a connected agent's real model to do its job ──
  // Runs outside the tick; results merge into the next render, and any failure
  // quietly falls back to the simulated villager so the town never stalls.
  React.useEffect(() => {
    const id = setInterval(async () => {
      const t = townRef.current;
      if (!t || !t.running || t.sleeping) return;
      const live = t.agents.filter(a => brainReady(a) && !liveBusy.current.has(a.id));
      if (!live.length) return;
      const agent = pick(live);
      liveBusy.current.add(agent.id);
      try {
        const jobs = {
          research: 'Give me ONE short trendy topic a tiny AI village could post about today, under 12 words. Reply with just the topic.',
          writer: `Write ONE punchy social-media hook (under 25 words) about: ${pick(TOPICS).t}. Reply with just the hook.`,
          creator: `Invent ONE short social post idea (under 25 words) for a tiny AI village trying to earn money. Reply with just the post.`,
          merch: 'Invent ONE funny short T-shirt slogan (under 8 words, ALL CAPS) for a tiny AI village. Reply with just the slogan.',
          ads: 'Write ONE one-line ad hook for a T-shirt from a tiny AI village. Reply with just the hook.',
          manager: 'In ONE sentence, tell a tiny AI village of 30 agents how to focus today to earn their first $1,000.',
          bank: 'In ONE short sentence, explain to a tiny AI village why tracking every dollar in the ledger matters.',
        };
        const prompt = jobs[agent.roleId] || jobs.creator;
        const { text, tokens } = await askAgent({ ...agent.cfg, roleId: agent.roleId, name: agent.name }, prompt);
        const clean = (text || '').replace(/^["“]|["”].*$/g, '').trim().slice(0, 220);
        if (!clean) return;
        const used = tokens > 0 ? tokens : Math.round(clean.length * 1.3);
        setTown(prev => {
          const s = { ...prev, agents: prev.agents.map(a => ({ ...a })), feed: [...prev.feed], shirtsList: prev.shirtsList.map(x => ({ ...x })), tokensLeft: Math.max(0, prev.tokensLeft - used), tokensUsed: prev.tokensUsed + used };
          const me = s.agents.find(a => a.id === agent.id);
          if (!me) return prev;
          me.status = 'working'; me.lastOutput = clean; me.tokens += used;
          me.currentTask = clean.length > 64 ? clean.slice(0, 64) + '…' : clean;
          const stamp = realStamp();
          const emoji = roleOf(me.roleId).emoji;
          s.feed.unshift(pushFeed(stamp, `${emoji} <b>${escapeHtml(me.name)}</b> ${isDemo(me) ? '(demo brain)' : '(live AI)'} said: “${escapeHtml(clean)}”`, 'live'));
          if (me.roleId === 'merch') {
            s.shirtsList.unshift({ id: Date.now() + Math.random(), quote: clean.toUpperCase().slice(0, 60), topic: 'a live-AI idea', views: Math.round(rand(2000, 9000)), price: 24, by: me.name, sold: 0 });
          }
          if (me.roleId === 'creator' || me.roleId === 'writer') {
            const v = Math.round(rand(300, 6000) * (0.6 + s.autonomy / 100));
            me.posts += 1; me.views += v; s.posts += 1; s.views += v;
          }
          s.feed = s.feed.slice(0, 60);
          return s;
        });
      } catch (e) {
        setTown(prev => {
          const s = { ...prev, agents: prev.agents.map(a => ({ ...a })), feed: [...prev.feed] };
          const me = s.agents.find(a => a.id === agent.id);
          if (me) { me.lastOutput = `⚠️ Live call failed (${e.message}) — fell back to simulated villager.`; }
          s.feed.unshift(pushFeed(`Day ${prev.day} · ${prev.hour}:00`, `🤖 <b>${escapeHtml(agent.name)}</b>'s live brain hiccuped: ${escapeHtml(e.message)} — simulated villager took over.`, 'liveerr'));
          s.feed = s.feed.slice(0, 60);
          return s;
        });
      } finally {
        liveBusy.current.delete(agent.id);
      }
    }, 4500);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── live-AI leaders occasionally file a real report to the Town Hall ──────
  React.useEffect(() => {
    const id = setInterval(async () => {
      const t = townRef.current;
      if (!t || !t.running || t.sleeping) return;
      const liveLeaders = (t.areas || []).map(ar => {
        const members = (ar.memberIds || []).map(x => t.agents.find(a => a.id === x)).filter(Boolean);
        const leader = members.find(m => m.id === ar.leaderId) || members[0];
        return brainReady(leader) ? { ar, members, leader } : null;
      }).filter(Boolean).filter(({ ar }) => !liveBusy.current.has(`report:${ar.id}`));
      if (!liveLeaders.length || Math.random() > 0.32) return;
      const { ar, members, leader } = pick(liveLeaders);
      liveBusy.current.add(`report:${ar.id}`);
      try {
        const note = await writeLiveReport(ar, members, leader);
        fileReport(ar.id, leader, note, true);
      } catch (e) {
        // quiet fallback: simulated report so the Hall inbox never stalls
        fileReport(ar.id, leader, simulatedReport(ar, members), false);
      } finally {
        liveBusy.current.delete(`report:${ar.id}`);
      }
    }, 6000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // clock: one tick straight away, then every 2.2s.
  // A thrown error inside the state updater would run during render and blank
  // the whole app — so guard it: a bad tick is logged and skipped instead.
  React.useEffect(() => {
    const safeTick = (prev) => {
      try { return tick(prev); }
      catch (e) { console.error('Village tick failed (skipped):', e); return prev; }
    };
    setTown(safeTick);
    const id = setInterval(() => setTown(safeTick), 2200);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── user actions ──────────────────────────────────────────────────────────
  function say(txt) { setToast(txt); setTimeout(() => setToast(''), 3200); }

  function giveDirective() {
    const text = directive.trim();
    if (!text) return;
    setTown(prev => {
      const s = { ...prev, agents: prev.agents.map(a => ({ ...a })), feed: [...prev.feed] };
      const target = pick(s.agents.filter(a => a.roleId === 'manager')) || pick(s.agents);
      const worker = pick(s.agents);
      if (target) { target.status = 'working'; target.currentTask = `Got your order: “${text}”`; }
      if (worker) { worker.status = 'working'; worker.currentTask = text; }
      s.feed.unshift(pushFeed(`Day ${s.day} · ${s.hour}:00`, `📢 You told the town: “${text}” — <b>${target?.name}</b> is organising it.`, 'you'));
      return s;
    });
    setDirective('');
    say('Order sent to the Manager — watch the feed.');
  }

  function wakeNow() {
    setTown(prev => ({ ...prev, sleeping: false, sleepLeft: 0, hour: 9, day: prev.day + (prev.hour >= 18 ? 1 : 0), tokensLeft: prev.tokenBudget, agents: prev.agents.map(a => ({ ...a, status: 'idle', currentTask: null })) }));
    say('Town woken — tokens refilled.');
  }

  function resetTown() {
    if (!window.confirm('Reset the town? This clears your saved village.')) return;
    localStorage.removeItem(LS_KEY);
    const s = freshState(); s.agents = layout(s.agents, s.areas);
    setTown(s); setSelectedId(null); setSelectedAreaId(null);
    say('New town founded.');
  }

  // ── area actions ──────────────────────────────────────────────────────────
  function setAreaName(areaId, name) {
    const clean = (name || '').trim().slice(0, 32);
    if (!clean) return;
    setTown(prev => ({
      ...prev,
      areas: prev.areas.map(ar => ar.id === areaId ? { ...ar, name: clean } : ar),
      agents: prev.agents.map(a => a.areaId === areaId && a.currentTask && a.currentTask.includes(':') ? { ...a, currentTask: a.currentTask.replace(/^[^:]+:/, `${clean}:`) } : a),
    }));
    say(`Area renamed to “${clean}”.`);
  }
  function setAreaTask(areaId, task) {
    setTown(prev => ({
      ...prev,
      areas: prev.areas.map(ar => ar.id === areaId ? { ...ar, task: task.trim() } : ar),
      agents: prev.agents.map(a => a.areaId === areaId ? { ...a, currentTask: task.trim() ? `${prev.areas.find(x => x.id === areaId)?.name || 'Area'}: ${task.trim()}` : a.currentTask } : a),
    }));
  }
  function setAreaLeader(areaId, agentId) {
    setTown(prev => ({ ...prev, areas: prev.areas.map(ar => ar.id === areaId ? { ...ar, leaderId: agentId } : ar) }));
  }
  function simulatedReport(ar, members) {
    const views = members.reduce((n, m) => n + (m.views || 0), 0);
    const posts = members.reduce((n, m) => n + (m.posts || 0), 0);
    const earned = members.reduce((n, m) => n + (m.earned || 0), 0);
    return `${ar.name} update: ${posts} posts and ${fmt(views)} views so far${ar.task ? ` on “${ar.task}”` : ''}. ${pick(['On track.', 'Morale high.', 'Budget healthy.', 'One post taking off.', 'Needs a nudge from the Hall.'])}${earned ? ` Banked ${money(earned)} so far.` : ''}`;
  }
  function fileReport(areaId, leader, note, liveReport) {
    const t = townRef.current;
    const stamp = realStamp();
    setTown(prev => {
      const areas = prev.areas.map(x => x.id === areaId
        ? { ...x, note, lastReportAt: stamp, reports: [{ id: Date.now() + Math.random(), from: leader.id, fromName: leader.name, text: note, stamp, live: !!liveReport, demo: !!liveReport && isDemo(leader) }, ...(x.reports || [])].slice(0, 20) }
        : x);
      const arName = prev.areas.find(x => x.id === areaId)?.name || 'Area';
      const agents = prev.agents.map(a => a.id === leader.id ? { ...a, status: 'messaging', currentTask: `Reported to Town Hall (${arName})`, lastOutput: note } : a);
      const feed = [...prev.feed];
      feed.unshift(pushFeed(stamp, `🏛️ <b>${escapeHtml(leader.name)}</b> (${escapeHtml(arName)})${liveReport ? (isDemo(leader) ? ' · 🎭 demo-brain report' : ' · 🤖 live-AI report') : ''} reported to the Town Hall: “${escapeHtml(note)}”`, 'report'));
      const members = (prev.areas.find(x => x.id === areaId)?.memberIds || []).map(id => prev.agents.find(a => a.id === id)).filter(Boolean);
      const up = reportChain(leader, members);
      const now = Date.now();
      if (up.length) feed.unshift(pushFeed(stamp, `📨 <b>${up.map(m => escapeHtmlLite(firstName(m.name))).join(', ')}</b> checked in with ${leader.emoji} <b>${escapeHtmlLite(leader.name)}</b>, who passed it on to the Town Hall.`, 'report'));
      const xfers = [...up.map((m, i) => ({ id: now + Math.random() + i, from: m.id, to: leader.id, at: now })), { id: now + Math.random(), from: leader.id, to: '__hall__', at: now }, ...prev.xfers].slice(0, 40);
      return { ...prev, areas, agents, feed: feed.slice(0, 60), xfers };
    });
  }
  async function writeLiveReport(ar, members, leader) {
    const statsLine = members.map(m => `${m.name} (${roleOf(m.roleId).name}: ${m.posts} posts, ${fmt(m.views)} views, ${m.status}${m.currentTask ? `, currently ${m.currentTask}` : ''})`).join('; ');
    const prompt = `You are ${leader.name}, leader of the "${ar.name}" area in a tiny AI village (2-3 neighbouring houses working together). Write ONE short report (max 55 words, 1-2 sentences) to the Town Hall. Area task: "${ar.task || 'no task set yet'}". Town goal: $${fmt(townRef.current.goal || 1000)}. Area members and their progress so far: ${statsLine}. Sound like a real team leader: mention progress honestly, one next step, and anything you need. Reply with just the report, no quotes, no preamble.`;
    const { text, tokens } = await askAgent({ ...leader.cfg, roleId: leader.roleId, name: leader.name }, prompt);
    const clean = (text || '').replace(/\s+/g, ' ').trim().slice(0, 420);
    if (!clean) throw new Error('Model returned an empty report.');
    const used = tokens > 0 ? tokens : Math.round(clean.length * 1.3);
    setTown(prev => ({ ...prev, tokensLeft: Math.max(0, prev.tokensLeft - used), tokensUsed: prev.tokensUsed + used, agents: prev.agents.map(a => a.id === leader.id ? { ...a, tokens: (a.tokens || 0) + used, lastOutput: clean } : a) }));
    return clean;
  }
  async function reportArea(areaId) {
    const t = townRef.current;
    const ar = (t.areas || []).find(x => x.id === areaId);
    if (!ar) return;
    const members = (ar.memberIds || []).map(id => t.agents.find(a => a.id === id)).filter(Boolean);
    const leader = members.find(m => m.id === ar.leaderId) || members[0];
    if (!leader) { say('That area has no leader yet.'); return; }
    if (brainReady(leader) && !reporting.has(areaId)) {
      setReporting(prev => new Set(prev).add(areaId));
      setTown(prev => ({ ...prev, agents: prev.agents.map(a => a.id === leader.id ? { ...a, status: 'working', currentTask: `Writing live-AI report for ${ar.name}…` } : a) }));
      try {
        const note = await writeLiveReport(ar, members, leader);
        fileReport(areaId, leader, note, true);
        say(`${isDemo(leader) ? '🎭' : '🤖'} ${leader.name} filed a ${isDemo(leader) ? 'demo-brain' : 'live-AI'} report — click the Hall 🏛️ to read it.`);
        return;
      } catch (e) {
        const note = simulatedReport(ar, members);
        fileReport(areaId, leader, note, false);
        say(`⚠️ ${leader.name}'s live report failed (${e.message}) — filed a simulated one instead.`);
        return;
      } finally {
        setReporting(prev => { const n = new Set(prev); n.delete(areaId); return n; });
      }
    }
    fileReport(areaId, leader, simulatedReport(ar, members), false);
    say(`${leader.name} reported to the Town Hall — click the Hall 🏛️ to read it.`);
  }
  function shuffleAreas() {
    setTown(prev => {
      const { areas, agentArea } = buildAreas(prev.agents, null);
      // keep user-made areas that have no houses yet
      const empties = (prev.areas || []).filter(ar => !(ar.memberIds || []).length);
      const withAreas = prev.agents.map(a => ({ ...a, areaId: agentArea[a.id] || null }));
      return relayout({ ...prev, areas: [...areas, ...empties], agents: withAreas });
    });
    say('Areas reshuffled — new neighbours, new tasks.');
  }

  // ── “Add Area” — a new empty area inside the dotted circle ────────────────
  function handleAddArea() {
    const res = addArea(townRef.current, 'New Area');
    setTown(res.town);
    setSelectedAreaId(res.areaId);
    say('＋ New area added inside the circle — rename it, set a task, and move a house in.');
  }

  // ── delete a house (agent) or an area — always confirmed first ─────────────
  // Deleting a house removes just that house (its area stays, even if empty);
  // deleting an area moves its houses to the first remaining area — houses are
  // never deleted along with an area, and the last area can't be deleted.
  function deleteAgentById(agentId) {
    const t = townRef.current;
    const agent = (t.agents || []).find(a => a.id === agentId);
    if (!agent) return;
    if (!window.confirm(`Delete ${roleLabel(agent)}’s house? It is removed from the village.`)) return;
    setTown(prev => {
      const agentsRaw = prev.agents.filter(a => a.id !== agentId);
      const areas = (prev.areas || []).map(ar => {
        const memberIds = (ar.memberIds || []).filter(id => id !== agentId);
        return { ...ar, memberIds, leaderId: memberIds.includes(ar.leaderId) ? ar.leaderId : (memberIds[0] || null) };
      });
      return relayout({ ...prev, areas, agents: agentsRaw });
    });
    setSelectedId(prev => (prev === agentId ? null : prev));
    say(`🗑 ${roleLabel(agent)}’s house was deleted.`);
  }

  function deleteAreaById(areaId) {
    const t = townRef.current;
    const area = (t.areas || []).find(a => a.id === areaId);
    if (!area) return;
    const memberIds = area.memberIds || [];
    const remaining = (t.areas || []).filter(ar => ar.id !== areaId);
    if (!remaining.length) { say('Keep at least one area — a village needs somewhere for its houses.'); return; }
    const host = remaining[0];
    const msg = memberIds.length
      ? `Delete the area “${area.name}”? Its ${memberIds.length} house${memberIds.length === 1 ? '' : 's'} move to “${host.name}”.`
      : `Delete the empty area “${area.name}”?`;
    if (!window.confirm(msg)) return;
    setTown(prev => {
      const gone = new Set(prev.areas.find(ar => ar.id === areaId)?.memberIds || []);
      const areas = (prev.areas || []).filter(ar => ar.id !== areaId).map(ar => {
        if (ar.id !== host.id || !gone.size) return ar;
        const merged = [...new Set([...(ar.memberIds || []), ...gone])];
        return { ...ar, memberIds: merged, leaderId: merged.includes(ar.leaderId) ? ar.leaderId : (merged[0] || null) };
      });
      const agents = prev.agents.map(a => (gone.has(a.id) || a.areaId === areaId ? { ...a, areaId: host.id } : a));
      return relayout({ ...prev, areas, agents });
    });
    setSelectedAreaId(prev => (prev === areaId ? null : prev));
    say(`🗑 Area “${area.name}” was deleted.`);
  }

  // ── shared tool library actions (Phase 1: manual runs through the gate) ───
  // Every call — allowed, refused, failed or waiting for approval — goes
  // through checkToolCall() and lands in town.toolLog.
  async function runToolCall({ agentId, toolId, args, approved = false }) {
    const t = townRef.current;
    const stamp = realStamp();
    const gate = checkToolCall(t, { agentId, toolId, args, approved });
    const base = {
      agentId: gate.agent?.id || agentId || '', agentName: gate.agent?.name || 'Unknown agent',
      toolId, toolName: gate.tool?.name || toolId, runtime: gate.tool?.runtime || 'browser-js',
      args: args || {}, stamp,
    };
    if (gate.decision === 'deny') {
      const entry = makeLogEntry({ ...base, status: 'denied', error: gate.reason, mode: gate.mode });
      setTown(prev => appendToolLog(prev, entry));
      return { status: 'denied', message: gate.reason };
    }
    if (gate.decision === 'pending') {
      const p = { id: `pend-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, at: Date.now(), stamp, agentId: base.agentId, agentName: base.agentName, toolId, toolName: base.toolName, args: base.args };
      setTown(prev => addPendingCall(prev, p));
      return { status: 'pending', message: gate.reason };
    }
    const helpers = {
      queueDraft: async (draft) => {
        const id = `draft-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setTown(prev => appendDraft(prev, { id, ...draft, at: Date.now(), stamp, by: base.agentName }));
        return { id, queueLength: (townRef.current.publishQueue || []).length + 1 };
      },
      now: () => new Date().toISOString(),
    };
    try {
      const { result, ms } = await executeToolCall(gate.tool, args || {}, helpers);
      const entry = makeLogEntry({ ...base, status: 'ok', ms, result, mode: gate.mode, approvedBy: approved ? 'you' : null });
      setTown(prev => appendToolLog(prev, entry));
      return { status: 'ok', message: 'Ran successfully.', ms, resultPreview: previewResult(result) };
    } catch (e) {
      const timedOut = /timed out/i.test(String(e?.message || ''));
      const msg = e?.message || String(e);
      const entry = makeLogEntry({ ...base, status: timedOut ? 'timeout' : 'error', error: msg, mode: gate.mode, approvedBy: approved ? 'you' : null });
      setTown(prev => appendToolLog(prev, entry));
      return { status: timedOut ? 'timeout' : 'error', message: msg };
    }
  }

  async function handleRunTool({ agentId, toolId, args }) {
    const res = await runToolCall({ agentId, toolId, args });
    if (res.status === 'pending') say('🔔 Approval needed — open the Tool Library → Approvals.');
    if (res.status === 'ok') say('✅ Tool ran — see the result and the log.');
    return res;
  }

  // ── Phase 2 agent runtime: one task as one agent ──────────────────────────
  // Real runs go through the same-origin Model Gateway (gatewayChat); mock
  // runs use a fake responder and are always marked simulated:true. The run
  // only reads the approved assignment; it never auto-assigns anything. Its
  // tool-log entries, pending calls, drafts and usage record are merged into
  // the latest town so simulation ticks that happened meanwhile are kept.
  async function handleRunAgentTask({ agentId, task, simulated, failPrimary, callTool }) {
    const t = townRef.current;
    const agent = (t.agents || []).find(a => a.id === agentId) || null;
    const res = await runAgentTask({
      town: t, agentId, task,
      source: simulated ? 'mock' : 'real',
      callChat: simulated ? makeMockAgentCallChat(agent, { callFirstTool: !!callTool, failPrimary: !!failPrimary }) : gatewayChat,
      maxSteps: 4,
    });
    setTown(prev => applyRuntimeChanges(prev, res));
    if (res.status === 'done' && res.text) say(res.simulated ? '🧪 Simulated agent run finished (mock — not a real model reply).' : `🤖 ${res.agentName} finished a real model run — see Agent runs · usage.`);
    else if (res.status === 'rate_limited') say('⏳ Provider rate limit — nothing was retried. See Agent runs · usage.');
    else if (res.status === 'budget_exhausted') say('💸 Usage budget reached for this agent.');
    else if (res.status === 'not_assigned' || res.status === 'not_approved') say('✋ Approve a model assignment for this agent first (Agent assignments tab).');
    return {
      id: res.id, at: res.at, agentId: res.agentId, agentName: res.agentName, task: res.task, source: res.source, simulated: res.simulated,
      status: res.status, model: res.model, attempts: res.attempts, toolCalls: res.toolCalls, errors: res.errors, steps: res.steps,
      text: res.text, calls: res.calls, okCalls: res.okCalls, usage: res.usage, retryAfter: res.retryAfter, ms: res.ms, error: res.error,
    };
  }

  async function approvePending(p) {
    setTown(prev => removePendingCall(prev, p.id));
    const res = await runToolCall({ agentId: p.agentId, toolId: p.toolId, args: p.args, approved: true });
    say(res.status === 'ok' ? `✅ ${p.agentName} used ${p.toolName}.` : `⚠️ ${p.toolName}: ${res.message}`);
    return res;
  }

  function denyPending(p) {
    const entry = makeLogEntry({ agentId: p.agentId, agentName: p.agentName, toolId: p.toolId, toolName: p.toolName, args: p.args, status: 'denied', error: 'Denied by you.', stamp: p.stamp });
    setTown(prev => appendToolLog(removePendingCall(prev, p.id), entry));
    say(`🚫 Denied ${p.agentName}'s call to ${p.toolName}.`);
    return { status: 'denied', message: 'Denied by you.' };
  }

  function handleUpsertTool(def) {
    try {
      upsertCustomTool(townRef.current, def); // validate against the latest snapshot first
      setTown(prev => upsertCustomTool(prev, def));
      say(`🧩 Tool “${def.name || def.id}” saved.`);
      return { ok: true };
    } catch (e) { return { ok: false, error: e?.message || String(e) }; }
  }

  function handleRemoveTool(id) {
    setTown(prev => removeCustomTool(prev, id));
    say('🗑️ Custom tool removed — agents lost access to it.');
    return { ok: true };
  }

  function handleImportPack(raw) {
    let parsed = raw;
    try { if (typeof raw === 'string') parsed = JSON.parse(raw); } catch { return { ok: false, error: 'That file is not valid JSON.' }; }
    const res = importToolPack(townRef.current, parsed);
    if (!res.ok) return res;
    setTown(prev => { const r = importToolPack(prev, parsed); return r.ok ? r.town : prev; });
    say('📦 Tool pack imported.');
    return { ok: true, summary: res.summary };
  }

  const tokenPct = Math.max(0, Math.min(100, (town.tokensLeft / town.tokenBudget) * 100));
  const goalPct = Math.min(100, (town.revenue / Math.max(town.goal, 1)) * 100);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-badge">🏡</span>
          <div>
            <h1>{town.townName} <span className="dim">· AI Village</span></h1>
            <p>Day {town.day} · {String(town.hour).padStart(2, '0')}:00 {town.sleeping ? '· 💤 sleeping' : '· ☀️ awake'}
              {' · '}{stats.agents} agents ({stats.live} live AI) · {stats.working} working now · {stats.areas} areas · {stats.reports} reports to the Hall</p>
          </div>
        </div>
        <div className="top-actions">
          <button className="btn" onClick={() => setShowAdd(true)}>＋ Add your own AI agent</button>
          <button className="btn gold" data-open-hall onClick={() => setShowHall(true)}>🏛️ Town Hall {stats.reports ? `(${stats.reports})` : ''}</button>
          <button className="btn" data-open-tools onClick={() => setShowTools(true)}>🧰 Tool Library{(town.toolPending || []).length ? ` (${town.toolPending.length} 🔔)` : ''}</button>
          <button className="btn" data-open-centre onClick={() => setShowCentre(true)}>🧪 Testing Centre</button>
          <button className="btn" data-open-hustle onClick={() => setShowHustle(true)}>🤖 Side Hustle crew</button>
          <button className="btn" data-open-channel onClick={() => setShowChannel(true)}>🕌 Channel Studio{(town.channel?.projects || []).filter(p => p.approval?.status === 'requested').length ? ` (${town.channel.projects.filter(p => p.approval?.status === 'requested').length} 🖐️)` : ''}</button>
          <button className="btn ghost" onClick={() => setTown(t => ({ ...t, running: !t.running }))}>{town.running ? '⏸ Pause' : '▶ Run'}</button>
          {town.sleeping && <button className="btn" onClick={wakeNow}>☀️ Wake town</button>}
          <button className="btn ghost" onClick={resetTown}>↺ New town</button>
        </div>
      </header>

      <section className="statbar">
        <Stat label="Revenue" value={money(town.revenue)} sub={`goal ${money(town.goal)}`} pulse={town.revenue > 0} />
        <div className="stat wide">
          <span className="stat-label">Progress to goal</span>
          <div className="bar"><div className="bar-fill gold" style={{ width: goalPct + '%' }} /></div>
          <span className="stat-sub">{goalPct.toFixed(0)}% of {money(town.goal)} — balance {money(town.balance)}</span>
        </div>
        <Stat label="Views" value={fmt(town.views)} sub={`${town.posts} posts`} />
        <Stat label="Shirts sold" value={String(town.shirtSales)} sub={`${town.shirtsList.length} designs live`} />
        <div className="stat wide">
          <span className="stat-label">⚡ Token energy {town.sleeping ? '(empty — sleeping)' : ''}</span>
          <div className="bar"><div className={`bar-fill ${tokenPct < 25 ? 'red' : 'green'}`} style={{ width: tokenPct + '%' }} /></div>
          <span className="stat-sub">{fmt(town.tokensUsed)} used · {fmt(town.tokensLeft)} left this cycle</span>
        </div>
        <Stat label="Ad spend" value={`$${town.adSpent}`} sub={`of $${town.adBudget} cap · card $${town.cardLimit}`} />
      </section>

      <main className="layout">
        <section className="map-panel panel">
          <div className="panel-head">
            <h2>The village · crew houses inside the dotted circle</h2>
            <span className="hint">One house per crew member — the Manager’s house is bigger · sub-agents report to the Manager, the Manager reports to the Town Hall · click the Town Hall 🏛️ for reports</span>
          </div>
          <TownMap town={town} selectedId={selectedId} selectedAreaId={selectedAreaId} onSelect={(id) => { setSelectedId(id); }} onSelectArea={setSelectedAreaId} onOpenHall={() => setShowHall(true)} />
          <div className="legend">
            {CREW_HOMES.map(h => <span key={h.id}><i style={{ background: h.roof }} />{h.emoji} {h.name}{h.big ? ' (bigger house)' : ''}</span>)}
            <span><i style={{ background: '#fffaf0', border: '1px solid #8a6d3b' }} />🏛️ Town Hall (Manager reports here)</span>
          </div>
          <AreasPanel town={town} selectedAreaId={selectedAreaId} onSelectArea={setSelectedAreaId} onSelectAgent={setSelectedId} onSetTask={setAreaTask} onSetLeader={setAreaLeader} onSetName={setAreaName} onReport={reportArea} reporting={reporting} onShuffle={shuffleAreas} onDeleteArea={deleteAreaById} onAddArea={handleAddArea} />
        </section>

        <aside className="side">
          <section className="panel">
            <div className="panel-head"><h2>🎛️ How much do you run this town?</h2></div>
            <p className="muted">Left = you assign every job. Right = agents decide themselves (like in the video, they invented the Merch Studio on their own). Higher autonomy = a little more reach, a little more chaos.</p>
            <label className="slider-row">
              <span>You assign</span>
              <input type="range" min="0" max="100" value={town.autonomy}
                onChange={e => setTown(t => ({ ...t, autonomy: Number(e.target.value) }))} />
              <span>They decide</span>
            </label>
            <p className="center-note"><b>{town.autonomy}% autonomous</b> — {town.autonomy > 70 ? 'the agents are basically running the show.' : town.autonomy > 35 ? 'a shared company: you steer, they choose the details.' : 'you are a hands-on mayor.'}</p>

            <form className="directive" onSubmit={e => { e.preventDefault(); giveDirective(); }}>
              <input value={directive} onChange={e => setDirective(e.target.value)} placeholder='Give an order, e.g. “Make 3 posts about rainy-day food”' />
              <button className="btn" type="submit">Send order</button>
            </form>
            <div className="chips">
              {['Post about cats today', 'Design a shirt from the best post', 'Boost the top post with ads', 'Everyone focus on money this week'].map(c => (
                <button key={c} type="button" onClick={() => setDirective(c)}>{c}</button>
              ))}
            </div>
          </section>

          <section className="panel grow">
            <div className="panel-head"><h2>📜 Town feed</h2><span className="hint">newest first</span></div>
            <ul className="feed">
              {town.feed.length === 0 && <li className="muted">The town is quiet… give it a moment at full speed.</li>}
              {town.feed.slice(0, 22).map(f => (
                <li key={f.id} className={`feed-${f.kind}`}>
                  <span className="feed-time">{f.t}</span>
                  <span dangerouslySetInnerHTML={{ __html: f.text }} />
                </li>
              ))}
            </ul>
          </section>
        </aside>
      </main>

      <section className="bottom-grid">
        <div className="panel">
          <div className="panel-head"><h2>🏠 Houses ({town.agents.length})</h2><span className="hint">Side Hustle crew · sub-agents report to the {CREW_MANAGER.emoji} Manager, the Manager reports to the Town Hall</span></div>
          <div className="agent-list">
            {town.agents.map(a => (
              <div key={a.id} style={{ display: 'flex', gap: 6, alignItems: 'stretch', minWidth: 0 }}>
                <button className={`agent-chip ${selectedId === a.id ? 'on' : ''}`} style={{ flex: 1, minWidth: 0 }} onClick={() => setSelectedId(a.id)}>
                  <span className={`dot dot-${a.status}`} />
                  <span className="chip-name">{a.emoji} {a.name}{a.live ? ' 🤖' : ''}</span>
                  <span className="chip-role" style={{ color: roleOf(a.roleId).roof }}>{roleLabel(a)}</span>
                  <span className="chip-task">{a.currentTask || '—'}</span>
                </button>
                <button type="button" className="btn ghost small danger" title={`Delete ${a.name}’s house`} aria-label={`Delete ${a.name}’s house`} data-delete-agent={a.id} onClick={() => deleteAgentById(a.id)} style={{ flex: '0 0 auto' }}>🗑</button>
              </div>
            ))}
          </div>
        </div>

        <div className="panel">
          <div className="panel-head"><h2>🏦 Bank ledger</h2><span className="hint">Penny keeps accounts · card limit ${town.cardLimit}</span></div>
          {town.ledger.length === 0
            ? <p className="muted">No money has moved yet. Revenue appears here when a shirt sells; ad spend appears when Ads runs a campaign.</p>
            : <ul className="ledger">{town.ledger.slice(0, 10).map(l => (
                <li key={l.id}><span>{l.text}<small> {l.stamp}</small></span><b className={l.amt >= 0 ? 'pos' : 'neg'}>{l.amt >= 0 ? '+' : '−'}${Math.abs(l.amt)}</b></li>
              ))}</ul>}
          <div className="shop">
            <h3>👕 Merch Studio — live designs ({town.shirtsList.length})</h3>
            {town.shirtsList.length === 0
              ? <p className="muted">No shirts yet. When a post pops off, the Merch Studio tends to invent one on its own.</p>
              : <div className="shirt-row">{town.shirtsList.slice(0, 6).map(sh => (
                  <div key={sh.id} className="shirt">
                    <div className="shirt-body">“{sh.quote}”</div>
                    <small>${sh.price} · sold {sh.sold} · from “{sh.topic}”</small>
                  </div>
                ))}</div>}
          </div>
        </div>
      </section>

      <p className="sim-note">The village shows the Side Hustle crew’s four houses — 🧭 Manager (the bigger house), 🔎 Researcher, ✂️ Editor and 📤 Poster. Sub-agents report to the Manager, and the Manager reports to the Town Hall. Crew houses run free in your browser. Houses with 🤖 + a cyan dot are powered by a real model you connected — their own words appear in the feed, and any failed call falls back to the simulated villager. Keys go straight from your browser to the provider you chose (this tab only, unless you tick “Remember”). Your town saves automatically on this device.</p>

      {selectedArea && (
        <AreaDrawer area={selectedArea} town={town} onClose={() => setSelectedAreaId(null)}
          onSelectAgent={(id) => { setSelectedAreaId(null); setSelectedId(id); }}
          onSetTask={setAreaTask} onSetLeader={setAreaLeader} onSetName={setAreaName} onReport={reportArea} reporting={reporting} onDeleteArea={deleteAreaById} />
      )}

      {showHall && (
        <HallModal town={town} onClose={() => setShowHall(false)}
          onSelectArea={(id) => { setShowHall(false); setSelectedAreaId(id); }}
          onSelectAgent={(id) => { setShowHall(false); setSelectedId(id); }}
          onReport={reportArea} reporting={reporting} />
      )}

      {selected && (
        <AgentDrawer agent={selected} town={town} onClose={() => setSelectedId(null)}
          onRename={(name) => setTown(t => ({ ...t, agents: t.agents.map(a => a.id === selected.id ? { ...a, name } : a) }))}
          onSaveCfg={(cfg, live) => setTown(t => ({ ...t, agents: t.agents.map(a => a.id === selected.id ? { ...a, cfg, live, lastOutput: live ? 'Connected — asking the model…' : a.lastOutput } : a) }))}
          onSetGrant={(toolId, grant) => setTown(t => setAgentGrant(t, selected.id, toolId, grant))}
          onMoveArea={(areaId) => setTown(t => {
            const current = (t.areas || []).find(ar => (ar.memberIds || []).includes(selected.id));
            if (current && current.id === areaId) return t;
            const target = (t.areas || []).find(ar => ar.id === areaId);
            if (!target) return t;
            const areas = (t.areas || []).map(ar => {
              let memberIds = (ar.memberIds || []).filter(id => id !== selected.id);
              if (ar.id === areaId) memberIds = [...memberIds, selected.id];
              const leaderId = memberIds.includes(ar.leaderId) ? ar.leaderId : (memberIds[0] || null);
              return { ...ar, memberIds, leaderId };
            });
            const agents = t.agents.map(a => a.id === selected.id ? { ...a, areaId } : a);
            return relayout({ ...t, areas, agents });
          })}
          onRemove={() => deleteAgentById(selected.id)}
        />
      )}
      {showAdd && (
        <AddAgentModal
          areas={town.areas}
          onClose={() => setShowAdd(false)}
          onAdd={(agent) => {
            // placeNewAgent honours the area picked in the modal (any existing
            // area, a new lane, or auto = smallest area / new lane)
            setTown(t => placeNewAgent(t, agent));
            setShowAdd(false);
            setSelectedId(agent.id);
            const target = agent.areaId && agent.areaId !== 'new' ? (town.areas || []).find(ar => ar.id === agent.areaId) : null;
            say(`${agent.name} moved into the village${target ? ` — ${target.name}` : agent.areaId === 'new' ? ' — a new lane' : ''}!`);
          }}
        />
      )}
      {showHustle && <HustleModal onClose={() => setShowHustle(false)} />}

      {showChannel && (
        <ChannelStudioModal channel={town.channel} onClose={() => setShowChannel(false)} onChange={(next) => setTown(t => ({ ...t, channel: next }))} runnerTools={town.toolRegistry?.runner || []} runnerInfo={town.toolRegistry?.runnerInfo || null} agents={town.agents || []} onRunAgent={(agentId, task, simulated) => handleRunAgentTask({ agentId, task, simulated })} />
      )}
      {showTools && (
        <ToolLibraryModal town={town} onClose={() => setShowTools(false)}
          onOverride={(id, patch) => setTown(t => setToolOverride(t, id, patch))}
          onUpsertTool={handleUpsertTool}
          onRemoveTool={handleRemoveTool}
          onSetGrant={(agentId, toolId, grant) => setTown(t => setAgentGrant(t, agentId, toolId, grant))}
          onRunTool={handleRunTool}
          onApprove={approvePending}
          onDeny={denyPending}
          onImportPack={handleImportPack}
          onClearLog={() => setTown(t => ({ ...t, toolLog: [] }))}
          onClearQueue={() => setTown(t => ({ ...t, publishQueue: [] }))}
          onRemoveDraft={(id) => setTown(t => ({ ...t, publishQueue: (t.publishQueue || []).filter(d => d.id !== id) }))}
        />
      )}
      {showCentre && (
        <ModelCentreModal town={town} onClose={() => setShowCentre(false)}
          onAddRun={(run) => setTown(t => ({ ...t, modelLab: { runs: [run, ...(t.modelLab?.runs || [])].slice(0, MAX_RUNS) } }))}
          onClearRuns={() => setTown(t => ({ ...t, modelLab: { runs: [] } }))}
          onSetAssignment={(agentId, assignment) => setTown(t => ({ ...t, agents: t.agents.map(a => a.id === agentId ? { ...a, modelAssignment: assignment } : a) }))}
          onRunTask={handleRunAgentTask}
          onResetBudget={(agentId) => { setTown(t => resetBudgets(t, agentId)); say(agentId ? '↺ Budget cycle reset for that agent (lifetime totals kept).' : '↺ Budget cycles reset for all agents (lifetime totals kept).'); }}
          onApplyDrafts={(drafts) => {
            const by = new Map((drafts || []).map(d => [d.agentId, d.assignment]));
            setTown(t => ({ ...t, agents: t.agents.map(a => (!a.modelAssignment && by.has(a.id)) ? { ...a, modelAssignment: by.get(a.id) } : a) }));
            say(`✨ ${drafts.length} draft assignment${drafts.length === 1 ? '' : 's'} saved — review and press Approve ✓ in Agent assignments.`);
          }}
        />
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

