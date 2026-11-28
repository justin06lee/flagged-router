// Traffic simulator: N fake users, each with their own API key, sending realistic chat requests
// (mix of streaming and non-streaming) through the router, and sometimes leaving a thumbs up/down.
//
//   bun run simulate -- --users 200 --rps 15 --duration 120
//
// Feedback quality is drawn from demo/mock-models.json ("quality" per model) so the mock demo has a
// real, measurable quality difference between arms. Against real providers, pass --feedback 0.

import { parseArgs } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';

const { values: a } = parseArgs({
  options: {
    router: { type: 'string', default: process.env.ROUTER_URL ?? 'http://localhost:8787' },
    users: { type: 'string', default: '200' },
    rps: { type: 'string', default: '15' },
    duration: { type: 'string', default: '120' }, // seconds; 0 = forever
    stream: { type: 'string', default: '0.7' }, // share of streaming requests
    feedback: { type: 'string', default: '0.5' }, // share of responses that get a rating
    concurrency: { type: 'string', default: '64' },
    models: { type: 'string', default: 'demo/mock-models.json' },
    quiet: { type: 'boolean', default: false },
  },
});

const USERS = Number(a.users);
const RPS = Number(a.rps);
const DURATION = Number(a.duration) * 1000;
const quality: Record<string, number> = {};
if (existsSync(a.models!)) {
  for (const [m, v] of Object.entries(JSON.parse(readFileSync(a.models!, 'utf8')).models ?? {}))
    quality[m] = (v as { quality?: number }).quality ?? 0.75;
}

export const PROMPTS = [
  'Why does my React useEffect run twice in development?',
  'Write a SQL query that returns the top 5 customers by revenue per month.',
  'Explain the difference between a mutex and a semaphore with an example in Go.',
  'Refactor this function to avoid the nested callbacks: fs.readFile(a, (e, x) => fs.readFile(b, ...))',
  'What is a good index for WHERE tenant_id = ? AND created_at > ? ORDER BY created_at?',
  'Convert this bash loop to xargs with 8 parallel jobs: for f in *.png; do convert $f ...; done',
  'My Docker build is slow, the node_modules layer is never cached. What am I doing wrong?',
  'Write a TypeScript type that makes every nested property optional.',
  'How do I paginate a Postgres table with 50M rows without OFFSET?',
  'Summarize what this stack trace means: TypeError: Cannot read properties of undefined (reading "map")',
  'Write a regex that matches ISO-8601 dates but not datetimes.',
  'Why is my Python asyncio program not running tasks concurrently?',
  'Give me a minimal GitHub Actions workflow that runs bun test on every push.',
  'What is the time complexity of building a heap from an unsorted array, and why?',
  'Write unit tests for a function that parses "1h30m" style durations into seconds.',
  'How should I store API keys for a CLI tool on macOS and Linux?',
];

// Heavy-tailed activity: a few power users, many occasional ones.
const weights = Array.from({ length: USERS }, (_, i) => 1 / (i + 1) ** 0.8);
const wsum = weights.reduce((x, y) => x + y, 0);
function pickUser() {
  let r = Math.random() * wsum;
  for (let i = 0; i < USERS; i++) if ((r -= weights[i]!) <= 0) return i;
  return USERS - 1;
}

const counts = new Map<string, { req: number; err: number; up: number; fb: number }>();
const bump = (v: string, k: 'req' | 'err' | 'up' | 'fb') => {
  const c = counts.get(v) ?? { req: 0, err: 0, up: 0, fb: 0 };
  c[k]++;
  counts.set(v, c);
};

async function one() {
  const user = pickUser();
  const stream = Math.random() < Number(a.stream);
  const body = {
    model: 'router', // the router decides the real model
    stream,
    messages: [
      { role: 'system', content: 'You are a concise senior engineer.' },
      { role: 'user', content: PROMPTS[Math.floor(Math.random() * PROMPTS.length)]! },
    ],
  };
  const res = await fetch(`${a.router}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer sk-sim-user-${user}` },
    body: JSON.stringify(body),
  });
  const variant = res.headers.get('x-router-variant') ?? '?';
  const model = res.headers.get('x-router-model') ?? '?';
  bump(variant, 'req');
  if (!res.ok) {
    await res.body?.cancel();
    bump(variant, 'err');
    return;
  }
  let id: string | undefined;
  if (stream) {
    const text = await res.text();
    id = text.match(/"id":"([^"]+)"/)?.[1];
  } else {
    id = ((await res.json()) as { id?: string }).id;
  }
  if (id && Math.random() < Number(a.feedback)) {
    const up = Math.random() < (quality[model] ?? 0.75);
    bump(variant, 'fb');
    if (up) bump(variant, 'up');
    await fetch(`${a.router}/v1/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, thumbs_up: up }),
    }).then(r => r.body?.cancel());
  }
}

let inflight = 0;
let sent = 0;
const start = Date.now();
const maxInflight = Number(a.concurrency);
console.log(`[sim] ${USERS} users, ${RPS} req/s, ${DURATION ? DURATION / 1000 + 's' : 'forever'} -> ${a.router}`);

const timer = setInterval(() => {
  if (DURATION && Date.now() - start > DURATION) return;
  if (inflight >= maxInflight) return;
  inflight++;
  sent++;
  one()
    .catch(e => {
      bump('unreachable', 'err');
      if (!a.quiet && sent % 50 === 0) console.error('[sim]', (e as Error).message);
    })
    .finally(() => inflight--);
}, 1000 / RPS);

const report = setInterval(() => {
  const line = [...counts].map(([v, c]) => `${v}: ${c.req} req, ${c.err} err, ${c.fb ? Math.round((100 * c.up) / c.fb) : 0}% 👍`).join(' | ');
  if (!a.quiet) console.log(`[sim] t=${Math.round((Date.now() - start) / 1000)}s  ${line}`);
  if (DURATION && Date.now() - start > DURATION && inflight === 0) {
    clearInterval(timer);
    clearInterval(report);
    console.log('[sim] done');
  }
}, 5000);
