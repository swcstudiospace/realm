// A fake substrate MCP server on a loopback port: it answers each tools/call from the test's table and records the call.
// An answer carrying `isError` is sent as the tool result itself, any other as the result's text payload.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import type { SubstrateConfig } from "../../src/knowledge/substrate.js";

export interface Call {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export async function substrateServer(t: TestContext, answer: (call: Call) => unknown): Promise<{ config: SubstrateConfig; calls: Call[] }> {
  const calls: Call[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: { name: string; arguments: Record<string, unknown> } };
      let result: unknown = {};
      if (body.method === "tools/call") {
        const call = { name: body.params.name, args: body.params.arguments };
        calls.push(call);
        const reply = answer(call);
        result = typeof reply === "object" && reply !== null && "isError" in reply ? reply : { content: [{ type: "text", text: JSON.stringify(reply) }] };
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`;
  return { config: { url, token: "test-token", dataplane: true }, calls };
}
