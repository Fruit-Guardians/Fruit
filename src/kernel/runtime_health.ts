/**
 * 仅在生成终态战报时核对客户端与控制面记录。只保留计数与关联元数据，
 * 不把工具正文、地址、消息或原始错误带入战报，也不反写运行时或参与调度。
 */
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export function newRuntimeHealth() {
  return {
    traces: 0, missingTraces: 0, missingMailboxes: 0, skippedRecords: 0,
    retryStarts: 0, addressUnavailable: 0, incompleteStreams: 0,
    sendResults: 0, emptyDeliveries: 0,
    idleReports: 0, stoppedIdle: 0, abortedIdle: 0, unknownIdle: 0,
    closeSummaries: 0, closeFailures: 0, warmParseErrors: 0,
  };
}
export type RuntimeHealth = ReturnType<typeof newRuntimeHealth>;

interface SourceRow {
  type?: string;
  ts?: number;
  workerId?: string;
  message?: { role?: string; stopReason?: string };
  toolName?: string;
  result?: { details?: { delivered?: unknown } };
  errorMessage?: string;
  kind?: string;
  from_principal?: string;
}

// 大 Trace 按块处理；残行或异常大行只标注数据不完整，不因单条损坏丢掉后续整份日志。
function scan(file: string, h: RuntimeHealth, consume: (row: SourceRow) => void): boolean {
  let fd: number | undefined;
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const buf = Buffer.alloc(128 * 1024);
    const decoder = new StringDecoder("utf8");
    let tail = "";
    let skipping = false;
    let valid = false;
    const line = (raw: string) => {
      if (!raw.trim()) return;
      try {
        const row = JSON.parse(raw);
        if (!row || typeof row !== "object" || Array.isArray(row)) { h.skippedRecords++; return; }
        consume(row);
        valid = true;
      } catch {
        h.skippedRecords++;
      }
    };
    for (;;) {
      const count = fs.readSync(fd, buf, 0, buf.length, null);
      if (!count) break;
      const parts = decoder.write(buf.subarray(0, count)).split("\n");
      for (let i = 0; i < parts.length; i++) {
        if (!skipping) tail += parts[i];
        if (!skipping && tail.length > 8 * 1024 * 1024) {
          skipping = true;
          h.skippedRecords++;
          tail = "";
        }
        if (i < parts.length - 1) {
          if (!skipping) line(tail);
          skipping = false;
          tail = "";
        }
      }
    }
    if (!skipping) line(tail + decoder.end());
    return valid;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readRuntimeHealth(dir: string, h: RuntimeHealth, expectMailbox: boolean): void {
  // 一名成员可能跨回合复用。按完整进程身份和结算时间关联，禁止用 w1 等短别名跨 Pass 猜测。
  const lastStop = new Map<string, string>();
  const settled = new Map<string, { ts: number; reason?: string }[]>();
  const trace = scan(path.join(dir, "trace.jsonl"), h, (r) => {
    if (r.type === "auto_retry_start") {
      h.retryStarts++;
      const error = typeof r.errorMessage === "string" ? r.errorMessage : "";
      if (/\bEADDRNOTAVAIL\b/.test(error)) h.addressUnavailable++;
      else if (error.includes("Stream ended without finish_reason")) h.incompleteStreams++;
    }
    if (r.type === "tool_execution_end" && (r.toolName === "team_message" || r.toolName === "send_message")) {
      const delivered = r.result?.details?.delivered;
      if (Array.isArray(delivered)) {
        h.sendResults++;
        if (delivered.length === 0) h.emptyDeliveries++;
      }
    }
    const id = r.workerId;
    if (typeof id !== "string" || !id) return;
    if (r.type === "agent_start") lastStop.delete(id);
    if (r.type === "message_end" && r.message?.role === "assistant") lastStop.set(id, r.message.stopReason ?? "");
    if (r.type === "agent_settled" && typeof r.ts === "number") {
      const turns = settled.get(id) ?? [];
      turns.push({ ts: r.ts, reason: lastStop.get(id) });
      settled.set(id, turns);
      lastStop.delete(id);
    }
  });
  if (trace) h.traces++;
  else h.missingTraces++;

  const mail = scan(path.join(dir, "mailbox.jsonl"), h, (r) => {
    if (r.kind !== "idle_report") return;
    h.idleReports++;
    const turns = settled.get(r.from_principal ?? "");
    let reason: string | undefined;
    if (turns && typeof r.ts === "number") {
      // 日志按写入顺序追加；每次结算最多匹配一次，最后一条不晚于报告的结算为候选。
      let n = 0;
      while (n < turns.length && turns[n].ts <= r.ts) n++;
      if (n) {
        reason = turns[n - 1].reason;
        turns.splice(0, n);
      }
    }
    if (reason === "aborted") h.abortedIdle++;
    else if (reason === "stop") h.stoppedIdle++;
    else h.unknownIdle++;
  });
  if (expectMailbox && !mail) h.missingMailboxes++;
}

export function healthMarkdown(h: RuntimeHealth): string[] {
  return [
    "### 运行健康度",
    "- 仅统计有记录的事件，不改验收结果。重试不是最终失败，投递记录不等于已读，Idle 不等于任务完成。",
    `- 客户端重试启动：${h.retryStarts} 次（EADDRNOTAVAIL ${h.addressUnavailable}，流缺少 finish_reason ${h.incompleteStreams}），与代理 HTTP 统计分开。`,
    `- 消息返回投递列表：${h.sendResults} 次，其中空列表 ${h.emptyDeliveries} 次。`,
    `- Idle 报告：${h.idleReports} 份（自然停止 ${h.stoppedIdle}，中断 ${h.abortedIdle}，其他或无法关联 ${h.unknownIdle}）。`,
    `- 成员关闭时的温热总结：${h.closeSummaries} 次，非成功 ${h.closeFailures} 次；所有温热总结解析错误 ${h.warmParseErrors} 次。`,
    `- Trace 可读 ${h.traces} 份，缺失或不可读 ${h.missingTraces} 份；预期信箱缺失 ${h.missingMailboxes} 份；跳过损坏或超长记录 ${h.skippedRecords} 条。`,
    "",
  ];
}
