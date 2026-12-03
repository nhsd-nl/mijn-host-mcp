import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MijnHostClient, normalizeDomain, normalizeRecordName } from "./client.mjs";
import { createHttpServer, handleRpcMessage } from "./index.mjs";
import { TOOLS } from "./tools.mjs";

function createMockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method, headers: init.headers, body });
    const res = await handler({ url, method: init.method, headers: init.headers, body });
    const status = res.status ?? 200;
    const payload = res.body ?? { status: status, data: {} };
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : "Error",
      text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)),
    };
  };
  return { fetchImpl, calls };
}

test("normalizeDomain and normalizeRecordName handle apex, subdomains, wildcards, and FQDNs", () => {
  assert.equal(normalizeDomain("  Girafana.APP. "), "girafana.app");
  assert.equal(normalizeRecordName("@", "girafana.app"), "girafana.app.");
  assert.equal(normalizeRecordName("", "girafana.app"), "girafana.app.");
  assert.equal(normalizeRecordName("www", "girafana.app"), "www.girafana.app.");
  assert.equal(normalizeRecordName("*", "girafana.app"), "*.girafana.app.");
  assert.equal(normalizeRecordName("api.girafana.app", "girafana.app"), "api.girafana.app.");
  assert.equal(normalizeRecordName("api.girafana.app.", "girafana.app"), "api.girafana.app.");
});

test("add_dns_record normalizes host and sends expected API v2 headers & payload", async () => {
  const { fetchImpl, calls } = createMockFetch(() => ({
    status: 200,
    body: { status: 200, status_description: "Record added" },
  }));
  const client = new MijnHostClient({ apiKey: "test-key", fetchImpl });

  const rpc = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "add_dns_record",
        arguments: {
          domain: "girafana.app",
          type: "a",
          name: "www",
          value: "95.217.1.1",
          ttl: 900,
        },
      },
    },
    { client, env: {} }
  );

  assert.equal(rpc.result.isError, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "https://mijn.host/api/v2/domains/girafana.app/dns");
  assert.equal(calls[0].headers["API-Key"], "test-key");
  assert.match(calls[0].headers["User-Agent"], /^mijn-host-mcp\//);
  assert.deepEqual(calls[0].body, {
    record: {
      type: "A",
      name: "www.girafana.app.",
      value: "95.217.1.1",
      ttl: 900,
    },
  });
});

test("check_availability switches between GET (1 domain) and POST (multiple domains)", async () => {
  const { fetchImpl, calls } = createMockFetch(() => ({
    status: 200,
    body: { status: 200, data: { available: true } },
  }));
  const client = new MijnHostClient({ apiKey: "test-key", fetchImpl });

  await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "check_availability", arguments: { domains: ["giraffana.app"] } },
    },
    { client }
  );

  await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "check_availability",
        arguments: { domains: ["girafana.app", "giraffana.app"] },
      },
    },
    { client }
  );

  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url, "https://mijn.host/api/v2/domains/availability/giraffana.app");
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].url, "https://mijn.host/api/v2/domains/availability");
  assert.deepEqual(calls[1].body, { domains: ["girafana.app", "giraffana.app"] });
});

test("order_domain blocks billable orders without MIJN_HOST_ALLOW_ORDERS=true and confirm=true", async () => {
  const { fetchImpl, calls } = createMockFetch(({ url }) => {
    if (url.includes("/availability/")) {
      return { status: 200, body: { status: 200, data: { available: true, price: 11.99 } } };
    }
    return { status: 200, body: { status: 200, data: { order_id: "ord_123" } } };
  });
  const client = new MijnHostClient({ apiKey: "test-key", fetchImpl });

  // Blocked when env flag is missing (even if confirm=true)
  const dryRun = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "order_domain",
        arguments: { domain: "giraffana.app", confirm: true },
      },
    },
    { client, env: {} }
  );

  const dryPayload = JSON.parse(dryRun.result.content[0].text);
  assert.equal(dryPayload.status, "dry_run");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET"); // Only checked availability, never POSTed order

  // Allowed when BOTH env flag and confirm=true are set
  const realOrder = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "order_domain",
        arguments: {
          domain: "giraffana.app",
          wait_seconds: 15,
          confirm: true,
        },
      },
    },
    { client, env: { MIJN_HOST_ALLOW_ORDERS: "true" } }
  );

  assert.equal(realOrder.result.isError, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].url, "https://mijn.host/api/v2/domains/order?wait=15");
  assert.ok(calls[1].headers["Idempotency-Key"]);
  assert.deepEqual(calls[1].body, { domain: "giraffana.app" });
});

test("cancel_domain and replace_dns_zone enforce safety guards", async () => {
  const { fetchImpl, calls } = createMockFetch(() => ({
    status: 200,
    body: { status: 200 },
  }));
  const client = new MijnHostClient({ apiKey: "test-key", fetchImpl });

  const cancelBlocked = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "cancel_domain", arguments: { domain: "example.nl", confirm: true } },
    },
    { client, env: {} }
  );
  assert.equal(JSON.parse(cancelBlocked.result.content[0].text).status, "dry_run");
  assert.equal(calls.length, 0);

  const zonePreview = await handleRpcMessage(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "replace_dns_zone",
        arguments: { domain: "example.nl", zonefile: "@ 3600 IN A 1.2.3.4" },
      },
    },
    { client, env: {} }
  );
  assert.equal(JSON.parse(zonePreview.result.content[0].text).status, "preview_only");
  assert.equal(calls.length, 0);
});

test("stdio server responds cleanly to initialize, ping, and tools/list", async () => {
  const entry = fileURLToPath(new URL("./index.mjs", import.meta.url));
  const child = spawn(process.execPath, [entry], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, MIJN_HOST_API_KEY: "dummy" },
  });

  const responses = [];
  const done = new Promise((resolve, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
      if (responses.length >= 3) {
        child.stdin.end();
      }
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Server exited with code ${code}`));
    });
  });

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    })}\n`
  );
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);

  await done;

  assert.equal(responses[0].id, 1);
  assert.equal(responses[0].result.serverInfo.name, "mijn-host-mcp");
  assert.equal(responses[1].id, 2);
  assert.deepEqual(responses[1].result, {});
  assert.equal(responses[2].id, 3);
  assert.equal(responses[2].result.tools.length, TOOLS.length);
});

test("HTTP Streamable MCP server enforces Bearer auth, serves /healthz, and handles JSON-RPC", async () => {
  const { fetchImpl } = createMockFetch(() => ({
    status: 200,
    body: { status: 200, data: [{ domain: "girafana.app" }] },
  }));
  const client = new MijnHostClient({ apiKey: "test-key", fetchImpl });

  assert.throws(() => createHttpServer({ client, env: {} }), /MCP_AUTH_TOKEN is required/);

  const server = createHttpServer({
    client,
    env: { MCP_AUTH_TOKEN: "super-secret-token" },
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.ok, true);

    const unauth = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(unauth.status, 401);

    const listRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer super-secret-token",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_domains", arguments: {} },
      }),
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.id, 2);
    assert.equal(listJson.result.isError, false);
    assert.match(listJson.result.content[0].text, /girafana\.app/);

    const notifRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer super-secret-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notifRes.status, 202);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
