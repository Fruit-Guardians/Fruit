# PM-001: Extension Pipeline Order Truncated Flags/Headers & Worker Token Lived in `cwd`

- **Layer**: [pi_runner.ts](../../src/kernel/pi_runner.ts), [env-and-scope-guard.ts](../../src/pi-extensions/env-and-scope-guard.ts), [output-and-pacing.ts](../../src/pi-extensions/output-and-pacing.ts), [flag-sniffer.ts](../../src/pi-extensions/flag-sniffer.ts)
- **Regression Test**: [runtime_and_extensions.test.ts](../../tests/runtime_and_extensions.test.ts)

## Symptom
1. A flag buried in the middle of a >6KB HTML response could be dropped by output shaping before `flag-sniffer` saw it.
2. `output-and-pacing` discarded raw `HTTP/1.1` headers (`Set-Cookie`, `Location`) when compacting HTML pages.
3. `env-and-scope-guard` wrapped trusted L0 footers (`[Budget:]`, `[TEAM SYNC]`, `[FLAG ...]`) inside `<untrusted_tool_output>` tags.
4. `.fruit-worker.json` (containing `workerToken`) lived inside `workerDir` (the bash `cwd`), exposing internal IPC credentials to accidental or prompt-injected shell reads.

## Root Cause
Pi executes `tool_result` hooks in `-e` extension registration order. Registering `env-and-scope-guard` and `output-and-pacing` before `flag-sniffer` meant truncation and prompt-injection wrapping mutated the payload before flag/milestone extraction ran. Additionally, placing the worker config file in `cwd` violated physical credential isolation.

## Fix (Mechanism, Not Prompt Bandaid)
1. Locked extension order in `pi_runner.ts`: `flag-sniffer` → `output-and-pacing` → `doom-loop-breaker` → `env-and-scope-guard`.
2. Preserved raw HTTP response headers before HTML skeleton extraction in `output-and-pacing.ts`.
3. `env-and-scope-guard.ts` splits trusted L0 footers (`/\n\n(?=\[(?:Budget:|TEAM SYNC|FLAG |DOOM-LOOP|SYSTEM\]|Hint\]))/`) and wraps only the untrusted body.
4. Moved worker config to `<challengeDir>/.control/<workerId>.json` (`0700` dir, `0600` file) outside `workerDir`.

## Lesson
- Extension registration order is a security and correctness contract — never reorder `-e` flags without running the real Pi E2E pipeline test.
- Never place control-plane credentials inside a worker's writable working directory.
