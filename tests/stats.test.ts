import { describe, expect, test } from 'bun:test';
import { normCdf, quantile, Reservoir, StatsStore, twoProportionTest, welchTest } from '../src/stats.ts';

describe('normCdf', () => {
  test('matches known values', () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 6);
    expect(normCdf(1.959964)).toBeCloseTo(0.975, 5);
    expect(normCdf(-1.959964)).toBeCloseTo(0.025, 5);
    expect(normCdf(3)).toBeCloseTo(0.99865, 5);
  });
});

describe('twoProportionTest', () => {
  test('textbook example: 45/500 vs 25/500', () => {
    // pooled p = 0.07, SE = sqrt(.07*.93*(2/500)) = 0.016137, z = -0.04/0.016137 = -2.4788
    const t = twoProportionTest(45, 500, 25, 500)!;
    expect(t.pA).toBeCloseTo(0.09);
    expect(t.pB).toBeCloseTo(0.05);
    expect(t.z).toBeCloseTo(-2.4788, 3);
    expect(t.pValue).toBeCloseTo(0.01318, 3);
    expect(t.ci95[0]).toBeLessThan(-0.04);
    expect(t.ci95[1]).toBeLessThan(0);
    expect(t.probBGreater).toBeLessThan(0.01);
  });
  test('identical arms are not significant', () => {
    const t = twoProportionTest(10, 200, 10, 200)!;
    expect(t.diff).toBe(0);
    expect(t.pValue).toBeCloseTo(1, 6);
    expect(t.probBGreater).toBeCloseTo(0.5, 6);
  });
  test('zero errors on both sides does not divide by zero', () => {
    const t = twoProportionTest(0, 100, 0, 100)!;
    expect(t.pValue).toBe(1);
    expect(t.probBGreater).toBe(0.5);
  });
  test('empty arm -> null', () => {
    expect(twoProportionTest(0, 0, 1, 10)).toBeNull();
  });
});

describe('welchTest', () => {
  test('difference of means and CI', () => {
    const a = { n: 100, mean: 500, variance: 100 ** 2 };
    const b = { n: 100, mean: 450, variance: 100 ** 2 };
    const t = welchTest(a, b)!;
    // SE = sqrt(100 + 100) = 14.142, z = -3.5355
    expect(t.diff).toBe(-50);
    expect(t.ci95[0]).toBeCloseTo(-50 - 1.96 * 14.1421, 1);
    expect(t.ci95[1]).toBeCloseTo(-50 + 1.96 * 14.1421, 1);
    expect(t.pValue).toBeCloseTo(0.000407, 4);
    expect(t.probBGreater).toBeLessThan(0.001);
  });
  test('needs two samples per arm', () => {
    expect(welchTest({ n: 1, mean: 1, variance: 0 }, { n: 10, mean: 1, variance: 1 })).toBeNull();
  });
});

describe('Reservoir', () => {
  test('exact moments, bounded memory', () => {
    const r = new Reservoir(100);
    for (let i = 1; i <= 10_000; i++) r.add(i);
    expect(r.n).toBe(10_000);
    expect(r.mean).toBeCloseTo(5000.5, 6);
    // variance of 1..n = n(n+1)/12
    expect(r.variance).toBeCloseTo((10_000 * 10_001) / 12, 0);
    expect(r.quantile(0.5)).toBeGreaterThan(3000);
    expect(r.quantile(0.5)).toBeLessThan(7000);
  });
  test('quantile interpolates', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([], 0.5)).toBe(0);
  });
});

describe('StatsStore verdicts', () => {
  const rec = (variant: string, ok: boolean, ms: number, cost: number) => ({
    variant, model: variant, ok, status: ok ? 200 : 500, stream: true, ttftMs: ms / 2, totalMs: ms, promptTokens: 10, completionTokens: 20, costUsd: cost,
  });
  test('collecting until both arms have enough samples', () => {
    const s = new StatsStore('control');
    for (let i = 0; i < 5; i++) s.record(rec('control', true, 100, 0.01));
    for (let i = 0; i < 5; i++) s.record(rec('candidate', true, 50, 0.002));
    expect(s.compare().candidate!.every(v => v.status === 'collecting')).toBe(true);
  });
  test('a clearly cheaper, faster candidate wins on cost and latency; errors are excluded from latency', () => {
    const s = new StatsStore('control');
    for (let i = 0; i < 400; i++) s.record(rec('control', i % 50 !== 0, 900 + (i % 7) * 30, 0.004 + (i % 5) * 0.0002));
    for (let i = 0; i < 400; i++) s.record(rec('candidate', i % 50 !== 0, 500 + (i % 7) * 30, 0.001 + (i % 5) * 0.0001));
    const v = Object.fromEntries(s.compare().candidate!.map(x => [x.metric, x]));
    expect(v.cost_per_request_usd!.status).toBe('candidate_better');
    expect(v.total_ms!.status).toBe('candidate_better');
    expect(v.cost_per_request_usd!.lift!).toBeLessThan(-0.5);
    expect(v.error_rate!.status).toBe('inconclusive'); // identical error rates
    const snap: any = s.snapshot();
    expect(snap.variants.control.errors).toBe(8);
    expect(snap.variants.control.totalMs.n).toBe(392);
  });
  test('thumbs-up rate only appears once there is feedback, higher is better', () => {
    const s = new StatsStore('control');
    s.record(rec('control', true, 1, 0));
    s.record(rec('candidate', true, 1, 0));
    expect(s.compare().candidate!.find(v => v.metric === 'thumbs_up_rate')).toBeUndefined();
    for (let i = 0; i < 200; i++) s.recordFeedback('control', i % 10 < 5);
    for (let i = 0; i < 200; i++) s.recordFeedback('candidate', i % 10 < 8);
    const t = s.compare().candidate!.find(v => v.metric === 'thumbs_up_rate')!;
    expect(t.better).toBe('higher');
    expect(t.status).toBe('candidate_better');
  });
});
