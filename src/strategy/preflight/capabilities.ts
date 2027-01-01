/**
 * 统一工具与运行环境能力探测器（单一事实源，进程级缓存只探 1 次）：
 * - 供 `preflight` 与 `npm run doctor` 共用，确保“只通告真实可用的工具”，杜绝模型反复调用缺失依赖（如缺 Playwright 的 `browse.py`）撞墙；
 * - 对 `browse.py` 真实执行 `--check`（同时核验 Playwright 模块与 Chromium/Chrome 二进制），并在默认 `python3` 缺库时自动探测 `python3.14`~`python3.11`；
 * - 按 6 个攻防领域输出精简的已安装 CLI 与 Python 库摘要，压缩进 ~80 字节单行写入 Preflight briefing。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChallengeDomain } from "../../kernel/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

export interface SensorCapability {
  name: "oob.py" | "httpdiff.py" | "browse.py";
  path: string;
  available: boolean;
  runner?: string;
  detail?: string;
}

export interface ToolCapabilities {
  toolsDir: string;
  pythonVersion: string | null;
  sensors: Record<"oob.py" | "httpdiff.py" | "browse.py", SensorCapability>;
  availableBins: string[];
  availablePyLibs: string[];
  wordlistDirs?: string[];
}

const STANDARD_WORDLIST_DIRS = [
  "/usr/share/wordlists",
  "/usr/share/seclists",
  "/opt/wordlists",
  "/opt/homebrew/share/seclists",
  "/usr/local/share/seclists",
];

const SPECIALIZED_CLI_BINS: Record<Exclude<ChallengeDomain, "general">, string[]> = {
  web: ["ffuf", "httpx", "sqlmap", "nuclei", "jq", "openssl"],
  waf_evasion: ["ffuf", "httpx", "sqlmap", "jq", "openssl"],
  binary_pwn: ["gdb", "lldb", "objdump", "readelf", "rizin", "r2", "strings", "binwalk", "patchelf", "frida"],
  reverse: ["rizin", "r2", "objdump", "readelf", "strings", "gdb", "lldb", "binwalk", "frida", "jadx", "javap"],
  java_audit: ["java", "javap", "jadx", "jar", "unzip", "jq"],
  intranet_pivot: ["nmap", "chisel", "gost", "socat", "proxychains4", "sshpass", "nc"],
  cloud_k8s: ["kubectl", "aws", "docker", "jq", "openssl"],
};
const GENERAL_EXTRA_BINS = ["tshark", "ffmpeg", "7z", "exiftool", "flatter", "sage"];
// 纯离线/无网络目标场景下无需暴露的网络扫描与隧道工具，避免挤压静态分析/取证工具槽位并产生无关噪声
const NETWORK_ONLY_CLI_BINS = new Set([
  "ffuf",
  "httpx",
  "sqlmap",
  "nuclei",
  "nmap",
  "chisel",
  "gost",
  "socat",
  "proxychains4",
  "sshpass",
  "nc",
]);
const ALL_PROBED_BINS = Array.from(
  new Set([...Object.values(SPECIALIZED_CLI_BINS).flat(), ...GENERAL_EXTRA_BINS]),
);
const DOMAIN_CLI_BINS: Record<ChallengeDomain, string[]> = {
  general: ALL_PROBED_BINS,
  ...SPECIALIZED_CLI_BINS,
};
const PROBED_PY_LIBS = [
  "requests",
  "bs4",
  "jwt",
  "Crypto",
  "cryptography",
  "boto3",
  "PIL",
  "pwn",
  "z3",
  "sympy",
  "gmpy2",
  "fpylll",
  "unicorn",
  "capstone",
  "yaml",
];
const PYTHON_CANDIDATES = ["python3", "python3.14", "python3.13", "python3.12", "python3.11"];

let cachedCapabilities: ToolCapabilities | null = null;

function isExecutableInPath(bin: string): boolean {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      // Continue searching PATH
    }
  }
  return false;
}

function resolveToolsDir(): string {
  if (fs.existsSync("/opt/tools/oob.py")) return "/opt/tools";
  return path.join(REPO_ROOT, "tools");
}

function probePythonVersion(): string | null {
  try {
    return execFileSync("python3", ["--version"], {
      encoding: "utf-8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

function probePythonLibs(): string[] {
  try {
    const script =
      "import importlib.util,json,sys;" +
      "print(json.dumps([m for m in sys.argv[1:] if importlib.util.find_spec(m) is not None]))";
    const out = execFileSync("python3", ["-c", script, ...PROBED_PY_LIBS], {
      encoding: "utf-8",
      timeout: 4_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const parsed = JSON.parse(out) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/** 实测 `browse.py --check`：同时确认 Playwright 可导入且存在真实 Chromium/Chrome 二进制 */
function probeBrowseSensor(browsePath: string): SensorCapability {
  if (!fs.existsSync(browsePath)) {
    return { name: "browse.py", path: browsePath, available: false, detail: "script missing" };
  }
  let lastReason = "python3 unavailable";
  for (const py of PYTHON_CANDIDATES) {
    if (!isExecutableInPath(py)) continue;
    try {
      const raw = execFileSync(py, [browsePath, "--check"], {
        encoding: "utf-8",
        timeout: 6_000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      const parsed = JSON.parse(raw) as { ok?: boolean; source?: string; error?: string };
      if (parsed.ok) {
        return {
          name: "browse.py",
          path: browsePath,
          available: true,
          runner: py,
          detail: `${py} + ${parsed.source ?? "chromium"}`,
        };
      }
      lastReason = parsed.error ?? "check failed";
    } catch (err) {
      const stdout =
        typeof (err as { stdout?: unknown })?.stdout === "string"
          ? (err as { stdout: string }).stdout.trim()
          : "";
      if (stdout) {
        try {
          const parsed = JSON.parse(stdout) as { error?: string };
          if (parsed.error) lastReason = parsed.error;
        } catch {
          lastReason = stdout.slice(0, 80);
        }
      }
    }
  }
  return { name: "browse.py", path: browsePath, available: false, detail: lastReason };
}

/**
 * 探测当前宿主/容器环境的真实工具能力（默认进程级缓存，测试可通过 `forceRefresh=true` 重探）。
 */
export function probeToolCapabilities(options: { forceRefresh?: boolean; toolsDir?: string } = {}): ToolCapabilities {
  if (cachedCapabilities && !options.forceRefresh && !options.toolsDir) {
    return cachedCapabilities;
  }

  const toolsDir = options.toolsDir ?? resolveToolsDir();
  const pythonVersion = probePythonVersion();
  const hasPython3 = Boolean(pythonVersion);

  const oobPath = path.join(toolsDir, "oob.py");
  const httpdiffPath = path.join(toolsDir, "httpdiff.py");
  const browsePath = path.join(toolsDir, "browse.py");

  const oob: SensorCapability = {
    name: "oob.py",
    path: oobPath,
    available: hasPython3 && fs.existsSync(oobPath),
    runner: hasPython3 ? "python3" : undefined,
    detail: hasPython3 ? (fs.existsSync(oobPath) ? "stdlib" : "script missing") : "python3 missing",
  };
  const httpdiff: SensorCapability = {
    name: "httpdiff.py",
    path: httpdiffPath,
    available: hasPython3 && fs.existsSync(httpdiffPath),
    runner: hasPython3 ? "python3" : undefined,
    detail: hasPython3 ? (fs.existsSync(httpdiffPath) ? "stdlib" : "script missing") : "python3 missing",
  };
  const browse = probeBrowseSensor(browsePath);

  const availableBins = ALL_PROBED_BINS.filter((b) => isExecutableInPath(b));
  const availablePyLibs = hasPython3 ? probePythonLibs() : [];

  const wordlistDirs = STANDARD_WORDLIST_DIRS.filter((d) => {
    try {
      return fs.statSync(d).isDirectory();
    } catch {
      return false;
    }
  });

  const result: ToolCapabilities = {
    toolsDir,
    pythonVersion,
    sensors: {
      "oob.py": oob,
      "httpdiff.py": httpdiff,
      "browse.py": browse,
    },
    availableBins,
    availablePyLibs,
    ...(wordlistDirs.length > 0 ? { wordlistDirs } : {}),
  };

  if (!options.toolsDir) {
    cachedCapabilities = result;
  }
  return result;
}

/**
 * 为指定领域格式化极简、100% 诚实的工具通告片段（绝不出现不可用工具）。
 * 当 `hasNetworkTargets === false`（纯静态/附件题）时自动省略纯网络微传感器与网络扫描器，
 * 让 `general` 静态题优先露出取证/密码/逆向工具（`tshark`/`exiftool`/`7z`/`sage` 等）。
 */
export function formatDomainToolsForBriefing(
  domain: ChallengeDomain,
  caps: ToolCapabilities,
  opts?: { hasNetworkTargets?: boolean },
): string[] {
  const parts: string[] = [];
  const includeNetworkTools = opts?.hasNetworkTargets ?? true;

  if (includeNetworkTools) {
    const readySensors: string[] = [];
    for (const s of Object.values(caps.sensors)) {
      if (!s.available) continue;
      const runnerNote = s.runner && s.runner !== "python3" ? `${s.runner} ${s.path}` : s.name;
      readySensors.push(runnerNote);
    }
    if (readySensors.length > 0) {
      parts.push(`sensors(${caps.toolsDir})=${readySensors.join(",")}`);
    }
  }

  const binSet = new Set(caps.availableBins);
  const rawDomainBins = DOMAIN_CLI_BINS[domain] ?? ALL_PROBED_BINS;
  const domainBins = rawDomainBins.filter(
    (b) => binSet.has(b) && (includeNetworkTools || domain !== "general" || !NETWORK_ONLY_CLI_BINS.has(b)),
  );
  if (domainBins.length > 0) {
    // 中性 "general" 模式全量展示已安装工具（最多 18 项），绝不因未命中领域猜测而隐藏二进制/取证/网络工具
    const cap = domain === "general" ? 18 : 12;
    parts.push(`cli=${domainBins.slice(0, cap).join(",")}`);
  }

  if (caps.availablePyLibs.length > 0) {
    parts.push(`py=${caps.availablePyLibs.slice(0, 16).join(",")}`);
  }

  if (includeNetworkTools && caps.wordlistDirs && caps.wordlistDirs.length > 0) {
    parts.push(`wordlists=${caps.wordlistDirs.slice(0, 3).join(",")}`);
  }

  return parts;
}
