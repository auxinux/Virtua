import { tr } from "@/lib/i18n";

export interface PortMapping { hostPort: number; containerPort: number; protocol: "tcp" | "udp" }

/**
 * "8080:80, 53:53/udp" → mappings. Throws on an entry it does not understand:
 * skipping it created the container without the port, and without a word.
 */
export function parsePorts(text: string): PortMapping[] {
  const out: PortMapping[] = [];
  for (const part of text.split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = /^(\d{1,5})\s*:\s*(\d{1,5})\s*(?:\/\s*(tcp|udp))?$/i.exec(part);
    const hostPort = Number(m?.[1]), containerPort = Number(m?.[2]);
    const valid = (port: number) => port >= 1 && port <= 65535;
    if (!m || !valid(hostPort) || !valid(containerPort)) throw new Error(tr("Port \"{{part}}\" is not understood: write host:container, for example 8080:80 or 53:53/udp", { part }));
    out.push({ hostPort, containerPort, protocol: m[3]?.toLowerCase() === "udp" ? "udp" : "tcp" });
  }
  return out;
}
