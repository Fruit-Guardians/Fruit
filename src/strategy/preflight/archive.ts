/**
 * 起始环境适配 — 附件下载与安全解包模块（纯确定性输入物化，零交互阻塞）：
 * - 严格拦截 ZipSlip / TarSlip / XzSlip 绝对路径、路径穿越、空字节、Windows 盘符与符号链接/硬链接逃逸，
 *   并强制校验跨条目累计解压字节上限与条目数量上限防压缩炸弹；
 * - `.zip` 优先使用 Python `zipfile`：自动兼容 UTF-8 / GBK / CP437 文件名（根治 macOS `unzip` 中文文件名报 `Illegal byte sequence`），
 *   并静态检测 `flag_bits & 0x1` 加密标志，遇加密压缩包直接标注返回，绝不弹出 `password:` 阻塞终端；
 * - `.tar.gz`/`.tgz`/`.tar.xz`/`.txz` 优先使用 Python `tarfile` 拦截 symlink/hardlink/device 节点与流式炸弹；
 * - 同步支持单文件 `.xz`，并在宿主机已安装 `7z` 时安全非交互展开 `.7z`/`.rar`。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 100 * 1024 * 1024;
const MAX_EXTRACTED_ENTRIES = 500;
const EXEC_STDIO: ["ignore", "pipe", "pipe"] = ["ignore", "pipe", "pipe"];

export interface ArchiveExtractResult {
  entries: string[];
  encrypted: boolean;
  skippedReason?: string;
}

function validateSafeEntries(entries: readonly string[], absDest: string, kind: string): void {
  if (entries.length > MAX_EXTRACTED_ENTRIES) {
    throw new Error(`${kind} blocked: too many archive entries (${entries.length} > ${MAX_EXTRACTED_ENTRIES})`);
  }
  for (const rawEntry of entries) {
    if (rawEntry.includes("\0")) {
      throw new Error(`${kind} blocked: null byte in archive entry`);
    }
    const normalized = rawEntry.replace(/\\/g, "/");
    // 只剥离重复的 "./" 前缀，绝不用字符集裁剪以免误删 "/" 或 ".."
    const entry = normalized.replace(/^(?:\.\/)+/, "");
    if (!entry || entry === ".") continue;
    if (entry.startsWith("/") || entry.split("/").includes("..") || /^[a-zA-Z]:/.test(entry)) {
      throw new Error(`${kind} blocked: unsafe archive entry "${rawEntry}"`);
    }
    const target = path.resolve(absDest, entry);
    if (!target.startsWith(absDest + path.sep) && target !== absDest) {
      throw new Error(`${kind} blocked: entry "${rawEntry}" escapes destination`);
    }
  }
}

const PY_SAFE_UNZIP_SCRIPT = `
import json, os, stat, sys, zipfile

archive_path, dest_dir, max_bytes, max_entries = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
abs_dest = os.path.realpath(dest_dir)

def decode_name(info):
    if info.flag_bits & 0x800:
        return info.filename
    raw = info.filename.encode("cp437", errors="surrogateescape")
    for enc in ("utf-8", "gb18030", "gbk", "cp437"):
        try:
            return raw.decode(enc)
        except Exception:
            pass
    return info.filename

def normalize_safe_name(raw_name, kind):
    if "\\x00" in raw_name:
        raise RuntimeError(f'{kind} blocked: null byte in entry')
    name = raw_name.replace("\\\\", "/")
    while name.startswith("./"):
        name = name[2:]
    if not name or name == ".":
        return ""
    if name.startswith("/") or ".." in name.split("/") or (len(name) >= 2 and name[1] == ":" and name[0].isalpha()):
        raise RuntimeError(f'{kind} blocked: unsafe archive entry "{raw_name}"')
    return name

with zipfile.ZipFile(archive_path, "r") as zf:
    infos = zf.infolist()
    if len(infos) > max_entries:
        raise RuntimeError(f"ZipSlip blocked: too many entries ({len(infos)})")
    decoded = []
    encrypted = False
    total_size = 0
    for info in infos:
        name = normalize_safe_name(decode_name(info), "ZipSlip")
        if not name:
            continue
        # 拒绝压缩包内符号链接（Unix mode 0120000），避免后续写入借 symlink 跳出目标目录
        if stat.S_ISLNK((info.external_attr >> 16) & 0xFFFF):
            raise RuntimeError(f'ZipSlip blocked: symlink entry "{name}"')
        target = os.path.realpath(os.path.join(abs_dest, name))
        if target != abs_dest and not target.startswith(abs_dest + os.sep):
            raise RuntimeError(f'ZipSlip blocked: entry "{name}" escapes destination')
        if info.flag_bits & 0x1:
            encrypted = True
        total_size += max(0, info.file_size)
        if total_size > max_bytes:
            raise RuntimeError(f"ZipBomb blocked: uncompressed size exceeds {max_bytes} bytes")
        decoded.append((info, name, target))

    if encrypted:
        print(json.dumps({"entries": [n for _, n, _ in decoded[:30]], "encrypted": True}))
        sys.exit(0)

    out_names = []
    total_written = 0
    for info, name, target in decoded:
        if info.is_dir() or name.endswith("/"):
            os.makedirs(target, exist_ok=True)
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with zf.open(info, "r") as src, open(target, "wb") as dst:
            while True:
                chunk = src.read(65536)
                if not chunk:
                    break
                total_written += len(chunk)
                if total_written > max_bytes:
                    raise RuntimeError(f"ZipBomb blocked: cumulative stream size exceeds {max_bytes} bytes")
                dst.write(chunk)
        out_names.append(name)

    print(json.dumps({"entries": out_names[:30], "encrypted": False}))
`;

const PY_SAFE_UNTAR_SCRIPT = `
import json, os, sys, tarfile

archive_path, dest_dir, max_bytes, max_entries = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
abs_dest = os.path.realpath(dest_dir)

def normalize_safe_name(raw_name):
    if "\\x00" in raw_name:
        raise RuntimeError("TarSlip blocked: null byte in entry")
    name = raw_name.replace("\\\\", "/")
    while name.startswith("./"):
        name = name[2:]
    if not name or name == ".":
        return ""
    if name.startswith("/") or ".." in name.split("/") or (len(name) >= 2 and name[1] == ":" and name[0].isalpha()):
        raise RuntimeError(f'TarSlip blocked: unsafe archive entry "{raw_name}"')
    return name

with tarfile.open(archive_path, "r:*") as tf:
    members = tf.getmembers()
    if len(members) > max_entries:
        raise RuntimeError(f"TarSlip blocked: too many entries ({len(members)})")
    validated = []
    total_size = 0
    for m in members:
        name = normalize_safe_name(m.name)
        if not name:
            continue
        if m.issym() or m.islnk() or m.isdev() or m.isfifo():
            raise RuntimeError(f'TarSlip blocked: special/link entry "{name}"')
        target = os.path.realpath(os.path.join(abs_dest, name))
        if target != abs_dest and not target.startswith(abs_dest + os.sep):
            raise RuntimeError(f'TarSlip blocked: entry "{name}" escapes destination')
        total_size += max(0, m.size)
        if total_size > max_bytes:
            raise RuntimeError(f"TarBomb blocked: uncompressed size exceeds {max_bytes} bytes")
        validated.append((m, name, target))

    out_names = []
    total_written = 0
    for m, name, target in validated:
        if m.isdir():
            os.makedirs(target, exist_ok=True)
            continue
        if not m.isfile():
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        src = tf.extractfile(m)
        if src is None:
            continue
        with src, open(target, "wb") as dst:
            while True:
                chunk = src.read(65536)
                if not chunk:
                    break
                total_written += len(chunk)
                if total_written > max_bytes:
                    raise RuntimeError(f"TarBomb blocked: cumulative stream size exceeds {max_bytes} bytes")
                dst.write(chunk)
        out_names.append(name)

    print(json.dumps({"entries": out_names[:30], "encrypted": False}))
`;

function extractZipSafe(archivePath: string, absDest: string): ArchiveExtractResult {
  try {
    const out = execFileSync(
      "python3",
      ["-c", PY_SAFE_UNZIP_SCRIPT, archivePath, absDest, String(MAX_EXTRACTED_BYTES), String(MAX_EXTRACTED_ENTRIES)],
      { encoding: "utf-8", timeout: 12_000, stdio: EXEC_STDIO },
    ).trim();
    const parsed = JSON.parse(out) as { entries?: string[]; encrypted?: boolean };
    return {
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      encrypted: Boolean(parsed.encrypted),
      ...(parsed.encrypted ? { skippedReason: "encrypted zip (password required)" } : {}),
    };
  } catch (err) {
    // 明确的安全拦截错误直接上抛，绝不回退到原生 unzip 绕过检查
    const stderr = typeof (err as { stderr?: unknown })?.stderr === "string" ? (err as { stderr: string }).stderr : "";
    if (/ZipSlip blocked|ZipBomb blocked/i.test(stderr)) {
      throw new Error(stderr.trim().split("\n").at(-1) ?? "ZipSlip blocked");
    }
    // 仅当宿主机缺失 python3 时降级到非交互 unzip（传空密码 -P "" 与 stdio=ignore 绝不阻塞）
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new Error(stderr.trim().split("\n").at(-1) || (err instanceof Error ? err.message : String(err)));
    }
    const listOut = execFileSync("unzip", ["-Z1", archivePath], {
      encoding: "utf-8",
      timeout: 8_000,
      stdio: EXEC_STDIO,
    });
    const entries = listOut.split("\n").map((s) => s.trim()).filter(Boolean);
    validateSafeEntries(entries, absDest, "ZipSlip");
    execFileSync("unzip", ["-P", "", "-qo", archivePath, "-d", absDest], {
      timeout: 10_000,
      stdio: EXEC_STDIO,
    });
    return { entries: entries.slice(0, 30), encrypted: false };
  }
}

function extractTarSafe(archivePath: string, absDest: string, flag: "z" | "J"): ArchiveExtractResult {
  try {
    const out = execFileSync(
      "python3",
      ["-c", PY_SAFE_UNTAR_SCRIPT, archivePath, absDest, String(MAX_EXTRACTED_BYTES), String(MAX_EXTRACTED_ENTRIES)],
      { encoding: "utf-8", timeout: 12_000, stdio: EXEC_STDIO },
    ).trim();
    const parsed = JSON.parse(out) as { entries?: string[] };
    return {
      entries: Array.isArray(parsed.entries) ? parsed.entries : [],
      encrypted: false,
    };
  } catch (err) {
    const stderr = typeof (err as { stderr?: unknown })?.stderr === "string" ? (err as { stderr: string }).stderr : "";
    if (/TarSlip blocked|TarBomb blocked/i.test(stderr)) {
      throw new Error(stderr.trim().split("\n").at(-1) ?? "TarSlip blocked");
    }
    // 仅当宿主机缺失 python3 时回退到系统 tar（预查 -tv 拒绝链接与特殊设备）
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new Error(stderr.trim().split("\n").at(-1) || (err instanceof Error ? err.message : String(err)));
    }
    const verboseOut = execFileSync("tar", [`-tv${flag}f`, archivePath], {
      encoding: "utf-8",
      timeout: 8_000,
      stdio: EXEC_STDIO,
    });
    for (const line of verboseOut.split("\n")) {
      if (/^[lhcbp]/i.test(line.trim())) {
        throw new Error(`TarSlip blocked: special/link entry in tar archive`);
      }
    }
    const listOut = execFileSync("tar", [`-t${flag}f`, archivePath], {
      encoding: "utf-8",
      timeout: 8_000,
      stdio: EXEC_STDIO,
    });
    const entries = listOut.split("\n").map((s) => s.trim()).filter(Boolean);
    validateSafeEntries(entries, absDest, "TarSlip");
    execFileSync("tar", [`-x${flag}f`, archivePath, "-C", absDest], {
      timeout: 10_000,
      stdio: EXEC_STDIO,
    });
    return { entries: entries.slice(0, 30), encrypted: false };
  }
}

/**
 * 安全压缩包解压（详细结果）：支持 `.zip` / `.tar.gz` / `.tgz` / `.tar.xz` / `.txz` / `.xz` / `.7z` / `.rar`。
 */
export function safeExtractArchiveDetailed(archivePath: string, destDir: string): ArchiveExtractResult {
  const absDest = path.resolve(destDir);
  fs.mkdirSync(absDest, { recursive: true });
  const lower = archivePath.toLowerCase();

  if (lower.endsWith(".zip")) {
    return extractZipSafe(archivePath, absDest);
  }
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz") || lower.endsWith(".tar.xz") || lower.endsWith(".txz")) {
    const flag: "z" | "J" = lower.endsWith(".tar.xz") || lower.endsWith(".txz") ? "J" : "z";
    return extractTarSafe(archivePath, absDest, flag);
  }
  if (lower.endsWith(".xz")) {
    const rawName = path.basename(archivePath, ".xz").replace(/[^a-zA-Z0-9._-]/g, "_");
    const outName = rawName && rawName !== "." && rawName !== ".." ? rawName : "extracted.bin";
    const outPath = path.resolve(absDest, outName);
    if (!outPath.startsWith(absDest + path.sep)) {
      throw new Error(`XzSlip blocked: entry "${outName}" escapes destination`);
    }
    const buf = execFileSync("xz", ["-dc", archivePath], {
      maxBuffer: MAX_DOWNLOAD_BYTES,
      timeout: 10_000,
      stdio: EXEC_STDIO,
    });
    fs.writeFileSync(outPath, buf);
    return { entries: [outName], encrypted: false };
  }
  if (lower.endsWith(".7z") || lower.endsWith(".rar")) {
    try {
      const listOut = execFileSync("7z", ["l", "-slt", "-p", archivePath], {
        encoding: "utf-8",
        timeout: 8_000,
        stdio: EXEC_STDIO,
      });
      const entryBlocks = listOut.split(/\r?\n\r?\n/).slice(1);
      const entries: string[] = [];
      let totalSize = 0;
      let encrypted = false;
      for (const blk of entryBlocks) {
        const pathMatch = /^Path\s*=\s*(.+)$/m.exec(blk);
        if (!pathMatch) continue;
        entries.push(pathMatch[1].trim());
        if (/^Encrypted\s*=\s*\+/m.test(blk)) encrypted = true;
        if (/^(?:Attributes|Mode)\s*=\s*.*l/mi.test(blk)) {
          throw new Error(`ArchiveSlip blocked: symlink entry "${pathMatch[1].trim()}"`);
        }
        const sizeMatch = /^Size\s*=\s*(\d+)/m.exec(blk);
        if (sizeMatch) {
          totalSize += Number(sizeMatch[1]);
          if (totalSize > MAX_EXTRACTED_BYTES) {
            throw new Error(`ArchiveBomb blocked: uncompressed size exceeds ${MAX_EXTRACTED_BYTES} bytes`);
          }
        }
      }
      if (encrypted) {
        return { entries: entries.slice(0, 30), encrypted: true, skippedReason: "encrypted archive (password required)" };
      }
      validateSafeEntries(entries, absDest, "ArchiveSlip");
      execFileSync("7z", ["x", "-y", "-p", `-o${absDest}`, archivePath], {
        timeout: 10_000,
        stdio: EXEC_STDIO,
      });
      return { entries: entries.slice(0, 30), encrypted: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/ArchiveSlip blocked|ArchiveBomb blocked/i.test(msg)) throw err;
      return { entries: [], encrypted: false, skippedReason: "7z unavailable or extraction failed" };
    }
  }
  return { entries: [], encrypted: false, skippedReason: "unsupported archive format" };
}

/** 兼容入口：返回已提取（或加密归档列出）的前 30 个条目路径 */
export function safeExtractArchive(archivePath: string, destDir: string): string[] {
  return safeExtractArchiveDetailed(archivePath, destDir).entries;
}

export async function safeDownload(
  url: string,
  destDir: string,
  signal: AbortSignal,
  opts?: { rejectHtmlWebpage?: boolean },
): Promise<string | null> {
  try {
    const res = await fetch(url, { signal, redirect: "follow" });
    if (!res.ok) return null;
    const contentLength = Number(res.headers.get("content-length") ?? 0);
    if (contentLength > MAX_DOWNLOAD_BYTES) return null;

    const urlObj = new URL(url);
    const contentDisp = res.headers.get("content-disposition") ?? "";
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    // 题面描述里误命中的普通 HTML 网页（非 Content-Disposition 附件且路径非 .html）绝不落盘污染 ro/
    if (
      opts?.rejectHtmlWebpage &&
      ct.includes("text/html") &&
      !/attachment/i.test(contentDisp) &&
      !/\.html?$/i.test(urlObj.pathname)
    ) {
      return null;
    }

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_DOWNLOAD_BYTES) return null;

    const dispMatch =
      /filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;\r\n]+)/i.exec(contentDisp) ??
      /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(contentDisp);
    let dispName = "";
    if (dispMatch?.[1]) {
      try {
        dispName = decodeURIComponent(dispMatch[1].trim());
      } catch {
        dispName = dispMatch[1].trim();
      }
      dispName = path.basename(dispName).replace(/[^a-zA-Z0-9._-]/g, "_");
    }
    const rawBase = path.basename(urlObj.pathname).replace(/[^a-zA-Z0-9._-]/g, "_");
    const fallbackName = ct.includes("android.package-archive")
      ? "download.apk"
      : ct.includes("zip")
        ? "download.zip"
        : "download.bin";
    const baseName = dispName && dispName !== "." && dispName !== ".."
      ? dispName
      : rawBase && rawBase !== "." && rawBase !== ".."
        ? rawBase
        : fallbackName;
    fs.mkdirSync(destDir, { recursive: true });
    // 同名附件防覆盖（多个 URL 末段同名时追加 _2/_3 后缀）
    let outPath = path.join(destDir, baseName);
    if (fs.existsSync(outPath)) {
      const ext = path.extname(baseName);
      const stem = ext ? baseName.slice(0, -ext.length) : baseName;
      for (let i = 2; i <= 20; i++) {
        const candidate = path.join(destDir, `${stem}_${i}${ext}`);
        if (!fs.existsSync(candidate)) {
          outPath = candidate;
          break;
        }
      }
    }
    fs.writeFileSync(outPath, buf);
    return outPath;
  } catch {
    return null;
  }
}

export function inspectLocalFile(filePath: string): string {
  try {
    return execFileSync("file", ["-b", filePath], {
      encoding: "utf-8",
      timeout: 3_000,
      stdio: EXEC_STDIO,
    }).trim();
  } catch {
    return path.basename(filePath);
  }
}
