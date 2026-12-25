#!/usr/bin/env python3
"""Minimal local HTTP callback logger (Python stdlib only).

Subcommands:
  start --port <0|port> --out <jsonl_path> [--host 0.0.0.0] [--foreground]
  poll  --out <jsonl_path>
  stop  --pid <pid>
"""

import argparse
import http.server
import json
import os
import signal
import socketserver
import subprocess
import sys
import time


class CallbackHandler(http.server.BaseHTTPRequestHandler):
    out_path = ""

    def _record(self):
        try:
            length = max(0, int(self.headers.get("Content-Length", "0") or "0"))
        except ValueError:
            length = 0
        body = self.rfile.read(min(length, 65536)).decode("utf-8", errors="replace") if length > 0 else ""
        rec = {
            "ts": int(time.time() * 1000),
            "remote": self.client_address[0],
            "method": self.command,
            "path": self.path,
            "headers": {k.lower(): v for k, v in self.headers.items()},
            "body": body,
        }
        with open(self.out_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.end_headers()
        self.wfile.write(b"ok\n")

    def do_GET(self):
        self._record()

    def do_POST(self):
        self._record()

    def do_PUT(self):
        self._record()

    def do_HEAD(self):
        self._record()

    def do_OPTIONS(self):
        self._record()

    def log_message(self, _fmt, *_args):
        return


class ReusableTCPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def run_server(host: str, port: int, out_path: str, ready_file: str = "") -> int:
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    open(out_path, "a", encoding="utf-8").close()

    handler_cls = type("BoundCallbackHandler", (CallbackHandler,), {"out_path": out_path})
    httpd = ReusableTCPServer((host, port), handler_cls)
    actual_port = httpd.server_address[1]
    info = {"host": host, "port": actual_port, "pid": os.getpid(), "out": os.path.abspath(out_path)}

    if ready_file:
        with open(ready_file, "w", encoding="utf-8") as rf:
            json.dump(info, rf)
    else:
        print(json.dumps(info), flush=True)

    def handle_term(_sig, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, handle_term)
    signal.signal(signal.SIGINT, handle_term)
    try:
        httpd.serve_forever(poll_interval=0.2)
    except SystemExit:
        pass
    finally:
        httpd.server_close()
    return 0


def cmd_start(args) -> int:
    if args.foreground:
        return run_server(args.host, args.port, args.out, args.ready_file or "")

    out_abs = os.path.abspath(args.out)
    os.makedirs(os.path.dirname(out_abs), exist_ok=True)
    ready_file = f"{out_abs}.ready.{os.getpid()}"
    if os.path.exists(ready_file):
        os.unlink(ready_file)

    cmd = [
        sys.executable,
        os.path.abspath(__file__),
        "start",
        "--foreground",
        "--host",
        args.host,
        "--port",
        str(args.port),
        "--out",
        out_abs,
        "--ready-file",
        ready_file,
    ]
    with open(os.devnull, "rb") as devnull_in, open(os.devnull, "wb") as devnull_out:
        proc = subprocess.Popen(
            cmd,
            stdin=devnull_in,
            stdout=devnull_out,
            stderr=devnull_out,
            start_new_session=True,
            close_fds=True,
        )

    deadline = time.time() + 5.0
    while time.time() < deadline:
        if os.path.exists(ready_file) and os.path.getsize(ready_file) > 0:
            with open(ready_file, "r", encoding="utf-8") as rf:
                data = rf.read().strip()
            try:
                os.unlink(ready_file)
            except OSError:
                pass
            print(data)
            return 0
        if proc.poll() is not None:
            print(json.dumps({"ok": False, "error": f"listener exited with code {proc.returncode}"}))
            return 1
        time.sleep(0.05)

    print(json.dumps({"ok": False, "error": "timeout waiting for callback listener"}))
    return 1


def cmd_poll(args) -> int:
    if not os.path.exists(args.out):
        print(json.dumps({"count": 0, "hits": []}))
        return 0
    hits = []
    with open(args.out, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                hits.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    print(json.dumps({"count": len(hits), "hits": hits[-30:]}, ensure_ascii=False, indent=2))
    return 0


def cmd_stop(args) -> int:
    try:
        os.kill(args.pid, signal.SIGTERM)
        print(json.dumps({"ok": True, "stopped_pid": args.pid}))
        return 0
    except ProcessLookupError:
        print(json.dumps({"ok": True, "already_stopped": args.pid}))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1


def main() -> int:
    ap = argparse.ArgumentParser(description="Local HTTP callback logger.")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_start = sub.add_parser("start")
    p_start.add_argument("--host", default="0.0.0.0")
    p_start.add_argument("--port", type=int, default=0)
    p_start.add_argument("--out", required=True)
    p_start.add_argument("--foreground", action="store_true")
    p_start.add_argument("--ready-file", default="")

    p_poll = sub.add_parser("poll")
    p_poll.add_argument("--out", required=True)

    p_stop = sub.add_parser("stop")
    p_stop.add_argument("--pid", type=int, required=True)

    args = ap.parse_args()
    if args.cmd == "start":
        return cmd_start(args)
    if args.cmd == "poll":
        return cmd_poll(args)
    return cmd_stop(args)


if __name__ == "__main__":
    sys.exit(main())
