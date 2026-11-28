// Per-variant metrics and the small amount of statistics needed to compare them.
// No dependencies: normal CDF, two-proportion z-test, Welch's t (normal approx), percentiles.

export interface RequestRecord {
  variant: string;
  model: string;
  ok: boolean;
  status: number;
  stream: boolean;
  ttftMs?: number; // time to first token (streaming) or to response (non-streaming)
  totalMs: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
}

/** Fixed-size uniform sample of a numeric stream (Vitter's algorithm R) plus exact running moments. */
export class Reservoir {
  private samples: number[] = [];
  private seen = 0;
  private sum = 0;
  private sumSq = 0;
  constructor(private readonly cap = 5000, private readonly rand: () => number = Math.random) {}

  add(x: number) {
    this.seen++;
    this.sum += x;
    this.sumSq += x * x;
    if (this.samples.length < this.cap) this.samples.push(x);
    else {
      const j = Math.floor(this.rand() * this.seen);
      if (j < this.cap) this.samples[j] = x;
    }
  }
  get n() {
    return this.seen;
  }
  get mean() {
    return this.seen ? this.sum / this.seen : 0;
  }
  /** Sample variance (n-1). */
  get variance() {
    if (this.seen < 2) return 0;
    return Math.max(0, (this.sumSq - (this.sum * this.sum) / this.seen) / (this.seen - 1));
  }
  quantile(q: number) {
    return quantile(this.samples, q);
  }
}

export function quantile(xs: number[], q: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

/** Standard normal CDF (Abramowitz & Stegun 7.1.26 via erf), |error| < 1.5e-7. */
export function normCdf(z: number): number {
  const t = 1 / (1 + 0.3275911 * (Math.abs(z) / Math.SQRT2));
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-(z * z) / 2);
  return z >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

const Z95 = 1.959963984540054;

export interface ProportionTest {
  pA: number;
  pB: number;
  diff: number; // pB - pA
  ci95: [number, number]; // unpooled Wald CI for the difference
  z: number;
  pValue: number; // two-sided, pooled SE
  /** P(pB > pA) under a normal approximation (flat prior). */
  probBGreater: number;
}

/** Two-proportion z-test: A = control, B = candidate. */
export function twoProportionTest(xA: number, nA: number, xB: number, nB: number): ProportionTest | null {
  if (nA === 0 || nB === 0) return null;
  const pA = xA / nA;
  const pB = xB / nB;
  const diff = pB - pA;
  const pooled = (xA + xB) / (nA + nB);
  const sePooled = Math.sqrt(pooled * (1 - pooled) * (1 / nA + 1 / nB));
  const seUnpooled = Math.sqrt((pA * (1 - pA)) / nA + (pB * (1 - pB)) / nB);
  const z = sePooled > 0 ? diff / sePooled : 0;
  const pValue = sePooled > 0 ? 2 * (1 - normCdf(Math.abs(z))) : 1;
  const probBGreater = seUnpooled > 0 ? normCdf(diff / seUnpooled) : diff > 0 ? 1 : diff < 0 ? 0 : 0.5;
  return { pA, pB, diff, ci95: [diff - Z95 * seUnpooled, diff + Z95 * seUnpooled], z, pValue, probBGreater };
}

export interface MeanTest {
  meanA: number;
  meanB: number;
  diff: number; // meanB - meanA
  ci95: [number, number];
  pValue: number;
  /** P(meanB > meanA), normal approximation. */
  probBGreater: number;
}

/** Welch's comparison of means using a normal approximation (fine for n >= ~30 per arm). */
export function welchTest(
  a: { n: number; mean: number; variance: number },
  b: { n: number; mean: number; variance: number },
): MeanTest | null {
  if (a.n < 2 || b.n < 2) return null;
  const diff = b.mean - a.mean;
  const se = Math.sqrt(a.variance / a.n + b.variance / b.n);
  const z = se > 0 ? diff / se : 0;
  return {
    meanA: a.mean,
    meanB: b.mean,
    diff,
    ci95: [diff - Z95 * se, diff + Z95 * se],
    pValue: se > 0 ? 2 * (1 - normCdf(Math.abs(z))) : 1,
    probBGreater: se > 0 ? normCdf(z) : diff > 0 ? 1 : diff < 0 ? 0 : 0.5,
  };
}

/** 95% CI for a single mean. */
export function meanCi(r: { n: number; mean: number; variance: number }): [number, number] {
  if (r.n < 2) return [r.mean, r.mean];
  const h = Z95 * Math.sqrt(r.variance / r.n);
  return [r.mean - h, r.mean + h];
}

class VariantStats {
  requests = 0;
  errors = 0;
  streamed = 0;
  promptTokens = 0;
  completionTokens = 0;
  costUsd = 0;
  feedback = 0;
  thumbsUp = 0;
  models = new Map<string, number>();
  users = new Set<string>();
  ttft = new Reservoir();
  total = new Reservoir();
  cost = new Reservoir();
}

export interface Verdict {
  metric: string;
  better: 'lower' | 'higher';
  control: number;
  candidate: number;
  /** Relative change of candidate vs control, e.g. -0.31 = 31% lower. */
  lift: number | null;
  ci95: [number, number] | null;
  pValue: number | null;
  /** Probability the candidate is better on this metric. */
  chanceCandidateBetter: number | null;
  status: 'collecting' | 'candidate_better' | 'candidate_worse' | 'inconclusive';
}

export const MIN_PER_ARM = 30;

export class StatsStore {
  private variants = new Map<string, VariantStats>();
  readonly startedAt = Date.now();
  decisions = new Map<string, number>(); // reason -> count

  constructor(readonly controlVariant = 'control') {}

  private get(v: string) {
    let s = this.variants.get(v);
    if (!s) this.variants.set(v, (s = new VariantStats()));
    return s;
  }

  noteDecision(reason: string) {
    this.decisions.set(reason, (this.decisions.get(reason) ?? 0) + 1);
  }

  record(r: RequestRecord, userHash?: string) {
    const s = this.get(r.variant);
    s.requests++;
    if (userHash) s.users.add(userHash);
    if (r.stream) s.streamed++;
    s.models.set(r.model, (s.models.get(r.model) ?? 0) + 1);
    if (!r.ok) {
      s.errors++;
      return; // latency/cost of failed calls would pollute the success distributions
    }
    if (r.ttftMs !== undefined) s.ttft.add(r.ttftMs);
    s.total.add(r.totalMs);
    s.promptTokens += r.promptTokens;
    s.completionTokens += r.completionTokens;
    s.costUsd += r.costUsd;
    s.cost.add(r.costUsd);
  }

  recordFeedback(variant: string, thumbsUp: boolean) {
    const s = this.get(variant);
    s.feedback++;
    if (thumbsUp) s.thumbsUp++;
  }

  reset() {
    this.variants.clear();
    this.decisions.clear();
  }

  snapshot() {
    const variants: Record<string, unknown> = {};
    for (const [name, s] of this.variants) {
      variants[name] = {
        requests: s.requests,
        users: s.users.size,
        errors: s.errors,
        errorRate: s.requests ? s.errors / s.requests : 0,
        streamed: s.streamed,
        models: Object.fromEntries(s.models),
        ttftMs: summarize(s.ttft),
        totalMs: summarize(s.total),
        costPerRequestUsd: summarize(s.cost, 6),
        totalCostUsd: round(s.costUsd, 6),
        promptTokens: s.promptTokens,
        completionTokens: s.completionTokens,
        feedback: s.feedback,
        thumbsUpRate: s.feedback ? s.thumbsUp / s.feedback : null,
      };
    }
    return {
      since: new Date(this.startedAt).toISOString(),
      control: this.controlVariant,
      variants,
      decisions: Object.fromEntries(this.decisions),
      comparisons: this.compare(),
    };
  }

  /** Compare every non-control variant against control. */
  compare(): Record<string, Verdict[]> {
    const out: Record<string, Verdict[]> = {};
    const c = this.variants.get(this.controlVariant);
    if (!c) return out;
    for (const [name, v] of this.variants) {
      if (name === this.controlVariant) continue;
      out[name] = compareVariants(c, v);
    }
    return out;
  }
}

function compareVariants(c: VariantStats, v: VariantStats): Verdict[] {
  const verdicts: Verdict[] = [];
  const prop = (metric: string, better: 'lower' | 'higher', xc: number, nc: number, xv: number, nv: number) => {
    const t = twoProportionTest(xc, nc, xv, nv);
    const enough = nc >= MIN_PER_ARM && nv >= MIN_PER_ARM;
    verdicts.push(
      mkVerdict(metric, better, t ? t.pA : 0, t ? t.pB : 0, t?.ci95 ?? null, t?.pValue ?? null, t?.probBGreater ?? null, enough),
    );
  };
  const mean = (metric: string, better: 'lower' | 'higher', rc: Reservoir, rv: Reservoir) => {
    const t = welchTest(rc, rv);
    const enough = rc.n >= MIN_PER_ARM && rv.n >= MIN_PER_ARM;
    verdicts.push(mkVerdict(metric, better, rc.mean, rv.mean, t?.ci95 ?? null, t?.pValue ?? null, t?.probBGreater ?? null, enough));
  };
  prop('error_rate', 'lower', c.errors, c.requests, v.errors, v.requests);
  mean('ttft_ms', 'lower', c.ttft, v.ttft);
  mean('total_ms', 'lower', c.total, v.total);
  mean('cost_per_request_usd', 'lower', c.cost, v.cost);
  if (c.feedback || v.feedback) prop('thumbs_up_rate', 'higher', c.thumbsUp, c.feedback, v.thumbsUp, v.feedback);
  return verdicts;
}

function mkVerdict(
  metric: string,
  better: 'lower' | 'higher',
  control: number,
  candidate: number,
  ci95: [number, number] | null,
  pValue: number | null,
  probBGreater: number | null,
  enough: boolean,
): Verdict {
  const chance = probBGreater === null ? null : better === 'higher' ? probBGreater : 1 - probBGreater;
  let status: Verdict['status'] = 'collecting';
  if (enough && chance !== null) {
    status = chance >= 0.95 ? 'candidate_better' : chance <= 0.05 ? 'candidate_worse' : 'inconclusive';
  }
  return {
    metric,
    better,
    control,
    candidate,
    lift: control !== 0 ? (candidate - control) / control : null,
    ci95,
    pValue,
    chanceCandidateBetter: chance,
    status,
  };
}

function summarize(r: Reservoir, digits = 1) {
  const [lo, hi] = meanCi(r);
  return {
    n: r.n,
    mean: round(r.mean, digits),
    ci95: [round(lo, digits), round(hi, digits)],
    p50: round(r.quantile(0.5), digits),
    p95: round(r.quantile(0.95), digits),
  };
}

function round(x: number, d: number) {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}
