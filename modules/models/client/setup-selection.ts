/** Shared by first run and Admin. The server proposes only currently usable models, even for saved overrides. */
export interface SetupFeature {
  id: string;
  withheld: boolean;
  setupIssue?: string;
  setupRequires?: string[];
  uses: { enabled?: boolean; proposal?: { model: string } }[];
}

export function isFeatureReady(feature: SetupFeature) {
  const active = feature.uses.filter(use => use.enabled !== false);
  return !feature.withheld && !feature.setupIssue && active.length > 0 && active.every(use => use.proposal);
}

/** Never silently add a feature that can send additional data, even when another feature needs it. */
export function missingSelection<T extends SetupFeature>(features: T[], selected: Set<string>) {
  for (const feature of features) {
    if (!selected.has(feature.id)) continue;
    const required = feature.setupRequires?.find(id => !selected.has(id));
    if (required) return features.find(entry => entry.id === required);
  }
}

export function setupIssues(features: SetupFeature[]) {
  return [...new Set(features.flatMap(feature => feature.setupIssue ? [feature.setupIssue] : []))];
}
