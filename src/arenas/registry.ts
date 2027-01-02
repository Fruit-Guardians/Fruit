/**
 * 赛事平台接入注册表（Arena Adapter Registry）：
 * - 把所有「题目接收 / 环境启动 / Flag 提交 / 资源回收」限定在可插拔适配器内，内核与策略零感知具体赛事协议；
 * - 内置 `tsecbench` 适配器，默认 `--arena` / `FRUIT_ARENA` 未指定时仍走 TSecBench，100% 兼容旧环境变量；
 * - 新赛事接入两种方式（无需改动内核与策略）：
 *   1) 外部模块热插拔：`--arena mycontest` + `FRUIT_ARENA_MODULE=/abs/path/mycontest.mjs`（或直接
 *      `--arena ./mycontest.mjs`），模块导出 `createArenaAdapter(ctx) => ArenaAdapter`（或 `default` / `adapter` 对象）；
 *   2) 仓库内建：在 `src/arenas/` 新增实现并调用 `registerArenaAdapter({...})` 注册。
 * - 凭据解析优先级：CLI 显式参数 > 适配器专属环境变量（如 `BENCHMARK_BASE_URL` / `BENCHMARK_TOKEN`）> 通用回退
 *   `FRUIT_ARENA_BASE_URL` / `FRUIT_ARENA_TOKEN`。
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ArenaAdapter } from "../kernel/core/arena_adapter.js";

export interface ArenaAdapterContext {
  id: string;
  baseUrl: string;
  token: string;
  hosted?: boolean;
  env: NodeJS.ProcessEnv;
}

export type ArenaAdapterFactory = (ctx: ArenaAdapterContext) => ArenaAdapter | Promise<ArenaAdapter>;

export interface ArenaAdapterDefinition {
  id: string;
  description: string;
  /** 读取平台地址的环境变量名（默认 `FRUIT_ARENA_BASE_URL`） */
  baseUrlEnv?: string;
  /** 读取平台令牌的环境变量名（默认 `FRUIT_ARENA_TOKEN`） */
  tokenEnv?: string;
  /** 是否要求 baseUrl/token 非空（默认 true；本地/无鉴权赛事可设 false） */
  requiresCredentials?: boolean;
  create?: ArenaAdapterFactory;
  /** 外部模块可直接导出已构造的适配器对象 */
  adapter?: ArenaAdapter;
}

export interface ArenaAdapterSummary {
  id: string;
  description: string;
  baseUrlEnv: string;
  tokenEnv: string;
  requiresCredentials: boolean;
  builtin: boolean;
}

export interface CreateArenaOptions {
  /** 适配器 id（内置 id 或外部模块路径；缺省读 `FRUIT_ARENA`，再缺省 `tsecbench`） */
  id?: string;
  baseUrl?: string;
  token?: string;
  hosted?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface CreatedArena {
  id: string;
  adapter: ArenaAdapter;
  baseUrl: string;
  token: string;
  baseUrlEnv: string;
  tokenEnv: string;
  requiresCredentials: boolean;
  /** true 表示该适配器要求凭据但 baseUrl/token 仍缺（CLI 据此给出明确提示） */
  missingCredentials: boolean;
}

export const DEFAULT_BASE_URL_ENV = "FRUIT_ARENA_BASE_URL";
export const DEFAULT_TOKEN_ENV = "FRUIT_ARENA_TOKEN";

const registry = new Map<string, ArenaAdapterDefinition>();

export function registerArenaAdapter(def: ArenaAdapterDefinition): void {
  const id = def.id.trim();
  if (!id) throw new Error("Arena adapter id must be non-empty");
  if (registry.has(id)) throw new Error(`Arena adapter '${id}' is already registered`);
  if (!def.create && !def.adapter) {
    throw new Error(`Arena adapter '${id}' must provide create() or adapter`);
  }
  registry.set(id, { ...def, id });
}

export function listArenaAdapters(): ArenaAdapterSummary[] {
  return Array.from(registry.values()).map((def) => ({
    id: def.id,
    description: def.description,
    baseUrlEnv: def.baseUrlEnv ?? DEFAULT_BASE_URL_ENV,
    tokenEnv: def.tokenEnv ?? DEFAULT_TOKEN_ENV,
    requiresCredentials: def.requiresCredentials !== false,
    builtin: true,
  }));
}

export function resolveArenaId(opts: { id?: string; env?: NodeJS.ProcessEnv }): string {
  const env = opts.env ?? process.env;
  const explicit = (opts.id ?? env.FRUIT_ARENA ?? "").trim();
  if (explicit) return explicit;
  if ((env.FRUIT_ARENA_MODULE ?? "").trim()) return "custom";
  return "tsecbench";
}

function isArenaAdapterLike(obj: unknown): obj is ArenaAdapter {
  if (!obj || typeof obj !== "object") return false;
  const a = obj as Record<string, unknown>;
  return (
    typeof a.listTasks === "function" &&
    typeof a.startTask === "function" &&
    typeof a.submitFlag === "function" &&
    typeof a.closeTask === "function" &&
    typeof a.getPlatformHost === "function" &&
    typeof a.checkConnectivity === "function"
  );
}

function pickNonEmptyEnv(env: NodeJS.ProcessEnv, keys: string[]): string {
  for (const k of keys) {
    const v = (env[k] ?? "").trim();
    if (v) return v;
  }
  return "";
}

async function loadExternalArenaDefinition(id: string, env: NodeJS.ProcessEnv): Promise<ArenaAdapterDefinition> {
  const moduleRef = (env.FRUIT_ARENA_MODULE ?? "").trim() || id;
  const absPath = path.resolve(moduleRef);
  if (!fs.existsSync(absPath)) {
    const known = Array.from(registry.keys()).join(", ") || "(none)";
    throw new Error(
      `Unknown arena adapter '${id}'. Built-in adapters: ${known}. ` +
        `Use --arena <id> with FRUIT_ARENA_MODULE=/abs/path/adapter.mjs, or register one under src/arenas/.`,
    );
  }
  // 外部赛事适配器由用户在运行期通过 `FRUIT_ARENA_MODULE` / `--arena <path>` 指定，
  // 编译期不可能静态 import（插件注册表例外），只能运行时动态加载并以 mtime 查询串规避 ESM 缓存。
  const mtime = (() => {
    try {
      return Math.trunc(fs.statSync(absPath).mtimeMs);
    } catch {
      return Date.now();
    }
  })();
  const mod = (await import(`${pathToFileURL(absPath).href}?mtime=${mtime}`)) as Record<string, unknown>;
  const createFn =
    (typeof mod.createArenaAdapter === "function" ? mod.createArenaAdapter : undefined) ??
    (typeof mod.create === "function" ? mod.create : undefined) ??
    (typeof mod.default === "function" ? mod.default : undefined);
  const readyAdapter = isArenaAdapterLike(mod.default)
    ? mod.default
    : isArenaAdapterLike(mod.adapter)
      ? (mod.adapter as ArenaAdapter)
      : undefined;
  if (!createFn && !readyAdapter) {
    throw new Error(
      `External arena module '${absPath}' must export a function (createArenaAdapter/create/default) or an ArenaAdapter object (default/adapter).`,
    );
  }
  return {
    id,
    description: typeof mod.description === "string" ? mod.description : `External arena adapter (${absPath})`,
    ...(typeof mod.baseUrlEnv === "string" && mod.baseUrlEnv.trim() ? { baseUrlEnv: mod.baseUrlEnv.trim() } : {}),
    ...(typeof mod.tokenEnv === "string" && mod.tokenEnv.trim() ? { tokenEnv: mod.tokenEnv.trim() } : {}),
    ...(mod.requiresCredentials === false ? { requiresCredentials: false } : { requiresCredentials: true }),
    ...(readyAdapter ? { adapter: readyAdapter } : { create: createFn as ArenaAdapterFactory }),
  };
}

/** 解析并实例化当前赛事平台适配器（异步以支持外部 ESM 适配器模块热加载） */
export async function createArenaAdapter(opts: CreateArenaOptions = {}): Promise<CreatedArena> {
  const env = opts.env ?? process.env;
  const id = resolveArenaId({ id: opts.id, env });
  const def = registry.get(id) ?? (await loadExternalArenaDefinition(id, env));
  const baseUrlEnv = def.baseUrlEnv ?? DEFAULT_BASE_URL_ENV;
  const tokenEnv = def.tokenEnv ?? DEFAULT_TOKEN_ENV;
  const baseUrl = (opts.baseUrl ?? "").trim() || pickNonEmptyEnv(env, [baseUrlEnv, DEFAULT_BASE_URL_ENV]);
  const token = (opts.token ?? "").trim() || pickNonEmptyEnv(env, [tokenEnv, DEFAULT_TOKEN_ENV]);
  const requiresCredentials = def.requiresCredentials !== false;
  const adapter = def.adapter
    ? def.adapter
    : await def.create!({
        id,
        baseUrl,
        token,
        ...(opts.hosted !== undefined ? { hosted: opts.hosted } : {}),
        env,
      });
  const missingCredentials = requiresCredentials && (!baseUrl || !token);
  return { id, adapter, baseUrl, token, baseUrlEnv, tokenEnv, requiresCredentials, missingCredentials };
}