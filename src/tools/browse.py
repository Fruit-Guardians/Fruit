#!/usr/bin/env python3
"""Lightweight single-shot Chromium inspection CLI (Playwright).

Prints a compact JSON summary of the rendered page: final URL, title,
dialogs (alert/confirm/prompt), console messages, XHR/fetch API responses,
cookies, localStorage keys, and form/link structure.
"""

import argparse
import json
import os
import shutil
import sys
from urllib.parse import urlparse


SYSTEM_BROWSER_CANDIDATES = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
]


def resolve_chromium_executable(playwright_ctx):
    """优先使用 Playwright 自带 Chromium，缺失时自动回退系统已安装的 Chrome/Chromium。"""
    bundled = getattr(playwright_ctx.chromium, "executable_path", "") or ""
    if bundled and os.path.exists(bundled):
        return bundled, "bundled"
    for cand in SYSTEM_BROWSER_CANDIDATES:
        if os.path.exists(cand):
            return cand, "system"
    for name in ("chromium", "chromium-browser", "google-chrome"):
        found = shutil.which(name)
        if found:
            return found, "system"
    return "", "missing"


def parse_cookies(raw: str, base_url: str):
    host = urlparse(base_url).hostname or "127.0.0.1"
    out = []
    for part in raw.split(";"):
        part = part.strip()
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        out.append({"name": k.strip(), "value": v.strip(), "domain": host, "path": "/"})
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="Inspect a rendered web page with headless Chromium.")
    ap.add_argument("url", nargs="?", default="", help="Target URL to open")
    ap.add_argument("--check", action="store_true", help="Verify Playwright + browser executable readiness and exit")
    ap.add_argument("--cookie", default="", help='Optional cookie header string, e.g. "session=abc; role=user"')
    ap.add_argument("--js", default="", help="Optional JS expression to evaluate after page load")
    ap.add_argument("--click", default="", help="Optional CSS selector to click after load")
    ap.add_argument("--wait-ms", type=int, default=1500, help="Post-load wait in ms (default: 1500)")
    ap.add_argument("--timeout-ms", type=int, default=15000, help="Navigation timeout in ms (default: 15000)")
    ap.add_argument("--screenshot", default="", help="Optional PNG screenshot output path")
    args = ap.parse_args()

    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"playwright unavailable: {exc}"}))
        return 1

    if args.check:
        try:
            with sync_playwright() as p:
                exe, source = resolve_chromium_executable(p)
                if not exe:
                    print(json.dumps({"ok": False, "error": "chromium binary missing (run: playwright install chromium)"}))
                    return 1
                print(json.dumps({"ok": True, "source": source, "executable": exe}))
                return 0
        except Exception as exc:
            print(json.dumps({"ok": False, "error": str(exc)}))
            return 1

    if not args.url:
        ap.error("url is required unless --check is specified")
        return 2

    dialogs = []
    console_msgs = []
    api_responses = []

    with sync_playwright() as p:
        exe, source = resolve_chromium_executable(p)
        if not exe:
            print(json.dumps({"ok": False, "error": "chromium binary missing (run: playwright install chromium)"}))
            return 1
        launch_kwargs = {
            "headless": True,
            "args": ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
        }
        if source == "system":
            launch_kwargs["executable_path"] = exe
        browser = p.chromium.launch(**launch_kwargs)
        try:
            context = browser.new_context(ignore_https_errors=True)
            if args.cookie:
                cookies = parse_cookies(args.cookie, args.url)
                if cookies:
                    context.add_cookies(cookies)

            page = context.new_page()
            page.set_default_timeout(args.timeout_ms)

            def on_dialog(d):
                dialogs.append({"type": d.type, "message": d.message[:200]})
                try:
                    d.accept()
                except Exception:
                    pass

            page.on("dialog", on_dialog)
            page.on(
                "console",
                lambda m: console_msgs.append({"type": m.type, "text": m.text[:200]})
                if len(console_msgs) < 25
                else None,
            )

            def on_response(resp):
                if len(api_responses) >= 30:
                    return
                rtype = resp.request.resource_type
                if rtype in ("xhr", "fetch", "document"):
                    api_responses.append(
                        {
                            "method": resp.request.method,
                            "status": resp.status,
                            "type": rtype,
                            "url": resp.url[:200],
                            "content_type": (resp.headers.get("content-type") or "")[:80],
                        }
                    )

            page.on("response", on_response)

            nav_status = None
            try:
                resp = page.goto(args.url, wait_until="domcontentloaded", timeout=args.timeout_ms)
                nav_status = resp.status if resp else None
            except Exception as exc:
                print(json.dumps({"ok": False, "error": str(exc)}))
                return 1

            if args.click:
                try:
                    page.click(args.click, timeout=min(args.timeout_ms, 5000))
                except Exception as exc:
                    console_msgs.append({"type": "click_error", "text": str(exc)[:160]})

            if args.wait_ms > 0:
                page.wait_for_timeout(args.wait_ms)

            js_result = None
            if args.js:
                try:
                    js_result = page.evaluate(args.js)
                except Exception as exc:
                    js_result = {"error": str(exc)[:200]}

            screenshot_saved = None
            if args.screenshot:
                try:
                    page.screenshot(path=args.screenshot, full_page=False)
                    screenshot_saved = args.screenshot
                except Exception as exc:
                    console_msgs.append({"type": "screenshot_error", "text": str(exc)[:160]})

            dom = page.evaluate(
                """() => {
                    const forms = Array.from(document.querySelectorAll('form')).slice(0, 8).map(f => ({
                        method: (f.getAttribute('method') || 'GET').toUpperCase(),
                        action: f.getAttribute('action') || '',
                        inputs: Array.from(f.querySelectorAll('input,textarea,select')).slice(0, 16).map(i => ({
                            name: i.getAttribute('name') || i.id || '',
                            type: i.getAttribute('type') || i.tagName.toLowerCase(),
                            value: (i.value || '').slice(0, 40)
                        }))
                    }));
                    const links = Array.from(new Set(
                        Array.from(document.querySelectorAll('a[href]')).map(a => a.getAttribute('href'))
                    )).slice(0, 25);
                    let lsKeys = [];
                    try { lsKeys = Object.keys(window.localStorage || {}).slice(0, 20); } catch (_) {}
                    return { title: document.title || '', forms, links, localStorageKeys: lsKeys };
                }"""
            )
            cookies_out = [
                {"name": c["name"], "value": c["value"][:80], "httpOnly": c.get("httpOnly", False)}
                for c in context.cookies()
            ]
            result = {
                "ok": True,
                "status": nav_status,
                "final_url": page.url,
                "title": dom.get("title", ""),
                "dialogs": dialogs,
                "console": console_msgs,
                "api_responses": api_responses,
                "cookies": cookies_out,
                "localStorage_keys": dom.get("localStorageKeys", []),
                "forms": dom.get("forms", []),
                "links": dom.get("links", []),
                "js_result": js_result,
                "screenshot": screenshot_saved,
            }
        finally:
            try:
                browser.close()
            except Exception:
                pass

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
