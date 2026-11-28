import { readFileSync } from 'node:fs';

/** One upstream an experiment arm can be sent to. Any OpenAI-compatible base URL works. */
export interface Route {
  /** e.g. https://api.example.com/v1 (the router appends /chat/completions) */
  baseUrl: string;
  /** Model name sent upstream; overrides whatever the client asked for. */
  model: string;
  /** Name of the env var holding the upstream API key. Keys never live in config files. */
  apiKeyEnv?: string;
  /** USD per million tokens. */
  price?: { input: number; output: number };
  /** Extra headers for this upstream (no secrets here; use apiKeyEnv). */
  headers?: Record<string, string>;
}

export interface RoutesFile {
  /** Route used for control, for the kill switch and whenever Flagsmith can't be reached. */
  control: string;
  routes: Record<string, Route>;
}

export interface Config {
  port: number;
  routes: RoutesFile;
  flagsmith: {
    environmentKey?: string;
    apiUrl?: string;
    /** Path to an environment document; serves flags with no network at all. */
    offlineFile?: string;
    refreshSeconds: number;
    enableEvents: boolean;
    eventsApiUrl?: string;
  };
  flags: { route: string; killSwitch: string };
  /** Salt for hashing caller identities before they are used as Flagsmith identifiers. */
  idSalt: string;
  /** Retry a failed candidate call on control (the failure still counts against the candidate). */
  fallbackToControl: boolean;
  /** Decision budget: if flags take longer than this, serve control. */
  decisionTimeoutMs: number;
  upstreamTimeoutMs: number;
  /** Optional comma-separated allowlist of client keys. Empty = open (fine for local demos only). */
  clientKeys: Set<string>;
  /** Expose x-router-variant / x-router-model response headers. */
  exposeVariantHeaders: boolean;
}

export function loadRoutes(path: string): RoutesFile {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as RoutesFile;
  validateRoutes(parsed);
  return parsed;
}

export function validateRoutes(r: RoutesFile) {
  if (!r || typeof r !== 'object' || !r.routes || typeof r.routes !== 'object') {
    throw new Error('routes file must look like {"control": "<name>", "routes": {...}}');
  }
  if (!r.routes[r.control]) throw new Error(`control route "${r.control}" is not defined in routes`);
  for (const [name, route] of Object.entries(r.routes)) {
    if (!route.baseUrl || !route.model) throw new Error(`route "${name}" needs baseUrl and model`);
  }
}

const bool = (v: string | undefined, d: boolean) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const routesPath = env.ROUTES_FILE ?? 'routes.json';
  const idSalt = env.ROUTER_ID_SALT ?? '';
  if (!idSalt) console.warn('[router] ROUTER_ID_SALT is not set; using an empty salt (set one in production)');
  return {
    port: Number(env.PORT ?? 8787),
    routes: loadRoutes(routesPath),
    flagsmith: {
      environmentKey: env.FLAGSMITH_ENVIRONMENT_KEY || undefined,
      apiUrl: env.FLAGSMITH_API_URL || undefined,
      offlineFile: env.FLAGSMITH_OFFLINE_FILE || undefined,
      refreshSeconds: Number(env.FLAGSMITH_REFRESH_SECONDS ?? 15),
      enableEvents: bool(env.FLAGSMITH_EVENTS, false),
      eventsApiUrl: env.FLAGSMITH_EVENTS_API_URL || undefined,
    },
    flags: {
      route: env.FLAG_ROUTE ?? 'model_route',
      killSwitch: env.FLAG_KILL_SWITCH ?? 'candidate_enabled',
    },
    idSalt,
    fallbackToControl: bool(env.FALLBACK_TO_CONTROL, true),
    decisionTimeoutMs: Number(env.DECISION_TIMEOUT_MS ?? 250),
    upstreamTimeoutMs: Number(env.UPSTREAM_TIMEOUT_MS ?? 120_000),
    clientKeys: new Set((env.ROUTER_CLIENT_KEYS ?? '').split(',').map(s => s.trim()).filter(Boolean)),
    exposeVariantHeaders: bool(env.EXPOSE_VARIANT_HEADERS, true),
  };
}

export function costUsd(route: Route, promptTokens: number, completionTokens: number): number {
  if (!route.price) return 0;
  return (promptTokens * route.price.input + completionTokens * route.price.output) / 1_000_000;
}
