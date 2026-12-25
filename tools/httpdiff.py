#!/usr/bin/env python3
"""Stateful HTTP response diff CLI (Python stdlib only).

Compares two HTTP responses (or two local files) and prints status,
byte-length, response header differences, and a compact unified body diff.
"""

import argparse
import difflib
import http.cookiejar
import os
import ssl
import sys
import urllib.error
import urllib.request


def fetch_response(url: str, method: str, headers: list, data: str, opener):
    hdr_dict = {}
    for h in headers:
        if ":" in h:
            k, v = h.split(":", 1)
            hdr_dict[k.strip()] = v.strip()
    body_bytes = data.encode("utf-8") if data is not None else None
    req = urllib.request.Request(url, data=body_bytes, headers=hdr_dict, method=method)
    try:
        with opener.open(req, timeout=15) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, dict(resp.headers.items()), raw
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        return err.code, dict(err.headers.items()), raw


def main() -> int:
    ap = argparse.ArgumentParser(description="Diff two HTTP responses or two text files.")
    ap.add_argument("--url-a", default="", help="Baseline URL")
    ap.add_argument("--url-b", default="", help="Probe URL")
    ap.add_argument("--file-a", default="", help="Baseline response file")
    ap.add_argument("--file-b", default="", help="Probe response file")
    ap.add_argument("--method", default="GET", help="HTTP method (default: GET)")
    ap.add_argument("--header", action="append", default=[], help='HTTP header "Key: Value"')
    ap.add_argument("--data-a", default=None, help="Optional body for baseline URL")
    ap.add_argument("--data-b", default=None, help="Optional body for probe URL")
    ap.add_argument("--cookie-jar", default="", help="Optional Mozilla cookie jar file")
    ap.add_argument("--max-diff-lines", type=int, default=40, help="Max unified diff lines (default: 40)")
    args = ap.parse_args()

    if args.file_a and args.file_b:
        with open(args.file_a, "r", encoding="utf-8", errors="replace") as fa:
            body_a = fa.read()
        with open(args.file_b, "r", encoding="utf-8", errors="replace") as fb:
            body_b = fb.read()
        status_a, status_b = 0, 0
        hdrs_a, hdrs_b = {}, {}
        label_a, label_b = args.file_a, args.file_b
    elif args.url_a and args.url_b:
        jar = http.cookiejar.MozillaCookieJar(args.cookie_jar) if args.cookie_jar else http.cookiejar.CookieJar()
        if args.cookie_jar and os.path.exists(args.cookie_jar):
            try:
                jar.load(ignore_discard=True, ignore_expires=True)
            except Exception:
                pass
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(jar),
            urllib.request.HTTPSHandler(context=ctx),
        )
        status_a, hdrs_a, body_a = fetch_response(args.url_a, args.method, args.header, args.data_a, opener)
        status_b, hdrs_b, body_b = fetch_response(args.url_b, args.method, args.header, args.data_b, opener)
        if args.cookie_jar:
            jar.save(ignore_discard=True, ignore_expires=True)
        label_a, label_b = args.url_a, args.url_b
    else:
        ap.error("Provide either (--url-a and --url-b) or (--file-a and --file-b)")
        return 2

    len_a, len_b = len(body_a.encode("utf-8")), len(body_b.encode("utf-8"))
    print(f"Status: A={status_a} vs B={status_b} ({'SAME' if status_a == status_b else 'DIFF'})")
    print(f"Bytes:  A={len_a} vs B={len_b} (delta={len_b - len_a:+d})")

    all_keys = sorted(set(k.lower() for k in hdrs_a) | set(k.lower() for k in hdrs_b))
    low_a = {k.lower(): v for k, v in hdrs_a.items()}
    low_b = {k.lower(): v for k, v in hdrs_b.items()}
    hdr_diffs = []
    for k in all_keys:
        if k in ("date", "etag", "content-length"):
            continue
        if low_a.get(k) != low_b.get(k):
            hdr_diffs.append(f"  {k}: A={low_a.get(k)!r} | B={low_b.get(k)!r}")
    if hdr_diffs:
        print("Header diffs:")
        for line in hdr_diffs[:12]:
            print(line)

    diff_lines = list(
        difflib.unified_diff(
            body_a.splitlines(),
            body_b.splitlines(),
            fromfile=label_a,
            tofile=label_b,
            lineterm="",
            n=1,
        )
    )
    if not diff_lines:
        print("Body diff: (identical)")
    else:
        print(f"Body diff ({len(diff_lines)} lines, showing up to {args.max_diff_lines}):")
        for line in diff_lines[: args.max_diff_lines]:
            print(line[:200])
    return 0


if __name__ == "__main__":
    sys.exit(main())
