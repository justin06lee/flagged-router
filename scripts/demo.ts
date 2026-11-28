// Zero-key demo: mock Flagsmith + mock provider + router (+ simulator) in one command.
//   bun run demo                 # services + simulated traffic
//   bun run demo -- --no-sim     # services only (run `bun run simulate` yourself)
// Then open http://localhost:8787 and flip flags with `bun run flag kill|restore|split N`.

import { startRouter } from '../src/server.ts';
import { loadConfig } from '../src/config.ts';
import { createMockFlagsmith } from '../src/mock-flagsmith.ts';
import { createMockProvider, loadMockConfig } from '../src/mock-provider.ts';

const fsPort = 9200;
const mockFs = createMockFlagsmith(process.env.MOCK_FLAGSMITH_DOC ?? 'demo/environment.json');
Bun.serve({ port: fsPort, fetch: mockFs.fetch });
const provider = createMockProvider(loadMockConfig('demo/mock-models.json'));
Bun.serve({ port: 9100, fetch: provider.fetch, idleTimeout: 255 });
console.log('[demo] mock Flagsmith on :9200, mock provider on :9100');

const env = {
  ...process.env,
  ROUTES_FILE: process.env.ROUTES_FILE ?? 'routes.demo.json',
  ROUTER_ID_SALT: process.env.ROUTER_ID_SALT ?? 'demo-salt',
  // Real local-evaluation code path: the SDK polls the (mock) environment document every 3s.
  FLAGSMITH_ENVIRONMENT_KEY: process.env.FLAGSMITH_ENVIRONMENT_KEY ?? 'ser.local-demo',
  FLAGSMITH_API_URL: process.env.FLAGSMITH_API_URL ?? `http://localhost:${fsPort}/api/v1/`,
  FLAGSMITH_REFRESH_SECONDS: process.env.FLAGSMITH_REFRESH_SECONDS ?? '3',
  FLAGSMITH_EVENTS: process.env.FLAGSMITH_EVENTS ?? 'true',
  FLAGSMITH_EVENTS_API_URL: process.env.FLAGSMITH_EVENTS_API_URL ?? `http://localhost:${fsPort}/`,
};
const { shutdown } = startRouter(loadConfig(env));
console.log('[demo] dashboard: http://localhost:8787   flags: bun run flag status|kill|restore|split N');

let sim: ReturnType<typeof Bun.spawn> | undefined;
if (!process.argv.includes('--no-sim')) {
  sim = Bun.spawn(['bun', 'scripts/simulate.ts', '--duration', '0', ...process.argv.slice(2).filter(x => x !== '--no-sim')], {
    stdout: 'inherit',
    stderr: 'inherit',
  });
}
process.on('SIGINT', async () => {
  sim?.kill();
  await shutdown();
  console.log('[demo] Flagsmith events received by mock:', JSON.stringify(Object.fromEntries(mockFs.events)));
  process.exit(0);
});
