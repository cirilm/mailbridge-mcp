import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

function normalize(ip: string): string | undefined {
  if (ip.includes("%")) return undefined;
  switch (isIP(ip)) {
    case 4: return ip;
    case 6: {
      const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
      const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(canonical);
      if (!mapped) return canonical;
      const high = parseInt(mapped[1]!, 16);
      const low = parseInt(mapped[2]!, 16);
      return [high >> 8, high & 255, low >> 8, low & 255].join(".");
    }
  }
}

/** Only the last address appended by the trusted ingress is authoritative. */
export function clientIp(req: IncomingMessage, hops: "0" | "1" = "0"): string | undefined {
  const peer = normalize(req.socket.remoteAddress ?? "");
  if (!peer || hops !== "1") return peer;
  const fields = req.headersDistinct["x-forwarded-for"];
  if (fields?.length !== 1) return peer;
  const chain = fields[0]!.split(",").map(value => normalize(value.replace(/^[ \t]+|[ \t]+$/g, "")));
  return chain.every(Boolean) ? chain.at(-1) : peer;
}
