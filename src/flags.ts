import { Flagsmith, LocalFileHandler, type Flags } from '@flagsmith/nodejs';
import type { Config } from './config.ts';

/** The slice of the Flagsmith client the router depends on (lets tests swap in a fake). */
export interface FlagSource {
  getIdentityFlags(identifier: string): Promise<Pick<Flags, 'getFlag'>>;
  trackExposureEvent?(feature: string, opts: { identifier: string; value?: string; metadata?: Record<string, unknown> }): void;
  trackEvent?(event: string, opts: { identifier?: string; value?: number; metadata?: Record<string, unknown> }): void;
  close?(): Promise<void>;
}

export type DecisionReason =
  | 'flag' // served whatever model_route evaluated to for this identity
  | 'kill_switch' // candidate_enabled is off (or missing): everyone gets control
  | 'flag_disabled' // model_route itself is disabled
  | 'unknown_route' // flag value doesn't name a configured route
  | 'anonymous' // no identity on the request: never experiment on anonymous traffic
  | 'flagsmith_unavailable'; // evaluation failed or blew the time budget

export interface Decision {
  /** Arm label used in stats and Flagsmith events (the route name). */
  variant: string;
  reason: DecisionReason;
  /** Flagsmith says this identity is enrolled in a running Experiment on model_route. */
  inExperiment: boolean;
  experimentId?: number;
  /** Flagsmith's variant key for the identity (multivariate option key), when present. */
  flagVariant?: string;
}

export interface DeciderOptions {
  routeFlag: string;
  killSwitchFlag: string;
  control: string;
  routes: Set<string>;
  timeoutMs: number;
  /** Record a Flagsmith exposure event when an enrolled identity is actually served its arm. */
  emitExposures: boolean;
}

export class Decider {
  constructor(private readonly source: FlagSource | null, private readonly o: DeciderOptions) {}

  async decide(identity: string | null): Promise<Decision> {
    const control = (reason: DecisionReason): Decision => ({ variant: this.o.control, reason, inExperiment: false });
    if (!identity) return control('anonymous');
    if (!this.source) return control('flagsmith_unavailable');

    let flags: Pick<Flags, 'getFlag'>;
    try {
      flags = await withTimeout(this.source.getIdentityFlags(identity), this.o.timeoutMs);
    } catch {
      return control('flagsmith_unavailable');
    }

    const kill = flags.getFlag(this.o.killSwitchFlag);
    // Missing flag -> default handler -> enabled=false. Fail closed: no flag, no candidate.
    if (!kill.enabled) return control(kill.isDefault ? 'flagsmith_unavailable' : 'kill_switch');

    const route = flags.getFlag(this.o.routeFlag) as ReturnType<Flags['getFlag']> & {
      variant?: string;
      experiment?: { id: number; inExperiment: boolean };
    };
    if (!route.enabled) return control(route.isDefault ? 'flagsmith_unavailable' : 'flag_disabled');
    const variant = typeof route.value === 'string' ? route.value.trim() : String(route.value ?? '');
    if (!this.o.routes.has(variant)) return control('unknown_route');

    const d: Decision = {
      variant,
      reason: 'flag',
      inExperiment: !!route.experiment?.inExperiment,
      experimentId: route.experiment?.id,
      flagVariant: route.variant,
    };
    // Flagsmith reports the variant by the multivariate option's key, which is null unless one is set
    // on the option. Fall back to the served value so both arms always log exposures.
    const exposedAs = route.variant ?? variant;
    if (this.o.emitExposures && d.inExperiment && this.source.trackExposureEvent) {
      try {
        this.source.trackExposureEvent(this.o.routeFlag, {
          identifier: identity,
          value: exposedAs,
          metadata: { experiment_id: d.experimentId },
        });
      } catch {
        /* analytics must never break routing */
      }
    }
    return d;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('flag evaluation timed out')), ms);
    p.then(
      v => (clearTimeout(t), resolve(v)),
      e => (clearTimeout(t), reject(e)),
    );
  });
}

const quietLogger = {
  level: 'warn',
  error: (...a: unknown[]) => console.error('[flagsmith]', ...a.map(x => (x instanceof Error ? x.message : x))),
  warn: (...a: unknown[]) => console.warn('[flagsmith]', ...a),
  info: () => {},
  debug: () => {},
  trace: () => {},
  fatal: (...a: unknown[]) => console.error('[flagsmith]', ...a),
  child() {
    return this;
  },
};

/**
 * Build the Flagsmith client:
 *  - FLAGSMITH_OFFLINE_FILE set  -> offline mode from an environment document (no network at all)
 *  - FLAGSMITH_ENVIRONMENT_KEY   -> local evaluation: the SDK polls the environment document and
 *                                   evaluates every identity in-process. No per-request call, and
 *                                   identities/traits are never sent to Flagsmith for evaluation.
 *  - neither                     -> null: every request goes to control.
 */
export function createFlagSource(cfg: Config['flagsmith'], fetchImpl?: typeof fetch): FlagSource | null {
  const defaults = (_name: string) => ({ enabled: false, isDefault: true, value: null }) as any;
  if (cfg.offlineFile) {
    return new Flagsmith({
      offlineMode: true,
      offlineHandler: new LocalFileHandler(cfg.offlineFile),
      logger: quietLogger as any,
    }) as unknown as FlagSource;
  }
  if (!cfg.environmentKey) return null;
  return new Flagsmith({
    environmentKey: cfg.environmentKey,
    apiUrl: cfg.apiUrl,
    enableLocalEvaluation: true,
    environmentRefreshIntervalSeconds: cfg.refreshSeconds,
    requestTimeoutSeconds: 5,
    retries: 1,
    defaultFlagHandler: defaults,
    enableEvents: cfg.enableEvents,
    eventProcessorConfig: cfg.enableEvents && cfg.eventsApiUrl ? { eventsApiUrl: cfg.eventsApiUrl } : undefined,
    fetch: fetchImpl,
    logger: quietLogger as any,
  }) as unknown as FlagSource;
}
