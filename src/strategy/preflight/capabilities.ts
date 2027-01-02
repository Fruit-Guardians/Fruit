/**
 * 统一工具与运行环境能力探测器（基于 `config/tools.yaml` 单一事实源，进程级缓存只探 1 次）：
 * - 供 `preflight` 与 `npm run doctor` 共用，遵循 Verified-or-Hidden 原则，绝不向模型通告“文件在但跑不起来”或同名冲突的假工具；
 * - 所有探测清单、领域排序权重、纯静态离线过滤、同名冲突/依赖校验及 Tier 1 缺口体检规则全部从 `config/tools.yaml` 加载，杜绝代码与文档漂移；
 * - 仅保留 `browse.py` 这一项确有跨平台固定样板价值的薄封装，并实测 `--check`（核验 Playwright 与 Chromium/Chrome 二进制）；
 * - 同步探测默认 `python3`、用户级免 sudo 专用虚拟环境（`~/.local/share/fruit-tools/venv`）与 `python3.14`~`python3.11`，
 *   将高价值差异库显式标注对应解释器，并按 Tier 1 优先排序防止截断。
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import type { ChallengeDomain } from "../../kernel/core/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const DEFAULT_MANIFEST_PATH = path.join(REPO_ROOT, "config", "tools.yaml");

export interface ToolHelperManifestEntry {
  name: "browse.py";
  tier: 1 | 2;
  network_only?: boolean;
  hosted: boolean;
  why: string;
}

export interface CliToolManifestEntry {
  name: string;
  tier: 1 | 2;
  domains: ChallengeDomain[];
  network_only?: boolean;
  hosted: boolean;
  hosted_note?: string;
  dockerfile_marker?: string;
  portable?: boolean;
  collision_check?: "chisel" | "httpx";
  requires_cli?: string[];
  why: string;
}

export interface PythonLibManifestEntry {
  import: string;
  pip: string;
  tier: 1 | 2;
  network_only?: boolean;
  hosted: boolean;
  hosted_note?: string;
  dockerfile_marker?: string;
  portable?: boolean;
  why: string;
}

export interface Tier1CheckManifestEntry {
  category: string;
  any_helper?: Array<"browse.py">;
  any_cli?: string[];
  any_py?: string[];
  missing_label: string;
  hint: string;
}

export interface ToolManifest {
  version: number;
  helpers: ToolHelperManifestEntry[];
  wordlist_dirs: string[];
  cli: CliToolManifestEntry[];
  python: PythonLibManifestEntry[];
  tier1_checks: Tier1CheckManifestEntry[];
}

export interface SensorCapability {
  name: "browse.py";
  path: string;
  available: boolean;
  runner?: string;
  detail?: string;
}

export interface AltPythonLibs {
  runner: string;
  libs: string[];
}

export interface RejectedCliBin {
  name: string;
  reason: string;
}

export interface ToolCapabilities {
  toolsDir: string;
  pythonVersion: string | null;
  sensors: Record<"browse.py", SensorCapability>;
  availableBins: string[];
  rejectedBins?: RejectedCliBin[];
  availablePyLibs: string[];
  altPythonLibs?: AltPythonLibs[];
  wordlistDirs?: string[];
}

export interface Tier1Gap {
  category: string;
  missing: string;
  hint: string;
}

const SYSTEM_PYTHON_NAMES = ["python3", "python3.14", "python3.13", "python3.12", "python3.11"];

let cachedManifest: ToolManifest | null = null;
let cachedCapabilities: ToolCapabilities | null = null;

/** 加载并缓存 Fruit 工具清单单一事实源（`config/tools.yaml`） */
export function loadToolManifest(manifestPath = DEFAULT_MANIFEST_PATH): ToolManifest {
  if (manifestPath === DEFAULT_MANIFEST_PATH && cachedManifest) {
    return cachedManifest;
  }
  const raw = fs.readFileSync(manifestPath, "utf-8");
  const parsed = YAML.parse(raw) as ToolManifest;
  if (manifestPath === DEFAULT_MANIFEST_PATH) {
    cachedManifest = parsed;
  }
  return parsed;
}

function expandHomePath(rawPath: string): string | null {
  if (!rawPath.startsWith("~/")) return rawPath;
  const home = os.homedir();
  if (!home) return null;
  return path.join(home, rawPath.slice(2));
}

/** 在 PATH 中查找可执行文件真实路径（或直接校验绝对路径） */
function findExecutablePath(bin: string): string | null {
  if (path.isAbsolute(bin)) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Continue searching PATH
    }
  }
  return null;
}

function isExecutableInPath(bin: string): boolean {
  return findExecutablePath(bin) !== null;
}

/**
 * 收集去重后的候选 Python 解释器列表：
 * 1. 默认 `python3` 永远排在首位；
 * 2. 若用户已通过 `scripts/setup_tools.sh` 创建免 sudo 的 `~/.local/share/fruit-tools/venv/bin/python3`，纳入探测；
 * 3. 补扫 `python3.14`~`python3.11`，按 `realpathSync` 去重避免重复拉起同一解释器。
 */
function resolvePythonCandidates(): string[] {
  const home = os.homedir();
  const fruitVenvPy = home ? path.join(home, ".local", "share", "fruit-tools", "venv", "bin", "python3") : "";
  const raw = [
    "python3",
    ...(fruitVenvPy ? [fruitVenvPy] : []),
    ...SYSTEM_PYTHON_NAMES.slice(1),
  ];
  const seenReal = new Set<string>();
  const out: string[] = [];
  for (const cand of raw) {
    const resolved = findExecutablePath(cand);
    if (!resolved) continue;
    let real = resolved;
    try {
      real = fs.realpathSync(resolved);
    } catch {
      // Keep resolved path
    }
    if (seenReal.has(real)) continue;
    seenReal.add(real);
    out.push(cand);
  }
  return out;
}

function resolveToolsDir(): string {
  if (fs.existsSync("/opt/tools/browse.py")) return "/opt/tools";
  return path.join(REPO_ROOT, "src/tools");
}

function probePythonVersion(pyRunner = "python3"): string | null {
  try {
    return execFileSync(pyRunner, ["--version"], {
      encoding: "utf-8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

function probePythonLibsForRunner(pyRunner: string, moduleNames: string[]): string[] {
  if (moduleNames.length === 0) return [];
  try {
    const script =
      "import importlib.util,json,sys;" +
      "print(json.dumps([m for m in sys.argv[1:] if importlib.util.find_spec(m) is not None]))";
    const out = execFileSync(pyRunner, ["-c", script, ...moduleNames], {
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

/**
 * 纯函数身份校验器（供单测直接覆盖）：过滤常见跨生态同名冲突二进制，避免把错误工具推给模型。
 */
export function verifyCliBinIdentity(bin: string, helpOutput: string): { ok: boolean; reason?: string } {
  if (bin === "chisel") {
    if (/solidity\s+repl|foundry/i.test(helpOutput)) {
      return { ok: false, reason: "Foundry Solidity REPL, not TCP tunnel chisel" };
    }
    return { ok: true };
  }
  if (bin === "httpx") {
    if (/next generation http client|usage:\s*httpx\s+<url>/i.test(helpOutput)) {
      return { ok: false, reason: "Python httpx client CLI, not ProjectDiscovery httpx" };
    }
    return { ok: true };
  }
  return { ok: true };
}

/**
 * 按 `config/tools.yaml` 声明的 `requires_cli` 与 `collision_check` 执行轻量实测校验（Verified-or-Hidden）：
 * 仅在工具确实存在于 PATH 时执行，单次进程内结果全局缓存，开销 <50ms。
 */
function verifyCliEntryRuntime(entry: CliToolManifestEntry): { ok: boolean; reason?: string } {
  if (entry.requires_cli) {
    for (const dep of entry.requires_cli) {
      if (!isExecutableInPath(dep)) {
        return { ok: false, reason: `${dep} runtime missing in PATH` };
      }
    }
  }
  if (entry.collision_check) {
    const res = spawnSync(entry.name, ["--help"], {
      encoding: "utf-8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error) {
      return { ok: false, reason: `failed to execute --help: ${res.error.message}` };
    }
    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    return verifyCliBinIdentity(entry.collision_check, combined);
  }
  return { ok: true };
}

/** 实测 `browse.py --check`：同时确认 Playwright 可导入且存在真实 Chromium/Chrome 二进制 */
function probeBrowseSensor(browsePath: string, pythonCandidates: string[]): SensorCapability {
  if (!fs.existsSync(browsePath)) {
    return { name: "browse.py", path: browsePath, available: false, detail: "script missing" };
  }
  let lastReason = "python3 unavailable";
  for (const py of pythonCandidates) {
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

  const manifest = loadToolManifest();
  const toolsDir = options.toolsDir ?? resolveToolsDir();
  const pythonCandidates = resolvePythonCandidates();
  const primaryPy = pythonCandidates[0];
  const pythonVersion = primaryPy ? probePythonVersion(primaryPy) : null;

  const browsePath = path.join(toolsDir, "browse.py");
  const browse = probeBrowseSensor(browsePath, pythonCandidates);

  const availableBins: string[] = [];
  const rejectedBins: RejectedCliBin[] = [];
  for (const entry of manifest.cli) {
    if (!isExecutableInPath(entry.name)) continue;
    const verdict = verifyCliEntryRuntime(entry);
    if (verdict.ok) {
      availableBins.push(entry.name);
    } else {
      rejectedBins.push({ name: entry.name, reason: verdict.reason ?? "verification failed" });
    }
  }

  const probedPyModules = manifest.python.map((p) => p.import);
  const availablePyLibs = primaryPy ? probePythonLibsForRunner(primaryPy, probedPyModules) : [];
  const primaryPySet = new Set(availablePyLibs);
  const altPythonLibs: AltPythonLibs[] = [];
  for (const runner of pythonCandidates.slice(1)) {
    const libs = probePythonLibsForRunner(runner, probedPyModules).filter((lib) => !primaryPySet.has(lib));
    if (libs.length > 0) {
      altPythonLibs.push({ runner, libs });
    }
  }

  const wordlistDirs = manifest.wordlist_dirs
    .map(expandHomePath)
    .filter((d): d is string => Boolean(d))
    .filter((d) => {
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
      "browse.py": browse,
    },
    availableBins,
    ...(rejectedBins.length > 0 ? { rejectedBins } : {}),
    availablePyLibs,
    ...(altPythonLibs.length > 0 ? { altPythonLibs } : {}),
    ...(wordlistDirs.length > 0 ? { wordlistDirs } : {}),
  };

  if (!options.toolsDir) {
    cachedCapabilities = result;
  }
  return result;
}

/** 按 `config/tools.yaml` 中的 `tier1_checks` 汇总缺失的高壁垒通用能力，供 `npm run doctor` 给出清晰可操作的对齐提示 */
export function summarizeMissingTier1Capabilities(caps: ToolCapabilities): Tier1Gap[] {
  const manifest = loadToolManifest();
  const bins = new Set(caps.availableBins);
  const allPy = new Set<string>([
    ...caps.availablePyLibs,
    ...(caps.altPythonLibs?.flatMap((entry) => entry.libs) ?? []),
  ]);

  const gaps: Tier1Gap[] = [];
  for (const check of manifest.tier1_checks) {
    const helperOk = (check.any_helper ?? []).some((h) => Boolean(caps.sensors[h]?.available));
    const cliOk = (check.any_cli ?? []).some((b) => bins.has(b));
    const pyOk = (check.any_py ?? []).some((m) => allPy.has(m));
    if (!helperOk && !cliOk && !pyOk) {
      gaps.push({
        category: check.category,
        missing: check.missing_label,
        hint: check.hint,
      });
    }
  }
  return gaps;
}

function formatAltPythonLabel(runner: string): string {
  const m = /^python(3\.\d+)$/.exec(runner);
  if (m) return `py${m[1]}`;
  return `py(${runner})`;
}

/**
 * 格式化极简、100% 诚实的本机可用工具通告片段（完全由 `config/tools.yaml` 驱动排序与离线过滤，绝不灌入 `why` 噪声）：
 * - 仅按真实物理条件过滤：当 `hasNetworkTargets === false`（纯离线/纯静态本地目标）时省略无头浏览器、标记 `network_only` 的 CLI/Python 库与字典；
 * - CLI 按「命中当前展示域优先 -> Tier 1 优先 -> 清单顺序」排布（上限 36 个），Python 库按「Tier 1 优先 -> 清单顺序」排布（上限 24 个），确保关键高壁垒工具永不被截断；
 * - 若备选 Python 解释器（如 `python3.14` 或免 sudo `fruit-tools/venv`）拥有默认 `python3` 缺失的高价值库，显式标明解释器与差集库。
 */
export function formatDomainToolsForBriefing(
  domain: ChallengeDomain,
  caps: ToolCapabilities,
  opts?: { hasNetworkTargets?: boolean },
): string[] {
  const manifest = loadToolManifest();
  const parts: string[] = [];
  const includeNetworkTools = opts?.hasNetworkTargets ?? true;

  if (includeNetworkTools) {
    const browse = caps.sensors["browse.py"];
    if (browse?.available) {
      const runnerNote =
        browse.runner && browse.runner !== "python3"
          ? `${browse.runner} ${browse.path}`
          : path.join(caps.toolsDir, browse.name);
      parts.push(`browser=${runnerNote}`);
    }
  }

  const cliMeta = new Map(manifest.cli.map((e, idx) => [e.name, { entry: e, idx }]));
  const visibleBins = [...caps.availableBins]
    .filter((b) => {
      const meta = cliMeta.get(b);
      if (!includeNetworkTools && meta?.entry.network_only) return false;
      return true;
    })
    .sort((a, b) => {
      const ma = cliMeta.get(a);
      const mb = cliMeta.get(b);
      const aDomain = domain !== "general" && ma?.entry.domains.includes(domain) ? 0 : 1;
      const bDomain = domain !== "general" && mb?.entry.domains.includes(domain) ? 0 : 1;
      if (aDomain !== bDomain) return aDomain - bDomain;
      const aTier = ma?.entry.tier ?? 2;
      const bTier = mb?.entry.tier ?? 2;
      if (aTier !== bTier) return aTier - bTier;
      return (ma?.idx ?? 999) - (mb?.idx ?? 999);
    });
  if (visibleBins.length > 0) {
    parts.push(`cli=${visibleBins.slice(0, 36).join(",")}`);
  }

  const pyMeta = new Map(manifest.python.map((e, idx) => [e.import, { entry: e, idx }]));
  const filterAndSortPy = (libs: string[]): string[] =>
    [...libs]
      .filter((lib) => {
        const meta = pyMeta.get(lib);
        if (!includeNetworkTools && meta?.entry.network_only) return false;
        return true;
      })
      .sort((a, b) => {
        const ma = pyMeta.get(a);
        const mb = pyMeta.get(b);
        const aTier = ma?.entry.tier ?? 2;
        const bTier = mb?.entry.tier ?? 2;
        if (aTier !== bTier) return aTier - bTier;
        return (ma?.idx ?? 999) - (mb?.idx ?? 999);
      });

  const primaryPy = filterAndSortPy(caps.availablePyLibs);
  if (primaryPy.length > 0) {
    parts.push(`py=${primaryPy.slice(0, 24).join(",")}`);
  }

  if (caps.altPythonLibs && caps.altPythonLibs.length > 0) {
    const sortedAlts = [...caps.altPythonLibs].sort((a, b) => b.libs.length - a.libs.length);
    const covered = new Set(primaryPy);
    let emitted = 0;
    for (const alt of sortedAlts) {
      const fresh = filterAndSortPy(alt.libs).filter((lib) => !covered.has(lib));
      if (fresh.length === 0) continue;
      for (const lib of fresh) covered.add(lib);
      parts.push(`${formatAltPythonLabel(alt.runner)}=${fresh.slice(0, 12).join(",")}`);
      emitted += 1;
      if (emitted >= 2) break;
    }
  }

  if (includeNetworkTools && caps.wordlistDirs && caps.wordlistDirs.length > 0) {
    parts.push(`wordlists=${caps.wordlistDirs.slice(0, 3).join(",")}`);
  }

  return parts;
}
