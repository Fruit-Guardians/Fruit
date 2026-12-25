# Java / JVM Audit & Exploitation SOP

1. **Decompile Into Isolated Worker Dir**:
   - If `../ro/` contains `.jar`, `.war`, or `.class` files, decompile into your writable workspace:
     `jadx -d ./decompiled ../ro/<app.jar>`
   - Inspect `BOOT-INF/classes`, `pom.xml`/`MANIFEST.MF`, and `application.yml`/`properties` for framework versions, hardcoded secrets, Actuator/Druid/Swagger exposure, and auth filters.
2. **Sink-First Grep**:
   - Use native `grep` across `./decompiled` for high-impact sinks:
     - Deserialization: `ObjectInputStream`, `readObject`, `JSON.parse`, `Hessian`, `XStream`, `Yaml.load`, `Shiro` rememberMe key
     - Expression/Template: `SpelExpressionParser`, `Ognl`, `MVEL`, `Velocity`, `Freemarker`, `Thymeleaf`
     - Injection/Bypass: `JNDI`/`lookup`, `ProcessBuilder`/`Runtime.exec`, SQL string concat, Spring path normalization (`;`, `..;/`) auth bypass
3. **Exploit Verification**:
   - Confirm exact dependency versions before crafting gadget chains; verify execution via minimal Python/Java PoC in your worker dir.
