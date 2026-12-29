# Web & API Penetration SOP

1. **Fast-Path First (Avoid Slow Blind Scans)**:
   - Inspect `../ro/` first if Preflight downloaded `.js.map` SourceMaps, `.git`, or source archives — use `grep`/`find`/`read` to locate auth, SQL, template, SSRF, or deserialization sinks immediately.
   - Probe high-signal endpoints and headers with `curl` / Python `requests` before launching heavy fuzzers.
2. **Auth & Business Logic Matrix**:
   - Test unauthenticated access, HTTP verb/method tampering & path normalization, JWT `alg:none`/weak secret/kid injection, IDOR across two user sessions (compare Cookie/Bearer tokens), mass assignment, and race conditions.
3. **Built-in Micro-Sensors (Prefer Over Hand-Rolled Scripts)**:
   - Use `browse.py <url> [--cookie ...] [--js ...] [--screenshot out.png]` for SPA/DOM/alert/XHR inspection; `httpdiff.py --url-a ... --url-b ...` for response diffing; `oob.py start/poll` with the Briefing `callback_ip` for blind callbacks.
4. **PoC-First Discipline**:
   - Never guess a vulnerability from a single 500/403. Build a minimal reproducible Python script in your writable worker directory and verify concrete differential output (error, blind timing, OOB, or file read).
   - Reuse `requests.Session()` with bounded concurrency (<=12 workers) to avoid ephemeral TCP port exhaustion; when a strong mechanism hypothesis fails on first syntax/encoding, test variants before marking it dead.
