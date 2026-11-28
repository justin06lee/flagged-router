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
}

export interface Summary {
  asOf: string;
  rows: MetricRow[];
  /** Primary metric better and no guardrail worse. */
  holds: boolean;
  failing: string[];
  /** First exposure hour per arm, and a warning when the arms did not start together. */
  firstExposure: Record<string, string>;
  staggeredStartHours: number;
}

export function verdictOf(chanceToWin: number, threshold = 0.95): Verdict {
  if (chanceToWin >= threshold) return 'better';
  if (chanceToWin <= 1 - threshold) return 'worse';
  return 'inconclusive';
}

export function summarize(exp: FsExperiment, res: FsResults, controlKey = 'control'): Summary {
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
      });
    }
  });
  const primary = rows.filter(r => r.primary);
  const failing = rows.filter(r => !r.primary && r.verdict === 'worse').map(r => r.name);
  const holds = primary.length > 0 && primary.every(r => r.verdict === 'better') && failing.length === 0;

  const firstExposure: Record<string, string> = {};
  for (const p of res.payload.exposures_timeseries?.points ?? []) {
    for (const [arm, n] of Object.entries(p.new_identities)) if (n > 0 && !firstExposure[arm]) firstExposure[arm] = p.bucket;
  }
  const starts = Object.values(firstExposure).map(t => Date.parse(t));
  const staggeredStartHours = starts.length > 1 ? (Math.max(...starts) - Math.min(...starts)) / 3_600_000 : 0;
  return { asOf: res.as_of, rows, holds, failing, firstExposure, staggeredStartHours };
}
