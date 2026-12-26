import { memo, useEffect, useMemo, useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { Copy, Download } from "lucide-react";
import { studioApi } from "../api";

// 消息、报告和项目资料均不可信。只保留排版标签，不加载外部资源或运行内嵌内容。
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const html = useMemo(() => {
    const clean = DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true }), {
      ALLOWED_TAGS: [
        "p",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "ul",
        "ol",
        "li",
        "b",
        "i",
        "em",
        "strong",
        "del",
        "sup",
        "sub",
        "blockquote",
        "code",
        "pre",
        "a",
        "br",
        "hr",
        "table",
        "thead",
        "tbody",
        "th",
        "td",
        "tr",
      ],
      ALLOWED_ATTR: ["href", "title", "start"],
      ALLOW_DATA_ATTR: false,
      ALLOWED_URI_REGEXP: /^https?:\/\//i,
      RETURN_DOM_FRAGMENT: true,
    });
    if (!clean) return null;
    for (const link of clean.querySelectorAll("a")) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
    for (const pre of clean.querySelectorAll("pre")) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "复制代码";
      pre.before(button);
    }
    const root = document.createElement("div");
    root.append(clean);
    return root.innerHTML;
  }, [text]);
  if (html === null) return <pre className="whitespace-pre-wrap break-words">{text}</pre>;
  return (
    <div
      className="fruit-prose"
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={async (e) => {
        const el = e.target;
        if (!(el instanceof HTMLButtonElement)) return;
        try {
          await navigator.clipboard.writeText(el.nextElementSibling?.textContent ?? "");
          el.textContent = "已复制";
        } catch {
          el.textContent = "请手动复制";
        }
      }}
    />
  );
});

export function ReportView({
  runId,
  content,
  onError,
}: {
  runId: string;
  content?: string;
  onError?: (e: unknown) => void;
}) {
  const [doc, setDoc] = useState(content);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    setCopied(false);
    setError("");
    if (content !== undefined) {
      setDoc(content);
      return;
    }
    setDoc(undefined);
    const controller = new AbortController();
    void studioApi
      .getReportMarkdown(runId, controller.signal)
      .then((text) => setDoc(text))
      .catch((e) => {
        if (controller.signal.aborted) return;
        onError?.(e);
        setError(e instanceof Error ? e.message : "报告不可用，请确认任务是否已生成报告。");
      });
    return () => controller.abort();
  }, [runId, content]);
  return (
    <div className="min-h-0 flex-1 overflow-auto p-4 md:p-8">
      <article className="panel-box mx-auto max-w-4xl p-5 md:p-9">
        <div className="mb-6 flex flex-wrap items-center gap-4 text-sm text-text-secondary">
          <span className="mr-auto truncate">{runId}</span>
          {doc && (
            <>
              <button
                className="studio-link"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(doc);
                    setCopied(true);
                  } catch {
                    setError("无法访问剪贴板，请手动复制。");
                  }
                }}
              >
                <Copy size={14} />
                {copied ? "已复制" : "复制 Markdown"}
              </button>
              {content === undefined && (
                <a className="studio-link" href={studioApi.reportDownloadUrl(runId)}>
                  <Download size={14} />
                  下载
                </a>
              )}
            </>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        {doc ? <Markdown text={doc} /> : !error && "正在读取报告…"}
      </article>
    </div>
  );
}
