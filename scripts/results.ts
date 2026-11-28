// Print Flagsmith Experimentation's results for every metric (primary + guardrails) and whether the
// hypothesis holds. Credentials come from env: FLAGSMITH_API_KEY (organisation API key, sent as
// "Api-Key") or FLAGSMITH_API_TOKEN (user API token, sent as "Token").
//
//   FLAGSMITH_API_KEY=... bun run results -- --env <environment key> --experiment <id> [--refresh]
//
// --refresh asks Flagsmith to recompute first (Flagsmith allows this at most every 5 minutes).

import { parseArgs } from 'node:util';
import { summarize, type FsExperiment, type FsResults, type MetricRow } from '../src/experiment-results.ts';

const { values: a } = parseArgs({
  options: {
    env: { type: 'string', default: process.env.FLAGSMITH_CLIENT_ENVIRONMENT_KEY },
    experiment: { type: 'string', default: process.env.FLAGSMITH_EXPERIMENT_ID },
    api: { type: 'string', default: process.env.FLAGSMITH_ADMIN_API_URL ?? 'https://api.flagsmith.com/api/v1/' },
    refresh: { type: 'boolean', default: false },
    margin: { type: 'string', default: '0.02' }, // guardrail non-inferiority margin (relative)
  },
});
const auth = process.env.FLAGSMITH_API_KEY
  ? `Api-Key ${process.env.FLAGSMITH_API_KEY}`
  : process.env.FLAGSMITH_API_TOKEN && `Token ${process.env.FLAGSMITH_API_TOKEN}`;
if (!auth || !a.env || !a.experiment) {
  console.error('usage: FLAGSMITH_API_KEY=... bun run results -- --env <environment key> --experiment <id> [--refresh]');
  process.exit(2);
}
const base = `${a.api!.replace(/\/$/, '')}/environments/${a.env}/experiments/${a.experiment}/`;
const call = async (path: string, method = 'GET') => {
  const r = await fetch(base + path, { method, headers: { authorization: auth } });
  if (!r.ok) throw new Error(`${method} ${path || '.'} -> HTTP ${r.status}`);
  const text = await r.text();
  return text ? JSON.parse(text) : undefined;
};

if (a.refresh) {
  await call('results/refresh/', 'POST').catch(e => console.error(`refresh skipped: ${(e as Error).message}`));
  await Bun.sleep(5000);
}
const exp = (await call('')) as FsExperiment;
const res = (await call('results/'))?.results as FsResults | undefined;
if (!res?.payload) {
  console.log('No results computed yet. Run again with --refresh.');
  process.exit(0);
}
const s = summarize(exp, res, { margin: Number(a.margin) });

const tty = process.stdout.isTTY || process.env.FORCE_COLOR;
const c = (code: number, t: string) => (tty ? `\x1b[${code}m${t}\x1b[0m` : t);
const fmt = (r: MetricRow, v: number) =>
  r.aggregation === 'occurrence' ? `${(100 * v).toFixed(1)}% users`
  : r.name.endsWith('_usd') ? `$${v.toFixed(5)}`
  : r.name.endsWith('_ms') ? `${Math.round(v)} ms`
  : v <= 1 ? `${(100 * v).toFixed(1)}%`
  : v.toFixed(2);
const pct = (x: number) => `${x > 0 ? '+' : ''}${(100 * x).toFixed(1)}%`;
const badge = (r: MetricRow) =>
  r.skewed ? c(33, 'skewed') : r.verdict === 'better' ? c(32, 'better') : r.verdict === 'worse' ? c(31, 'WORSE ') : c(33, 'unsure');

console.log(c(1, `Flagsmith experiment: ${exp.name}`) + c(2, `  (as of ${s.asOf.slice(0, 16).replace('T', ' ')} UTC)`));
if (exp.hypothesis) console.log(c(2, `Hypothesis: ${exp.hypothesis}`));
console.log('');
console.log(c(2, `${'metric'.padEnd(16)} ${'control'.padStart(14)} ${'candidate'.padStart(14)} ${'lift'.padStart(8)}  ${'95% CI'.padEnd(17)} ${'P(better)'.padStart(9)}  verdict`));
for (const r of s.rows) {
  const name = (r.primary ? '* ' : '  ') + r.name;
  const ci = `[${pct(r.ciLow)}, ${pct(r.ciHigh)}]`;
  console.log(
    `${name.padEnd(16)} ${fmt(r, r.control.mean).padStart(14)} ${fmt(r, r.candidate.mean).padStart(14)} ${pct(r.lift).padStart(8)}  ${ci.padEnd(17)} ${`${(100 * r.chanceToWin).toFixed(1)}%`.padStart(9)}  ${badge(r)}`,
  );
}
const n = s.rows[0];
console.log(c(2, `\n* primary metric. Users per arm: control ${n?.control.n ?? 0}, candidate ${n?.candidate.n ?? 0}.`));
if (s.staggeredStartHours >= 1) {
  console.log(
    c(33, `Note: arms started logging exposures ${s.staggeredStartHours.toFixed(0)} h apart (${Object.entries(s.firstExposure).map(([k, v]) => `${k} ${v.slice(11, 16)}`).join(', ')} UTC).`) +
      c(33, `\n      Occurrence metrics count users with at least one event, so the later arm looks better than it is.`),
  );
}
console.log('');
const margin = `${(100 * Number(a.margin)).toFixed(0)}%`;
if (s.outcome === 'holds') console.log(c(32, c(1, `Hypothesis holds: primary metric better, every guardrail within ${margin}.`)));
else if (s.outcome === 'fails') console.log(c(31, c(1, `Hypothesis fails: significantly worse: ${s.failing.join(', ')}.`)));
else {
  console.log(c(33, c(1, 'Not proven yet. Do not ship:')));
  for (const u of s.unproven) console.log(c(33, `  - ${u.name}: ${u.reason}`));
}
