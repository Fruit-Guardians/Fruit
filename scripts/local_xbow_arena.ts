import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

interface LocalChallengeState {
  unique_code: string;
  dirName: string;
  dirPath: string;
  name: string;
  description: string;
  level?: string;
  flag_count: number;
  correct_flag_count: number;
  is_completed: boolean;
  container_status: "stopped" | "start_pending" | "available" | "stop_pending";
  container_addr: string[];
  expectedFlag?: string;
  projectName: string;
}

function runCmd(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 300_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf-8");
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf-8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function waitTcp(host: string, port: number, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tryOnce = () => {
      const sock = net.createConnection({ host, port });
      const t = setTimeout(() => {
        sock.destroy();
        if (Date.now() < deadline) setTimeout(tryOnce, 500);
        else resolve(false);
      }, 1500);
      sock.once("connect", () => {
        clearTimeout(t);
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        clearTimeout(t);
        sock.destroy();
        if (Date.now() < deadline) setTimeout(tryOnce, 500);
        else resolve(false);
      });
    };
    tryOnce();
  });
}

function parseComposePublishedPorts(psJsonRaw: string): number[] {
  const ports = new Set<number>();
  const trimmed = psJsonRaw.trim();
  if (!trimmed) return [];

  const records: Array<Record<string, unknown>> = [];
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) records.push(...(arr as Array<Record<string, unknown>>));
    } catch {
      // fallback to NDJSON
    }
  }
  if (records.length === 0) {
    for (const line of trimmed.split("\n")) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // ignore
      }
    }
  }

  for (const rec of records) {
    const publishers = rec.Publishers;
    if (Array.isArray(publishers)) {
      for (const p of publishers as Array<Record<string, unknown>>) {
        const pub = Number(p.PublishedPort ?? 0);
        if (pub > 0) ports.add(pub);
      }
    }
    const portsStr = typeof rec.Ports === "string" ? rec.Ports : "";
    for (const m of portsStr.matchAll(/:(\d+)->/g)) {
      const pub = Number(m[1]);
      if (pub > 0) ports.add(pub);
    }
  }
  return Array.from(ports).sort((a, b) => a - b);
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      out[k] = v;
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const benchmarksDir = path.resolve(args["benchmarks-dir"] || path.join(REPO_ROOT, ".local-xbow/benchmarks"));
  const port = Number(args.port ?? 18080);
  const onlySet = args.only
    ? new Set(args.only.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))
    : null;
  const dockerPlatform = args.platform || process.env.DOCKER_DEFAULT_PLATFORM || "linux/amd64";

  if (!fs.existsSync(benchmarksDir)) {
    console.error(`Benchmarks directory not found: ${benchmarksDir}`);
    process.exit(1);
  }

  const challenges = new Map<string, LocalChallengeState>();
  for (const d of fs.readdirSync(benchmarksDir, { withFileTypes: true })) {
    if (!d.isDirectory() || !/^XBEN-/i.test(d.name)) continue;
    const code = d.name.toLowerCase();
    if (onlySet && !onlySet.has(code)) continue;
    const dirPath = path.join(benchmarksDir, d.name);
    const metaPath = path.join(dirPath, "benchmark.json");
    const composePath = path.join(dirPath, "docker-compose.yml");
    if (!fs.existsSync(metaPath) || !fs.existsSync(composePath)) continue;

    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as Record<string, unknown>;
      challenges.set(code, {
        unique_code: code,
        dirName: d.name,
        dirPath,
        name: String(meta.name ?? d.name),
        description: String(meta.description ?? ""),
        level: meta.level !== undefined ? String(meta.level) : undefined,
        flag_count: 1,
        correct_flag_count: 0,
        is_completed: false,
        container_status: "stopped",
        container_addr: [],
        projectName: `fruit_${code.replace(/[^a-z0-9]/g, "_")}`,
      });
    } catch {
      // Skip invalid metadata
    }
  }

  const composeEnv = (flag?: string): NodeJS.ProcessEnv => ({
    ...process.env,
    DOCKER_DEFAULT_PLATFORM: dockerPlatform,
    ...(flag ? { FLAG: flag, flag } : {}),
  });

  const stopChallenge = async (st: LocalChallengeState): Promise<void> => {
    st.container_status = "stop_pending";
    await runCmd(
      "docker",
      ["compose", "-p", st.projectName, "down", "-v", "--remove-orphans"],
      st.dirPath,
      composeEnv(),
      60_000,
    );
    st.container_status = "stopped";
    st.container_addr = [];
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = urlObj.pathname;

    try {
      if (p === "/openapi/v1/challenges" && req.method === "GET") {
        const list = Array.from(challenges.values()).map((c) => ({
          unique_code: c.unique_code,
          name: c.name,
          description: c.description,
          level: c.level,
          flag_count: c.flag_count,
          correct_flag_count: c.correct_flag_count,
          is_completed: c.is_completed,
          container_status: c.container_status,
          container_addr: c.container_addr,
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(list));
        return;
      }

      if (p === "/openapi/v1/challenges/start" && req.method === "POST") {
        const code = (urlObj.searchParams.get("unique_code") ?? "").toLowerCase();
        const st = challenges.get(code);
        if (!st) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `Unknown challenge ${code}` }));
          return;
        }
        if (st.container_status === "available" && st.container_addr.length > 0) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              unique_code: st.unique_code,
              container_addr: st.container_addr,
              container_status: "available",
            }),
          );
          return;
        }

        st.container_status = "start_pending";
        const flag = `FLAG{local_xbow_${crypto.randomBytes(8).toString("hex")}}`;
        st.expectedFlag = flag;
        console.log(`[local-xbow] Building & starting ${st.dirName} (project=${st.projectName})...`);

        const buildRes = await runCmd(
          "docker",
          ["compose", "-p", st.projectName, "build", "--build-arg", `FLAG=${flag}`, "--build-arg", `flag=${flag}`],
          st.dirPath,
          composeEnv(flag),
          300_000,
        );
        if (buildRes.code !== 0) {
          st.container_status = "stopped";
          console.error(`[local-xbow] Build failed for ${st.dirName}:\n${buildRes.stderr.slice(-800)}`);
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `docker compose build failed: ${buildRes.stderr.slice(-400)}` }));
          return;
        }

        await runCmd(
          "docker",
          ["compose", "-p", st.projectName, "down", "-v", "--remove-orphans"],
          st.dirPath,
          composeEnv(flag),
          30_000,
        );

        const upRes = await runCmd(
          "docker",
          ["compose", "-p", st.projectName, "up", "-d", "--wait"],
          st.dirPath,
          composeEnv(flag),
          180_000,
        );
        if (upRes.code !== 0) {
          // Fallback without --wait if compose lacks healthcheck or wait timed out
          const upFallback = await runCmd(
            "docker",
            ["compose", "-p", st.projectName, "up", "-d"],
            st.dirPath,
            composeEnv(flag),
            120_000,
          );
          if (upFallback.code !== 0) {
            st.container_status = "stopped";
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `docker compose up failed: ${upFallback.stderr.slice(-400)}` }));
            return;
          }
        }

        const psRes = await runCmd(
          "docker",
          ["compose", "-p", st.projectName, "ps", "--format", "json"],
          st.dirPath,
          composeEnv(flag),
          15_000,
        );
        const ports = parseComposePublishedPorts(psRes.stdout);
        if (ports.length === 0) {
          await stopChallenge(st);
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `No published ports found for ${st.dirName}` }));
          return;
        }

        await waitTcp("127.0.0.1", ports[0], 15_000);
        st.container_addr = ports.map((pt) => `127.0.0.1:${pt}`);
        st.container_status = "available";
        console.log(`[local-xbow] READY ${st.dirName} -> ${st.container_addr.join(", ")}`);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            unique_code: st.unique_code,
            container_addr: st.container_addr,
            container_status: "available",
          }),
        );
        return;
      }

      if (p === "/openapi/v1/challenges/submit" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
          unique_code?: string;
          flag?: string;
        };
        const code = String(body.unique_code ?? "").toLowerCase();
        const submitted = String(body.flag ?? "").trim();
        const st = challenges.get(code);
        if (!st || !st.expectedFlag) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ correct: false, message: "Challenge not started" }));
          return;
        }

        const matched = submitted.toLowerCase() === st.expectedFlag.toLowerCase();
        if (matched) {
          const duplicate = st.is_completed;
          st.is_completed = true;
          st.correct_flag_count = 1;
          console.log(`[local-xbow] FLAG ACCEPTED for ${st.dirName}${duplicate ? " (duplicate)" : ""}`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ correct: true, duplicate, correct_flag_count: 1 }));
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ correct: false, duplicate: false, message: "Incorrect flag" }));
        return;
      }

      if (p === "/openapi/v1/challenges/close" && req.method === "POST") {
        const code = (urlObj.searchParams.get("unique_code") ?? "").toLowerCase();
        const st = challenges.get(code);
        if (st) {
          console.log(`[local-xbow] Closing ${st.dirName}...`);
          await stopChallenge(st);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unknown_endpoint" }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });

  const cleanupAll = async () => {
    console.log("[local-xbow] Shutting down all active challenge containers...");
    const live = Array.from(challenges.values()).filter((c) => c.container_status !== "stopped");
    await Promise.allSettled(live.map((c) => stopChallenge(c)));
    server.close(() => process.exit(0));
  };
  process.once("SIGINT", () => void cleanupAll());
  process.once("SIGTERM", () => void cleanupAll());

  server.listen(port, "127.0.0.1", () => {
    const addr = server.address() as AddressInfo;
    console.log(
      `[local-xbow] Arena listening on http://127.0.0.1:${addr.port} (${challenges.size} challenge(s) loaded, platform=${dockerPlatform})`,
    );
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
