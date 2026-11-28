// Builds a Flagsmith environment document (the JSON the server SDK downloads for local evaluation)
// containing exactly the two flags the router uses. Used by tests, by the local mock Flagsmith and
// by `bun run flag` to flip flags during an offline demo. With a real Flagsmith project you never
// need this: the SDK fetches the real document.

export interface DocOptions {
  /** % of identities bucketed into the candidate option of model_route. */
  candidatePercent: number;
  /** candidate_enabled (the kill switch). */
  candidateEnabled: boolean;
  /** Whether model_route itself is enabled. */
  routeEnabled?: boolean;
  controlValue?: string;
  candidateValue?: string;
  /** Mark identities as enrolled in a Flagsmith Experiment (as the real API does while one runs). */
  experiment?: { id: number; name: string } | null;
}

export function buildEnvironmentDocument(o: DocOptions) {
  const experimentMeta = o.experiment ? { metadata: { experiment: { ...o.experiment, in_experiment: true } } } : {};
  return {
    api_key: 'local-demo-environment',
    name: 'Local demo',
    id: 1,
    project: {
      id: 1,
      name: 'flagged-router',
      hide_disabled_flags: false,
      organisation: { id: 1, name: 'demo', feature_analytics: false, persist_trait_data: false, stop_serving_flags: false },
      segments: [],
    },
    segment_overrides: [],
    feature_states: [
      {
        django_id: 101,
        featurestate_uuid: '5b1a6f9e-0000-4000-8000-000000000101',
        feature: { id: 1, name: 'model_route', type: 'MULTIVARIATE' },
        feature_segment: null,
        enabled: o.routeEnabled ?? true,
        feature_state_value: o.controlValue ?? 'control',
        multivariate_feature_state_values: [
          {
            id: 201,
            mv_fs_value_uuid: '5b1a6f9e-0000-4000-8000-000000000201',
            percentage_allocation: o.candidatePercent,
            multivariate_feature_option: { id: 301, key: 'candidate', value: o.candidateValue ?? 'candidate' },
          },
        ],
        ...experimentMeta,
      },
      {
        django_id: 102,
        featurestate_uuid: '5b1a6f9e-0000-4000-8000-000000000102',
        feature: { id: 2, name: 'candidate_enabled', type: 'STANDARD' },
        feature_segment: null,
        enabled: o.candidateEnabled,
        feature_state_value: null,
        multivariate_feature_state_values: [],
      },
    ],
    identity_overrides: [],
  };
}
