# Cloud-Native & Container Escape SOP

1. **Container & Runtime Triage**:
   - Check isolation boundaries immediately: `id`, `capsh --print`, `cat /proc/1/cgroup`, `mount`, `ls -la /var/run/docker.sock /run/containerd/containerd.sock`, `ls -la /dev` (privileged disk devices).
   - Inspect `env` and mounted secret files (`/run/secrets/`, `/var/run/secrets/kubernetes.io/serviceaccount/`).
2. **Kubernetes Enumeration**:
   - When a ServiceAccount token exists, check permissions with `kubectl auth can-i --list` (or raw `curl -sk` to `$KUBERNETES_SERVICE_HOST:$KUBERNETES_SERVICE_PORT`).
   - Prioritize high-impact RBAC paths: `pods/create` (hostPath mount), `pods/exec`, `secrets/get`, `daemonsets`, `roles/clusterrolebindings` bind/escalate, `nodes/proxy`.
3. **Serverless / Cloud API Checks**:
   - Look for exposed internal control APIs, misconfigured IAM/STS tokens, SSRF into target-simulated metadata endpoints, or writable shared volumes.
   - Never probe host infrastructure outside the challenge namespace.
