import type { Route } from './config.ts';

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  estimated: boolean;
}

export type UpstreamResult =
  | { ok: true; response: Response; startedAt: number }
  | { ok: false; status: number; body: string; startedAt: number };

/** Statuses worth retrying on control: the candidate is broken, not the request. */
export const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504]);

export async function callUpstream(
  route: Route,
  body: Record<string, unknown>,
  opts: { timeoutMs: number; fetchImpl?: typeof fetch; signal?: AbortSignal; env?: Record<string, string | undefined> },
): Promise<UpstreamResult> {
  const env = opts.env ?? process.env;
  const stream = body.stream === true;
  const payload: Record<string, unknown> = { ...body, model: route.model };
  if (stream) {
    // Ask for a final usage chunk so cost is exact rather than estimated.
    payload.stream_options = { ...(body.stream_options as object | undefined), include_usage: true };
  }
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(route.headers ?? {}) };
  const key = route.apiKeyEnv ? env[route.apiKeyEnv] : undefined;
  if (key) headers.authorization = `Bearer ${key}`;

  const startedAt = performance.now();
  const signals = [AbortSignal.timeout(opts.timeoutMs)];
  if (opts.signal) signals.push(opts.signal);
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${route.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.any(signals),
    });
    if (!res.ok) return { ok: false, status: res.status, body: await res.text().catch(() => ''), startedAt };
    return { ok: true, response: res, startedAt };
  } catch (e) {
    return { ok: false, status: 502, body: JSON.stringify({ error: { message: `upstream unreachable: ${(e as Error).message}` } }), startedAt };
  }
}

export function extractUsage(u: any): Omit<Usage, 'estimated'> | null {
  if (!u || typeof u !== 'object') return null;
  const p = Number(u.prompt_tokens ?? u.input_tokens);
  const c = Number(u.completion_tokens ?? u.output_tokens);
  if (!Number.isFinite(p) || !Number.isFinite(c)) return null;
  return { promptTokens: p, completionTokens: c };
}

/** ~4 chars per token. Only used when an upstream doesn't report usage. */
export function estimateTokens(text: string) {
  return Math.ceil(text.length / 4);
}

export function promptText(body: Record<string, unknown>): string {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  return msgs
    .map((m: any) => (typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.map((p: any) => p?.text ?? '').join(' ') : ''))
    .join('\n');
}

export interface StreamOutcome {
  ok: boolean;
  ttftMs?: number;
  totalMs: number;
  usage: Usage;
  responseId?: string;
}

/**
 * Pass an upstream SSE stream through untouched while watching it for the first content token,
 * the usage chunk and the response id. `onDone` fires exactly once, when the stream ends,
 * errors, or the client goes away.
 */
export function teeSse(
  upstream: Response,
  startedAt: number,
  prompt: string,
  onDone: (o: StreamOutcome) => void,
): ReadableStream<Uint8Array> {
  const reader = upstream.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let ttftMs: number | undefined;
  let usage: Omit<Usage, 'estimated'> | null = null;
  let responseId: string | undefined;
  let outChars = 0;
  let sawDone = false;
  let finished = false;

  const finish = (ok: boolean) => {
    if (finished) return;
    finished = true;
    const u: Usage = usage
      ? { ...usage, estimated: false }
      : { promptTokens: estimateTokens(prompt), completionTokens: Math.ceil(outChars / 4), estimated: true };
    onDone({ ok, ttftMs, totalMs: performance.now() - startedAt, usage: u, responseId });
  };

  const scan = (text: string) => {
    buf += text;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        sawDone = true;
        continue;
      }
      try {
        const chunk = JSON.parse(data);
        responseId ??= chunk.id;
        if (chunk.error) continue;
        const delta = chunk.choices?.[0]?.delta;
        const piece = (delta?.content ?? '') + (delta?.reasoning_content ?? '') + (delta?.tool_calls ? JSON.stringify(delta.tool_calls) : '');
        if (piece) {
          outChars += piece.length;
          ttftMs ??= performance.now() - startedAt;
        }
        usage = extractUsage(chunk.usage) ?? usage;
      } catch {
        /* non-JSON keepalive etc. */
      }
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          // A stream that ends without [DONE] was cut off upstream: count it as an error.
          finish(sawDone || usage !== null);
          controller.close();
          return;
        }
        scan(decoder.decode(value, { stream: true }));
        controller.enqueue(value);
      } catch (e) {
        finish(false);
        controller.error(e);
      }
    },
    cancel(reason) {
      // Client hung up. Not the model's fault; record what we have as a success if tokens flowed.
      finish(ttftMs !== undefined);
      return reader.cancel(reason);
    },
  });
}
