import fs from "node:fs";
import path from "node:path";
import type { LlmUsageRecord } from "../src/kernel/core/types.js";

export interface EvolutionStats {
  runDir: string;
  challenges: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  cacheHitRatePct: number;
  doomLoopEvents: number;
  scopeBlocks: number;
  codemodeCalls: number;
  delegateCalls: number;
  unsolvedCodes: string[];
}

export function analyzeRunDirectory(runDir: string): EvolutionStats {
  const absRun = path.resolve(runDir);
  const entries = fs.existsSync(absRun)
    ? fs.readdirSync(absRun, { withFileTypes: true }).filter((d) => d.isDirectory())
    : [];

  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  let doomLoopEvents = 0;
  let scopeBlocks = 0;
  let codemodeCalls = 0;
  let delegateCalls = 0;
  const unsolvedCodes: string[] = [];

  for (const dir of entries) {
    const chDir = path.join(absRun, dir.name);
    const proxyPath = path.join(chDir, "llm_proxy.jsonl");
    if (fs.existsSync(proxyPath)) {
      for (const line of fs.readFileSync(proxyPath, "utf-8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as LlmUsageRecord;
          totalPromptTokens += rec.prompt_tokens ?? 0;
          totalCachedTokens += rec.cached_tokens ?? 0;
        } catch {
          // Ignore malformed lines
        }
      }
    }

    const tracePath = path.join(chDir, "trace.jsonl");
    if (fs.existsSync(tracePath)) {
      const traceRaw = fs.readFileSync(tracePath, "utf-8");
      doomLoopEvents += (traceRaw.match(/DOOM-LOOP/g) ?? []).length;
      scopeBlocks += (traceRaw.match(/ScopeGuard BLOCKED/g) ?? []).length;
      codemodeCalls += (traceRaw.match(/"toolName":"codemode"/g) ?? []).length;
      delegateCalls += (traceRaw.match(/"toolName":"delegate"/g) ?? []).length;
    }

    const assetsPath = path.join(chDir, "assets.json");
    if (fs.existsSync(assetsPath)) {
      try {
        const assets = JSON.parse(fs.readFileSync(assetsPath, "utf-8")) as {
          flag_count?: number;
          flags?: Array<{ status: string }>;
        };
        const accepted = (assets.flags ?? []).filter((f) => f.status === "accepted").length;
        if (accepted < (assets.flag_count ?? 1)) {
          unsolvedCodes.push(dir.name);
        }
      } catch {
        // Ignore
      }
    }
  }

  const cacheHitRatePct =
    totalPromptTokens > 0 ? Number(((totalCachedTokens / totalPromptTokens) * 100).toFixed(1)) : 0;

  return {
    runDir: absRun,
    challenges: entries.length,
    totalPromptTokens,
    totalCachedTokens,
    cacheHitRatePct,
    doomLoopEvents,
    scopeBlocks,
    codemodeCalls,
    delegateCalls,
    unsolvedCodes,
  };
}

export function generateEvolutionBrief(runDir: string): string {
  const stats = analyzeRunDirectory(runDir);
  const lines = [
    `# Meta-Harness Evolution Brief`,
    "",
    `- **Run Directory**: \`${stats.runDir}\``,
    `- **Challenges Scanned**: ${stats.challenges}`,
    `- **KV-Cache Hit Rate**: ${stats.cacheHitRatePct}% (${stats.totalCachedTokens.toLocaleString()} / ${stats.totalPromptTokens.toLocaleString()})`,
    `- **Doom-Loop Triggers**: ${stats.doomLoopEvents}`,
    `- **ScopeGuard Blocks**: ${stats.scopeBlocks}`,
    `- **Tool Telemetry**: codemode=${stats.codemodeCalls}, delegate=${stats.delegateCalls}`,
    `- **Unsolved Challenges**: ${stats.unsolvedCodes.length ? stats.unsolvedCodes.join(", ") : "None"}`,
    "",
    `## Evolution Guardrails`,
    `- Only edit files under \`src/strategy/\`, \`src/skills/\`, and \`config/profiles.yaml\`.`,
    `- Do NOT modify frozen microkernel invariants in \`src/kernel/\` without explicit architecture review.`,
    `- Re-verify unsolved challenges locally via: \`npx tsx src/runners/cli.ts --only ${stats.unsolvedCodes.join(",") || "<codes>"} --profile debug\``,
    `- Inspect cognitive graphs visually via: \`pinwhy serve --cwd ${stats.runDir}/<code> --open\``,
  ];
  const outPath = path.join(stats.runDir, "evolution_brief.md");
  fs.mkdirSync(stats.runDir, { recursive: true });
  fs.writeFileSync(outPath, `${lines.join("\n")}\n`, "utf-8");
  return outPath;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: npx tsx scripts/evolve_from_trace.ts <runs/run-id>");
    process.exit(1);
  }
  const out = generateEvolutionBrief(target);
  console.log(`Evolution brief written to ${out}`);
}
