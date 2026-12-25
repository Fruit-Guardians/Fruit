# Binary / Pwn / Reverse SOP (EnIGMA Loop)

1. **Static Triage & C Decompilation**:
   - Inspect binaries in `../ro/` with `file`, `checksec --file=...`, `ldd`, `seccomp-tools dump`.
   - Use `rizin` with `rz-ghidra` for C pseudocode instead of raw assembly whenever possible:
     `rizin -q -c "aaa; afl; pdg @main" ../ro/<bin>`
   - Pinpoint memory corruption (stack/heap overflow, format string, UAF, OOB, integer overflow) and protections (NX, PIE, Canary, RELRO).
2. **Dynamic Verification via `pty` (GDB + GEF)**:
   - Never guess stack offsets or register layouts. Open a persistent `pty` session with `gdb -q ../ro/<bin>` to set breakpoints, feed cyclic patterns, confirm exact crash RIP/RSP offsets, and inspect libc/PIE leaks.
3. **Local-First Exploit Verification**:
   - Write a clean `pwntools` script (`exploit.py`) in your worker dir, verify shell/flag locally against the binary first, then switch to `remote(host, port)`.
   - Use `ROPgadget` / `one_gadget` / `z3` for ROP chains and constraint solving.
