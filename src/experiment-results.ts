// Reads a Flagsmith Experimentation result (primary metric + guardrails) and turns it into a
// ship / don't-ship readout. The Flagsmith UI headlines the primary metric; this checks every metric.

export interface FsExperiment {
  name: string;
  hypothesis?: string;
  metrics: { metric: number; metric_name: string; aggregation: string; expected_direction: string }[];
}

export interface FsResults {
  as_of: string;
  payload: {
    metrics: {
      metric_id: number;
      variants: Record<string, { n: number; sum: number }>;
      inference: Record<string, { lift: number; ci_low: number; ci_high: number; chance_to_win: number }>;
    }[];
    exposures_timeseries?: { points: { bucket: string; new_identities: Record<string, number> }[] };
  };
}

export type Verdict = 'better' | 'worse' | 'inconclusive';

export interface MetricRow {
  name: string;
  aggregation: string;
  direction: string;
  primary: boolean;
  variant: string;
  control: { n: number; mean: number };
  candidate: { n: number; mean: number };
  lift: number;
  ciLow: number;
  ciHigh: number;
  /** Flagsmith's probability that the variant beats control in the metric's expected direction. */
  chanceToWin: number;
  verdict: Verdict;
  /** Guardrail check: the worst end of the 95% CI is within the margin (non-inferiority). */
  nonInferior: boolean;
  /** Occurrence metric while the arms started logging exposures at different times. */
  skewed: boolean;
}

export type Outcome = 'holds' | 'fails' | 'not_proven';

export interface Summary {
  asOf: string;
  rows: MetricRow[];
  /**
   * holds: primary metric better and every guardrail shown not worse than the margin.
   * fails: primary metric worse, or a guardrail significantly worse.
   * not_proven: anything in between (guardrail CI too wide, or metric skewed). Don't ship on this.
   */
  outcome: Outcome;
  holds: boolean;
  failing: string[];
  unproven: { name: string; reason: string }[];
  /** First exposure hour per arm, and a warning when the arms did not start together. */
  firstExposure: Record<string, string>;
  staggeredStartHours: number;
}

export function verdictOf(chanceToWin: number, threshold = 0.95): Verdict {
  if (chanceToWin >= threshold) return 'better';
  if (chanceToWin <= 1 - threshold) return 'worse';
  return 'inconclusive';
}

export function summarize(exp: FsExperiment, res: FsResults, opts: { controlKey?: string; margin?: number } = {}): Summary {
  const controlKey = opts.controlKey ?? 'control';
  const margin = opts.margin ?? 0.02;
  const firstExposure: Record<string, string> = {};
  for (const p of res.payload.exposures_timeseries?.points ?? []) {
    for (const [arm, n] of Object.entries(p.new_identities)) if (n > 0 && !firstExposure[arm]) firstExposure[arm] = p.bucket;
  }
  const starts = Object.values(firstExposure).map(t => Date.parse(t));
  const staggeredStartHours = starts.length > 1 ? (Math.max(...starts) - Math.min(...starts)) / 3_600_000 : 0;

  const rows: MetricRow[] = [];
  exp.metrics.forEach((m, i) => {
    const r = res.payload.metrics.find(x => x.metric_id === m.metric);
    if (!r) return;
    const c = r.variants[controlKey];
    for (const [variant, inf] of Object.entries(r.inference)) {
      const v = r.variants[variant];
      if (!c || !v) continue;
      rows.push({
        name: m.metric_name,
        aggregation: m.aggregation,
        direction: m.expected_direction,
        primary: i === 0,
        variant,
        control: { n: c.n, mean: c.n ? c.sum / c.n : 0 },
        candidate: { n: v.n, mean: v.n ? v.sum / v.n : 0 },
        lift: inf.lift,
        ciLow: inf.ci_low,
        ciHigh: inf.ci_high,
        chanceToWin: inf.chance_to_win,
        verdict: verdictOf(inf.chance_to_win),
        // lift is relative to control; the bad direction is up for "decrease" metrics, down otherwise
        nonInferior: m.expected_direction === 'decrease' ? inf.ci_high <= margin : inf.ci_low >= -margin,
        skewed: m.aggregation === 'occurrence' && staggeredStartHours >= 1,
      });
    }
  });
  const primary = rows.filter(r => r.primary);
  const failing = rows.filter(r => r.verdict === 'worse' && !r.skewed).map(r => r.name);
  const unproven: { name: string; reason: string }[] = [];
  for (const r of rows) {
    if (r.skewed) unproven.push({ name: r.name, reason: 'skewed by staggered start' });
    else if (r.primary && r.verdict !== 'better' && r.verdict !== 'worse') unproven.push({ name: r.name, reason: 'not significant yet' });
    else if (!r.primary && r.verdict !== 'worse' && !r.nonInferior) {
      const bad = r.direction === 'decrease' ? r.ciHigh : -r.ciLow;
      unproven.push({ name: r.name, reason: `could be up to ${(100 * bad).toFixed(1)}% worse` });
    }
  }
  const outcome: Outcome = failing.length ? 'fails' : primary.length && !unproven.length ? 'holds' : 'not_proven';
  return { asOf: res.as_of, rows, outcome, holds: outcome === 'holds', failing, unproven, firstExposure, staggeredStartHours };
}
