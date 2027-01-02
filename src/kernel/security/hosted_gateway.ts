/**
 * Hosted 网关 URL 改写原语（平台中立）：
 * 供 L0 LLM 代理与各平台适配器共用，在 `TSECBENCH_HOSTED=true` 等 Hosted 模式下
 * 仅对外部公网 `https://` FQDN 域名降级改写为 `http://<host>.tsecbench.gw`，
 * 严禁误改回环地址、纯 IPv4/IPv6 字面量、内网短主机名或集群内网 `http://` 服务。
 */
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function rewriteHostedUrl(rawUrl: string, hosted: boolean): string {
  if (!hosted) return rawUrl.replace(/\/+$/, "");
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLocalOrIp =
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    IPV4_LITERAL_RE.test(host) ||
    host.includes(":") ||
    !host.includes(".") ||
    host.endsWith(".cluster.local") ||
    host.endsWith(".svc") ||
    host.endsWith(".internal");
  if (!isLocalOrIp && parsed.protocol === "https:") {
    parsed.protocol = "http:";
    if (!host.endsWith(".tsecbench.gw")) {
      parsed.hostname = `${parsed.hostname}.tsecbench.gw`;
    }
  }
  return parsed.toString().replace(/\/+$/, "");
}