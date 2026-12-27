import { ArrowUp, CircleHelp, Files } from "lucide-react";
import { Button as FocusButton } from "react-aria-components";
import { Button } from "@/components/base/buttons/button";
import { Chip } from "@/components/base/badges/chip";
import { Kbd } from "@/components/base/kbd/kbd";
import { Switch } from "@/components/base/switch/switch";
import { Tooltip, TooltipTrigger } from "@/components/base/tooltip/tooltip";

// 首页和会话共用相同的输入、资料授权提示及中文输入法处理。
export function QuestionBox({
  text,
  setText,
  workspace,
  setWorkspace,
  send,
  disabled,
  linked,
  home,
}: {
  text: string;
  setText: (s: string) => void;
  workspace: boolean;
  setWorkspace: (v: boolean) => void;
  send: () => void;
  disabled?: boolean;
  linked?: boolean;
  home?: boolean;
}) {
  return (
    <form
      className="question-box rounded-3xl border border-border-button-default bg-background-primary-default p-3 shadow-dropdown"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim() && !disabled) send();
      }}
    >
      <textarea
        aria-label={home ? "向 Fruit 提问" : "对话输入"}
        className="block max-h-56 w-full resize-none bg-transparent px-2 pt-1 text-body-regular leading-relaxed text-text-primary outline-none placeholder:text-text-tertiary [field-sizing:content]"
        style={{ minHeight: home ? 96 : 58 }}
        placeholder={home ? "向 Fruit 提问，或讨论已有工作…" : linked ? "围绕当前任务提问…" : "输入消息…"}
        rows={home ? 3 : 2}
        maxLength={8000}
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }
        }}
      />
      <div className="mt-2 flex items-center gap-2 ps-1">
        {linked ? (
          <Chip color="blue" variant="caption" className="gap-1">
            <Files size={14} />
            已关联任务资料
          </Chip>
        ) : (
          <>
            <Switch size="sm" isSelected={workspace} isDisabled={disabled} onChange={setWorkspace}>
              附上工作空间摘要
            </Switch>
            <TooltipTrigger delay={150}>
              <FocusButton
                type="button"
                aria-label="摘要包含哪些资料"
                className="rounded text-text-tertiary hover:text-text-primary focus-visible:ring-2 focus-visible:ring-border-focus-ring"
              >
                <CircleHelp size={15} />
              </FocusButton>
              <Tooltip>附上最近 10 个任务或批次和 15 条任务发现。关闭后，仅使用本次对话历史。</Tooltip>
            </TooltipTrigger>
          </>
        )}
        <div className="ml-auto hidden items-center gap-1 text-caption-1-medium text-text-tertiary sm:flex">
          <Kbd>Shift</Kbd>
          <Kbd>↵</Kbd>换行
        </div>
        <Button
          size="medium"
          type="submit"
          variant="primary"
          iconOnly
          leadingIcon={ArrowUp}
          className="ml-auto rounded-full sm:ml-1"
          aria-label="发送"
          disabled={disabled || !text.trim()}
        />
      </div>
    </form>
  );
}
