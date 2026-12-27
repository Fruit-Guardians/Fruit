import { useLayoutEffect, useRef, useState } from "react";

// 任务草稿和搜索内容只在当前标签页内留存，不进入 URL 或长期偏好。禁用存储时仍可编辑。
const prefix = "fruit:workspace:";
export function recall<T>(key: string, fallback: T): T {
  try {
    const raw = sessionStorage.getItem(prefix + key);
    if (raw !== null) return JSON.parse(raw) as T;
  } catch {
    /* 不可用或旧值已损坏 */
  }
  return fallback;
}
export function stash(key: string, value: unknown) {
  try {
    if (value === undefined || value === "") sessionStorage.removeItem(prefix + key);
    else sessionStorage.setItem(prefix + key, JSON.stringify(value));
  } catch {
    /* 无配额时保留当前页面内存值 */
  }
}
export function clearWorkspaceState() {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(prefix)) sessionStorage.removeItem(key);
  } catch {
    /* 存储被禁用 */
  }
}

// 调用方按页面/任务身份挂载，避免跨会话继承编辑内容。
export function useTabState<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => recall(key, initial));
  useLayoutEffect(() => stash(key, value), [key, value]);
  return [value, setValue] as const;
}

// 文档异步到达后才还原，空骨架高度不能覆盖上次位置。
export function useScrollMemory(key: string, ready = true, startAtEnd = false) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || !ready) return;
    const slot = "scroll:" + key;
    node.scrollTop = recall(slot, startAtEnd ? node.scrollHeight : 0);
    const save = () =>
      stash(
        slot,
        startAtEnd && node.scrollHeight - node.scrollTop - node.clientHeight < 40
          ? undefined
          : node.scrollTop,
      );
    window.addEventListener("pagehide", save);
    return () => {
      save();
      window.removeEventListener("pagehide", save);
    };
  }, [key, ready, startAtEnd]);
  return ref;
}
