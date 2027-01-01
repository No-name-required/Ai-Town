// ── Channel agents (Phase 4, Stage 3) ───────────────────────────────────────
// Town Hall agents help the Islamic Channel houses: research candidate
// recitations (Discovery), draft platform captions (Writing) and review the
// manual QC checklist (Quality Control). Everything here is pure — prompt
// builders, strict reply parsers and plain state transitions — so it can be
// tested in Node and every rule is enforced outside the UI.
//
// Rules baked in:
//   • An agent's reply is never applied automatically. It becomes a proposal
//     (`pending`) that the user reviews and applies item by item.
//   • No fabrication: agents may not write Arabic script, Qur'anic text,
//     translations without a named source, or any verse reference other than
//     the project's own confirmed passage. Captions must contain the exact
//     reference string.
//   • Agent QC answers are advisory and visible; ticking a manual QC item is
//     still the user's click and is recorded with who said what.
//   • Nothing here talks to the network. The caller runs the agent through the
//     existing agent runtime and passes the reply text in.

import {
  PLATFORMS, TEXT_LIMITS, MAX_HASHTAGS, QC_ITEMS, SURAH_NAMES, referenceOf,
  validatePassage, validateSource, checkWriting, runAutoQc, parseHashtags, surahName,
} from './channel.js';

export const AGENT_KINDS = ['discovery_research', 'caption_draft', 'qc_review'];
export const MAX_PROPOSALS = 12;
export const MAX_RAW_CHARS = 6000;
export const MAX_DISCOVERY = 12;
export const MAX_CANDIDATES = 6;
export const MAX_CAPTIONS = 5; // captions read from one reply (the prompt asks for up to 3)
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const VERDICTS = ['pass', 'fail', 'unclear'];
const clip = (s, n = 300) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const nowIso = () => new Date().toISOString();
const uid = (p) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

// Only agents with an approved model assignment can be offered to the houses.
// (The runtime still refuses unapproved agents — this is just the picker.)
export function approvedAgents(agents) {
  return (Array.isArray(agents) ? agents : [])
    .filter(a => a && a.id && a.modelAssignment && a.modelAssignment.approved === true)
    .map(a => {
      const m = a.modelAssignment.primary || {};
      return { id: a.id, name: String(a.name || a.id), model: String(m.name || m.modelId || m.provider || 'model') };
    });
}

// ── prompts ──────────────────────────────────────────────────────────────────
// The model is told the exact reference string and the hard rules, and is
// asked for one small JSON object so replies can be validated, never trusted.
export function buildCaptionPrompt(project, platform) {
  if (!project || !PLATFORMS.includes(platform)) return '';
  const ref = referenceOf(project.passage);
  const own = project.writing?.[platform] || {};
  const approvedTranslation = String(own.translation || '').trim() && String(own.translationSource || '').trim()
    ? `\nApproved translation already on file (you may repeat it verbatim with its source, nothing else): "${clip(own.translation, 400)}" — source: ${clip(own.translationSource, 80)}.` : '';
  return [
    'You are the Writing House assistant for an Islamic Qur’an recitation channel.',
    `Project: ${clip(project.title, 120)}`,
    `Exact verse reference (must appear verbatim in every caption): ${ref}`,
    `Reciter: ${clip(project.source?.reciter, 80) || '(not recorded)'}`,
    `Attribution to credit: ${clip(project.source?.attribution, 160) || '(not recorded)'}`,
    '',
    `Write up to 3 short caption options for ${platform} (limit ${TEXT_LIMITS[platform]} characters including hashtags, at most ${MAX_HASHTAGS[platform]} hashtags).`,
    'Strict rules:',
    `- Every caption must contain the exact text "${ref}" exactly as written.`,
    '- Do NOT write any Arabic script, Qur’anic text, transliteration of verses, or a translation of the verses. Never quote the Qur’an.',
    '- Do not invent reciters, sources, URLs, hashtags about other verses, or any verse reference other than the one above.',
    '- You may add a short reflective sentence in English, the reciter credit and a few relevant hashtags.', approvedTranslation,
    '- If you cannot follow the rules, return {"captions":[]} instead.',
    'Return ONLY JSON in this shape: {"captions":[{"caption":"...","translation":"","translationSource":""}]}',
  ].filter(Boolean).join('\n');
}

export function buildQcPrompt(project) {
  if (!project) return '';
  const ref = referenceOf(project.passage);
  const a = project.production?.asset || null;
  const auto = runAutoQc(project);
  const facts = [
    `Title: ${clip(project.title, 120)}`,
    `Reference: ${ref}`,
    `Passage confirmed: ${project.passage?.approved ? 'yes' : 'no'}`,
    `Source: ${clip(project.source?.url, 200)}`,
    `Reciter: ${clip(project.source?.reciter, 80) || '(not recorded)'}`,
    `Attribution: ${clip(project.source?.attribution, 160) || '(not recorded)'}`,
    `Permission: ${project.source?.permission || 'pending'}${project.source?.permissionNote ? ` — ${clip(project.source.permissionNote, 160)}` : ''}`,
    a ? `Asset: ${a.mimeType}, ${a.width}×${a.height}, ${a.durationSec}s, ${a.bytes} bytes, audio: ${a.hasAudio === false ? 'no' : 'yes'}, preset: ${a.preset || 'n/a'}, media: ${a.mediaId || 'n/a'}${a.startSec ? `, start: ${a.startSec}s` : ''}, sourceRef: ${clip(a.sourceRef, 160)}` : 'Asset: none attached',
    ...PLATFORMS.map(pf => {
      const d = project.writing?.[pf] || {};
      const cap = String(d.caption || '').trim();
      if (!cap) return `${pf} caption: (none)`;
      return `${pf} caption: "${clip(cap, 500)}"${d.translation ? ` | translation: "${clip(d.translation, 200)}" (source: ${clip(d.translationSource || 'MISSING', 80)})` : ''}`;
    }),
    'Automatic checks: ' + auto.checks.map(c => `${c.id}=${c.pass ? 'pass' : 'fail'}${c.detail ? ` (${clip(c.detail, 120)})` : ''}`).join('; '),
  ];
  const items = QC_ITEMS.filter(i => i.manual).map(i => `- id: ${i.id} — ${i.label}`);
  return [
    'You are the Quality Control House reviewer for an Islamic Qur’an recitation channel. You give a second opinion only; a human decides.',
    'Project facts:',
    ...facts.map(f => `- ${f}`),
    '',
    'Review each checklist item below against the facts above. Answer every item with:',
    '- verdict "pass" only when the facts clearly show it;',
    '- verdict "fail" when the facts show a problem;',
    '- verdict "unclear" whenever you cannot verify it from text alone (for example audio clarity or video artefacts need a human).',
    'Checklist items:',
    ...items,
    '',
    'Do not invent facts. Do not use any tool. Return ONLY JSON: {"items":[{"id":"<item id>","verdict":"pass|fail|unclear","note":"short reason"}]}',
  ].join('\n');
}

export function buildDiscoveryPrompt(query = '') {
  const q = clip(query, 200);
  return [
    'You are the Discovery House assistant for an Islamic Qur’an recitation channel.',
    q ? `The user is looking for: ${q}` : 'The user is looking for Qur’an recitation audio or video sources.',
    'Suggest up to 6 real, publicly reachable direct audio/video file links (ending .mp3, .mp4, .m4a, .wav, .ogg, .webm) of Qur’an recitations.',
    'Strict rules:',
    '- NEVER invent a URL, reciter, title or verse range. Only include a candidate if you are confident the link and attribution are real; return fewer if unsure.',
    '- Do not claim or imply that permission exists — only the user decides permission.',
    '- surah is 1–114, ayahFrom/ayahTo must be real ayah numbers for that surah; if unknown, leave them out.',
    'Return ONLY JSON: {"candidates":[{"title":"...","reciter":"...","url":"https://...","surah":55,"ayahFrom":1,"ayahTo":13,"attribution":"...","note":"why you suggest it"}]}',
  ].join('\n');
}

// ── JSON extraction ──────────────────────────────────────────────────────────
// Models often wrap JSON in prose or code fences. Find the first balanced JSON
// object (string-aware) and parse it; anything else is an honest parse error.
export function extractJson(text) {
  const s = String(text || '').replace(/```(?:json)?/gi, '').trim();
  const start = s.indexOf('{');
  if (start < 0) return { ok: false, error: 'The reply did not contain a JSON object.' };
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return { ok: true, value: JSON.parse(s.slice(start, i + 1)) }; }
        catch { return { ok: false, error: 'The JSON in the reply could not be parsed.' }; }
      }
    }
  }
  return { ok: false, error: 'The JSON in the reply was incomplete.' };
}

// ── caption validation ───────────────────────────────────────────────────────
const OTHER_REF_RE = /\b(\d{1,3})\s*:\s*(\d{1,3})\b/g;

// Is this single caption acceptable for the project's confirmed passage?
// Deliberately strict: agents cannot write Arabic, cite other verses or add a
// translation without naming its source.
export function validateCaptionDraft(project, platform, draft) {
  const errors = [];
  if (!project) return { ok: false, errors: ['Unknown project.'] };
  if (!PLATFORMS.includes(platform)) return { ok: false, errors: ['Unknown platform.'] };
  const ref = referenceOf(project.passage);
  const pv = validatePassage(project.passage);
  if (!pv.ok) return { ok: false, errors: ['The project passage is not valid yet.'] };
  const caption = String(draft?.caption || '').trim();
  if (!caption) return { ok: false, errors: ['The caption is empty.'] };
  if (caption.length > TEXT_LIMITS[platform]) errors.push(`The caption is ${caption.length} chars (limit ${TEXT_LIMITS[platform]}).`);
  if (!caption.includes(ref)) errors.push(`The caption must include the exact reference “${ref}”.`);
  const tags = parseHashtags(caption);
  if (tags.length > MAX_HASHTAGS[platform]) errors.push(`${tags.length} hashtags (limit ${MAX_HASHTAGS[platform]}).`);
  if (ARABIC_RE.test(caption)) errors.push('The caption contains Arabic script — agents must not write Arabic; paste trusted copy yourself.');
  // Any verse reference in the caption must belong to this project's passage.
  for (const m of caption.matchAll(OTHER_REF_RE)) {
    const surah = Number(m[1]), ayah = Number(m[2]);
    if (surah !== project.passage.surah || ayah < project.passage.ayahFrom || ayah > project.passage.ayahTo) {
      errors.push(`The caption mentions another verse reference (${surah}:${ayah}).`);
    }
  }
  // Any other surah name must not appear (check after hiding the project's own name).
  const own = surahName(project.passage.surah) || '';
  let rest = caption;
  if (own) rest = rest.split(own).join(' ');
  for (const name of [...SURAH_NAMES].sort((a, b) => b.length - a.length)) {
    if (name !== own && rest.includes(name)) { errors.push(`The caption mentions another surah (“${name}”).`); break; }
  }
  const tr = String(draft?.translation || '').trim();
  const trSrc = String(draft?.translationSource || '').trim();
  if (tr) {
    if (tr.length > 600) errors.push('The translation is too long (limit 600 chars).');
    if (ARABIC_RE.test(tr)) errors.push('The translation contains Arabic script — agents must not write Arabic.');
    if (!trSrc) errors.push('A translation needs its named source (e.g. “Sahih International”).');
    else if (trSrc.length > 80) errors.push('The translation source name is too long.');
  }
  return { ok: errors.length === 0, errors };
}

export function parseCaptionProposal(text, { project, platform }) {
  if (!project || !PLATFORMS.includes(platform)) return { ok: false, errors: ['Unknown project or platform.'], items: [], rejected: [] };
  const js = extractJson(text);
  if (!js.ok) return { ok: false, errors: [js.error], items: [], rejected: [] };
  const list = Array.isArray(js.value?.captions) ? js.value.captions : null;
  if (!list) return { ok: false, errors: ['The reply JSON has no "captions" list.'], items: [], rejected: [] };
  const items = [], rejected = [];
  list.slice(0, MAX_CAPTIONS).forEach((raw) => {
    const draft = {
      caption: String(raw?.caption || '').trim().slice(0, 4000),
      translation: String(raw?.translation || '').trim().slice(0, 800),
      translationSource: String(raw?.translationSource || '').trim().slice(0, 120),
    };
    const v = validateCaptionDraft(project, platform, draft);
    if (v.ok) items.push({ index: items.length, ...draft });
    else rejected.push({ caption: clip(draft.caption, 160), reasons: v.errors });
  });
  const errors = [];
  if (!items.length) errors.push(list.length ? 'None of the agent’s captions passed the writing rules.' : 'The agent returned no captions.');
  return { ok: items.length > 0, items, rejected, errors };
}

// ── QC review parsing ────────────────────────────────────────────────────────
export function parseQcReview(text, project) {
  if (!project) return { ok: false, errors: ['Unknown project.'], items: [], missing: [] };
  const js = extractJson(text);
  if (!js.ok) return { ok: false, errors: [js.error], items: [], missing: [] };
  const list = Array.isArray(js.value?.items) ? js.value.items : null;
  if (!list) return { ok: false, errors: ['The reply JSON has no "items" list.'], items: [], missing: [] };
  const known = new Map(QC_ITEMS.filter(i => i.manual).map(i => [i.id, i]));
  const seen = new Set();
  const items = [];
  for (const raw of list) {
    const id = String(raw?.id || '');
    if (!known.has(id) || seen.has(id)) continue;
    const verdict = VERDICTS.includes(raw?.verdict) ? raw.verdict : 'unclear';
    seen.add(id);
    items.push({ id, label: known.get(id).label, verdict, note: clip(raw?.note, 240), accepted: false });
  }
  const missing = [...known.keys()].filter(id => !seen.has(id));
  const errors = items.length ? [] : ['The agent did not answer any known checklist item.'];
  return { ok: items.length > 0, items, missing, errors };
}

// ── discovery candidates parsing ─────────────────────────────────────────────
export function parseDiscoveryCandidates(text) {
  const js = extractJson(text);
  if (!js.ok) return { ok: false, errors: [js.error], items: [], rejected: [] };
  const list = Array.isArray(js.value?.candidates) ? js.value.candidates : null;
  if (!list) return { ok: false, errors: ['The reply JSON has no "candidates" list.'], items: [], rejected: [] };
  const items = [], rejected = [];
  list.slice(0, 8).forEach((raw) => {
    const candidate = {
      title: clip(raw?.title, 120), reciter: clip(raw?.reciter, 80), url: String(raw?.url || '').trim(),
      surah: Number(raw?.surah), ayahFrom: Number(raw?.ayahFrom), ayahTo: Number(raw?.ayahTo ?? raw?.ayahFrom),
      attribution: clip(raw?.attribution, 160), note: clip(raw?.note, 200),
    };
    // Permission is never inferred from a suggestion: it starts pending.
    const v = validateSource({ ...candidate, permission: 'pending', permissionNote: '' });
    if (v.ok) items.push({ index: items.length, ...candidate });
    else rejected.push({ title: candidate.title || '(no title)', url: clip(candidate.url, 120), reasons: v.errors });
  });
  return { ok: items.length > 0, items: items.slice(0, MAX_CANDIDATES), rejected, errors: items.length ? [] : ['No valid candidate sources were found in the reply.'] };
}

// ── proposal records ─────────────────────────────────────────────────────────
export function makeProposal({ kind, agent, model, simulated, raw, parsed, platform = null }) {
  if (!AGENT_KINDS.includes(kind)) return null;
  const m = model && typeof model === 'object' ? model : null;
  return {
    id: uid('prop'), kind, at: nowIso(),
    agentId: String(agent?.id || ''), agentName: String(agent?.name || 'Agent'),
    model: m ? { provider: String(m.provider || ''), modelId: String(m.modelId || ''), name: String(m.name || m.modelId || '') } : null,
    simulated: !!simulated,
    platform: platform || null,
    raw: String(raw || '').slice(0, MAX_RAW_CHARS),
    items: Array.isArray(parsed?.items) ? parsed.items.slice(0, 8) : [],
    rejected: Array.isArray(parsed?.rejected) ? parsed.rejected.slice(0, 8) : [],
    missing: Array.isArray(parsed?.missing) ? parsed.missing.slice(0, 12) : [],
    errors: Array.isArray(parsed?.errors) ? parsed.errors.slice(0, 4) : [],
    status: 'pending', // pending | applied | rejected
  };
}

function withProject(state, projectId, fn) {
  const p = (state?.projects || []).find(x => x.id === projectId);
  if (!p) return { ok: false, errors: ['Unknown project.'], state };
  const next = fn(p);
  if (next.errors) return { ok: false, errors: next.errors, state };
  const projects = (state.projects || []).map(x => x.id === projectId ? next.project : x);
  const history = next.event ? [{ id: uid('h'), at: nowIso(), kind: next.event.kind, text: next.event.text }, ...(state.history || [])].slice(0, 120) : state.history;
  return { ok: true, state: { ...state, projects, history }, project: next.project };
}

// ── state transitions ────────────────────────────────────────────────────────
export function addProjectProposal(state, projectId, proposal) {
  if (!proposal || !AGENT_KINDS.includes(proposal.kind) || proposal.kind === 'discovery_research') return { ok: false, errors: ['Unknown proposal.'], state };
  return withProject(state, projectId, (p) => {
    const list = [proposal, ...(p.agentProposals || [])].slice(0, MAX_PROPOSALS);
    return {
      project: { ...p, agentProposals: list, history: [{ at: nowIso(), kind: 'agent', text: `${proposal.agentName} offered ${proposal.kind === 'caption_draft' ? `captions for ${proposal.platform}` : 'a QC review'} (${proposal.items.length} item${proposal.items.length === 1 ? '' : 's'}${proposal.simulated ? ', simulated' : ''}).` }, ...(p.history || [])].slice(0, 60) },
      event: { kind: 'agent', text: `${p.taskId}: agent proposal from ${proposal.agentName} awaiting your review.` },
    };
  });
}

export function applyCaptionProposal(state, projectId, proposalId, itemIndex) {
  return withProject(state, projectId, (p) => {
    if (p.approval?.status === 'approved') return { errors: ['This project is already approved — writing is locked.'] };
    const prop = (p.agentProposals || []).find(x => x.id === proposalId);
    if (!prop) return { errors: ['Unknown proposal.'] };
    if (prop.kind !== 'caption_draft') return { errors: ['This proposal is not a caption draft.'] };
    if (prop.status !== 'pending') return { errors: ['This proposal was already handled.'] };
    const platform = prop.platform;
    const item = (prop.items || [])[Number(itemIndex)];
    if (!item || !PLATFORMS.includes(platform)) return { errors: ['Pick one of the proposed captions.'] };
    const v = validateCaptionDraft(p, platform, item);
    if (!v.ok) return { errors: v.errors };
    const prev = p.writing?.[platform] || {};
    const draft = {
      ...prev,
      caption: item.caption, translation: item.translation || '', translationSource: item.translationSource || '',
      arabicSource: '', reference: referenceOf(p.passage), status: 'draft',
      draftedBy: { agentId: prop.agentId, agentName: prop.agentName, model: prop.model, simulated: prop.simulated, at: nowIso(), proposalId: prop.id },
    };
    const proposals = p.agentProposals.map(x => x.id === proposalId ? { ...x, status: 'applied', appliedItem: Number(itemIndex), appliedAt: nowIso() } : x);
    const writing = { ...p.writing, [platform]: draft };
    const candidate = { ...p, writing };
    const w = checkWriting(candidate);
    if (!w.ok && w.platforms.includes(platform)) {
      const own = w.errors.filter(e => e.startsWith(`${platform}:`));
      if (own.length) return { errors: own };
    }
    return {
      project: { ...p, writing, agentProposals: proposals, history: [{ at: nowIso(), kind: 'writing', text: `Applied ${prop.agentName}’s caption for ${platform}.` }, ...(p.history || [])].slice(0, 60) },
      event: { kind: 'writing', text: `${p.taskId}: caption for ${platform} drafted by ${prop.agentName}.` },
    };
  });
}

export function rejectProposal(state, projectId, proposalId) {
  return withProject(state, projectId, (p) => {
    const prop = (p.agentProposals || []).find(x => x.id === proposalId);
    if (!prop) return { errors: ['Unknown proposal.'] };
    const proposals = p.agentProposals.map(x => x.id === proposalId ? { ...x, status: 'rejected', rejectedAt: nowIso() } : x);
    return { project: { ...p, agentProposals: proposals, history: [{ at: nowIso(), kind: 'agent', text: `Dismissed ${prop.agentName}’s ${prop.kind === 'caption_draft' ? 'caption draft' : 'QC review'}.` }, ...(p.history || [])].slice(0, 60) } };
  });
}

// Ticking a manual QC item based on an agent review. The verdict must be
// "pass"; the item records the agent's note and who said it so the answer
// behind the tick stays visible in the project record.
export function acceptQcItem(state, projectId, proposalId, itemId) {
  return withProject(state, projectId, (p) => {
    if (p.approval?.status === 'approved') return { errors: ['This project is already approved — quality control is locked.'] };
    const prop = (p.agentProposals || []).find(x => x.id === proposalId);
    if (!prop || prop.kind !== 'qc_review') return { errors: ['Unknown QC review.'] };
    const item = (prop.items || []).find(x => x.id === itemId);
    if (!item) return { errors: ['The agent did not answer that checklist item.'] };
    if (item.verdict !== 'pass') return { errors: [`${prop.agentName} did not mark this item as pass (verdict: ${item.verdict}).`] };
    const qc = p.qc || {};
    const manual = { ...(qc.manual || {}), [itemId]: true };
    const manualSource = {
      ...(qc.manualSource || {}),
      [itemId]: { from: 'agent', agentId: prop.agentId, agentName: prop.agentName, model: prop.model, simulated: prop.simulated, verdict: item.verdict, note: item.note, at: nowIso(), acceptedBy: 'user' },
    };
    const proposals = p.agentProposals.map(x => x.id !== proposalId ? x : {
      ...x, items: x.items.map(it => it.id === itemId ? { ...it, accepted: true } : it),
      status: x.items.some(it => it.accepted || it.id === itemId) ? 'applied' : x.status,
    });
    return {
      project: { ...p, qc: { ...qc, manual, manualSource }, agentProposals: proposals, history: [{ at: nowIso(), kind: 'qc', text: `Accepted ${prop.agentName}’s answer for “${item.label}”.` }, ...(p.history || [])].slice(0, 60) },
      event: { kind: 'qc', text: `${p.taskId}: QC item “${item.label}” confirmed by you from ${prop.agentName}’s review.` },
    };
  });
}

// Discovery candidates live at channel level (no project yet). They are only
// suggestions; opening a project still goes through newProject() and permission
// always starts as pending.
export function addDiscoveryProposal(state, proposal) {
  if (!proposal || proposal.kind !== 'discovery_research') return { ok: false, errors: ['Unknown proposal.'], state };
  const list = [proposal, ...(state.discoverySuggestions || [])].slice(0, MAX_DISCOVERY);
  return { ok: true, state: { ...state, discoverySuggestions: list, history: [{ id: uid('h'), at: nowIso(), kind: 'agent', text: `${proposal.agentName} suggested ${proposal.items.length} candidate source${proposal.items.length === 1 ? '' : 's'} (unverified).` }, ...(state.history || [])].slice(0, 120) } };
}

export function dismissDiscoveryProposal(state, proposalId) {
  const list = (state.discoverySuggestions || []).filter(x => x.id !== proposalId);
  return { ...state, discoverySuggestions: list };
}

export function markDiscoveryCandidateUsed(state, proposalId, candidateIndex, projectId) {
  const list = (state.discoverySuggestions || []).map(x => x.id !== proposalId ? x : {
    ...x, status: 'used', items: x.items.map((it, i) => i === Number(candidateIndex) ? { ...it, usedProjectId: projectId } : it),
  });
  return { ...state, discoverySuggestions: list };
}
