/**
 * 零 OOM 流式 JSONL / 有界行读取基础设施（单一事实源，供 `runtime_health`、`evidence_index`、`diagnostics`、`report` 共用）：
 * - 以 128KB 固定缓冲流式按行读取，配合 `O_NOFOLLOW` 拒跟软链与单行 8MB 上限，彻底杜绝大 `trace.jsonl`/`events.jsonl`
 *   在 L0 主线程触发 `readFileSync(...).split("\n")` 引起的事件循环卡顿或 V8 堆内存爆炸。
 */
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

const DEFAULT_CHUNK_BYTES = 128 * 1024;
const DEFAULT_MAX_LINE_CHARS = 8 * 1024 * 1024;

export interface ScanJsonlOptions {
  maxLineChars?: number;
  /** 可选快速子串预过滤，命中才做 JSON.parse，显著降低多 Worker 大 Trace 扫描开销 */
  preFilter?: (rawLine: string) => boolean;
  /** 是否允许符号链接（默认 false：强制 O_NOFOLLOW） */
  followSymlinks?: boolean;
}

export interface ScanJsonlStats {
  readable: boolean;
  validRows: number;
  skippedRows: number;
}

/**
 * 128KB 分块流式扫描 JSONL 文件：
 * - 单条损坏或超长记录仅计入 `skippedRows`，绝不丢弃后续健康记录或抛出未捕获异常；
 * - 回调返回 `false` 时提前终止扫描（如达到归档上限），立即释放文件描述符。
 */
export function scanJsonlFile<T = Record<string, unknown>>(
  filePath: string,
  onRow: (row: T, rawLine: string) => void | boolean,
  opts: ScanJsonlOptions = {},
): ScanJsonlStats {
  const maxLineChars = opts.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
  const stats: ScanJsonlStats = { readable: false, validRows: 0, skippedRows: 0 };
  let fd: number | undefined;
  try {
    const st = opts.followSymlinks ? fs.statSync(filePath) : fs.lstatSync(filePath);
    if (!st.isFile()) return stats;
    const flags = opts.followSymlinks
      ? fs.constants.O_RDONLY
      : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
    fd = fs.openSync(filePath, flags);
    stats.readable = true;

    const buf = Buffer.allocUnsafe(DEFAULT_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let tail = "";
    let skipping = false;
    let stopped = false;

    const consumeLine = (raw: string): boolean => {
      if (!raw.trim()) return true;
      if (opts.preFilter && !opts.preFilter(raw)) return true;
      try {
        const row = JSON.parse(raw) as unknown;
        if (!row || typeof row !== "object" || Array.isArray(row)) {
          stats.skippedRows += 1;
          return true;
        }
        stats.validRows += 1;
        return onRow(row as T, raw) !== false;
      } catch {
        stats.skippedRows += 1;
        return true;
      }
    };

    while (!stopped) {
      const count = fs.readSync(fd, buf, 0, buf.length, null);
      if (count <= 0) break;
      const parts = decoder.write(buf.subarray(0, count)).split("\n");
      for (let i = 0; i < parts.length; i++) {
        if (!skipping) tail += parts[i];
        if (!skipping && tail.length > maxLineChars) {
          skipping = true;
          stats.skippedRows += 1;
          tail = "";
        }
        if (i < parts.length - 1) {
          if (!skipping) {
            if (!consumeLine(tail)) {
              stopped = true;
              break;
            }
          }
          skipping = false;
          tail = "";
        }
      }
    }
    if (!stopped && !skipping) {
      const finalChunk = tail + decoder.end();
      if (finalChunk.length <= maxLineChars) {
        consumeLine(finalChunk);
      } else {
        stats.skippedRows += 1;
      }
    }
    return stats;
  } catch {
    return stats;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

export interface BoundedLineReadResult {
  lines: string[];
  /** 是否在读取到目标结束行后即提前停止（因此 totalLines 可能只是下界） */
  truncatedFile: boolean;
  /** 若完整读完文件则为精确总行数，否则为已扫描到的行数 */
  scannedLines: number;
  fileSizeBytes: number;
}

/**
 * 流式有界读取文件 `[startLine, endLine]`（1-indexed 闭区间）：
 * 到达 `endLine`（或累计扫描字节超过 `maxScanBytes`）即刻停止读取，避免 `judgeReadFile` 遇百 MB 日志 OOM。
 */
export function readBoundedLineRange(
  filePath: string,
  startLine: number,
  maxLines: number,
  opts: { maxScanBytes?: number; maxLineChars?: number } = {},
): BoundedLineReadResult {
  const safeStart = Math.max(1, Math.floor(startLine));
  const safeMax = Math.max(1, Math.floor(maxLines));
  const endLine = safeStart + safeMax - 1;
  const maxScanBytes = opts.maxScanBytes ?? 16 * 1024 * 1024;
  const maxLineChars = opts.maxLineChars ?? 64 * 1024;

  const st = fs.statSync(filePath);
  const lines: string[] = [];
  let scannedLines = 0;
  let scannedBytes = 0;
  let truncatedFile = false;
  let fd: number | undefined;

  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY);
    const buf = Buffer.allocUnsafe(DEFAULT_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    let reachedEnd = false;

    const emitLine = (rawLine: string) => {
      scannedLines += 1;
      if (scannedLines >= safeStart && scannedLines <= endLine) {
        lines.push(rawLine.length > maxLineChars ? `${rawLine.slice(0, maxLineChars)}...[line truncated]` : rawLine);
      }
      if (scannedLines >= endLine) {
        reachedEnd = true;
      }
    };

    while (!reachedEnd) {
      if (scannedBytes >= maxScanBytes) {
        truncatedFile = true;
        break;
      }
      const toRead = Math.min(buf.length, maxScanBytes - scannedBytes);
      const count = fs.readSync(fd, buf, 0, toRead, null);
      if (count <= 0) break;
      scannedBytes += count;
      const parts = decoder.write(buf.subarray(0, count)).split("\n");
      for (let i = 0; i < parts.length; i++) {
        carry += parts[i];
        if (carry.length > maxLineChars + 1024 && scannedLines + 1 < safeStart) {
          carry = carry.slice(0, maxLineChars);
        }
        if (i < parts.length - 1) {
          emitLine(carry);
          carry = "";
          if (reachedEnd) {
            truncatedFile = scannedBytes < st.size || i < parts.length - 1;
            break;
          }
        }
      }
    }

    if (!reachedEnd && !truncatedFile) {
      const rest = carry + decoder.end();
      // 与 String.split("\n") 对齐：空文件返回 1 个空行语义仅在非空尾部或尚未产生任何行时补齐
      if (rest.length > 0 || scannedLines === 0) {
        emitLine(rest);
      }
    }
    return { lines, truncatedFile, scannedLines, fileSizeBytes: st.size };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

/**
 * 读取大文件尾部最近 `maxLines` 行（仅从文件末尾读取最多 `maxTailBytes`，默认 256KB），零 OOM 风险。
 */
export function readBoundedTailLines(
  filePath: string,
  maxLines: number,
  maxTailBytes = 256 * 1024,
): { lines: string[]; truncatedFromStart: boolean; fileSizeBytes: number } {
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size === 0) {
    return { lines: [], truncatedFromStart: false, fileSizeBytes: 0 };
  }
  const readBytes = Math.min(st.size, maxTailBytes);
  const startPos = st.size - readBytes;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
  let raw = "";
  try {
    const buf = Buffer.allocUnsafe(readBytes);
    fs.readSync(fd, buf, 0, readBytes, startPos);
    raw = buf.toString("utf-8");
  } finally {
    fs.closeSync(fd);
  }
  const all = raw.split("\n");
  if (startPos > 0 && all.length > 0) all.shift();
  const safeMax = Math.max(1, Math.floor(maxLines));
  const sliced = all.slice(-safeMax);
  return {
    lines: sliced,
    truncatedFromStart: startPos > 0 || all.length > sliced.length,
    fileSizeBytes: st.size,
  };
}
