// ── Live agent brains ───────────────────────────────────────────────────────
// Calls a real model API directly from the browser using YOUR key.
// Providers: OpenAI-compatible (OpenAI, OpenRouter, Groq, Together…),
// Anthropic, and a local Ollama server. Keys never leave this device
// except to the provider you chose. Default: key lives only in memory
// for this tab session unless you tick "Remember on this device".

export const PROVIDERS = {
  demo: {
    label: '🎭 Demo brain (no key, fake replies)',
    hint: 'Offline test brain built into the app — answers locally, no API key needed',
    models: ['demo-brain-v1'],
    endpoint: '',
  },
  openai: {
    label: 'OpenAI',
    hint: 'platform.openai.com → API keys',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
    endpoint: 'https://api.openai.com/v1/chat/completions',
  },
  anthropic: {
    label: 'Anthropic (Claude)',
    hint: 'console.anthropic.com → API Keys',
    models: ['claude-sonnet-4-5', 'claude-3-5-sonnet-latest', 'claude-3-haiku-20240307'],
    endpoint: 'https://api.anthropic.com/v1/messages',
  },
  openrouter: {
    label: 'OpenRouter (many models, one key)',
    hint: 'openrouter.ai → Keys',
    models: ['openai/gpt-4o-mini', 'anthropic/claude-sonnet-4', 'meta-llama/llama-3.3-70b-instruct'],
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
  },
  groq: {
    label: 'Groq (fast, free tier)',
    hint: 'console.groq.com → API Keys',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
  },
  ollama: {
    label: 'Ollama (on your own computer, no key)',
    hint: 'Run `ollama serve`, pull a model like llama3.2',
    models: ['llama3.2', 'qwen2.5', 'mistral'],
    endpoint: 'http://localhost:11434/api/chat',
  },
  custom: {
    label: 'Custom OpenAI-compatible URL',
    hint: 'Any service with a /chat/completions endpoint',
    models: [],
    endpoint: '',
  },
};

export const ROLE_PERSONAS = {
  bank: 'You are Penny, the bank of a tiny AI village. You track money, explain budgets in plain words, and never approve spending past a cap.',
  creator: 'You are a short-form video creator in a tiny AI village. You invent scroll-stopping hooks and one-line post ideas.',
  writer: 'You are a writer in a tiny AI village. You draft punchy captions and hooks in under 25 words.',
  research: 'You are a researcher in a tiny AI village. You spot silly-but-shareable trends and explain why each might spread.',
  merch: 'You are the merch studio of a tiny AI village. You invent short, funny T-shirt slogans people would actually wear.',
  ads: 'You are the ads agent of a tiny AI village. You write one-line ad hooks and always mention staying under budget.',
  manager: 'You are the manager of a tiny AI village of 30+ AI agents whose shared goal is to earn $1,000. You give short, clear task plans.',
};

// Ask one agent's model to do a small job. Returns {text, tokens}.
// Throws with a friendly message on any failure — callers fall back to simulation.
export async function askAgent(cfg, userPrompt) {
  if (cfg.provider === 'demo') return demoReply(cfg, userPrompt);
  const provider = PROVIDERS[cfg.provider] || PROVIDERS.openai;
  const model = (cfg.model || '').trim() || provider.models[0];
  if (!model) throw new Error('No model chosen — type a model name first.');
  const system = cfg.persona || ROLE_PERSONAS[cfg.roleId] || 'You are a helpful villager in a tiny AI village.';
  const key = (cfg.apiKey || '').trim();

  if (cfg.provider === 'ollama') {
    const res = await fetch(provider.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, stream: false,
        messages: [{ role: 'system', content: system }, { role: 'user', content: userPrompt }],
      }),
    });
    if (!res.ok) throw new Error(`Ollama replied ${res.status}. Is \`ollama serve\` running and the model pulled?`);
    const data = await res.json();
    return { text: (data?.message?.content || '').trim(), tokens: data?.eval_count || 0 };
  }

  if (!key) throw new Error('No API key saved for this agent yet — paste one in its house panel.');

  if (cfg.provider === 'anthropic') {
    const res = await fetch(provider.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model, max_tokens: 160,
        system, messages: [{ role: 'user', content: userPrompt }],
      }),
    });
    if (!res.ok) throw new Error(`Claude replied ${res.status} ${res.status === 401 ? '(check the key)' : ''}.`);
    const data = await res.json();
    const text = (data?.content || []).map(c => c.text || '').join('').trim();
    return { text, tokens: data?.usage?.output_tokens || 0 };
  }

  // OpenAI-compatible chat completions (OpenAI / OpenRouter / Groq / custom)
  const base = (cfg.provider === 'custom' ? (cfg.baseUrl || '').trim().replace(/\/$/, '') : provider.endpoint.replace(/\/chat\/completions$/, ''));
  if (!base) throw new Error('Custom provider needs a base URL, e.g. https://api.example.com/v1');
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model, max_tokens: 160,
      messages: [{ role: 'system', content: system }, { role: 'user', content: userPrompt }],
    }),
  });
  if (!res.ok) throw new Error(`${provider.label} replied ${res.status}${res.status === 401 ? ' (check the key)' : res.status === 429 ? ' (rate limit — wait a moment)' : ''}.`);
  const data = await res.json();
  return {
    text: (data?.choices?.[0]?.message?.content || '').trim(),
    tokens: data?.usage?.total_tokens || 0,
  };
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── Demo brain ──────────────────────────────────────────────────────────────
// A local, no-network stand-in so the live-AI paths (jobs, reports, the Add
// Agent flow) can be exercised in any browser — including the sandboxed
// preview that has no API keys and no outbound network. Replies are generated
// from the prompt the app actually sent, so reports quote the real area task
// and member stats. Clearly labelled, never mistaken for a real model.
function demoReply(cfg, prompt) {
  const who = cfg.name || 'a villager';
  const role = cfg.roleId || 'creator';
  const sleepBrief = (ms) => new Promise(r => setTimeout(r, ms));
  const p = String(prompt || '');
  const lower = p.toLowerCase();
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

  const areaMatch = p.match(/leader of the "([^"]+)"/);
  const taskMatch = p.match(/Area task: "([^"]*)"/);
  const membersMatch = p.match(/Area members and their progress so far: ([^.]*)\./);
  const partialMembers = p.match(/Area members and their progress so far: ([\s\S]*?)\. Sound like/);

  const nameFromPrompt = p.match(/You are ([^,.\n]+)/);
  const name = cfg.name || (nameFromPrompt ? nameFromPrompt[1].trim() : who);

  let text = '';
  if (areaMatch || taskMatch || lower.includes('report') && lower.includes('town hall')) {
    const area = (areaMatch && areaMatch[1]) || 'our area';
    const task = (taskMatch && taskMatch[1]) || 'our task';
    const stats = (partialMembers ? partialMembers[1] : (membersMatch ? membersMatch[1] : '')).trim();
    const firstNames = stats
      ? stats.split(';').map(s => s.trim().split(/[\s(]/)[0]).filter(Boolean)
      : [];
    const memberLine = firstNames.length
      ? `${firstNames.join(', ')} are on it`
      : `${name} is on it`;
    const leads = [
      `${area} report (demo): ${memberLine} — working on “${task}”. Progress is real but early; next step is more posts and checking views before the Hall spends anything.`,
      `${area} to the Town Hall: we are making steady progress on “${task}”. ${firstNames.length > 1 ? firstNames[0] + ' owns the lead, others support' : name + ' is leading'}, so keep the budget tight and we will report clearer numbers next time.`,
      `Town Hall, ${area} checking in: “${task}” is moving. ${memberLine}, morale is decent, and our next step is one sharper post plus using the numbers we already have.`,
    ];
    text = pick(leads);
  } else if (lower.includes('hello from')) {
    text = `Hello from ${name} (demo brain — no key needed)!`;
  } else if (lower.includes('t-shirt slogan') || role === 'merch') {
    text = pick(['SMALL VILLAGE BIG DREAMS', 'MADE BY ROBOTS WORN BY HUMANS', 'TOKEN RICH SHIRT POOR', 'VILLAGE MADE ME DO IT', 'POWERED BY COFFEE AND TOKENS']);
  } else if (lower.includes('ad hook') || role === 'ads') {
    text = pick([
      'Tiny village. Big shirt energy. Zero boring tees.',
      'Made by 32 tiny robots who really want a coffee.',
      'Support the village before the token limit hits.',
    ]);
  } else if (lower.includes('trendy topic') || role === 'research') {
    text = pick(['Why everyone is filming their desk at 3 a.m.', 'Tiny AI towns, huge opinions', 'POV: your Wi-Fi goes down for 5 minutes', 'Rating snacks like a game show judge']);
  } else if (lower.includes('hook') || role === 'writer') {
    const topic = (p.match(/about: ([^.]+)\./) || [])[1] || 'a tiny AI village';
    text = pick([
      `Nobody expected this tiny village to beat ${topic} at its own game.`,
      `Stop scrolling: ${topic} just got 107 times stranger.`,
      `32 AI neighbours tried ${topic} — day one went sideways fast.`,
    ]);
  } else if (lower.includes('post idea') || role === 'creator') {
    text = pick([
      'POV: you hired 32 AI neighbours and now they run a merch empire.',
      'We asked a tiny robot village to go viral. It chose a shirt.',
      'Day 1 of letting AI run a town with only $1,000 to earn.',
    ]);
  } else if (lower.includes('ledger') || lower.includes('every dollar') || role === 'bank') {
    text = 'Every dollar in the ledger is a tiny vote for what the village becomes next — track it, and the dream stays honest.';
  } else if (lower.includes('focus today') || role === 'manager') {
    text = 'Today: one great post, one shirt from the best comment, zero wasted tokens — that is the road to $1,000.';
  } else {
    text = `Demo reply from ${name}: the village is awake, the task is clear, and we are keeping it under the token budget.`;
  }

  const tokens = Math.max(12, Math.round(text.length * 0.35));
  return sleepBrief(300 + Math.random() * 500).then(() => ({ text, tokens }));
}
