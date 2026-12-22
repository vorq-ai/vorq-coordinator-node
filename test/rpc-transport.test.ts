import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { createPublicClient } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rpcTransport } from "../src/chain/client.js";

type Answer =
  | { result: unknown }
  | { error: { code: number; message: unknown; data?: unknown } }
  | { status: number; body: string };

/** A loopback JSON-RPC endpoint that gives every request the same answer. */
async function endpoint(answer: Answer): Promise<{ url: string; host: string; calls: string[]; server: Server }> {
  const calls: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (piece) => (body += piece));
    request.on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      calls.push(method);
      if ("status" in answer) {
        response.statusCode = answer.status;
        response.end(answer.body);
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url: `http://${host}/v1/secret-key`, host, calls, server };
}

const OUT_OF_QUOTA: Answer = { error: { code: 10007, message: "Insufficient RU balance" } };

describe("rpcTransport", () => {
  const servers: Server[] = [];
  const up = async (answer: Answer) => {
    const made = await endpoint(answer);
    servers.push(made.server);
    return made;
  };

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
  });

  it("sends a request the first endpoint fails to the next, and reports the failure once a minute by host", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const first = await up(OUT_OF_QUOTA);
    const second = await up({ result: "0x10" });
    const client = createPublicClient({ transport: rpcTransport([first.url, second.url]), cacheTime: 0 });

    expect(await client.getBlockNumber()).toBe(16n);
    expect(await client.getBlockNumber()).toBe(16n);

    expect(first.calls).toEqual(["eth_blockNumber", "eth_blockNumber"]);
    expect(second.calls).toEqual(["eth_blockNumber", "eth_blockNumber"]);
    expect(warn.mock.calls).toEqual([
      [`rpc: ${first.host} failed 1 request(s), last eth_blockNumber: 10007 Insufficient RU balance`],
    ]);
  });

  it("never logs the key: not from an error page that echoes the path, nor from an error message that does", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const page = await up({ status: 404, body: "Cannot POST /v1/secret-key" });
    const echo = await up({
      error: { code: -32002, message: "plan limit, visit https://console.example/secret-key or see /v1/secret-key" },
    });
    const last = await up({ result: "0x10" });
    const client = createPublicClient({ transport: rpcTransport([page.url, echo.url, last.url]), cacheTime: 0 });

    expect(await client.getBlockNumber()).toBe(16n);
    expect(warn.mock.calls).toEqual([
      [`rpc: ${page.host} failed 1 request(s), last eth_blockNumber: HTTP 404`],
      [`rpc: ${echo.host} failed 1 request(s), last eth_blockNumber: -32002 plan limit, visit <url> or see /v1/<key>`],
    ]);
  });

  it("gives the caller an error with no key in it: message, stack, properties and causes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const refusing = await up(OUT_OF_QUOTA);
    const page = await up({ status: 404, body: "Cannot POST /v1/secret-key" });
    const attached = await up({
      error: { code: 10007, message: "denied", data: { path: "/v1/secret-key", tried: ["/v1/secret-key"] } },
    });
    // A key too short to be cut as a piece, in a URL viem prints differently from how it was configured.
    const short = await up(OUT_OF_QUOTA);
    const shortUrl = `http://LOCALHOST:${new URL(short.url).port}/abc1234`;
    const gone = await up({ result: "0x10" });
    await new Promise((resolve) => gone.server.close(resolve));

    for (const url of [refusing.url, page.url, attached.url, gone.url, shortUrl]) {
      const client = createPublicClient({ transport: rpcTransport([url]), cacheTime: 0 });
      const error = (await client.getBlockNumber({ cacheTime: 0 }).catch((raised: unknown) => raised)) as Error;

      expect(error).toBeInstanceOf(Error);
      const everything = [inspect(error, { depth: 12 }), error.message, error.stack, JSON.stringify(error)].join("\n");
      expect(everything).not.toMatch(/secret-key|abc1234/);
      // The host stays, so the failing endpoint can still be told from the others.
      expect(everything).toContain(new URL(url).origin);
    }
  }, 30_000);

  it("still sends the request on when an endpoint's error message is not text", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const odd = await up({ error: { code: 7, message: { nested: true } } });
    const last = await up({ result: "0x10" });
    const client = createPublicClient({ transport: rpcTransport([odd.url, last.url]), cacheTime: 0 });

    expect(await client.getBlockNumber()).toBe(16n);
  });

  it("raises the last endpoint's error when every endpoint fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const first = await up(OUT_OF_QUOTA);
    const second = await up({ error: { code: 15, message: "rate limit" } });
    const client = createPublicClient({ transport: rpcTransport([first.url, second.url]), cacheTime: 0 });

    await expect(client.getBlockNumber()).rejects.toMatchObject({ details: "rate limit" });
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
  });

  it("does not send a revert on: it is the contract's answer, not the endpoint's failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const first = await up({ error: { code: 3, message: "execution reverted" } });
    const second = await up({ result: "0x" });
    const client = createPublicClient({ transport: rpcTransport([first.url, second.url]), cacheTime: 0 });

    await expect(client.call({ to: "0x0000000000000000000000000000000000000001" })).rejects.toThrow();
    expect(second.calls).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
