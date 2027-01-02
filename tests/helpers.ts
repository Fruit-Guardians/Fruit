import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProfileConfig } from "../src/kernel/core/types.js";

export function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function makeTestProfile(overrides: Partial<ProfileConfig> = {}): ProfileConfig {
  return {
    model: "deepseek-flash",
    plannerModel: "deepseek-flash",
    maxConcurrency: 1,
    singleFlagWebTimeoutSec: 60,
    singleFlagBinaryTimeoutSec: 60,
    multiFlagInitialTimeoutSec: 60,
    multiFlagProgressBonusSec: 30,
    multiFlagMaxTimeoutSec: 120,
    hotForkWorkers: 1,
    pass2Workers: 1,
    contextResetTokens: 200_000,
    maxTurnsWeb: 8,
    maxTurnsBinary: 12,
    totalBudgetSec: 600,
    endgameNoNewSec: 30,
    endgameGraceSec: 15,
    allowHint: "false",
    ...overrides,
  };
}
