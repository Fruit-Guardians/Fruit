import type { ChallengeStateStore } from "../kernel/state_store.js";
import type { Challenge, StartResult, StrategyHooks } from "../kernel/types.js";
import { runFallbackConclude, runWarmConclude } from "./conclude.js";
import { buildStaticSystemPrompt } from "./pacing.js";
import { runPreflight } from "./preflight/index.js";
import { runReasoner } from "./reasoner.js";

export { buildStaticSystemPrompt, loadDomainSop } from "./pacing.js";
export { runFallbackConclude, runWarmConclude } from "./conclude.js";
export { runPreflight, safeExtractArchive } from "./preflight/index.js";
export { runReasoner } from "./reasoner.js";

export function createDefaultStrategyHooks(options: {
  proxyPort: () => number;
  modelId: string;
  benchmarkHost?: string;
}): StrategyHooks {
  return {
    buildSystemPrompt: (domain) => buildStaticSystemPrompt(domain),
    preflight: async (ch: Challenge, started: StartResult, store: ChallengeStateStore) =>
      runPreflight(ch, started, store),
    warmConclude: async (worker, store, reason) =>
      runWarmConclude(
        worker,
        store,
        { proxyPort: options.proxyPort(), benchmarkHost: options.benchmarkHost },
        reason,
      ),
    fallbackConclude: async (workerId, store, crashReason) =>
      runFallbackConclude(
        options.proxyPort(),
        options.modelId,
        store,
        { proxyPort: options.proxyPort(), benchmarkHost: options.benchmarkHost },
        workerId,
        crashReason,
      ),
    reason: async (ch, store, hasUnstartedChallenges) =>
      runReasoner(ch, store, {
        proxyPort: options.proxyPort(),
        modelId: options.modelId,
        hasUnstartedChallenges,
      }),
  };
}
