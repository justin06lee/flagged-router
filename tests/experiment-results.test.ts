import { expect, test } from 'bun:test';
import { summarize, verdictOf, type FsExperiment, type FsResults } from '../src/experiment-results.ts';

const exp: FsExperiment = {
  name: 'Cheaper model vs current',
  metrics: [
    { metric: 1, metric_name: 'llm_cost_usd', aggregation: 'mean', expected_direction: 'decrease' },
    { metric: 2, metric_name: 'llm_thumbs_up', aggregation: 'mean', expected_direction: 'increase' },
    { metric: 3, metric_name: 'llm_ttft_ms', aggregation: 'mean', expected_direction: 'decrease' },
  ],
};
const inf = (lift: number, p: number) => ({ candidate: { lift, ci_low: lift - 0.05, ci_high: lift + 0.05, chance_to_win: p } });
const res = (thumbsP: number): FsResults => ({
  as_of: '2026-11-28T11:42:41Z',
  payload: {
    metrics: [
      { metric_id: 1, variants: { control: { n: 100, sum: 0.34 }, candidate: { n: 100, sum: 0.06 } }, inference: inf(-0.82, 1) },
      { metric_id: 2, variants: { control: { n: 100, sum: 79 }, candidate: { n: 100, sum: 74 } }, inference: inf(-0.06, thumbsP) },
      { metric_id: 3, variants: { control: { n: 100, sum: 65000 }, candidate: { n: 100, sum: 38000 } }, inference: inf(-0.42, 1) },
    ],
    exposures_timeseries: {
      points: [
        { bucket: '2026-11-28T06:00:00+00:00', new_identities: { control: 189 } },
        { bucket: '2026-11-28T10:00:00+00:00', new_identities: { candidate: 188 } },
      ],
    },
  },
});

test('verdict thresholds', () => {
  expect(verdictOf(0.99)).toBe('better');
  expect(verdictOf(0.01)).toBe('worse');
  expect(verdictOf(0.5)).toBe('inconclusive');
});

test('a worse guardrail fails the hypothesis even when the primary metric wins', () => {
  const s = summarize(exp, res(0.016));
  expect(s.rows[0]).toMatchObject({ name: 'llm_cost_usd', primary: true, verdict: 'better' });
  expect(s.rows[0]!.control.mean).toBeCloseTo(0.0034);
  expect(s.holds).toBe(false);
  expect(s.failing).toEqual(['llm_thumbs_up']);
});

test('an inconclusive guardrail with a wide CI is "not proven", not a pass', () => {
  const s = summarize(exp, res(0.4));
  expect(s.rows[1]!.verdict).toBe('inconclusive');
  expect(s.outcome).toBe('not_proven');
  expect(s.unproven).toEqual([{ name: 'llm_thumbs_up', reason: 'could be up to 11.0% worse' }]);
});

test('hypothesis holds when every guardrail is within the margin', () => {
  const s = summarize(exp, res(0.4), { margin: 0.12 });
  expect(s.outcome).toBe('holds');
});

test('occurrence metrics are flagged as skewed when the arms started apart', () => {
  const e: FsExperiment = { ...exp, metrics: [...exp.metrics, { metric: 4, metric_name: 'llm_error', aggregation: 'occurrence', expected_direction: 'decrease' }] };
  const r = res(0.4);
  r.payload.metrics.push({ metric_id: 4, variants: { control: { n: 100, sum: 45 }, candidate: { n: 100, sum: 26 } }, inference: inf(-0.42, 1) });
  const s = summarize(e, r, { margin: 0.12 });
  expect(s.rows[3]!.skewed).toBe(true);
  expect(s.outcome).toBe('not_proven');
  expect(s.unproven.map(u => u.name)).toEqual(['llm_error']);
});

test('detects arms that started logging exposures at different times', () => {
  const s = summarize(exp, res(0.4));
  expect(s.firstExposure).toEqual({ control: '2026-11-28T06:00:00+00:00', candidate: '2026-11-28T10:00:00+00:00' });
  expect(s.staggeredStartHours).toBe(4);
});
