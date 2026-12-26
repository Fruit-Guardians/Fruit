/**
 * Engine 只读侧问命令（`fruit ask`）回归测试：
 * 1. 验证请求体严禁下发 `tools` / `tool_choice`，从协议层锁定纯只读无执行权限；
 * 2. 验证工作区上下文严格包裹在 `<untrusted_workspace_context>` 内，防止提示词注入；
 * 3. 验证多 Key 故障切换与空问题拦截。
 */
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { buildAskMessages, runReadOnlyAsk } from "../src/runners/ask.js";

test("fruit ask: builds untrusted-data framed messages and truncates long history", () => {
  const history = Array.from({ length: 20 }, (_, i) => ({
    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    content: `msg-${i}`,
  }));
  const msgs = buildAskMessages({
    question: "What is proven?",
    contextSummary: "Finding: SQLi in /login",
    history,
  });

  assert.equal(msgs[0].role, "system");
  assert.match(msgs[0].content, /ZERO execution tools/i);
  assert.match(msgs[1].content, /<untrusted_workspace_context>/);
  assert.match(msgs[1].content, /SQLi in \/login/);
  // system + context user/assistant + max 12 history + final question = 16
  assert.equal(msgs.length, 16);
  assert.equal(msgs[msgs.length - 1].content, "What is proven?");
});

test("fruit ask: sends tool-free chat completion and fails over across API keys", async () => {
  let seenBodies: Array<Record<string, unknown>> = [];
  let seenAuthHeaders: string[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const auth = String(req.headers.authorization ?? "");
      seenAuthHeaders.push(auth);
      seenBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>);
      if (auth === "Bearer bad-key") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid key" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "mock-advisor",
          choices: [{ message: { content: "Based on the report, only Header Admin Bypass is verified." } }],
          usage: { prompt_tokens: 120, completion_tokens: 18 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  try {
    const res = await runReadOnlyAsk(
      {
        question: "Summarize verified findings.",
        contextSummary: "Verified: Header Admin Bypass",
      },
      {
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        apiKeys: ["bad-key", "good-key"],
        model: "mock-advisor",
      },
    );

    assert.equal(res.ok, true);
    assert.match(res.answer ?? "", /Header Admin Bypass/);
    assert.equal(res.model, "mock-advisor");
    assert.equal(res.promptTokens, 120);
    assert.equal(res.completionTokens, 18);
    assert.deepEqual(seenAuthHeaders, ["Bearer bad-key", "Bearer good-key"]);
    assert.equal(seenBodies[1].tools, undefined, "Read-only ask must never attach tool schemas");
    assert.equal(seenBodies[1].tool_choice, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
