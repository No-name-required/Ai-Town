// Phase 4 Stage 3 tests — writing / QC / discovery agents.
//   node scripts/phase4-stage3-tests.mjs
// Pure checks only: prompt building, strict reply parsing (no fabricated
// Arabic, references, translations or sources), proposal state transitions and
// state normalisation. No network, no model calls, no posting.
import assert from 'node:assert/strict';
import * as C from '../src/channel.js';
import * as A from '../src/channel-agents.js';
import { runAgentTask, makeMockAgentCallChat } from '../src/agent-runtime.js';

let passed = 0, failed = 0;
const failures = [];
function t(name, fn) {
  try { fn(); passed++; }
  catch (e) { failed++; failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name} — ${e.message}`); }
}
async function ta(name, fn) {
  try { await fn(); passed++; }
  catch (e) { failed++; failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name} — ${e.message}`); }
}

const goodSource = { title: 'Ar-Rahman opening', reciter: 'Test Reciter', url: 'https://media.example.org/rahman.mp4', surah: 55, ayahFrom: 1, ayahTo: 13, permission: 'allowed', permissionNote: 'Written permission from the reciter 2027-01-01', attribution: 'Reciter: Test Reciter' };
function readyProject() {
  let st = C.emptyChannelState();
  const r = C.newProject(st, { title: 'Ar-Rahman clip', source: goodSource });
  assert.equal(r.ok, true, (r.errors || []).join());
  st = r.state;
  const id = r.project.id;
  st = C.setSourcePermission(st, r.project.source.id, 'allowed', goodSource.permissionNote);
  const cp = C.confirmPassage(st, id, { surah: 55, ayahFrom: 1, ayahTo: 13 });
  assert.equal(cp.ok, true, (cp.errors || []).join());
  st = cp.state;
  return { state: st, id, project: st.projects.find(p => p.id === id) };
}
const agent = { id: 'ag-1', name: 'Amina', model: { provider: 'openrouter', modelId: 'm-1', name: 'Model One' } };

// ── 1. prompts carry the exact reference and the no-fabrication rules ────────
t('caption prompt names the exact reference, platform limits and forbids Arabic', () => {
  const { project } = readyProject();
  const prompt = A.buildCaptionPrompt(project, 'pinterest');
  assert.match(prompt, /Ar-Rahman 55:1–13/);
  assert.match(prompt, /limit 500 characters/);
  assert.match(prompt, /at most 8 hashtags/);
  assert.match(prompt, /Do NOT write any Arabic script/);
  assert.match(prompt, /Return ONLY JSON/);
  assert.equal(A.buildCaptionPrompt(project, 'facebook'), '');
  assert.equal(A.buildCaptionPrompt(null, 'instagram'), '');
});

t('qc prompt includes the project facts and every manual checklist item', () => {
  const { project } = readyProject();
  const prompt = A.buildQcPrompt(project);
  assert.match(prompt, /Ar-Rahman 55:1–13/);
  assert.match(prompt, /Test Reciter/);
  assert.match(prompt, /permission: allowed/i);
  assert.match(prompt, /verdict "unclear"/);
  for (const item of C.QC_ITEMS.filter(i => i.manual)) assert.ok(prompt.includes(`id: ${item.id}`), item.id);
});

t('discovery prompt forbids invented links and leaves permission to the user', () => {
  const prompt = A.buildDiscoveryPrompt('Ar-Rahman short clip');
  assert.match(prompt, /NEVER invent a URL/);
  assert.match(prompt, /only the user decides permission/);
  assert.match(prompt, /Ar-Rahman short clip/);
  assert.ok(A.buildDiscoveryPrompt().includes('looking for Qur’an recitation'));
});

// ── 2. JSON extraction ───────────────────────────────────────────────────────
t('extractJson reads JSON inside prose and code fences, and reports bad JSON', () => {
  assert.deepEqual(A.extractJson('Here you go:\n```json\n{"a":1}\n```\nDone.').value, { a: 1 });
  assert.equal(A.extractJson('{"a":"brace } inside"}').value.a, 'brace } inside');
  assert.equal(A.extractJson('no json here').ok, false);
  assert.equal(A.extractJson('{"a":1').ok, false);
  assert.equal(A.extractJson('{oops}').ok, false);
});

// ── 3. caption parsing is strict ─────────────────────────────────────────────
t('parseCaptionProposal accepts a clean reply and reports index numbers', () => {
  const { project } = readyProject();
  const reply = '```json\n{"captions":[{"caption":"A moment with Surah Ar-Rahman (Ar-Rahman 55:1–13), recited by Test Reciter. #quran #rahman","translation":"","translationSource":""}]}\n```';
  const p = A.parseCaptionProposal(reply, { project, platform: 'instagram' });
  assert.equal(p.ok, true, (p.errors || []).join());
  assert.equal(p.items.length, 1);
  assert.equal(p.items[0].index, 0);
  assert.match(p.items[0].caption, /Ar-Rahman 55:1–13/);
  assert.equal(p.rejected.length, 0);
});

t('parseCaptionProposal rejects Arabic script, missing reference, wrong verse, other surah, long text, extra hashtags', () => {
  const { project } = readyProject();
  const bad = {
    captions: [
      { caption: 'بِسْمِ اللَّهِ Ar-Rahman 55:1–13' },                              // Arabic
      { caption: 'A beautiful recitation with no reference at all #quran' },      // missing exact reference
      { caption: 'Ar-Rahman 55:1–13 — also see Al-Baqarah 2:255' },              // another verse reference
      { caption: 'Ar-Rahman 55:1–13 — also Surah Al-Kahf is beautiful' },        // another surah name
      { caption: 'Ar-Rahman 55:1–13 ' + 'x'.repeat(500) },                        // over the pinterest limit
    ],
  };
  const p = A.parseCaptionProposal(JSON.stringify(bad), { project, platform: 'pinterest' });
  assert.equal(p.ok, false);
  assert.equal(p.items.length, 0);
  assert.equal(p.rejected.length, 5);
  assert.ok(p.rejected[0].reasons.some(r => /Arabic/.test(r)));
  assert.ok(p.rejected[1].reasons.some(r => /exact reference/.test(r)));
  assert.ok(p.rejected[2].reasons.some(r => /another verse reference/.test(r)));
  assert.ok(p.rejected[3].reasons.some(r => /another surah/.test(r)));
  assert.ok(p.rejected[4].reasons.some(r => /limit 500/.test(r)));
  // too many hashtags for the platform
  const tags = A.parseCaptionProposal(JSON.stringify({ captions: [{ caption: 'Ar-Rahman 55:1–13 ' + Array.from({ length: 9 }, (_, i) => `#tag${i}`).join(' ') }] }), { project, platform: 'pinterest' });
  assert.equal(tags.ok, false);
  assert.ok(tags.rejected[0].reasons.some(r => /hashtags/.test(r)));
  // only the first MAX_CAPTIONS entries of a long reply are read
  const many = A.parseCaptionProposal(JSON.stringify({ captions: Array.from({ length: 9 }, () => ({ caption: 'Ar-Rahman 55:1–13 #quran' })) }), { project, platform: 'instagram' });
  assert.equal(many.items.length, A.MAX_CAPTIONS);
  assert.equal(many.rejected.length, 0);
});

t('parseCaptionProposal keeps good captions and separates bad ones in the same reply', () => {
  const { project } = readyProject();
  const reply = JSON.stringify({ captions: [
    { caption: 'Ar-Rahman 55:1–13 — recited by Test Reciter. #quran' },
    { caption: 'Ar-Rahman 55:1–13 with إِنَّا Arabic' },
  ] });
  const p = A.parseCaptionProposal(reply, { project, platform: 'tiktok' });
  assert.equal(p.ok, true);
  assert.equal(p.items.length, 1);
  assert.equal(p.rejected.length, 1);
  assert.match(p.items[0].caption, /Test Reciter/);
});

t('translation needs a named source and may not contain Arabic', () => {
  const { project } = readyProject();
  const noSource = JSON.stringify({ captions: [{ caption: 'Ar-Rahman 55:1–13', translation: 'The Most Merciful', translationSource: '' }] });
  const p1 = A.parseCaptionProposal(noSource, { project, platform: 'instagram' });
  assert.equal(p1.ok, false);
  assert.ok(p1.rejected[0].reasons.some(r => /named source/.test(r)));
  const arabicTr = JSON.stringify({ captions: [{ caption: 'Ar-Rahman 55:1–13', translation: 'الرحمن', translationSource: 'Sahih International' }] });
  const p2 = A.parseCaptionProposal(arabicTr, { project, platform: 'instagram' });
  assert.equal(p2.ok, false);
  const good = JSON.stringify({ captions: [{ caption: 'Ar-Rahman 55:1–13', translation: 'The Most Merciful', translationSource: 'Sahih International' }] });
  const p3 = A.parseCaptionProposal(good, { project, platform: 'instagram' });
  assert.equal(p3.ok, true, (p3.errors || []).join());
  assert.equal(p3.items[0].translationSource, 'Sahih International');
});

t('own surah name does not trip the other-surah check (An-Nas vs An-Nasr)', () => {
  let st = C.emptyChannelState();
  const r = C.newProject(st, { title: 'An-Nasr', source: { ...goodSource, surah: 110, ayahFrom: 1, ayahTo: 3, title: 'An-Nasr' } });
  const cp = C.confirmPassage(r.state, r.project.id, { surah: 110, ayahFrom: 1, ayahTo: 3 });
  const project = cp.state.projects.find(p => p.id === r.project.id);
  const v = A.validateCaptionDraft(project, 'instagram', { caption: 'Surah An-Nasr (An-Nasr 110:1–3) — victory. #quran' });
  assert.equal(v.ok, true, (v.errors || []).join());
});

// ── 4. applying a caption proposal ───────────────────────────────────────────
t('applyCaptionProposal writes a draft with provenance and clears checkWriting', () => {
  let { state, id, project } = readyProject();
  const parsed = A.parseCaptionProposal(JSON.stringify({ captions: [{ caption: 'Ar-Rahman 55:1–13 — recited by Test Reciter. #quran', translation: '', translationSource: '' }] }), { project, platform: 'instagram' });
  const prop = A.makeProposal({ kind: 'caption_draft', agent, model: agent.model, simulated: false, raw: 'raw reply', parsed, platform: 'instagram' });
  let r = A.addProjectProposal(state, id, prop);
  assert.equal(r.ok, true, (r.errors || []).join());
  state = r.state;
  assert.equal(state.projects[0].agentProposals.length, 1);
  assert.equal(state.projects[0].writing.instagram.caption, '');
  r = A.applyCaptionProposal(state, id, prop.id, 0);
  assert.equal(r.ok, true, (r.errors || []).join());
  const p = r.state.projects[0];
  assert.equal(p.writing.instagram.caption, 'Ar-Rahman 55:1–13 — recited by Test Reciter. #quran');
  assert.equal(p.writing.instagram.status, 'draft');
  assert.equal(p.writing.instagram.draftedBy.agentName, 'Amina');
  assert.equal(p.writing.instagram.draftedBy.simulated, false);
  assert.equal(p.agentProposals[0].status, 'applied');
  assert.equal(p.agentProposals[0].appliedItem, 0);
  assert.equal(C.checkWriting(p).ok, true);
  // a handled proposal cannot be applied twice
  const again = A.applyCaptionProposal(r.state, id, prop.id, 0);
  assert.equal(again.ok, false);
});

t('applyCaptionProposal refuses approved projects and bad item numbers', () => {
  let { state, id, project } = readyProject();
  const parsed = A.parseCaptionProposal(JSON.stringify({ captions: [{ caption: 'Ar-Rahman 55:1–13 #quran' }] }), { project, platform: 'instagram' });
  const prop = A.makeProposal({ kind: 'caption_draft', agent, model: null, simulated: true, raw: 'r', parsed, platform: 'instagram' });
  state = A.addProjectProposal(state, id, prop).state;
  assert.equal(A.applyCaptionProposal(state, id, prop.id, 5).ok, false);
  const locked = { ...state, projects: state.projects.map(x => x.id === id ? { ...x, approval: { ...x.approval, status: 'approved' } } : x) };
  const r = A.applyCaptionProposal(locked, id, prop.id, 0);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /approved/);
});

t('rejectProposal marks a proposal rejected and leaves the writing untouched', () => {
  let { state, id, project } = readyProject();
  const parsed = A.parseCaptionProposal(JSON.stringify({ captions: [{ caption: 'Ar-Rahman 55:1–13 #quran' }] }), { project, platform: 'instagram' });
  const prop = A.makeProposal({ kind: 'caption_draft', agent, model: null, simulated: false, raw: 'r', parsed, platform: 'instagram' });
  state = A.addProjectProposal(state, id, prop).state;
  const r = A.rejectProposal(state, id, prop.id);
  assert.equal(r.ok, true);
  assert.equal(r.state.projects[0].agentProposals[0].status, 'rejected');
  assert.equal(r.state.projects[0].writing.instagram.caption, '');
  assert.equal(A.applyCaptionProposal(r.state, id, prop.id, 0).ok, false);
});

// ── 5. QC review parsing and accepting ───────────────────────────────────────
t('parseQcReview keeps known ids only, clamps notes, lists missing items', () => {
  const { project } = readyProject();
  const reply = JSON.stringify({ items: [
    { id: 'recitation', verdict: 'pass', note: 'Source URL and reciter match the project record.' },
    { id: 'audio', verdict: 'unclear', note: 'Cannot hear the audio from text.' },
    { id: 'made_up_item', verdict: 'pass', note: 'should be dropped' },
    { id: 'recitation', verdict: 'fail', note: 'duplicate should be ignored' },
    { id: 'caption', verdict: 'maybe', note: 'x'.repeat(400) },
  ] });
  const parsed = A.parseQcReview(reply, project);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.items.length, 3);
  assert.equal(parsed.items[0].verdict, 'pass');
  assert.equal(parsed.items[1].verdict, 'unclear');
  assert.equal(parsed.items[2].verdict, 'unclear'); // unknown verdict normalized
  assert.ok(parsed.items[2].note.length <= 241);
  assert.ok(parsed.missing.includes('video'));
  assert.ok(!parsed.items.some(i => i.id === 'made_up_item'));
});

t('acceptQcItem ticks a pass verdict with provenance and refuses fail/unclear', () => {
  let { state, id, project } = readyProject();
  const parsed = A.parseQcReview(JSON.stringify({ items: [
    { id: 'recitation', verdict: 'pass', note: 'Matches the source record.' },
    { id: 'audio', verdict: 'unclear', note: 'Cannot verify audio.' },
    { id: 'video', verdict: 'fail', note: 'Looks blurry.' },
  ] }), project);
  const prop = A.makeProposal({ kind: 'qc_review', agent, model: agent.model, simulated: false, raw: 'r', parsed });
  state = A.addProjectProposal(state, id, prop).state;
  const bad = A.acceptQcItem(state, id, prop.id, 'audio');
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(' '), /unclear/);
  assert.equal(A.acceptQcItem(state, id, prop.id, 'video').ok, false);
  assert.equal(A.acceptQcItem(state, id, prop.id, 'attribution').ok, false); // unanswered
  const r = A.acceptQcItem(state, id, prop.id, 'recitation');
  assert.equal(r.ok, true, (r.errors || []).join());
  const p = r.state.projects[0];
  assert.equal(p.qc.manual.recitation, true);
  assert.equal(p.qc.manualSource.recitation.from, 'agent');
  assert.equal(p.qc.manualSource.recitation.agentName, 'Amina');
  assert.equal(p.qc.manualSource.recitation.verdict, 'pass');
  assert.match(p.qc.manualSource.recitation.note, /Matches/);
  assert.equal(p.qc.manualSource.recitation.acceptedBy, 'user');
  assert.equal(p.agentProposals[0].items.find(i => i.id === 'recitation').accepted, true);
  assert.equal(p.agentProposals[0].status, 'applied');
  // ticking manually still works and the agent provenance is untouched
  const manual = C.setQcManual(r.state, id, 'caption', true);
  assert.equal(manual.projects[0].qc.manual.caption, true);
  assert.equal(manual.projects[0].qc.manualSource.recitation.from, 'agent');
});

t('acceptQcItem refuses an approved project', () => {
  let { state, id, project } = readyProject();
  const parsed = A.parseQcReview(JSON.stringify({ items: [{ id: 'recitation', verdict: 'pass', note: 'ok' }] }), project);
  const prop = A.makeProposal({ kind: 'qc_review', agent, model: null, simulated: true, raw: 'r', parsed });
  state = A.addProjectProposal(state, id, prop).state;
  const locked = { ...state, projects: state.projects.map(x => x.id === id ? { ...x, approval: { ...x.approval, status: 'approved' } } : x) };
  assert.equal(A.acceptQcItem(locked, id, prop.id, 'recitation').ok, false);
});

// ── 6. discovery candidates ──────────────────────────────────────────────────
t('parseDiscoveryCandidates validates links and references, permission always pending', () => {
  const reply = JSON.stringify({ candidates: [
    { title: 'Ar-Rahman 1–13', reciter: 'Test Reciter', url: 'https://media.example.org/rahman.mp4', surah: 55, ayahFrom: 1, ayahTo: 13, attribution: 'Reciter: Test Reciter', note: 'matches the request' },
    { title: 'Insecure', reciter: 'X', url: 'http://media.example.org/a.mp4', surah: 1, ayahFrom: 1, ayahTo: 7 },
    { title: 'Bad ayah', reciter: 'X', url: 'https://media.example.org/b.mp4', surah: 55, ayahFrom: 1, ayahTo: 99 },
    { title: 'No reciter', url: 'https://media.example.org/c.mp4', surah: 1, ayahFrom: 1, ayahTo: 7 },
    { title: 'Not media', reciter: 'X', url: 'https://example.org/page', surah: 1, ayahFrom: 1, ayahTo: 7 },
  ] });
  const parsed = A.parseDiscoveryCandidates(reply);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.rejected.length, 4);
  assert.equal(parsed.items[0].reciter, 'Test Reciter');
  assert.equal(parsed.rejected[0].reasons.some(r => /https/.test(r)), true);
  assert.ok(parsed.rejected[1].reasons.some(r => /99|ayahs/.test(r)));
  assert.ok(parsed.rejected[2].reasons.some(r => /Reciter/.test(r)));
});

t('discovery suggestions are channel-level, can be dismissed and opened as pending projects', () => {
  let state = C.emptyChannelState();
  const parsed = A.parseDiscoveryCandidates(JSON.stringify({ candidates: [{ title: 'Ar-Rahman 1–13', reciter: 'Test Reciter', url: 'https://media.example.org/rahman.mp4', surah: 55, ayahFrom: 1, ayahTo: 13, attribution: 'Reciter: Test Reciter', note: 'n' }] }));
  const prop = A.makeProposal({ kind: 'discovery_research', agent, model: agent.model, simulated: false, raw: 'r', parsed });
  const added = A.addDiscoveryProposal(state, prop);
  assert.equal(added.ok, true);
  state = added.state;
  assert.equal(state.discoverySuggestions.length, 1);
  assert.equal(state.projects.length, 0);
  const cand = state.discoverySuggestions[0].items[0];
  const np = C.newProject(state, { title: cand.title, source: { ...cand, permission: 'pending', permissionNote: '' } });
  assert.equal(np.ok, true, (np.errors || []).join());
  assert.equal(np.project.source.permission, 'pending');
  const used = A.markDiscoveryCandidateUsed(np.state, prop.id, cand.index, np.project.id);
  assert.equal(used.discoverySuggestions[0].items[0].usedProjectId, np.project.id);
  assert.equal(A.dismissDiscoveryProposal(used, prop.id).discoverySuggestions.length, 0);
});

t('addDiscoveryProposal and addProjectProposal refuse wrong kinds', () => {
  const state = C.emptyChannelState();
  assert.equal(A.addDiscoveryProposal(state, { id: 'x', kind: 'caption_draft', items: [] }).ok, false);
  assert.equal(A.addProjectProposal(state, 'nope', { id: 'x', kind: 'discovery_research', items: [] }).ok, false);
  assert.equal(A.makeProposal({ kind: 'bogus' }), null);
});

// ── 7. proposal records & normalisation ──────────────────────────────────────
t('makeProposal clips the raw reply, marks simulated runs and keeps model info', () => {
  const prop = A.makeProposal({ kind: 'qc_review', agent, model: { provider: 'openrouter', modelId: 'm', name: 'M' }, simulated: true, raw: 'y'.repeat(20000), parsed: { items: [{ id: 'recitation', verdict: 'pass', note: 'n' }] } });
  assert.equal(prop.raw.length, A.MAX_RAW_CHARS);
  assert.equal(prop.simulated, true);
  assert.equal(prop.model.name, 'M');
  assert.equal(prop.status, 'pending');
  assert.equal(prop.agentName, 'Amina');
});

t('normChannelState keeps proposals, draftedBy, manualSource and discovery suggestions', () => {
  let { state, id, project } = readyProject();
  const parsed = A.parseCaptionProposal(JSON.stringify({ captions: [{ caption: 'Ar-Rahman 55:1–13 #quran' }] }), { project, platform: 'instagram' });
  const prop = A.makeProposal({ kind: 'caption_draft', agent, model: agent.model, simulated: false, raw: 'r', parsed, platform: 'instagram' });
  state = A.addProjectProposal(state, id, prop).state;
  state = A.applyCaptionProposal(state, id, prop.id, 0).state;
  const qcParsed = A.parseQcReview(JSON.stringify({ items: [{ id: 'recitation', verdict: 'pass', note: 'ok' }] }), project);
  const qcProp = A.makeProposal({ kind: 'qc_review', agent, model: null, simulated: true, raw: 'r', parsed: qcParsed });
  state = A.addProjectProposal(state, id, qcProp).state;
  state = A.acceptQcItem(state, id, qcProp.id, 'recitation').state;
  const d = A.parseDiscoveryCandidates(JSON.stringify({ candidates: [{ title: 'T', reciter: 'R', url: 'https://media.example.org/a.mp4', surah: 1, ayahFrom: 1, ayahTo: 7 }] }));
  state = A.addDiscoveryProposal(state, A.makeProposal({ kind: 'discovery_research', agent, model: null, simulated: false, raw: 'r', parsed: d })).state;
  const n = C.normChannelState(JSON.parse(JSON.stringify(state)));
  const p = n.projects[0];
  assert.equal(p.writing.instagram.draftedBy.agentName, 'Amina');
  assert.equal(p.agentProposals.length, 2);
  assert.equal(p.agentProposals.find(x => x.kind === 'caption_draft').status, 'applied');
  assert.equal(p.qc.manualSource.recitation.agentName, 'Amina');
  assert.equal(n.discoverySuggestions.length, 1);
  assert.equal(n.discoverySuggestions[0].items[0].url, 'https://media.example.org/a.mp4');
  // junk is dropped
  const junk = C.normChannelState({ projects: [{ id: 'p1', agentProposals: [{ nope: true }, { id: 'a', kind: 'qc_review', items: 'bad', status: 'weird' }], discoverySuggestions: [{ id: 'z' }] }], discoverySuggestions: [{ nope: 1 }, { id: 's1', kind: 'discovery_research', items: [] }] });
  assert.equal(junk.projects[0].agentProposals.length, 1);
  assert.equal(junk.projects[0].agentProposals[0].status, 'pending');
  assert.equal(junk.discoverySuggestions.length, 1);
});

t('approvedAgents lists only agents with an approved model assignment', () => {
  const list = A.approvedAgents([
    { id: 'a', name: 'A', modelAssignment: { approved: true, primary: { provider: 'openrouter', modelId: 'm', name: 'M' } } },
    { id: 'b', name: 'B', modelAssignment: { approved: false, primary: { modelId: 'x' } } },
    { id: 'c', name: 'C' },
    null,
  ]);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'A');
  assert.equal(list[0].model, 'M');
});

// ── 8. through the runtime: mock run → proposal → apply → QC ─────────────────
await ta('a simulated agent run feeds the same pipeline (marked simulated, no network)', async () => {
  const { state, id, project } = readyProject();
  const town = { agents: [{ id: 'ag-9', name: 'Mocky', modelAssignment: { approved: true, primary: { provider: 'mock', modelId: 'm', name: 'Mock' } }, tools: {} }] };
  const res = await runAgentTask({ town, agentId: 'ag-9', task: A.buildCaptionPrompt(project, 'instagram'), source: 'mock', callChat: makeMockAgentCallChat(town.agents[0], {}) });
  assert.equal(res.status, 'done');
  assert.equal(res.simulated, true);
  const parsed = A.parseCaptionProposal(res.text, { project, platform: 'instagram' });
  assert.equal(parsed.ok, false); // the mock reply is fixed text, not JSON — honestly rejected
  const prop = A.makeProposal({ kind: 'caption_draft', agent: { id: 'ag-9', name: res.agentName }, model: res.model, simulated: res.simulated, raw: res.text, parsed, platform: 'instagram' });
  assert.equal(prop.simulated, true);
  assert.equal(prop.items.length, 0);
  assert.equal(prop.errors.length > 0, true);
  const added = A.addProjectProposal(state, id, prop);
  assert.equal(added.ok, true);
  assert.equal(added.state.projects[0].writing.instagram.caption, '');
});

console.log(`\n════ Phase 4 Stage 3 tests (writing / QC / discovery agents): ${passed} passed, ${failed} failed (${passed + failed} total; pure, no network) ════`);
if (failed) { console.log('FAILED:'); for (const f of failures) console.log('  - ' + f); process.exit(1); }
