/**
 * 全量尝试账本与 (目标, 手段) 覆盖桶聚合（单一事实源）：
 * - `attempts.jsonl` 为磁盘 append-only 全量日志，不再做 80 条截断或原地覆盖；
 * - 快照只消费按 `(endpoint, method[:vuln_class])` 聚合后的覆盖桶，既不丢历史，也不把万条原始
 *   尝试塞进模型上下文；
 * - 读取旧 run（无 attempts.jsonl）时回退到 assets.json 中的 attempts 字段，保持离线兼容。
 */
import fs from "node:fs";
import path from "node:path";
import type { AttemptAsset } from "../core/types.js";

export interface CoverageBucket {
  target: string;
  technique: string;
  attempts: number;
  statuses: Record<string, number>;
  outcomes: string[];
  first_ts: number;
  last_ts: number;
}

export const ATTEMPT_LOG_FILENAME = "attempts.jsonl";

/**
 * 尝试账本读取范围（两种语义不可混用）：
 * - `"current"`：实时账本语义（当前 Epoch 的尝试），供进度快照 / 预算类消费方使用；
 * - `"all"`：历史覆盖语义（跨所有 Epoch），供 Pass 2 冷清单与视角锁等“Pass 1 到底碰过什么”的消费方使用。
 * Pass 2 重新分配容器会递增 instance_epoch，若历史消费者误用 "current"，会把 Pass 1 已打穿的面
 * 全部误报成 untouched/0 attempts（旧坑被当成新线索）。
 */
export type AttemptScope = "current" | "all";

export function attemptLogPath(challengeDir: string): string {
  return path.join(challengeDir, ATTEMPT_LOG_FILENAME);
}

/** 读取全量尝试；scope 必填，避免历史覆盖类消费方悄悄拿到当前 Epoch 过滤后的空集合 */
export function readAttemptLog(
  logPath: string,
  scope: AttemptScope,
  epoch: number,
  fallback: AttemptAsset[] = [],
): AttemptAsset[] {
  const parsed: AttemptAsset[] = [];
  let sawAnyRecord = false;
  const keep = (item: AttemptAsset): boolean => scope === "all" || item.epoch === epoch;
  if (fs.existsSync(logPath)) {
    try {
      const lines = fs.readFileSync(logPath, "utf-8").split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const item = JSON.parse(trimmed) as AttemptAsset;
          if (item && typeof item.endpoint === "string") {
            sawAnyRecord = true;
            if (keep(item)) parsed.push(item);
          }
        } catch {
          // 忽略损坏行，绝不因单条脏记录阻断快照
        }
      }
    } catch {
      // 读取失败时回退内存账本
    }
  }
  if (sawAnyRecord) return parsed;
  return fallback.filter(keep);
}

/** 按 (target=endpoint, technique=method[:vuln_class]) 聚合成覆盖桶，保留次数与状态分布 */
export function aggregateCoverageBuckets(attempts: AttemptAsset[]): CoverageBucket[] {
  const map = new Map<string, CoverageBucket>();
  for (const a of attempts) {
    const target = String(a.endpoint ?? "").trim().slice(0, 180);
    if (!target) continue;
    const method = String(a.method ?? "HTTP").toUpperCase();
    const technique = a.vuln_class ? `${method}:${String(a.vuln_class).trim()}` : method;
    const key = `${target}\u0000${technique}`;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = {
        target,
        technique,
        attempts: 0,
        statuses: {},
        outcomes: [],
        first_ts: Number(a.ts ?? 0),
        last_ts: Number(a.ts ?? 0),
      };
      map.set(key, bucket);
    }
    bucket.attempts += 1;
    const statusKey = a.status !== undefined ? String(a.status) : "unknown";
    bucket.statuses[statusKey] = (bucket.statuses[statusKey] ?? 0) + 1;
    const outcome = String(a.outcome ?? "").trim().slice(0, 120);
    if (outcome && !bucket.outcomes.includes(outcome) && bucket.outcomes.length < 3) {
      bucket.outcomes.push(outcome);
    }
    if (Number(a.ts ?? 0) > 0) {
      if (bucket.first_ts === 0 || Number(a.ts) < bucket.first_ts) bucket.first_ts = Number(a.ts);
      if (Number(a.ts) > bucket.last_ts) bucket.last_ts = Number(a.ts);
    }
  }
  return Array.from(map.values()).sort((a, b) => b.attempts - a.attempts || a.target.localeCompare(b.target));
}

export function formatStatusSummary(statuses: Record<string, number>): string {
  const entries = Object.entries(statuses).sort((a, b) => b[1] - a[1]);
  if (entries.length === 0) return "no-status";
  return entries.map(([k, v]) => `${k}×${v}`).join(",");
}

/** 读取全量账本并聚合（scope 必填：快照用 "current"，Pass 2 冷清单用 "all"） */
export function readCoverageBuckets(
  challengeDir: string,
  assets: { instance_epoch: number; attempts?: AttemptAsset[] },
  scope: AttemptScope,
): { attempts: AttemptAsset[]; buckets: CoverageBucket[] } {
  const attempts = readAttemptLog(
    attemptLogPath(challengeDir),
    scope,
    assets.instance_epoch,
    assets.attempts ?? [],
  );
  return { attempts, buckets: aggregateCoverageBuckets(attempts) };
}