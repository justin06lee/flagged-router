// Flip flags in the local environment document served by the mock Flagsmith (offline demo only).
// With a real Flagsmith project, do this in the Flagsmith dashboard instead.
//
//   bun run flag status
//   bun run flag kill          # candidate_enabled = off -> everyone on control
//   bun run flag restore       # candidate_enabled = on
//   bun run flag split 50      # 50% of identities bucketed into candidate
//   bun run flag experiment on # mark identities as enrolled in a Flagsmith Experiment

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { buildEnvironmentDocument } from '../src/envdoc.ts';

const path = process.env.MOCK_FLAGSMITH_DOC ?? 'demo/environment.json';
const doc: any = existsSync(path)
  ? JSON.parse(readFileSync(path, 'utf8'))
  : buildEnvironmentDocument({ candidatePercent: 10, candidateEnabled: true, experiment: { id: 1, name: 'Cheaper model, same quality?' } });
const route = doc.feature_states.find((f: any) => f.feature.name === 'model_route');
const kill = doc.feature_states.find((f: any) => f.feature.name === 'candidate_enabled');
const [cmd, arg] = process.argv.slice(2);

switch (cmd) {
  case 'kill':
    kill.enabled = false;
    break;
  case 'restore':
    kill.enabled = true;
    break;
  case 'split': {
    const pct = Number(arg);
    if (!(pct >= 0 && pct <= 100)) throw new Error('usage: flag split <0-100>');
    route.multivariate_feature_state_values[0].percentage_allocation = pct;
    break;
  }
  case 'experiment':
    if (arg === 'off') delete route.metadata;
    else route.metadata = { experiment: { id: 1, name: 'Cheaper model, same quality?', in_experiment: true } };
    break;
  case 'status':
  case undefined:
    break;
  default:
    throw new Error(`unknown command ${cmd}`);
}
writeFileSync(path, JSON.stringify(doc, null, 2));
const pct = route.multivariate_feature_state_values[0].percentage_allocation;
console.log(
  `model_route: ${route.enabled ? 'on' : 'off'}, ${100 - pct}% control / ${pct}% candidate` +
    `${route.metadata?.experiment ? ' (experiment running)' : ''}  |  candidate_enabled: ${kill.enabled ? 'ON' : 'OFF (kill switch engaged)'}`,
);
