/**
 * 本地静态目标适配器：用于无需远端容器生命周期的授权渗透/代码审计任务（Mission）或本地直连靶机。
 */
import type { ArenaAdapter } from "../kernel/core/arena_adapter.js";
import type { Challenge, SubmitResult } from "../kernel/core/types.js";

export function createStaticTargetAdapter(opts: {
  name?: string;
  task: Challenge;
  targets: string[];
  onSubmitFlag?: (uniqueCode: string, flag: string) => Promise<SubmitResult>;
}): ArenaAdapter {
  return {
    name: opts.name ?? "static",
    getPlatformHost: () => undefined,
    checkConnectivity: async () => undefined,
    listTasks: async () => [opts.task],
    startTask: async (ch) => ({
      unique_code: ch.unique_code,
      container_addr: opts.targets,
      container_status: "available",
      reused: false,
    }),
    submitFlag: async (code, flag) =>
      opts.onSubmitFlag
        ? opts.onSubmitFlag(code, flag)
        : { unique_code: code, flag, correct: false, message: "flag submission disabled in static adapter" },
    closeTask: async () => undefined,
  };
}