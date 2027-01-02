/**
 * 确定性 L0 流控与轮次护栏（零第三方依赖）：
 * 1. DeepSeek DSML / DeepSeek 原始特殊 token / Qwen `<tool_call>` 文本泄漏还原 + 思考段到正文的截断缝合；
 * 2. 基于请求内 `tools` Schema 的工具名/参数名/标量类型确定性自愈（同时防御原型链污染）；
 * 3. 流式熔断器：`ReasoningLoopGuard`（思考复读）与 `RunawayToolInputGuard`（工具参数无限重复）；
 * 4. 口头预告下一步检测（`isAnnouncedNextStep`）：识别未调工具就早停的预告句，供调度器自动续推。
 */

export interface ToolParamSchema {
  type?: string | string[];
  properties?: Record<string, ToolParamSchema>;
  required?: string[];
  items?: ToolParamSchema | ToolParamSchema[];
  anyOf?: ToolParamSchema[];
  oneOf?: ToolParamSchema[];
  allOf?: ToolParamSchema[];
  enum?: unknown[];
}

export interface DeclaredToolSchema {
  name: string;
  parameters?: ToolParamSchema;
}

export interface HealedToolCall {
  name: string;
  arguments: string;
  repaired: boolean;
  notes: string[];
}

export interface RecoveredToolCall {
  name: string;
  arguments: string;
}

const isProtoKey = (k: string): boolean => k === "__proto__" || k === "constructor" || k === "prototype";
const normalizeKey = (k: string): string => k.toLowerCase().replace(/[^a-z0-9]/g, "");

const TOOL_NAME_ALIASES: Record<string, string[]> = {
  shell: ["bash"],
  terminal: ["bash"],
  runcommand: ["bash"],
  bashcommand: ["bash"],
  exec: ["bash"],
  execute: ["bash"],
  executecommand: ["bash"],
  runbash: ["bash"],
  runshell: ["bash"],
  runcmd: ["bash"],
  readfile: ["read"],
  readfilecontent: ["read"],
  openfile: ["read"],
  viewfile: ["read"],
  cat: ["read"],
  writefile: ["write"],
  writetofile: ["write"],
  createfile: ["write"],
  savefile: ["write"],
  editfile: ["edit"],
  strreplace: ["edit"],
  searchreplace: ["edit"],
  replaceinfile: ["edit"],
  patchfile: ["edit"],
  grepsearch: ["grep"],
  ripgrep: ["grep"],
  rg: ["grep"],
  searchcontent: ["grep"],
  searchtext: ["grep"],
  findfiles: ["find"],
  glob: ["find"],
  globfiles: ["find"],
  listfiles: ["find", "ls"],
  listdir: ["ls"],
  listdirectory: ["ls"],
  subagent: ["delegate"],
  spawnagent: ["delegate"],
  task: ["delegate"],
};

const PARAM_KEY_ALIASES: Record<string, string[]> = {
  cmd: ["command", "cmd"],
  command: ["command", "cmd"],
  shellcommand: ["command"],
  bashcommand: ["command"],
  script: ["command", "code"],
  filepath: ["path", "file_path"],
  file: ["path", "file_path"],
  filename: ["path", "file_path"],
  targetfile: ["path", "file_path"],
  targetpath: ["path", "file_path"],
  absolutepath: ["path", "file_path"],
  path: ["path", "file_path"],
  dir: ["path"],
  directory: ["path"],
  folder: ["path"],
  targetdirectory: ["path"],
  startline: ["offset"],
  fromline: ["offset"],
  numlines: ["limit"],
  maxlines: ["limit"],
  linecount: ["limit"],
  maxresults: ["limit"],
  oldstring: ["oldText", "old_string"],
  oldstr: ["oldText", "old_string"],
  oldtext: ["oldText", "old_string"],
  original: ["oldText", "old_string"],
  before: ["oldText", "old_string"],
  searchtext: ["oldText", "old_string"],
  newstring: ["newText", "new_string"],
  newstr: ["newText", "new_string"],
  newtext: ["newText", "new_string"],
  replacement: ["newText", "new_string"],
  replace: ["newText", "new_string"],
  after: ["newText", "new_string"],
  contents: ["content"],
  body: ["content"],
  text: ["content", "input"],
  data: ["content", "input"],
  globpattern: ["pattern"],
  searchpattern: ["pattern"],
  regex: ["pattern"],
  regexp: ["pattern"],
  query: ["pattern"],
  keyword: ["pattern"],
  prompt: ["task"],
  instruction: ["task"],
  description: ["task"],
  agent: ["role"],
  subagent: ["role"],
  subagenttype: ["role"],
  focus: ["focus_paths"],
  files: ["focus_paths"],
  maxturns: ["max_turns"],
  sessionid: ["session_id"],
  timeoutsec: ["timeout"],
  timeoutseconds: ["timeout"],
};

export function extractDeclaredToolSchemas(parsedBody: Record<string, unknown>): Map<string, DeclaredToolSchema> {
  const map = new Map<string, DeclaredToolSchema>();
  const tools = parsedBody.tools;
  if (!Array.isArray(tools)) return map;
  for (const entry of tools) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const fn = (rec.function && typeof rec.function === "object"
      ? (rec.function as Record<string, unknown>)
      : rec) as Record<string, unknown>;
    if (typeof fn.name === "string" && fn.name.trim()) {
      const name = fn.name.trim();
      const params =
        fn.parameters && typeof fn.parameters === "object"
          ? (fn.parameters as ToolParamSchema)
          : undefined;
      map.set(name, { name, parameters: params });
    }
  }
  return map;
}

export function resolveDeclaredToolName(
  rawName: string,
  toolSchemas: Map<string, DeclaredToolSchema>,
): string | null {
  const trimmed = rawName.trim();
  if (!trimmed) return null;
  if (toolSchemas.has(trimmed)) return trimmed;
  if (toolSchemas.size === 0) return trimmed;

  const norm = normalizeKey(trimmed);
  for (const name of toolSchemas.keys()) {
    if (normalizeKey(name) === norm) return name;
  }
  const aliasCandidates = TOOL_NAME_ALIASES[norm];
  if (aliasCandidates) {
    for (const candidate of aliasCandidates) {
      if (toolSchemas.has(candidate)) return candidate;
      const cNorm = normalizeKey(candidate);
      for (const name of toolSchemas.keys()) {
        if (normalizeKey(name) === cNorm) return name;
      }
    }
  }
  return null;
}

const FENCE_RE = /^```(?:json|jsonc|json5)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i;

function escapeRawControlCharsInJsonStrings(raw: string): string {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (esc) {
        out += ch;
        esc = false;
      } else if (ch === "\\") {
        out += ch;
        esc = true;
      } else if (ch === '"') {
        out += ch;
        inStr = false;
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  return out;
}

function stripTrailingCommas(raw: string): string {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < raw.length && /\s/.test(raw[j])) j++;
      if (raw[j] === "}" || raw[j] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function tryBalanceClosingDelimiters(raw: string): string {
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if ((ch === "}" || ch === "]") && stack.length > 0 && stack[stack.length - 1] === ch) {
      stack.pop();
    }
  }
  if (!inStr && stack.length > 0 && stack.length <= 2) {
    return raw + stack.reverse().join("");
  }
  return raw;
}

export function parseRelaxedJson(raw: string): { ok: true; value: unknown; repaired: boolean } | { ok: false } {
  const safeParse = (text: string): { ok: true; value: unknown } | { ok: false } => {
    let sawProto = false;
    try {
      const value = JSON.parse(text, (key, v) => {
        if (isProtoKey(key)) {
          sawProto = true;
          return undefined;
        }
        return v;
      });
      return sawProto ? { ok: false } : { ok: true, value };
    } catch {
      return { ok: false };
    }
  };

  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: {}, repaired: true };
  const fence = FENCE_RE.exec(trimmed);
  const body = fence ? fence[1].trim() : trimmed;
  const strict = safeParse(body);
  if (strict.ok) return { ok: true, value: strict.value, repaired: Boolean(fence) };

  if (!body.startsWith("{") && !body.startsWith("[")) return { ok: false };

  const candidates = [
    stripTrailingCommas(escapeRawControlCharsInJsonStrings(body)),
    tryBalanceClosingDelimiters(stripTrailingCommas(escapeRawControlCharsInJsonStrings(body))),
  ];
  for (const cand of candidates) {
    const parsed = safeParse(cand);
    if (parsed.ok) return { ok: true, value: parsed.value, repaired: true };
  }
  return { ok: false };
}

function schemaAcceptsType(schema: ToolParamSchema | undefined, target: string): boolean {
  if (!schema) return false;
  if (typeof schema.type === "string" && schema.type === target) return true;
  if (Array.isArray(schema.type) && schema.type.includes(target)) return true;
  const subs = [...(schema.anyOf ?? []), ...(schema.oneOf ?? []), ...(schema.allOf ?? [])];
  return subs.some((s) => schemaAcceptsType(s, target));
}

function coerceScalarForSchema(
  val: unknown,
  schema: ToolParamSchema | undefined,
): { value: unknown; changed: boolean } {
  if (!schema || val === null || val === undefined) return { value: val, changed: false };

  if (typeof val === "string") {
    const trimmed = val.trim();
    if (
      (schemaAcceptsType(schema, "number") || schemaAcceptsType(schema, "integer")) &&
      !schemaAcceptsType(schema, "string") &&
      /^-?\d+(?:\.\d+)?$/.test(trimmed)
    ) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        return {
          value: schemaAcceptsType(schema, "integer") && !schemaAcceptsType(schema, "number") ? Math.trunc(num) : num,
          changed: true,
        };
      }
    }
    if (schemaAcceptsType(schema, "boolean") && !schemaAcceptsType(schema, "string")) {
      if (trimmed.toLowerCase() === "true") return { value: true, changed: true };
      if (trimmed.toLowerCase() === "false") return { value: false, changed: true };
    }
    if (schemaAcceptsType(schema, "array") && !schemaAcceptsType(schema, "string")) {
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        const parsed = parseRelaxedJson(trimmed);
        if (parsed.ok && Array.isArray(parsed.value)) {
          return { value: parsed.value, changed: true };
        }
      }
      if (trimmed.length > 0 && schema.items && !Array.isArray(schema.items) && schemaAcceptsType(schema.items, "string")) {
        return { value: [trimmed], changed: true };
      }
    }
  }
  return { value: val, changed: false };
}

export function healToolCall(
  rawName: string,
  rawArgs: string,
  toolSchemas: Map<string, DeclaredToolSchema>,
): HealedToolCall {
  const notes: string[] = [];
  let repaired = false;

  const resolvedName = resolveDeclaredToolName(rawName, toolSchemas) ?? rawName.trim();
  if (resolvedName !== rawName) {
    repaired = true;
    notes.push(`tool:${rawName}->${resolvedName}`);
  }

  const schema = toolSchemas.get(resolvedName)?.parameters;
  const parsed = parseRelaxedJson(rawArgs);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    return { name: resolvedName, arguments: rawArgs, repaired, notes };
  }
  if (parsed.repaired) {
    repaired = true;
    notes.push("json_repaired");
  }

  const props = schema?.properties;
  if (!props || Object.keys(props).length === 0) {
    return {
      name: resolvedName,
      arguments: repaired ? JSON.stringify(parsed.value) : rawArgs,
      repaired,
      notes,
    };
  }

  const inputObj = parsed.value as Record<string, unknown>;
  const propKeys = Object.keys(props);
  const propByNorm = new Map<string, string>();
  for (const k of propKeys) propByNorm.set(normalizeKey(k), k);

  const healed: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  // 第一轮：使用 Object.hasOwn 原样保留精确命中 Schema 属性名的字段，杜绝 toString/constructor 等原型链误判
  for (const [k, v] of Object.entries(inputObj)) {
    if (isProtoKey(k)) continue;
    if (Object.hasOwn(props, k)) {
      healed[k] = v;
    }
  }

  // 第二轮：对未命中 Schema 的参数名，通过归一化匹配或别名表自动修复（绝不覆盖已有合法字段）
  for (const [k, v] of Object.entries(inputObj)) {
    if (isProtoKey(k) || Object.hasOwn(props, k)) continue;
    const norm = normalizeKey(k);
    let targetKey: string | undefined;

    const exactNorm = propByNorm.get(norm);
    if (exactNorm && !Object.hasOwn(healed, exactNorm)) {
      targetKey = exactNorm;
    } else {
      const candidates = PARAM_KEY_ALIASES[norm];
      if (candidates) {
        for (const c of candidates) {
          if (Object.hasOwn(props, c) && !Object.hasOwn(healed, c)) {
            targetKey = c;
            break;
          }
          const cNorm = propByNorm.get(normalizeKey(c));
          if (cNorm && !Object.hasOwn(healed, cNorm)) {
            targetKey = cNorm;
            break;
          }
        }
      }
    }

    if (targetKey) {
      healed[targetKey] = v;
      repaired = true;
      notes.push(`param:${k}->${targetKey}`);
    } else {
      healed[k] = v;
    }
  }

  // 第三轮：按 Schema 声明的类型做安全标量转换（如 `"45"` -> `45`、`"true"` -> `true`）
  for (const [k, v] of Object.entries(healed)) {
    if (!Object.hasOwn(props, k)) continue;
    const coerced = coerceScalarForSchema(v, props[k]);
    if (coerced.changed) {
      healed[k] = coerced.value;
      repaired = true;
      notes.push(`coerce:${k}`);
    }
  }

  return {
    name: resolvedName,
    arguments: repaired ? JSON.stringify(healed) : rawArgs,
    repaired,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 1. DeepSeek DSML / 原始特殊 Token / Qwen <tool_call> 文本泄漏还原
// ---------------------------------------------------------------------------

const BARS = "[|｜]";
const OPEN = "[<＜]";
const CLOSE = "[>＞]";
const SEP = "[▁_]";

const dsmlTag = (closing: boolean, name: string): string =>
  `${OPEN}\\s*${closing ? "/\\s*" : ""}${BARS}[|｜\\s]*DSML[|｜\\s]*${BARS}\\s*${name}`;

const DSML_INVOKE_RE = new RegExp(
  `${dsmlTag(false, "invoke")}\\s+name\\s*=\\s*(?:"([^"]*)"|'([^']*)')\\s*${CLOSE}([\\s\\S]*?)${dsmlTag(true, "invoke")}\\s*${CLOSE}`,
  "g",
);
const DSML_PARAM_RE = new RegExp(
  `${dsmlTag(false, "parameter")}\\s+name\\s*=\\s*(?:"([^"]*)"|'([^']*)')([^>＞]*)${CLOSE}([\\s\\S]*?)${dsmlTag(true, "parameter")}\\s*${CLOSE}`,
  "g",
);
const DSML_WRAPPER_PARAM_RE = new RegExp(
  `(${dsmlTag(false, "parameter")}\\s+name\\s*=\\s*(?:"[^"]*"|'[^']*')[^>＞]*${CLOSE}\\s*)${dsmlTag(false, "parameter")}`,
);
const DSML_STRING_ATTR_RE = /string\s*=\s*["'](true|false)["']/;
const DSML_BLOCK_RE = new RegExp(
  `${dsmlTag(false, "(?:function_)?calls")}\\s*${CLOSE}[\\s\\S]*?${dsmlTag(true, "(?:function_)?calls")}\\s*${CLOSE}`,
  "g",
);

const DS_RAW_CALL_RE = new RegExp(
  `${OPEN}\\s*${BARS}\\s*tool${SEP}call${SEP}begin\\s*${BARS}\\s*${CLOSE}\\s*(?:function\\s*)?${OPEN}\\s*${BARS}\\s*tool${SEP}sep\\s*${BARS}\\s*${CLOSE}\\s*([^\\s<＜\`]+)([\\s\\S]*?)${OPEN}\\s*${BARS}\\s*tool${SEP}call${SEP}end\\s*${BARS}\\s*${CLOSE}`,
  "g",
);

const QWEN_TOOL_CALL_RE = new RegExp(
  `${OPEN}\\s*tool_call\\s*${CLOSE}([\\s\\S]*?)${OPEN}\\s*/\\s*tool_call\\s*${CLOSE}`,
  "gi",
);
const QWEN_FUNC_RE = new RegExp(
  `${OPEN}\\s*function(?:\\s*=\\s*([^>＞\\s]+)|\\s+name\\s*=\\s*(?:"([^"]*)"|'([^']*)'))\\s*${CLOSE}([\\s\\S]*?)${OPEN}\\s*/\\s*function\\s*${CLOSE}`,
  "gi",
);
const QWEN_PARAM_RE = new RegExp(
  `${OPEN}\\s*parameter(?:\\s*=\\s*([^>＞\\s]+)|\\s+name\\s*=\\s*(?:"([^"]*)"|'([^']*)'))\\s*${CLOSE}([\\s\\S]*?)${OPEN}\\s*/\\s*parameter\\s*${CLOSE}`,
  "gi",
);

function stripOuterSingleNewlines(raw: string): string {
  let s = raw;
  if (s.startsWith("\r\n")) s = s.slice(2);
  else if (s.startsWith("\n")) s = s.slice(1);
  if (s.endsWith("\r\n")) s = s.slice(0, -2);
  else if (s.endsWith("\n")) s = s.slice(0, -1);
  return s;
}

function unwrapDsmlParams(body: string): string {
  let cur = body;
  for (let i = 0; i < 4; i++) {
    const m = DSML_WRAPPER_PARAM_RE.exec(cur);
    if (!m) break;
    cur = cur.slice(0, m.index) + cur.slice(m.index + m[1].length);
  }
  return cur;
}

/** 缝合在 `reasoning_content` 尾部打开、在 `content` 首段关闭的截断 `<tool_call>` 块 */
export function stitchSplitReasoningToolCall(reasoning: string, content: string): {
  reasoning: string;
  content: string;
  stitched: boolean;
} {
  if (!reasoning || !content) return { reasoning, content, stitched: false };
  const lastOpen = reasoning.lastIndexOf("<tool_call>");
  if (lastOpen < 0) return { reasoning, content, stitched: false };
  const tail = reasoning.slice(lastOpen);
  if (tail.includes("</tool_call>")) return { reasoning, content, stitched: false };
  // 仅当 content 确以孤立闭合标签先于任何新的 <tool_call> 开头时才缝合，防止把完整 content 调用块错拼进 reasoning 尾部
  const firstClose = content.indexOf("</tool_call>");
  const firstOpen = content.indexOf("<tool_call>");
  if (firstClose < 0 || (firstOpen >= 0 && firstOpen < firstClose)) {
    return { reasoning, content, stitched: false };
  }
  return {
    reasoning: reasoning.slice(0, lastOpen),
    content: tail + content,
    stitched: true,
  };
}

function parseJsonCallEntry(
  entry: unknown,
  toolSchemas: Map<string, DeclaredToolSchema>,
): RecoveredToolCall | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  if (typeof rec.name !== "string") return null;
  const resolved = resolveDeclaredToolName(rec.name, toolSchemas);
  if (!resolved) return null;
  const rawArgs = rec.arguments !== undefined ? rec.arguments : rec.parameters;
  let argStr = "{}";
  if (typeof rawArgs === "string") {
    argStr = rawArgs.trim() || "{}";
  } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    argStr = JSON.stringify(rawArgs);
  }
  const healed = healToolCall(resolved, argStr, toolSchemas);
  return { name: healed.name, arguments: healed.arguments };
}

export function extractLeakedToolCalls(
  reasoning: string,
  content: string,
  toolSchemas: Map<string, DeclaredToolSchema>,
): { calls: RecoveredToolCall[]; cleanedContent: string; cleanedReasoning: string } {
  const stitched = stitchSplitReasoningToolCall(reasoning, content);
  const text = stitched.content;
  const calls: RecoveredToolCall[] = [];
  let cleaned = text;

  // 1. DeepSeek V4 DSML
  if (text.includes("DSML")) {
    for (const m of text.matchAll(DSML_INVOKE_RE)) {
      const rawName = (m[1] ?? m[2] ?? "").trim();
      const resolved = resolveDeclaredToolName(rawName, toolSchemas);
      if (!resolved) continue;
      let args: Record<string, unknown> = {};
      let sawProto = false;
      for (const pm of unwrapDsmlParams(m[3]).matchAll(DSML_PARAM_RE)) {
        const pName = (pm[1] ?? pm[2] ?? "").trim();
        if (!pName) continue;
        if (isProtoKey(pName)) {
          sawProto = true;
          break;
        }
        const rawVal = pm[4];
        const sm = DSML_STRING_ATTR_RE.exec(pm[3]);
        if (sm && sm[1] === "false") {
          const parsed = parseRelaxedJson(rawVal);
          args[pName] = parsed.ok ? parsed.value : rawVal;
        } else {
          args[pName] = rawVal;
        }
      }
      if (sawProto) continue;
      const keys = Object.keys(args);
      if (keys.length === 1 && keys[0] === "arguments" && args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)) {
        args = args.arguments as Record<string, unknown>;
      }
      const healed = healToolCall(resolved, JSON.stringify(args), toolSchemas);
      calls.push({ name: healed.name, arguments: healed.arguments });
    }
    if (calls.length > 0) {
      cleaned = cleaned.replace(DSML_BLOCK_RE, "").replace(DSML_INVOKE_RE, "").trim();
    }
  }

  // 2. DeepSeek V3/R1 raw special tokens
  if (calls.length === 0 && (text.includes("tool▁call") || text.includes("tool_call_begin"))) {
    for (const m of text.matchAll(DS_RAW_CALL_RE)) {
      const resolved = resolveDeclaredToolName(m[1], toolSchemas);
      if (!resolved) continue;
      const body = m[2].trim();
      const parsed = body ? parseRelaxedJson(body) : { ok: true as const, value: {}, repaired: false };
      if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
        continue;
      }
      const healed = healToolCall(resolved, JSON.stringify(parsed.value), toolSchemas);
      calls.push({ name: healed.name, arguments: healed.arguments });
    }
    if (calls.length > 0) {
      cleaned = cleaned.replace(DS_RAW_CALL_RE, "").trim();
    }
  }

  // 3. Qwen3-Coder XML & Qwen2.5/3/4 JSON <tool_call> blocks
  //    先屏蔽 Markdown 围栏代码块（```...```）中的示例引用，防止审计报告或提示词注入分析里引用的 `<tool_call>` 被误当真调用执行
  const textWithoutFences = text.replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length));
  if (calls.length === 0 && /[<＜]\s*tool_call\s*[>＞]/i.test(textWithoutFences)) {
    const matchedBlocks: string[] = [];
    for (const bm of textWithoutFences.matchAll(QWEN_TOOL_CALL_RE)) {
      const fullBlock = bm[0];
      const inner = bm[1];
      let blockCalls = 0;

      // 3a. Qwen3-Coder XML: <function=Name><parameter=k>v</parameter></function>
      for (const fm of inner.matchAll(QWEN_FUNC_RE)) {
        const rawName = (fm[1] ?? fm[2] ?? fm[3] ?? "").trim();
        const resolved = resolveDeclaredToolName(rawName, toolSchemas);
        if (!resolved) continue;
        const args: Record<string, unknown> = {};
        let sawProto = false;
        for (const pm of fm[4].matchAll(QWEN_PARAM_RE)) {
          const pName = (pm[1] ?? pm[2] ?? pm[3] ?? "").trim();
          if (!pName) continue;
          if (isProtoKey(pName)) {
            sawProto = true;
            break;
          }
          args[pName] = stripOuterSingleNewlines(pm[4]);
        }
        if (sawProto) continue;
        const healed = healToolCall(resolved, JSON.stringify(args), toolSchemas);
        calls.push({ name: healed.name, arguments: healed.arguments });
        blockCalls++;
      }

      // 3b. Qwen JSON: {"name": "bash", "arguments": {...}}
      if (blockCalls === 0) {
        const parsed = parseRelaxedJson(inner);
        if (parsed.ok) {
          const items = Array.isArray(parsed.value) ? parsed.value : [parsed.value];
          for (const item of items) {
            const c = parseJsonCallEntry(item, toolSchemas);
            if (c) {
              calls.push(c);
              blockCalls++;
            }
          }
        }
      }

      if (blockCalls > 0) matchedBlocks.push(fullBlock);
    }
    if (matchedBlocks.length > 0) {
      for (const b of matchedBlocks) cleaned = cleaned.replace(b, "");
      cleaned = cleaned.trim();
    }
  }

  return { calls, cleanedContent: cleaned, cleanedReasoning: stitched.reasoning };
}

// ---------------------------------------------------------------------------
// 3. 流式熔断器：思考复读检测（ReasoningLoopGuard）与参数脱缰检测（RunawayToolInputGuard）
// ---------------------------------------------------------------------------

export interface ReasoningLoopGuardOptions {
  windowChars?: number;
  needleChars?: number;
  minSpanChars?: number;
  minRepeats?: number;
  checkEveryChars?: number;
}

export function isReasoningLooping(
  text: string,
  opts?: ReasoningLoopGuardOptions,
): boolean {
  const windowChars = opts?.windowChars ?? 32_768;
  const needleChars = opts?.needleChars ?? 200;
  const minSpanChars = opts?.minSpanChars ?? 4_000;
  const minRepeats = opts?.minRepeats ?? 4;

  if (text.length < minSpanChars) return false;
  const s = text.length > windowChars ? text.slice(-windowChars) : text;
  const n = s.length;
  if (n < needleChars * 2) return false;

  const needle = s.slice(n - needleChars);
  let searchFrom = n - needleChars - 1;
  // 若局部短重复提前命中 needle，最多向左回溯 4 次核验更大的真实循环周期
  for (let tries = 0; tries < 4 && searchFrom >= 0; tries++) {
    const prev = s.lastIndexOf(needle, searchFrom);
    if (prev < 0) return false;
    const period = n - needleChars - prev;
    if (period <= 0) return false;
    let j = n - 1 - period;
    while (j >= 0 && s.charCodeAt(j) === s.charCodeAt(j + period)) j--;
    const span = n - (j + 1);
    if (span >= minSpanChars && span >= minRepeats * period) return true;
    searchFrom = prev - 1;
  }
  return false;
}

export class ReasoningLoopGuard {
  private readonly opts: Required<ReasoningLoopGuardOptions>;
  private buffer = "";
  private unchecked = 0;

  constructor(opts?: ReasoningLoopGuardOptions) {
    this.opts = {
      windowChars: opts?.windowChars ?? 32_768,
      needleChars: opts?.needleChars ?? 200,
      minSpanChars: opts?.minSpanChars ?? 4_000,
      minRepeats: opts?.minRepeats ?? 4,
      checkEveryChars: opts?.checkEveryChars ?? 512,
    };
  }

  push(delta: string): boolean {
    if (!delta) return false;
    this.buffer += delta;
    if (this.buffer.length > this.opts.windowChars * 2) {
      this.buffer = this.buffer.slice(-this.opts.windowChars);
    }
    this.unchecked += delta.length;
    if (this.buffer.length < this.opts.minSpanChars || this.unchecked < this.opts.checkEveryChars) {
      return false;
    }
    this.unchecked = 0;
    return isReasoningLooping(this.buffer, this.opts);
  }
}

export interface RunawayToolInputOptions {
  windowChars?: number;
  maxPeriodChars?: number;
  checkEveryChars?: number;
}

export function detectRepeatingUnit(
  text: string,
  windowChars = 16_384,
  maxPeriodChars = 256,
): string | null {
  if (text.length < windowChars) return null;
  const s = text.length === windowChars ? text : text.slice(-windowChars);
  const last = s.length - 1;
  outer: for (let p = 1; p <= maxPeriodChars; p++) {
    // 尾字节快速剪枝，绝大多数非周期文本在 O(1) 跳过
    if (s.charCodeAt(last) !== s.charCodeAt(last - p)) continue;
    for (let i = p; i < s.length; i++) {
      if (s.charCodeAt(i) !== s.charCodeAt(i - p)) continue outer;
    }
    return s.slice(-p);
  }
  return null;
}

function readableUnit(unit: string): string {
  for (const isBreak of [
    (c: string) => /\s/.test(c),
    (c: string) => /[\s.,;:!?()[\]{}"'`]/.test(c),
  ]) {
    for (let k = 0; k < unit.length; k++) {
      const turned = unit.slice(k) + unit.slice(0, k);
      if (!isBreak(turned[0]) && isBreak(turned[turned.length - 1])) return turned;
    }
  }
  return unit;
}

export class RunawayToolInputGuard {
  private readonly windowChars: number;
  private readonly maxPeriodChars: number;
  private readonly checkEveryChars: number;
  private readonly buffers = new Map<number, { text: string; unchecked: number }>();

  constructor(opts?: RunawayToolInputOptions) {
    this.windowChars = opts?.windowChars ?? 16_384;
    this.maxPeriodChars = opts?.maxPeriodChars ?? 256;
    this.checkEveryChars = opts?.checkEveryChars ?? 1_024;
  }

  push(index: number, delta: string): string | null {
    if (!delta) return null;
    let entry = this.buffers.get(index);
    if (!entry) {
      entry = { text: "", unchecked: 0 };
      this.buffers.set(index, entry);
    }
    entry.text += delta;
    const maxRetain = Math.max(this.windowChars * 4, 65_536);
    if (entry.text.length > maxRetain * 2) {
      entry.text = entry.text.slice(-maxRetain);
    }
    entry.unchecked += delta.length;
    if (entry.text.length < this.windowChars || entry.unchecked < this.checkEveryChars) {
      return null;
    }
    entry.unchecked = 0;
    const raw = detectRepeatingUnit(entry.text, this.windowChars, this.maxPeriodChars);
    if (!raw) return null;
    // 合法二进制/PWN 载荷（如 Base64 零页 `AAAA...`、NOP sled `\\x90...`、十六进制填充）天然具有短周期，
    // 自动放宽至 4x 窗口（64KB）再判定脱缰，避免误杀正常 exploit 生成同时仍兜底真死循环
    const isBinaryOrPaddingUnit =
      /^(?:[A-Za-z0-9+/=]|\\n|\\r)+$/.test(raw) ||
      /^(?:\\+x[0-9a-f]{2})+$/i.test(raw);
    if (isBinaryOrPaddingUnit && this.windowChars < 65_536) {
      const binaryWindow = Math.max(this.windowChars * 4, 65_536);
      if (entry.text.length < binaryWindow) return null;
      const confirmed = detectRepeatingUnit(entry.text, binaryWindow, this.maxPeriodChars);
      return confirmed ? readableUnit(confirmed) : null;
    }
    return readableUnit(raw);
  }
}

// ---------------------------------------------------------------------------
// 4. 口头预告下一步检测（拦截模型说完「接下来我测试…」却未调用工具的早停）
// ---------------------------------------------------------------------------

export const MAX_ANNOUNCED_CONTINUES = 3;

export const ANNOUNCED_NEXT_STEP_NUDGE =
  "Your message ended by announcing your next step, but you made no tool call, so that step never ran. Execute it now with your tools; if you have exhausted all leads, summarize your findings in one sentence without announcing further actions.";

const CN_ACT_RE =
  /^(?:我|让我)(?:这就|马上|立刻|立即|现在|先|来|去|开始|接着|继续)|^让我|^(?:这就|马上|立刻|立即|接下来)(?:我)?(?:去|来|开始|动手|处理|测试|检查|查看|验证|尝试|探测|分析)/;
const EN_ACT_RE =
  /^(?:let me|let's|i'll|i will|i'm going to|i am going to|going to|next,?\s+i(?:'ll| will))(?: now| first| go| quickly)? (?:check|look|run|start|begin|investigate|fix|update|read|search|open|try|take|dig|inspect|review|test|write|create|add|implement|find|see|explore|examine|debug|verify|edit|modify|probe|scan|exploit|fetch|curl|decode|dump|analy[sz]e)\b/;
const SIGN_OFF_PHRASES = ["先到这", "先这样", "先停", "盯着", "等你", "等待", "稍等", "让我知道", "nothing left", "no further", "once it finishes", "when it finishes"];
const CONDITIONAL_RE = /如果|要是|的话|是否|要不要|if |whether|would you|should i|want me/;

function extractLastSentence(text: string): { sentence: string; clause: string } {
  const body = text.replace(/[\s。．.!！…~～]+$/, "");
  const cut = Math.max(
    ...["\n", "。", "！", "!", "？", "?", ". "].map((sep) => {
      const i = body.lastIndexOf(sep);
      return i < 0 ? -1 : i + sep.length - 1;
    }),
  );
  const sentence = body.slice(cut + 1).trim().toLowerCase();
  const comma = Math.max(...["，", ",", "；", ";"].map((sep) => sentence.lastIndexOf(sep)));
  return {
    sentence,
    clause: sentence.slice(comma + 1).replace(/^[\s*_`>#-]+/, ""),
  };
}

export function isAnnouncedNextStep(text: string): boolean {
  const rawTrimmed = (text ?? "").trimEnd();
  if (!rawTrimmed) return false;
  if (rawTrimmed.endsWith("?") || rawTrimmed.endsWith("？")) return false;
  const cleaned = rawTrimmed.replace(/[\s*_`]+$/, "");
  if (!cleaned) return false;
  const { sentence, clause } = extractLastSentence(cleaned);
  if (!clause || CONDITIONAL_RE.test(sentence) || SIGN_OFF_PHRASES.some((s) => sentence.includes(s))) {
    return false;
  }
  // 仅当原文确实以非 Markdown 粗体/空标题的真实冒号结尾且不是 IPv6 `::` 时才按预告放行（避免 `**Unresolved / Next:**` 误触）
  if ((rawTrimmed.endsWith(":") && !rawTrimmed.endsWith("::")) || rawTrimmed.endsWith("：")) {
    return true;
  }
  return CN_ACT_RE.test(clause) || EN_ACT_RE.test(clause);
}

// ---------------------------------------------------------------------------
// 5. L0 流护栏中止帧识别（Issue #2：区分护栏截断与 Agent 主动完工，防止 team.ts 提前结束 Pass）
// ---------------------------------------------------------------------------

// 锚定在消息末尾，避免 Lead 在正常汇总中引用队友的 `[Fruit Guard: ...]` 文本被误判成 Lead 自身触发护栏
const FRUIT_GUARD_ABORT_RE = /(?:^|\n\n)\[Fruit Guard:\s*([^\]]+)\]\s*$/;

export function isFruitGuardAbortMessage(text: string | undefined | null): boolean {
  return Boolean(text && FRUIT_GUARD_ABORT_RE.test(text));
}

export function extractFruitGuardReason(text: string | undefined | null): string {
  if (!text) return "stream_guard";
  const m = FRUIT_GUARD_ABORT_RE.exec(text);
  return m?.[1]?.trim().slice(0, 120) || "stream_guard";
}
