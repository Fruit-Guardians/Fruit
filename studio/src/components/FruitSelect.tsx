import { ListBox, Select } from "@heroui/react";

export interface FruitSelectOption {
  id: string;
  label: string;
  meta?: string;
}

interface FruitSelectProps {
  ariaLabel: string;
  value: string;
  options: FruitSelectOption[];
  onChange: (value: string) => void;
  className?: string;
  placeholder?: string;
}

/**
 * 基于 HeroUI v3 `Select + ListBox` 的精致选择器，彻底取代原生 `<select>`。
 */
export function FruitSelect({
  ariaLabel,
  value,
  options,
  onChange,
  className = "w-56",
  placeholder = "请选择...",
}: FruitSelectProps) {
  return (
    <Select
      aria-label={ariaLabel}
      selectedKey={value}
      onSelectionChange={(key) => {
        if (key !== null && key !== undefined) onChange(String(key));
      }}
      placeholder={placeholder}
      className={className}
    >
      <Select.Trigger className="h-9 rounded-xl border border-[var(--fruit-border)] bg-[var(--fruit-surface)] px-3 text-xs font-medium text-[var(--fruit-text)] shadow-2xs transition-colors hover:border-[var(--fruit-border-strong)]">
        <Select.Value className="truncate" />
        <Select.Indicator className="text-[var(--fruit-text-muted)]" />
      </Select.Trigger>
      <Select.Popover className="max-h-72 rounded-xl border border-[var(--fruit-border)] bg-[var(--fruit-surface)] p-1 shadow-lg">
        <ListBox className="space-y-0.5 outline-none">
          {options.map((opt) => (
            <ListBox.Item
              key={opt.id}
              id={opt.id}
              textValue={opt.label}
              className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-xs text-[var(--fruit-text)] outline-none transition-colors hover:bg-[var(--fruit-subtle)] data-[selected=true]:bg-[var(--fruit-mint-soft)] data-[selected=true]:font-semibold data-[selected=true]:text-[var(--fruit-forest)]"
            >
              <span className="truncate">{opt.label}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                {opt.meta && (
                  <span className="font-mono-tabular text-[10px] text-[var(--fruit-text-muted)]">
                    {opt.meta}
                  </span>
                )}
                <ListBox.ItemIndicator />
              </div>
            </ListBox.Item>
          ))}
        </ListBox>
      </Select.Popover>
    </Select>
  );
}
