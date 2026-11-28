// Stand-in for the two Flagsmith endpoints the router talks to, for offline development:
//   GET  /api/v1/environment-document/   (polled by the SDK in local-evaluation mode)
//   POST /v1/events                       (Experimentation exposure + metric events)
// The document is re-read from disk on every poll, so `bun run flag kill` takes effect within
// FLAGSMITH_REFRESH_SECONDS, just like flipping the toggle in the Flagsmith dashboard.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { buildEnvironmentDocument } from './envdoc.ts';

export function createMockFlagsmith(docPath: string) {
  if (!existsSync(docPath))
    writeFileSync(docPath, JSON.stringify(buildEnvironmentDocument({ candidatePercent: 10, candidateEnabled: true, experiment: { id: 1, name: 'Cheaper model, same quality?' } }), null, 2));
  const events = new Map<string, number>();
  const exposures = new Map<string, Set<string>>(); // variant -> identities
  let polls = 0;
  return {
    events,
    exposures,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (req.method === 'GET' && url.pathname === '/api/v1/environment-document/') {
        polls++;
        if (!req.headers.get('x-environment-key')?.startsWith('ser.')) return new Response('forbidden', { status: 403 });
        return new Response(readFileSync(docPath, 'utf8'), { headers: { 'content-type': 'application/json' } });
      }
      if (req.method === 'POST' && url.pathname === '/v1/events') {
        const body = (await req.json()) as { events: { event: string; identifier: string; value: string | null }[] };
        for (const e of body.events ?? []) {
          events.set(e.event, (events.get(e.event) ?? 0) + 1);
          if (e.event === '$flag_exposure') {
            const k = e.value ?? 'null';
            if (!exposures.has(k)) exposures.set(k, new Set());
            exposures.get(k)!.add(e.identifier);
          }
        }
        return new Response(null, { status: 202 });
      }
      if (url.pathname === '/_mock/events')
        return Response.json({
          polls,
          events: Object.fromEntries(events),
          exposedIdentities: Object.fromEntries([...exposures].map(([k, v]) => [k, v.size])),
        });
      return new Response('not found', { status: 404 });
    },
  };
}

if (import.meta.main) {
  const port = Number(process.env.MOCK_FLAGSMITH_PORT ?? 9200);
  const doc = process.env.MOCK_FLAGSMITH_DOC ?? 'demo/environment.json';
  const m = createMockFlagsmith(doc);
  Bun.serve({ port, fetch: m.fetch });
  console.log(`[mock-flagsmith] serving ${doc} at http://localhost:${port}/api/v1/  (events summary: /_mock/events)`);
}
