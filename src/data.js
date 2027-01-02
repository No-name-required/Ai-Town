// ── AI Village simulation data ──────────────────────────────────────────────
// This is a SIMULATED town (like the one in the video): agents pick topics,
// post, message each other, design merch and — occasionally — earn money.
// No real social posts are made and no real money moves. Everything is maths
// + template text running in the browser. Swap the `brain()` function later
// for a real LLM call if you want live agents.

export const ROLES = [
  { id: 'bank',    name: 'Bank',        emoji: '🏦', roof: '#f2c94c', wall: '#fff7e0', blurb: 'Holds the money, pays for things, reports cash in & out.' },
  { id: 'creator', name: 'Creator',     emoji: '🎬', roof: '#5aa9e6', wall: '#eaf6ff', blurb: 'Makes the posts that bring in views.' },
  { id: 'writer',  name: 'Writer',      emoji: '✍️', roof: '#9b7ede', wall: '#f3efff', blurb: 'Drafts scripts, hooks and captions.' },
  { id: 'research',name: 'Research',    emoji: '🔍', roof: '#ff8fab', wall: '#fff0f4', blurb: 'Finds trends before everyone else does.' },
  { id: 'merch',   name: 'Merch Studio',emoji: '👕', roof: '#3ecf8e', wall: '#edfff6', blurb: 'Turns popular posts into T-shirts.' },
  { id: 'ads',     name: 'Ads',         emoji: '📣', roof: '#ff9f45', wall: '#fff4e8', blurb: 'Spends a capped budget to boost reach.' },
  { id: 'manager', name: 'Manager',     emoji: '🧭', roof: '#ef6461', wall: '#ffecec', blurb: 'Hands out work and keeps the town on goal.' },
];

const FIRST = ['Maya','Leo','Zoe','Finn','Ivy','Omar','Nina','Kai','Lena','Ravi','Sana','Tom','Ada','Milo','Rhea','Jude','Pia','Ezra','Noor','Cleo','Hugo','Tara','Ben','Lila','Sam','Anya','Rex','June','Ollie','Mira','Cole','Dana'];
const LAST  = ['Park','Reyes','Kim','Ahmed','Lopez','Singh','Nguyen','Brown','Garcia','Khan','Muller','Rossi','Dubois','Petrov','Tanaka','Ali','Costa','Weber','Nair','Santos'];

export function makeAgents(counts = STARTER_ROLE_COUNTS) {
  const agents = [];
  let fi = 0;
  const used = new Set();
  const nextName = () => {
    let name;
    do {
      name = `${FIRST[fi % FIRST.length]} ${LAST[(fi * 7 + Math.floor(fi / FIRST.length)) % LAST.length]}`;
      fi++;
    } while (used.has(name));
    used.add(name);
    return name;
  };
  for (const role of ROLES) {
    const count = counts[role.id] || 0;
    for (let i = 0; i < count; i++) {
      const name = role.id === 'bank' && i === 0 ? 'Penny' : nextName();
      agents.push({
        id: `${role.id}-${i}`,
        name,
        roleId: role.id,
        emoji: role.emoji,
        status: 'idle',          // idle | working | messaging | resting
        currentTask: null,
        posts: 0, views: 0, tokens: 0, earned: 0,
        mood: 60 + ((fi * 13) % 40),
        live: false,          // true = powered by a real model API
        cfg: null,            // {provider, model, apiKey, baseUrl, persona, remember}
        lastOutput: null,
        x: 0, y: 0,              // set by layout
      });
    }
  }
  return agents; // starter: 3 creators + 3 writers + 3 merch = 9 villagers → 3 areas of 3; FULL_ROLE_COUNTS: 32
}

// ── Side Hustle crew houses ─────────────────────────────────────────────────
// The dashboard village is the Side Hustle crew's home: one house per crew
// member — the Manager (a bigger house) plus three sub-agents. The sub-agents
// report to the Manager, and the Manager reports to the Town Hall.
export const CREW_HOMES = [
  { id: 'manager',    name: 'Manager',    emoji: '🧭', roleId: 'manager',  roof: '#ef6461', wall: '#ffecec', big: true, duty: 'Runs the queue, checks the sub-agents’ work and reports to the Town Hall' },
  { id: 'researcher', name: 'Researcher', emoji: '🔎', roleId: 'research', roof: '#ff8fab', wall: '#fff0f4', duty: 'Finds Creative-Commons Qur’an recitation videos on YouTube' },
  { id: 'editor',     name: 'Editor',     emoji: '✂️', roleId: 'creator',  roof: '#5aa9e6', wall: '#eaf6ff', duty: 'Cuts a 30–60 s vertical 9:16 clip from the chosen video' },
  { id: 'poster',     name: 'Poster',     emoji: '📤', roleId: 'ads',      roof: '#ff9f45', wall: '#fff4e8', duty: 'Schedules the clip on TikTok, Instagram and Pinterest via Buffer' },
];
export const CREW_MANAGER = { id: 'manager', name: 'Manager', emoji: '🧭', duty: 'Runs the queue, gets reports from the sub-agents and reports to the Town Hall' };
export const CREW_AREA = { id: 'area-crew', name: 'Side Hustle HQ', task: 'Research, clip and post Qur’an recitation videos' };
// The old 3-role starter village (9 villagers) — used only to recognise an
// untouched old save so it can move over to the crew houses.
export const STARTER_IDS = ['creator-0', 'creator-1', 'creator-2', 'writer-0', 'writer-1', 'writer-2', 'merch-0', 'merch-1', 'merch-2'];

export function makeCrewAgents() {
  return CREW_HOMES.map((h, i) => ({
    id: `crew-${h.id}`, name: h.name, roleId: h.roleId, crewId: h.id, emoji: h.emoji,
    status: 'idle', currentTask: null,
    posts: 0, views: 0, tokens: 0, earned: 0,
    mood: 70 + i * 5, live: false, cfg: null, lastOutput: null,
    x: 50, y: 46, areaId: CREW_AREA.id,
  }));
}
export function makeCrewArea() {
  return {
    id: CREW_AREA.id, name: CREW_AREA.name, task: CREW_AREA.task,
    memberIds: CREW_HOMES.map(h => `crew-${h.id}`), leaderId: 'crew-manager',
    note: '', reports: [], lastReportAt: null, cx: 50, cy: 46,
  };
}
export function crewHomeOf(agent) {
  return (agent && agent.crewId && CREW_HOMES.find(h => h.id === agent.crewId)) || null;
}

export const TOPICS = [
  { t: '“POV: your plant judges you”', tag: 'plants' },
  { t: 'Tiny desk makeover in 60 seconds', tag: 'diy' },
  { t: 'The cat who runs the house', tag: 'pets' },
  { t: 'AI writes a song about Mondays', tag: 'music' },
  { t: '5-minute budget breakfasts', tag: 'food' },
  { t: 'Skate park fails compilation', tag: 'sport' },
  { t: 'Binary code, but make it fashion', tag: 'tech' },
  { t: 'Grandma vs. the robot vacuum', tag: 'funny' },
  { t: 'One-sentence horror stories', tag: 'story' },
  { t: 'Colour theory for your bedroom', tag: 'design' },
  { t: 'The town’s most dramatic seagull', tag: 'nature' },
  { t: 'Coding at 3 a.m. snack tier list', tag: 'tech' },
  { t: 'Thrift flip: jacket → tote', tag: 'diy' },
  { t: 'Signs your houseplant needs help', tag: 'plants' },
  { t: 'Speedrun: tidy a room in 90s', tag: 'diy' },
  { t: 'Do dogs dream? We asked 3', tag: 'pets' },
  { t: 'Breakfast foods, ranked by crunch', tag: 'food' },
  { t: 'Tiny violin, huge drama', tag: 'music' },
  { t: 'Weather map but it’s dramatic', tag: 'nature' },
  { t: 'Penny explains interest rates', tag: 'money' },
];

export const SHIRT_QUOTES = [
  'I SURVIVED DAY 3 OF THE TOWN',
  'POWERED BY TOKENS',
  'MY OTHER SHIRT IS AN AGENT',
  'SLEEP = TOKEN REFILL',
  '63K VIEWS, 0 DOLLARS',
  'THE SEAGULL SAW EVERYTHING',
  'MADE BY 30 ROBOTS',
  'PENNY DID THE MATHS',
];

// Village sizes. A brand-new (first-time) village starts small: 9 villagers in
// 3 areas of 3 houses each. The roles kept in the starter set are the ones
// the simulation needs to run (creator + writer to post, merch to make shirts)
// so a first-time village is small but alive.
export const STARTER_ROLE_COUNTS = { creator: 3, writer: 3, merch: 3 };

// The original full village (32 villagers) is preserved exactly as it was and
// can still be created on demand: makeAgents(FULL_ROLE_COUNTS). Existing saved
// villages are never touched by the smaller starter default — they keep every
// villager, area and assignment they already have.
export const FULL_ROLE_COUNTS = { bank: 2, creator: 6, writer: 6, research: 6, merch: 4, ads: 6, manager: 2 };

// ── Areas (neighbourhoods) ──────────────────────────────────────────────────
// Every house belongs to an area of 2–3 villagers. Each area has its own task
// (set by you), a leader, a note (latest report) and a list of reports sent to
// the Town Hall in the middle of the map.

export const AREA_DEFAULTS = [
  { name: 'Content Quarter',   task: 'Make and post videos that chase views' },
  { name: 'Research Lane',     task: 'Find trends before anyone else' },
  { name: 'Merch Row',         task: 'Turn the best posts into shirts people buy' },
  { name: 'Money Corner',      task: 'Guard the budget and chase the $1,000 goal' },
  { name: 'Growth Garden',     task: 'Boost the best posts with ads, inside the cap' },
  { name: 'Studio Court',      task: 'Draft hooks and captions that stop the scroll' },
  { name: 'Town Hall Steps',   task: 'Coordinate the town and report to the Hall' },
];

const ROLE_AREA = {
  bank: 'Money Corner', manager: 'Town Hall Steps',
  creator: 'Content Quarter', writer: 'Studio Court',
  research: 'Research Lane', merch: 'Merch Row', ads: 'Growth Garden',
};
const AREA_ORDER = ['Money Corner', 'Town Hall Steps', 'Content Quarter', 'Studio Court', 'Research Lane', 'Merch Row', 'Growth Garden'];

// Group agents into areas of 2–3, preferring same-role neighbours (house-mates).
// Returns { areas: [{id,name,task,memberIds,leaderId,note,reports,...}], agentArea: {agentId: areaId} }
export function buildAreas(agents, saved) {
  const byId = new Map(agents.map(a => [a.id, a]));
  const used = new Set();
  const areas = [];
  const agentArea = {};

  const ordered = [...agents].sort((a, b) =>
    AREA_ORDER.indexOf(ROLE_AREA[a.roleId] || 'Content Quarter') -
    AREA_ORDER.indexOf(ROLE_AREA[b.roleId] || 'Content Quarter') ||
    a.roleId.localeCompare(b.roleId) || a.name.localeCompare(b.name));

  for (const a of ordered) {
    if (used.has(a.id)) continue;
    // take 2–3 from the same preferred area, preferring same role
    const pref = ROLE_AREA[a.roleId] || 'Content Quarter';
    const mates = ordered.filter(x => !used.has(x.id) && (ROLE_AREA[x.roleId] || '') === pref);
    const size = mates.length >= 3 ? 3 : Math.min(2, mates.length);
    const members = mates.slice(0, Math.max(size, 1));
    members.forEach(m => used.add(m.id));
    const id = `area-${areas.length}`;
    const def = AREA_DEFAULTS.find(d => d.name === pref) || AREA_DEFAULTS[0];
    areas.push({
      id, name: def.name, task: def.task,
      memberIds: members.map(m => m.id),
      leaderId: members[0]?.id || null,
      note: '', reports: [], lastReportAt: null,
      ...(saved?.[id] ? { name: saved[id].name || def.name, task: saved[id].task ?? def.task, leaderId: saved[id].leaderId || members[0]?.id, note: saved[id].note || '', reports: saved[id].reports || [], lastReportAt: saved[id].lastReportAt || null } : {}),
    });
    members.forEach(m => { agentArea[m.id] = id; });
  }
  // any leftovers (odd counts) join the last area
  ordered.forEach(a => {
    if (!agentArea[a.id] && areas.length) {
      const last = areas[areas.length - 1];
      last.memberIds.push(a.id);
      agentArea[a.id] = last.id;
    }
  });
  return { areas, agentArea };
}

export const TOTAL_REPORTS_TEMPLATES = [
  'progress is steady — the area is on task',
  'we hit a snag, but we have a plan',
  'views are climbing and morale is high',
  'budget is healthy and work is flowing',
  'one member went semi-viral this cycle',
];

export const fmt = (n) => {
  if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(Math.round(n));
};
export const money = (n) => '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
