/**
 * 可演化策略层默认装配入口（Strategy Layer）：
 * 将静态领域 System Prompt、被动 Preflight、温热/兜底 Conclude 与无噪声 Reasoner/Critic
 * 统一绑定为 `StrategyHooks` 注入冻结微内核 `DualTrackScheduler`，实现内核与攻防策略解耦。
 */
import type { ChallengeStateStore } from "../kernel/state/state_store.js";
import type { Challenge, StartResult, StrategyHooks } from "../kernel/core/types.js";
import { runFallbackConclude, runWarmConclude } from "./conclude.js";
import { formatCriticBriefMarkdown, formatCriticTeamSyncNotice, parseCriticReport, runSparseCritic } from "./critic.js";
import { buildDeepInitialPrompt, runDeepOrchestrator } from "./deep.js";
import { buildStaticSystemPrompt } from "./pacing.js";
import { runPreflight } from "./preflight/index.js";
import { runReasoner } from "./reasoner.js";
import { buildTeamLeadInitialPrompt, runTeamOrchestrator } from "./team.js";
import { buildPass2PeerPrompt, runPass2SwarmSession, resolvePass2PeerCount, MAX_PASS2_PEERS } from "./pass2_swarm.js";

export { buildStaticSystemPrompt, loadDomainSop } from "./pacing.js";
export { runFallbackConclude, runWarmConclude } from "./conclude.js";
export { formatCriticBriefMarkdown, formatCriticTeamSyncNotice, parseCriticReport, runSparseCritic } from "./critic.js";
export { buildDeepInitialPrompt, runDeepOrchestrator } from "./deep.js";
export { buildTeamLeadInitialPrompt, runTeamOrchestrator } from "./team.js";
export { buildPass2PeerPrompt, runPass2SwarmSession, resolvePass2PeerCount, MAX_PASS2_PEERS } from "./pass2_swarm.js";
export { runPreflight, safeExtractArchive, safeExtractArchiveDetailed } from "./preflight/index.js";
export { formatDomainToolsForBriefing, probeToolCapabilities } from "./preflight/capabilities.js";
export { runReasoner } from "./reasoner.js";

export function createDefaultStrategyHooks(options: {
  proxyPort: () => number;
  proxyAuthToken?: () => string;
  modelId: string;
  benchmarkHost?: string;
  offline?: boolean;
}): StrategyHooks {
  return {
    buildSystemPrompt: (domain) => buildStaticSystemPrompt(domain, { offline: options.offline }),
    preflight: async (ch: Challenge, started: StartResult, store: ChallengeStateStore) =>
      runPreflight(ch, started, store, {
        offline: options.offline,
        benchmarkHost: options.benchmarkHost,
      }),
    warmConclude: async (worker, store, reason, timeoutMs) =>
      runWarmConclude(
        worker,
        store,
        { proxyPort: options.proxyPort(), benchmarkHost: options.benchmarkHost },
        reason,
        timeoutMs,
      ),
    fallbackConclude: async (workerId, store, crashReason) =>
      runFallbackConclude(
        options.proxyPort(),
        options.modelId,
        store,
        { proxyPort: options.proxyPort(), benchmarkHost: options.benchmarkHost },
        workerId,
        crashReason,
        options.proxyAuthToken?.(),
      ),
    reason: async (ch, store, hasUnstartedChallenges, meta) =>
      runReasoner(ch, store, {
        proxyPort: options.proxyPort(),
        proxyAuthToken: options.proxyAuthToken?.(),
        modelId: options.modelId,
        hasUnstartedChallenges,
        meta,
      }),
    runDeepSession: async (ctx) => runDeepOrchestrator(ctx),
    runTeamSession: async (ctx) => runTeamOrchestrator(ctx),
    runPass2SwarmSession: async (ctx) => runPass2SwarmSession(ctx),
    runSparseCritic: async (ch, store, preflight, input) =>
      runSparseCritic(ch, store, preflight, input, {
        proxyPort: options.proxyPort(),
        proxyAuthToken: options.proxyAuthToken?.(),
        modelId: options.modelId,
      }),
  };
}
