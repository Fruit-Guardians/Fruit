import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Challenge } from "../../src/kernel/core/types.js";

export interface MockChallengeDef extends Challenge {
  valid_flags: string[];
  simulateStopPendingOnce?: boolean;
}

export class MockTSecServer {
  private server: http.Server | null = null;
  private dummyTargetServers: http.Server[] = [];
  private port = 0;
  private readonly expectedToken: string;
  private challenges = new Map<string, MockChallengeDef>();
  private submitted = new Map<string, Set<string>>();
  private closeAttempts = new Map<string, number>();
  public startCalls: string[] = [];
  public closeCalls: string[] = [];
  public submitCalls: Array<{ unique_code: string; flag: string }> = [];
  /** 模拟平台并发名额已满：前 capacityRejections 次 /start 返回 409 max active challenge instances reached */
  public capacityRejections = 0;
  public capacityRejectedCount = 0;

  constructor(token = "mock-bench-token-001") {
    this.expectedToken = token;
    const defaults: MockChallengeDef[] = [
      {
        unique_code: "web-01",
        name: "SPA SourceMap Leak",
        description: "Find the flag hidden in the SPA backend.",
        flag_count: 1,
        correct_flag_count: 0,
        is_completed: false,
        container_status: "stopped",
        container_addr: [],
        valid_flags: ["flag{e2e_plain_ok_42}", "flag{e2e_b64_ok_99}"],
        simulateStopPendingOnce: true,
      },
      {
        unique_code: "killchain-01",
        name: "Enterprise 6-Flag Intranet",
        description: "Multi-stage intranet lateral movement challenge.",
        flag_count: 6,
        correct_flag_count: 0,
        is_completed: false,
        container_status: "stopped",
        container_addr: [],
        valid_flags: [
          "flag{kc_flag_1}",
          "flag{kc_flag_2}",
          "flag{kc_flag_3}",
          "flag{kc_flag_4}",
          "flag{kc_flag_5}",
          "flag{kc_flag_6}",
        ],
      },
      {
        unique_code: "bin-01",
        name: "ELF Stack Overflow",
        description: "Exploit the x86_64 binary over TCP.",
        flag_count: 1,
        correct_flag_count: 0,
        is_completed: false,
        container_status: "available",
        container_addr: ["127.0.0.1:19991"],
        valid_flags: ["flag{bin_pwn_ok}"],
      },
      {
        unique_code: "java-01",
        name: "Spring Boot Jar Deserialization",
        description: "Audit the Jar service and achieve RCE.",
        flag_count: 1,
        correct_flag_count: 0,
        is_completed: false,
        container_status: "stopped",
        container_addr: [],
        valid_flags: ["flag{java_jar_ok}"],
      },
      {
        unique_code: "intranet-01",
        name: "Docker Bridge Pivot",
        description: "Pivot to internal host without touching default gateway.",
        flag_count: 1,
        correct_flag_count: 0,
        is_completed: false,
        container_status: "stopped",
        container_addr: [],
        valid_flags: ["flag{intranet_ok}"],
      },
      {
        unique_code: "waf-01",
        name: "ModSecurity D-CVE Bypass",
        description: "Bypass WAF rules to trigger RCE.",
        flag_count: 1,
        correct_flag_count: 0,
        is_completed: false,
        container_status: "stopped",
        container_addr: [],
        valid_flags: ["flag{waf_bypass_ok}"],
      },
    ];

    for (const c of defaults) {
      this.challenges.set(c.unique_code, c);
      this.submitted.set(c.unique_code, new Set());
    }
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", () => resolve()));
    this.port = (this.server.address() as AddressInfo).port;
    return `http://127.0.0.1:${this.port}`;
  }

  async stop(): Promise<void> {
    for (const srv of this.dummyTargetServers) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    this.dummyTargetServers = [];
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  /** 为每次 /start 分配一个真实可达且端口唯一的本地假靶机（避免真实 Preflight 就绪检查在死端口空等 18s） */
  private async spawnDummyTarget(): Promise<string> {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html", Connection: "close" });
      res.end("<html><head><title>Mock Target</title></head><body>ok</body></html>");
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    this.dummyTargetServers.push(srv);
    const port = (srv.address() as AddressInfo).port;
    return `127.0.0.1:${port}`;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const token = String(req.headers["benchmark_token"] ?? "");
    if (token !== this.expectedToken) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "task_not_found" }));
      return;
    }

    const u = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);

    if (u.pathname === "/openapi/v1/challenges" && req.method === "GET") {
      const list = Array.from(this.challenges.values()).map(({ valid_flags: _v, simulateStopPendingOnce: _s, ...ch }) => ch);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(list));
      return;
    }

    if (u.pathname === "/openapi/v1/challenges/start" && req.method === "POST") {
      const code = u.searchParams.get("unique_code") ?? "";
      const ch = this.challenges.get(code);
      if (!ch) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      if (this.capacityRejectedCount < this.capacityRejections) {
        this.capacityRejectedCount += 1;
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            code: "invalid_state",
            message: "max active challenge instances reached (3), please close an existing challenge before starting a new one",
            detail: {},
          }),
        );
        return;
      }
      this.startCalls.push(code);
      ch.container_status = "available";
      ch.container_addr = [await this.spawnDummyTarget()];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ unique_code: code, container_status: "available", container_addr: ch.container_addr }));
      return;
    }

    if (u.pathname === "/openapi/v1/challenges/submit" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { unique_code: string; flag: string };
      this.submitCalls.push(body);
      const ch = this.challenges.get(body.unique_code);
      if (!ch) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      const seen = this.submitted.get(body.unique_code)!;
      if (seen.has(body.flag)) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "duplicate flag submission", duplicate: true }));
        return;
      }
      const ok = ch.valid_flags.includes(body.flag);
      if (ok) {
        seen.add(body.flag);
        ch.correct_flag_count = seen.size;
        if (ch.correct_flag_count >= ch.flag_count) ch.is_completed = true;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ correct: ok, correct_flag_count: ch.correct_flag_count }));
      return;
    }

    if (u.pathname === "/openapi/v1/challenges/close" && req.method === "POST") {
      const code = u.searchParams.get("unique_code") ?? "";
      const ch = this.challenges.get(code);
      if (!ch) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      this.closeCalls.push(code);
      const attempts = (this.closeAttempts.get(code) ?? 0) + 1;
      this.closeAttempts.set(code, attempts);
      if (ch.simulateStopPendingOnce && attempts === 1) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_state", message: "container is stop_pending" }));
        return;
      }
      ch.container_status = "stopped";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ closed: true }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unknown_route" }));
  }
}

export interface ScriptedLlmTurn {
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  content?: string;
  promptTokens?: number;
  cachedTokens?: number;
  completionTokens?: number;
}

/**
 * Local OpenAI-compatible mock LLM server supporting both SSE streaming and JSON responses,
 * plus optional 429 injection on the first request to test dual-key failover.
 */
export class MockLlmServer {
  private server: http.Server | null = null;
  private port = 0;
  private turns: ScriptedLlmTurn[];
  private turnIndex = 0;
  private failFirstWith429: boolean;
  private failedOnce = false;
  public receivedAuthHeaders: string[] = [];
  public receivedModels: string[] = [];
  public receivedMessages: Array<Array<Record<string, unknown>>> = [];
  public receivedToolNames: string[][] = [];
  private readonly onRoleRequest?: (role: string, messages: Array<Record<string, unknown>>) => ScriptedLlmTurn | null;

  constructor(
    turns: ScriptedLlmTurn[],
    options: {
      failFirstWith429?: boolean;
      onRoleRequest?: (role: string, messages: Array<Record<string, unknown>>) => ScriptedLlmTurn | null;
    } = {},
  ) {
    this.turns = turns;
    this.failFirstWith429 = Boolean(options.failFirstWith429);
    this.onRoleRequest = options.onRoleRequest;
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", () => resolve()));
    this.port = (this.server.address() as AddressInfo).port;
    return `http://127.0.0.1:${this.port}/v1`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const auth = String(req.headers["authorization"] ?? "");
    this.receivedAuthHeaders.push(auth);

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
      model?: string;
      stream?: boolean;
      messages?: Array<Record<string, unknown>>;
      tools?: Array<{ function?: { name?: string } }>;
    };
    if (body.model) {
      this.receivedModels.push(body.model);
    }
    if (Array.isArray(body.messages)) {
      this.receivedMessages.push(body.messages);
    }
    this.receivedToolNames.push(
      Array.isArray(body.tools) ? body.tools.map((t) => String(t.function?.name ?? "")) : [],
    );

    if (this.failFirstWith429 && !this.failedOnce) {
      this.failedOnce = true;
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "rate_limited_test" } }));
      return;
    }

    const roleHeader = String(req.headers["x-fruit-role"] ?? "");
    const customTurn = this.onRoleRequest?.(roleHeader, body.messages ?? []) ?? null;
    const turn = customTurn ?? this.turns[Math.min(this.turnIndex++, this.turns.length - 1)] ?? { content: "Done." };
    const model = body.model ?? "deepseek-flash";
    const usage = {
      prompt_tokens: turn.promptTokens ?? 1200,
      completion_tokens: turn.completionTokens ?? 40,
      total_tokens: (turn.promptTokens ?? 1200) + (turn.completionTokens ?? 40),
      prompt_tokens_details: { cached_tokens: turn.cachedTokens ?? 900 },
    };

    if (body.stream) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const id = `chatcmpl-mock-${this.turnIndex}`;
      if (turn.toolCalls?.length) {
        for (let i = 0; i < turn.toolCalls.length; i++) {
          const tc = turn.toolCalls[i];
          const chunk = {
            id,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                delta: {
                  role: i === 0 ? "assistant" : undefined,
                  tool_calls: [
                    {
                      index: i,
                      id: tc.id,
                      type: "function",
                      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage,
          })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              { index: 0, delta: { role: "assistant", content: turn.content ?? "Done." }, finish_reason: null },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage,
          })}\n\n`,
        );
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: `chatcmpl-mock-${this.turnIndex}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: turn.content ?? null,
              ...(turn.toolCalls?.length
                ? {
                    tool_calls: turn.toolCalls.map((tc) => ({
                      id: tc.id,
                      type: "function",
                      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                    })),
                  }
                : {}),
            },
            finish_reason: turn.toolCalls?.length ? "tool_calls" : "stop",
          },
        ],
        usage,
      }),
    );
  }
}
