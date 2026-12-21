import type { IncomingMessage } from "node:http";
import { expect, it } from "vitest";
import { clientIp } from "../src/client-ip.js";

it("accepts only a single well-formed forwarding chain from one trusted hop", () => {
  const request = (...fields: string[]) => ({
    socket: { remoteAddress: "::ffff:127.0.0.1" },
    headersDistinct: fields.length ? { "x-forwarded-for": fields } : {},
  }) as IncomingMessage;
  const valid = request("192.0.2.1, 2001:0DB8:0:0:0:0:0:1");
  expect(clientIp(valid)).toBe("127.0.0.1");
  expect(clientIp(valid, "1")).toBe("2001:db8::1");
  for (const ip of ["192.0.2.2", "::ffff:192.0.2.2", "::FFFF:c000:0202"])
    expect(clientIp(request("::1, " + ip), "1")).toBe("192.0.2.2");
  for (const fields of [[], [""], ["192.0.2.1", "192.0.2.2"], ["bad,192.0.2.2"], ["192.0.2.2,"],
    [",192.0.2.2"], ["::1, ,192.0.2.2"], ["192.0.2.2:443"], ["[::1]:443"], ["fe80::1%en0"]])
    expect(clientIp(request(...fields), "1")).toBe("127.0.0.1");
});
