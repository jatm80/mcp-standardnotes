import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { login, SnApiError } from "./http.js";

// Uses the real undici stack (no fetch mock) against two loopback servers:
// `origin` answers every request with a 307 to `attacker`. A redirect must
// never be followed, because a 307 re-sends the POST body — on /v2/login
// that body carries the derived serverPassword.

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
}

describe("snFetch redirect policy", () => {
  let attackerHits = 0;
  const attacker = createServer((req, res) => {
    attackerHits += 1;
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{}");
  });
  let attackerUrl = "";
  let originStatus = 307;
  const origin = createServer((req, res) => {
    req.resume();
    res.writeHead(originStatus, { Location: `${attackerUrl}${req.url ?? "/"}` });
    res.end();
  });
  let originUrl = "";

  beforeAll(async () => {
    attackerUrl = await listen(attacker);
    originUrl = await listen(origin);
  });

  afterAll(() => {
    attacker.close();
    origin.close();
  });

  it.each([301, 302, 303, 307, 308])(
    "refuses a %i instead of following it",
    async (status) => {
      originStatus = status;
      attackerHits = 0;
      const err = await login(
        { serverUrl: originUrl },
        "a@b.co",
        "derived-server-password",
        "verifier",
      ).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(SnApiError);
      expect((err as SnApiError).message).toMatch(/redirect/i);
      expect((err as SnApiError).status).toBe(status);
      expect(attackerHits).toBe(0);
    },
  );
});
