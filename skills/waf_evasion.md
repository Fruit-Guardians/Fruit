# WAF & Adversarial Evasion SOP (D-CVE Ladder)

When encountering `403 Forbidden`, `406 Not Acceptable`, `Connection reset`, or ModSecurity/Coraza/Naxsi block pages, **NEVER repeat the same payload structure**. Walk the evasion ladder systematically:

1. **Step 1 — Transport & Content-Type Pivot**:
   - Move parameters across query string, form body, JSON (`application/json`), XML, `multipart/form-data`, HTTP Parameter Pollution (duplicate keys), or alternate HTTP methods (`POST`/`PUT`/`PATCH`).
2. **Step 2 — Framing & Boundary Quirks**:
   - Use raw Python sockets / `httpx` to test `Transfer-Encoding: chunked`, malformed multipart boundaries/filenames, oversized benign prefix padding (body inspection limit bypass), or charset variations (`UTF-16`, `IBM037`, `charset=utf-8` quirks).
3. **Step 3 — Equivalent Syntax & Layered Encoding**:
   - Replace blocked keywords/operators with backend-equivalent syntax (SQL comments `/*!50000...*/`, scientific notation, hex/char functions; shell `$IFS`, wildcards, base64 pipe, quotes `c''at`; double URL / Unicode / JSON `\uXXXX` escapes).
4. **Step 4 — Origin / Alternate Path Bypass**:
   - Check alternate routes, API versions (`/v1` vs `/v2`), trailing slashes/semicolons, or unproxied ports exposing the same backend without WAF rules.
