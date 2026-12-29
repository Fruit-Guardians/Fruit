import type { LauncherRunRequest } from "../shared/types";

export type MissionDomain = NonNullable<LauncherRunRequest["domain"]>;
export type MissionProfile = NonNullable<LauncherRunRequest["profile"]>;

export type MissionFields = {
  /** 测试对象与背景（自然语言，可直接写 URL/IP，自动识别为授权目标） */
  description: string;
  /** 要达成的评估目标（可选快捷模板或自由描述） */
  goal: string;
  /** 可选手动补充/覆盖的授权网络地址 */
  target: string;
  /** 可选本地只读代码目录（仅白盒审计源码时填写） */
  repo: string;
  /** 可选显式排除主机 */
  denyHosts: string;
  /** 评估领域（留空时按目标类型自动推断：有 URL -> web，纯源码 -> java_audit） */
  domain: MissionDomain | null;
  /** 运行档位（默认 balanced） */
  profile: MissionProfile;
  minutes: string;
  seconds: string;
  runId: string;
};

export const emptyMission: MissionFields = {
  description: "",
  goal: "",
  target: "",
  repo: "",
  denyHosts: "",
  domain: null,
  profile: "balanced",
  minutes: "15",
  seconds: "0",
  runId: "",
};

const VALID_HOST_LIST_RE = /^[a-zA-Z0-9._,:/\[\]-]{1,500}$/;

/** 标准化逗号/换行分隔的主机列表（自动清理多余空格，避免 `"a.com, b.com"` 误报非法） */
export function normalizeHostList(raw: string): string {
  return raw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(",");
}

/** 从描述/目标文本中自动识别显式 `http(s)://` URL，剥离尾部标点并拒绝含 `user:pass@host` 凭据的 URL */
export function extractTargetsFromText(text: string): string[] {
  if (!text) return [];
  const matches = text.match(/https?:\/\/[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=%-]+/gi) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[,.;:!?)\]}'"]+$/g, "").trim();
    if (!cleaned) continue;
    try {
      const u = new URL(cleaned);
      if (u.username || u.password) continue;
      const normalized = u.toString();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    } catch {
      // 忽略无效片段
    }
  }
  return out;
}

/** 合并用户手动填写的网络地址与从描述/目标中自动提取的 URL（去重保序） */
export function resolveMissionTargets(fields: MissionFields): string[] {
  const manual = normalizeHostList(fields.target)
    .split(",")
    .filter(Boolean);
  const detected = extractTargetsFromText(`${fields.description}\n${fields.goal}`);
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const item of [...manual, ...detected]) {
    if (!seen.has(item)) {
      seen.add(item);
      merged.push(item);
    }
  }
  return merged;
}

/** 推断默认评估领域：未手动选择时，有网络目标默认 `web`，纯代码/附件默认 `java_audit` */
export function inferMissionDomain(fields: MissionFields, hasAttachments = false): MissionDomain {
  if (fields.domain) return fields.domain;
  const targets = resolveMissionTargets(fields);
  if (targets.length > 0) return "web";
  if (fields.repo.trim() || hasAttachments) return "java_audit";
  return "web";
}

/**
 * 校验并归一化新建任务表单：
 * - 只需填写「测试对象/背景」或「任务目标」即可识别 URL 并推断默认领域，彻底消除逐项拆 CLI 参数的摩擦；
 * - 仍严格守住安全边界：至少存在一项显式授权范围（URL / 附件 / 代码目录），禁止名单不能替代授权，拒收含凭据 URL。
 */
export function validateMission(
  fields: MissionFields,
  opts?: { hasAttachments?: boolean },
) {
  const errors: Partial<Record<keyof MissionFields, string>> = {};
  const description = fields.description.trim();
  const goal = fields.goal.trim();
  const combined = description && goal ? `${description}\n\n任务目标：${goal}` : goal || description;
  const repo = fields.repo.trim();
  const manualTarget = normalizeHostList(fields.target);
  const resolvedTargets = resolveMissionTargets(fields);
  const denyHosts = normalizeHostList(fields.denyHosts);
  const runId = fields.runId.trim();
  const hasAttachments = Boolean(opts?.hasAttachments);

  if (!combined) {
    errors.description = "请填写测试对象或任务目标（例如：测试 https://example.com 这个站点）。";
  } else if (combined.length > 2000) {
    errors.description = "描述与目标合计最多 2000 个字符。";
  }

  // 检查文本中是否误粘贴带密码凭据的 URL（如 https://user:pass@host）
  if (/https?:\/\/[^\s"'<>`]*@[^\s"'<>`]+/i.test(`${fields.description}\n${fields.goal}\n${fields.target}`)) {
    errors.target = "检测到含凭据的 URL（user:pass@host），请移除敏感凭据后再提交。";
  }

  if (resolvedTargets.length === 0 && !repo && !hasAttachments) {
    errors.target = "请在描述中写明目标网址（如 https://...）、上传文件，或在高级设置中填写网络地址/代码目录。";
  }
  if (repo && (repo.length > 400 || repo.includes("\0"))) {
    errors.repo = "请检查目录路径，长度不能超过 400 个字符。";
  }
  if (manualTarget && !VALID_HOST_LIST_RE.test(manualTarget)) {
    errors.target = "地址中含有不支持的字符或超过 500 个字符，请勿填写凭据或多余特殊符号。";
  }
  if (denyHosts && !VALID_HOST_LIST_RE.test(denyHosts)) {
    errors.denyHosts = "请检查排除范围，多个主机用英文逗号分隔。";
  }
  if (runId && !/^[a-zA-Z0-9._-]{1,64}$/.test(runId)) {
    errors.runId = "编号最多 64 位，仅可用英文、数字和 . _ -";
  }

  const budgetSec = Number(fields.minutes) * 60 + Number(fields.seconds);
  if (
    !/^\d+$/.test(fields.minutes) ||
    !/^\d+$/.test(fields.seconds) ||
    Number(fields.seconds) > 59 ||
    budgetSec < 60 ||
    budgetSec > 14400
  ) {
    errors.minutes = "总时长须在 1 分钟至 4 小时之间。";
  }

  return {
    errors,
    budgetSec,
    resolvedTargets,
    inferredDomain: inferMissionDomain(fields, hasAttachments),
    normalizedDenyHosts: denyHosts,
    combinedGoal: combined,
  };
}
