import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { MissionActivity, MissionEvent, MissionEventType } from "../shared/types.js";

// 只比较元数据，不向 UI 暴露本机路径或逐条读取日志内容。
export function taskRevision(root: string) {
  const hash = createHash("sha256");
  if (fs.existsSync(root))
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const dir = path.join(root, entry.name);
      hash.update(entry.name);
      for (const file of ["live_status.json", "events.jsonl", "summary.md"]) {
        const stat = fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false });
        if (stat?.isFile()) hash.update(`${file}:${stat.mtimeMs}:${stat.size};`);
      }
    }
  return hash.digest("hex");
}

// 事件来自历史运行文件。只投影固定枚举和位置，日志正文、工具参数和凭据不进入诊断摘要。
const eventKinds: Record<string, MissionEventType> = {
  attempt_start: "start",
  attempt_end: "end",
  attempt_teardown_error: "cleanup",
  guard: "guard",
  conclude: "summary",
  conclude_fallback: "fallback",
  context_reset: "reset",
};
const maxBytes = 512 * 1024;
const maxRows = 400;

function classify(kind: string, level: string, message: string): MissionEventType {
  if (typeof kind === "string" && Object.hasOwn(eventKinds, kind)) return eventKinds[kind];
  if (level === "ERROR" || level === "FAIL" || level === "FATAL")
    return /worker error/i.test(message) ? "worker" : "error";
  if (level === "WARN" || level === "WARNING") return "warning";
  if (level === "RESET") return "reset";
  if (level === "START") return "start";
  if (level === "DONE" && message.startsWith("[FINDING ")) return "finding";
  return "info";
}

// 同一个解析器兼容旧纯文本事件及新结构化记录。先按任务隔离，再取最近窗口。
export function readMissionActivity(file: string, code: string): MissionActivity {
  const rows: MissionEvent[] = [];
  const empty: MissionActivity = { events: rows, truncated: false, invalid: 0 };
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) return empty;
  const start = Math.max(0, stat.size - maxBytes);
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(stat.size - start);
    const length = fs.readSync(fd, buffer, 0, buffer.length, start);
    const bytes = buffer.subarray(0, length);
    let offset = 0;
    if (start > 0) {
      empty.truncated = true;
      const previous = Buffer.alloc(1);
      fs.readSync(fd, previous, 0, 1, start - 1);
      if (previous[0] !== 10) {
        const first = bytes.indexOf(10);
        if (first < 0) return empty;
        offset = first + 1;
      }
    }
    while (offset < length) {
      const next = bytes.indexOf(10, offset);
      const end = next < 0 ? length : next;
      const position = start + offset;
      const line = bytes.toString("utf8", offset, end).trim();
      offset = end + 1;
      if (!line) continue;
      try {
        const raw = JSON.parse(line);
        if (raw?.scope !== code) continue;
        const ts = Number(raw.ts);
        if (!Number.isFinite(ts) || ts <= 0 || ts > 8640000000000000) {
          empty.invalid++;
          continue;
        }
        const level = String(raw.level ?? "INFO").toUpperCase();
        const type = classify(
          String(raw.kind ?? ""),
          level,
          typeof raw.message === "string" ? raw.message : "",
        );
        const severity =
          type === "cleanup" || ["ERROR", "FAIL", "FATAL"].includes(level)
            ? "error"
            : type === "guard" || ["WARN", "WARNING"].includes(level)
              ? "warning"
              : "info";
        const event: MissionEvent = { ts, type, severity, offset: position };
        if (type === "end" && raw.kind === "attempt_end" && raw.data?.mode === "mission") {
          if (["normal", "error", "budget_exhausted", "cancelled"].includes(raw.data.termination_reason))
            event.stop = raw.data.termination_reason;
          if (["confirmed", "failed", "releasing", "not_started"].includes(raw.data.release_status))
            event.release = raw.data.release_status;
          if (Number.isSafeInteger(raw.data.elapsed_sec) && raw.data.elapsed_sec >= 0)
            event.elapsed = raw.data.elapsed_sec;
          if (event.release === "failed" || event.stop === "error") event.severity = "error";
        }
        rows.push(event);
      } catch {
        if (next >= 0) empty.invalid++;
      }
    }
    if (rows.length > maxRows) {
      rows.splice(0, rows.length - maxRows);
      empty.truncated = true;
    }
    return empty;
  } finally {
    fs.closeSync(fd);
  }
}

// 结果文件在收尾阶段才生成。无状态文件时，只用明确带 mode 的生命周期记录区分日常任务与评测。
export function hasMissionStart(file: string, code: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) return false;
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, 16384));
    const len = fs.readSync(fd, buffer, 0, buffer.length, 0);
    for (const line of buffer.toString("utf8", 0, len).split("\n")) {
      if (!line.includes("attempt_start")) continue;
      try {
        const row = JSON.parse(line);
        if (row?.kind === "attempt_start" && row.scope === code && row.data?.mode === "mission") return true;
      } catch {
        /* 启动行还未完整落盘 */
      }
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}
