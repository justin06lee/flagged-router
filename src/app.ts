import { costUsd, type Config, type Route } from './config.ts';
import type { Decider, Decision, FlagSource } from './flags.ts';
import { callerIdentity } from './identity.ts';
import { callUpstream, estimateTokens, extractUsage, promptText, RETRYABLE, teeSse, type Usage } from './proxy.ts';
import { StatsStore } from './stats.ts';
import dashboardImport from './dashboard.html' with { type: 'text' };

// Imported as text (not an HTML bundle); Bun's types don't model that, hence the cast.
const dashboardHtml = dashboardImport as unknown as string;

export interface AppDeps {
  config: Config;
  decider: Decider;
  flags: FlagSource | null;
  stats?: StatsStore;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
}

/** Remembers which arm served a response so later feedback (thumbs up/down) can be attributed. */
class ResponseLog {
  private m = new Map<string, { variant: string; identity: string }>();
  constructor(private cap = 50_000) {}
  set(id: string, v: { variant: string; identity: string }) {
    if (this.m.size >= this.cap) this.m.delete(this.m.keys().next().value!);
    this.m.set(id, v);
  }
  get(id: string) {
    return this.m.get(id);
  }
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

const oaiError = (status: number, message: string, type = 'router_error') => json({ error: { message, type } }, status);

export function createApp(deps: AppDeps) {
  const { config } = deps;
  const stats = deps.stats ?? new StatsStore(config.routes.control);
  const responses = new ResponseLog();
  const control = config.routes.control;

  /** Send a conversion/value event to Flagsmith Experimentation. Never throws. */
  const track = (event: string, identity: string, value: number, d: Decision) => {
    if (!config.flagsmith.enableEvents || !deps.flags?.trackEvent) return;
    try {
      deps.flags.trackEvent(event, { identifier: identity, value, metadata: { variant: d.variant } });
    } catch {
      /* ignore */
    }
  };

  const afterCall = (
    d: Decision,
    identity: string | null,
    route: Route,
    r: { ok: boolean; status: number; stream: boolean; ttftMs?: number; totalMs: number; usage: Usage; responseId?: string },
  ) => {
    const cost = costUsd(route, r.usage.promptTokens, r.usage.completionTokens);
    stats.record(
      {
        variant: d.variant,
        model: route.model,
        ok: r.ok,
        status: r.status,
        stream: r.stream,
        ttftMs: r.ttftMs,
        totalMs: r.totalMs,
        promptTokens: r.usage.promptTokens,
        completionTokens: r.usage.completionTokens,
        costUsd: cost,
      },
      identity ?? undefined,
    );
    if (identity && r.responseId) responses.set(r.responseId, { variant: d.variant, identity });
    if (identity) {
      if (!r.ok) track('llm_error', identity, 1, d);
      else {
        track('llm_latency_ms', identity, Math.round(r.totalMs), d);
        if (r.ttftMs !== undefined) track('llm_ttft_ms', identity, Math.round(r.ttftMs), d);
        track('llm_cost_usd', identity, cost, d);
      }
    }
  };

  async function chat(req: Request): Promise<Response> {
    if (config.clientKeys.size) {
      const key = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim();
      if (!key || !config.clientKeys.has(key)) return oaiError(401, 'invalid API key', 'invalid_request_error');
    }
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return oaiError(400, 'body must be JSON', 'invalid_request_error');
    }
    if (!Array.isArray(body.messages)) return oaiError(400, '`messages` must be an array', 'invalid_request_error');

    const identity = callerIdentity({ headers: req.headers, body }, config.idSalt);
    const decision = await deps.decider.decide(identity);
    stats.noteDecision(decision.reason);
    const stream = body.stream === true;
    const prompt = promptText(body);

    const attempt = async (d: Decision, allowFallback: boolean): Promise<Response> => {
      const route = config.routes.routes[d.variant]!;
      const up = await callUpstream(route, body, { timeoutMs: config.upstreamTimeoutMs, fetchImpl: deps.fetchImpl, signal: req.signal, env: deps.env });
      const extra: Record<string, string> = config.exposeVariantHeaders
        ? { 'x-router-variant': d.variant, 'x-router-model': route.model, 'x-router-reason': d.reason }
        : {};

      if (!up.ok) {
        // Client hung up before the upstream answered: not the model's fault, don't score it.
        if (req.signal.aborted) return new Response(null, { status: 499 });
        afterCall(d, identity, route, {
          ok: false,
          status: up.status,
          stream,
          totalMs: performance.now() - up.startedAt,
          usage: { promptTokens: 0, completionTokens: 0, estimated: true },
        });
        if (allowFallback && RETRYABLE.has(up.status)) {
          stats.noteDecision('fallback_to_control');
          return attempt({ variant: control, reason: d.reason, inExperiment: false }, false).then(r => {
            r.headers.set('x-router-fallback-from', d.variant);
            return r;
          });
        }
        return new Response(up.body || JSON.stringify({ error: { message: `upstream error ${up.status}` } }), {
          status: up.status,
          headers: { 'content-type': 'application/json', ...extra },
        });
      }

      if (stream) {
        const out = teeSse(up.response, up.startedAt, prompt, o =>
          afterCall(d, identity, route, { ...o, status: o.ok ? 200 : 502, stream: true }),
        );
        return new Response(out, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', ...extra },
        });
      }

      const text = await up.response.text();
      const totalMs = performance.now() - up.startedAt;
      let parsed: any = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* pass through anyway */
      }
      const u = extractUsage(parsed?.usage);
      const content = parsed?.choices?.[0]?.message?.content ?? '';
      const usage: Usage = u
        ? { ...u, estimated: false }
        : { promptTokens: estimateTokens(prompt), completionTokens: estimateTokens(String(content)), estimated: true };
      // TTFT is only meaningful for streaming; non-streaming calls contribute to total latency only.
      afterCall(d, identity, route, { ok: parsed !== null, status: 200, stream: false, totalMs, usage, responseId: parsed?.id });
      return new Response(text, { status: 200, headers: { 'content-type': 'application/json', ...extra } });
    };

    return attempt(decision, config.fallbackToControl && decision.variant !== control);
  }

  async function feedback(req: Request): Promise<Response> {
    let b: any;
    try {
      b = await req.json();
    } catch {
      return oaiError(400, 'body must be JSON');
    }
    const id = String(b?.id ?? b?.response_id ?? '');
    const up = b?.thumbs_up ?? (b?.rating === 'up' ? true : b?.rating === 'down' ? false : undefined);
    if (!id || typeof up !== 'boolean') return oaiError(400, 'expected {"id": "<chat completion id>", "thumbs_up": true|false}');
    const r = responses.get(id);
    if (!r) return oaiError(404, 'unknown or expired response id');
    stats.recordFeedback(r.variant, up);
    track('llm_thumbs_up', r.identity, up ? 1 : 0, { variant: r.variant, reason: 'flag', inExperiment: false });
    return json({ ok: true, variant: config.exposeVariantHeaders ? r.variant : undefined });
  }

  const adminOk = (req: Request) => {
    const t = (deps.env ?? process.env).ROUTER_ADMIN_TOKEN;
    return !t || req.headers.get('authorization') === `Bearer ${t}`;
  };

  return {
    stats,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const p = url.pathname.replace(/\/+$/, '') || '/';
      if (req.method === 'POST' && p === '/v1/chat/completions') return chat(req);
      if (req.method === 'POST' && p === '/v1/feedback') return feedback(req);
      if (req.method === 'GET' && p === '/v1/models')
        return json({ object: 'list', data: [{ id: 'router', object: 'model', owned_by: 'flagged-router' }] });
      if (req.method === 'GET' && p === '/stats') {
        if (!adminOk(req)) return oaiError(401, 'admin token required');
        return json(stats.snapshot(), 200, { 'cache-control': 'no-store' });
      }
      if (req.method === 'POST' && p === '/stats/reset') {
        if (!adminOk(req)) return oaiError(401, 'admin token required');
        stats.reset();
        return json({ ok: true });
      }
      if (req.method === 'GET' && p === '/healthz') return json({ ok: true, flagsmith: deps.flags ? 'configured' : 'off (control only)' });
      if (req.method === 'GET' && (p === '/' || p === '/dashboard'))
        return new Response(dashboardHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      return oaiError(404, `no route for ${req.method} ${p}`);
    },
  };
}
