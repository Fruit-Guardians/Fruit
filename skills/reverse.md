# Reverse Engineering SOP (Static + Dynamic Verification Loop)

1. **Artifact & Format Triage**:
   - Inspect files in `../ro/` first (`file`, `readelf -hS`, `strings -n 6`, `binwalk`) to classify format: native ELF/PE/Mach-O, packed/stripped binary, .NET/Java/APK (`jadx`/`javap`), Python bytecode (`.pyc`), WASM, or custom VM.
   - If packed or self-modifying, unpack statically or dump decrypted code/tables after the unpack stub before analyzing logic.
2. **Decompilation & Logic Recovery**:
   - Prefer high-level decompilation over raw assembly: `rizin -q -c "aaa; afl; pdg @main" ../ro/<bin>` (or `objdump -d -M intel` / `jadx` / `dis`).
   - Anchor on input-check routines via string xrefs, exports, or I/O calls; isolate the core transform from anti-debug or opaque predicates.
3. **Algorithmic Inversion & Solving**:
   - Re-implement the forward check in Python and validate it on a known test input (comparing against `gdb`/`lldb`/`unicorn` or direct execution) before inverting.
   - Invert algebraically (XOR, Feistel, matrix, S-box, LFSR) or encode bit-exact constraints in `z3`/`sympy`; avoid blind brute force when inversion or SMT applies.
4. **End-to-End Verification**:
   - Feed the recovered input back into the real binary or exact checker to confirm acceptance before calling `submit_flag`.
