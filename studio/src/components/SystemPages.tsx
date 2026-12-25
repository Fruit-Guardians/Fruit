import { useState } from "react";
import { BookOpen, Cpu, Search, Sparkles } from "lucide-react";
import type { DashboardData, RunEventItem, SystemConfigData } from "../../shared/types";
import { fmtTime, fmtTokens } from "../api";
import { FruitSelect } from "./FruitSelect";

export function LlmSystemPage({
  dashboard,
  systemConfig,
}: {
  dashboard: DashboardData | null;
  systemConfig: SystemConfigData | null;
}) {
  const models = dashboard?.models ?? [];
  const [selectedModel, setSelectedModel] = useState<string>(models[0]?.model ?? "");

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-[22px] font-semibold tracking-tight">LLM 模型与档位</h1>
        <p className="mt-0.5 text-xs text-[var(--fruit-text-muted)]">
          只读展示跨任务模型消耗表现与 Fruit 内核档位配置（profiles.yaml）
        </p>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[360px_1fr]">
        <section className="fruit-card p-5">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold">观测到的模型</h3>
              <p className="text-[11px] text-[var(--fruit-text-muted)]">按累计输入 Token 降序</p>
            </div>
            <Cpu className="h-4 w-4 text-[var(--fruit-text-muted)]" />
          </div>

          <div className="space-y-2.5">
            {models.map((m, idx) => {
              const active = (selectedModel || models[0]?.model) === m.model;
              return (
                <button
                  key={m.model}
                  type="button"
                  onClick={() => setSelectedModel(m.model)}
                  className={`w-full rounded-xl border p-3.5 text-left transition-all ${
                    active
                      ? "border-zinc-900 bg-amber-50/30 shadow-2xs dark:border-zinc-200 dark:bg-zinc-800/60"
                      : "border-[var(--fruit-border)] bg-[var(--fruit-surface)] hover:border-[var(--fruit-border-strong)]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-[var(--fruit-text)]">
                      {m.model.split("/").pop()}
                    </span>
                    {idx === 0 && (
                      <span className="shrink-0 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                        主力
                      </span>
                    )}
                  </div>
                  <div className="font-mono-tabular mt-1 truncate text-[11px] text-[var(--fruit-text-muted)]">
                    {m.model}
                  </div>
                  <div className="font-mono-tabular mt-2.5 flex items-center justify-between text-[11px]">
                    <span className="text-[var(--fruit-text-secondary)]">
                      {m.runs} 批次 · {fmtTokens(m.promptTokens)} 入
                    </span>
                    <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                      缓存 {m.cacheRatePct}%
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        <section className="fruit-card overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--fruit-border)] px-5 py-3.5">
            <div>
              <h3 className="text-sm font-semibold">内核配置档（只读）</h3>
              <p className="font-mono-tabular text-[11px] text-[var(--fruit-text-muted)]">
                {systemConfig?.fruitRoot ? `${systemConfig.fruitRoot}/config/profiles.yaml` : "未检测到主仓配置"}
              </p>
            </div>
            <span className="rounded-full bg-[var(--fruit-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--fruit-text-secondary)]">
              零侵入只读
            </span>
          </div>
          <pre className="font-mono-tabular max-h-[540px] overflow-auto bg-[var(--fruit-canvas)] p-5 text-xs leading-relaxed text-[var(--fruit-text-secondary)]">
            {systemConfig?.profilesYaml ?? "// 未找到 config/profiles.yaml"}
          </pre>
        </section>
      </div>
    </div>
  );
}

export function SkillsSystemPage({ systemConfig }: { systemConfig: SystemConfigData | null }) {
  const skills = systemConfig?.skills ?? [];
  const [selectedName, setSelectedName] = useState<string>(skills[0]?.name ?? "");
  const activeSkill = skills.find((s) => s.name === selectedName) ?? skills[0] ?? null;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-[22px] font-semibold tracking-tight">Skill 攻防方法论</h1>
        <p className="mt-0.5 text-xs text-[var(--fruit-text-muted)]">
          只读检视 Fruit 领域 SOP 技能卡（硬约束：单卡 ≤ 1536 字节，保护 Prefix Cache）
        </p>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[320px_1fr]">
        <section className="space-y-2.5">
          {skills.map((sk) => {
            const pct = Math.min(100, Math.round((sk.bytes / sk.limitBytes) * 100));
            const active = activeSkill?.name === sk.name;
            return (
              <button
                key={sk.name}
                type="button"
                onClick={() => setSelectedName(sk.name)}
                className={`fruit-card w-full p-4 text-left transition-all ${
                  active
                    ? "border-zinc-900 shadow-2xs dark:border-zinc-200"
                    : "hover:border-[var(--fruit-border-strong)]"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                    <span className="font-mono-tabular text-xs font-semibold">{sk.fileName}</span>
                  </div>
                  <span className="font-mono-tabular text-[11px] text-[var(--fruit-text-muted)]">
                    {sk.bytes} / {sk.limitBytes} B
                  </span>
                </div>
                <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--fruit-subtle)]">
                  <div
                    className={`h-full rounded-full ${pct > 90 ? "bg-amber-500" : "bg-emerald-500"}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </button>
            );
          })}
        </section>

        <section className="fruit-card overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--fruit-border)] px-5 py-3.5">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <BookOpen className="h-4 w-4 text-[var(--fruit-text-secondary)]" />
              {activeSkill ? `skills/${activeSkill.fileName}` : "未找到 Skill 文件"}
            </div>
            {activeSkill && (
              <span className="font-mono-tabular text-xs text-[var(--fruit-text-muted)]">
                {activeSkill.bytes} 字节
              </span>
            )}
          </div>
          <pre className="font-mono-tabular max-h-[540px] overflow-auto bg-[var(--fruit-canvas)] p-5 text-xs leading-relaxed whitespace-pre-wrap text-[var(--fruit-text-secondary)]">
            {activeSkill?.content ?? "// 未在主仓库中发现 skills/*.md"}
          </pre>
        </section>
      </div>
    </div>
  );
}

export function GlobalLogsPage({ events }: { events: RunEventItem[] }) {
  const [query, setQuery] = useState("");
  const [levelFilter, setLevelFilter] = useState("all");

  const filtered = events.filter((ev) => {
    if (levelFilter !== "all" && ev.level !== levelFilter) return false;
    if (
      query.trim() &&
      !`${ev.runId ?? ""} ${ev.scope} ${ev.level} ${ev.message}`
        .toLowerCase()
        .includes(query.trim().toLowerCase())
    ) {
      return false;
    }
    return true;
  });

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-[22px] font-semibold tracking-tight">控制面日志</h1>
        <p className="mt-0.5 text-xs text-[var(--fruit-text-muted)]">
          汇总各任务批次的 events.jsonl 调度与异常时间线
        </p>
      </div>

      <section className="fruit-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--fruit-border)] px-5 py-3">
          <div className="flex items-center gap-2">
            <label className="relative flex items-center">
              <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-[var(--fruit-text-faint)]" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选目标、批次或消息..."
                className="h-8 w-64 rounded-xl border border-[var(--fruit-border)] bg-[var(--fruit-canvas)] pl-9 pr-3 text-xs outline-none"
              />
            </label>
            <FruitSelect
              ariaLabel="按日志级别筛选"
              value={levelFilter}
              options={[
                { id: "all", label: "全部级别" },
                { id: "FLAG", label: "FLAG" },
                { id: "DONE", label: "DONE" },
                { id: "RESET", label: "RESET" },
                { id: "DELEGATE", label: "DELEGATE" },
                { id: "WARN", label: "WARN" },
                { id: "ERROR", label: "ERROR" },
              ]}
              onChange={setLevelFilter}
              className="w-32"
            />
          </div>
          <span className="font-mono-tabular text-xs text-[var(--fruit-text-muted)]">
            {filtered.length} 条记录
          </span>
        </div>

        <div className="max-h-[600px] divide-y divide-[var(--fruit-border)] overflow-y-auto px-5">
          {filtered.map((ev, i) => (
            <div key={`${ev.ts}-${i}`} className="flex items-start gap-3 py-2.5 text-xs">
              <span className="font-mono-tabular shrink-0 text-[11px] text-[var(--fruit-text-faint)]">
                {fmtTime(ev.ts)}
              </span>
              <span className="font-mono-tabular w-16 shrink-0 rounded bg-[var(--fruit-subtle)] px-1.5 py-0.5 text-center text-[10px] font-semibold">
                {ev.level}
              </span>
              <span className="font-mono-tabular w-24 shrink-0 truncate font-semibold text-[var(--fruit-text)]">
                {ev.scope}
              </span>
              <span className="min-w-0 flex-1 break-words text-[var(--fruit-text-secondary)]">
                {ev.message}
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
