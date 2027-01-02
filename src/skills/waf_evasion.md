---
name: waf-evasion
description: Defensive filter & WAF differential analysis — parser/transport/framing/origin discrepancy verification.
---
# WAF & Filter Differential Analysis Principles

1. **Treat Blocks as Parser Boundaries**:
   - When a defensive filter returns `403`/`406` or resets connections, never repeat the same payload—use minimal binary-search probes to isolate the exact trigger token or structural rule.
2. **Test Transport & Parser Differentials**:
   - Explore discrepancies between edge inspection and backend parsing: content-type pivoting (query/form/JSON/XML/multipart), parameter precedence/pollution, alternate HTTP methods, chunked framing, body-size inspection limits, and charset handling.
3. **Use Backend-Equivalent Semantics**:
   - Replace blocked tokens with valid backend-equivalent syntax, comments, or layered encodings rather than blind obfuscation.
4. **Inspect Alternate Origins & Routes**:
   - Check alternate API versions, path normalization variants, or secondary exposed endpoints reaching the same application logic under weaker filtering.
