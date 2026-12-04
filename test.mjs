import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
  assert.deepEqual(calls[1].body, { domain: "giraffana.app", type: "register" });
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

  assert.throws(
    () => createHttpServer({ client, env: {} }),
    /Set MCP_OAUTH_SECRET .* or MCP_AUTH_TOKEN/
  );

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

test("OAuth 2.1 full flow (discovery -> DCR -> PKCE login with mijn.host API key -> token -> /mcp -> refresh)", async () => {
  const { fetchImpl, calls } = createMockFetch(({ headers }) => {
    if (headers["API-Key"] !== "live-user-key-123") {
      return { status: 401, body: { status: 401, status_description: "Invalid key" } };
    }
    return { status: 200, body: { status: 200, data: [{ domain: "girafana.app" }] } };
  });

  const server = createHttpServer({
    client: new MijnHostClient({ apiKey: "", fetchImpl }),
    env: {
      MCP_OAUTH_SECRET: "test-oauth-master-secret-32-bytes-min",
      MCP_PUBLIC_URL: "https://mcp.nhsd.nl",
    },
    fetchImpl,
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated /mcp returns 401 + RFC 9728 resource_metadata challenge
    const unauth = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(unauth.status, 401);
    assert.match(
      unauth.headers.get("www-authenticate") || "",
      /resource_metadata="https:\/\/mcp\.nhsd\.nl\/\.well-known\/oauth-protected-resource"/
    );

    // 2. Discovery metadata
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    assert.equal(prm.resource, "https://mcp.nhsd.nl/mcp");
    const asm = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(asm.registration_endpoint, "https://mcp.nhsd.nl/oauth/register");

    // 3. Dynamic Client Registration
    const regRes = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Test",
        redirect_uris: ["http://localhost:3333/callback"],
      }),
    });
    assert.equal(regRes.status, 201);
    const reg = await regRes.json();
    assert.ok(reg.client_id.startsWith("mh_cid_"));

    // 4. GET /oauth/authorize renders login page with CSRF token
    const codeVerifier = "my-super-long-random-pkce-code-verifier-1234567890";
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const authUrl = new URL(`${base}/oauth/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", reg.client_id);
    authUrl.searchParams.set("redirect_uri", "http://localhost:3333/callback");
    authUrl.searchParams.set("state", "xyz-state");
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const loginPageRes = await fetch(authUrl);
    assert.equal(loginPageRes.status, 200);
    const html = await loginPageRes.text();
    const csrfMatch = /name="csrf" value="([^"]+)"/.exec(html);
    assert.ok(csrfMatch, "CSRF token should be embedded in login form");
    const csrf = csrfMatch[1];

    // 5a. Invalid mijn.host API key is rejected live
    const badLogin = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, api_key: "wrong-key" }),
      redirect: "manual",
    });
    assert.equal(badLogin.status, 401);

    // 5b. Valid mijn.host API key issues authorization code redirect
    const goodLogin = await fetch(`${base}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, api_key: "live-user-key-123" }),
      redirect: "manual",
    });
    assert.equal(goodLogin.status, 302);
    const loc = new URL(goodLogin.headers.get("location"));
    assert.equal(loc.searchParams.get("state"), "xyz-state");
    const authCode = loc.searchParams.get("code");
    assert.ok(authCode);

    // 6. Exchange code + PKCE verifier for encrypted access & refresh tokens
    const tokRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: "http://localhost:3333/callback",
        client_id: reg.client_id,
        code_verifier: codeVerifier,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tokens = await tokRes.json();
    assert.ok(tokens.access_token.startsWith("mh_at_"));
    assert.ok(tokens.refresh_token.startsWith("mh_rt_"));

    // 7. Call /mcp using the OAuth Bearer token -> decrypts user's mijn.host API key on-the-fly
    const mcpRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokens.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "list_domains", arguments: {} },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpJson = await mcpRes.json();
    assert.equal(mcpJson.result.isError, false);
    assert.match(mcpJson.result.content[0].text, /girafana\.app/);
    assert.equal(calls.at(-1).headers["API-Key"], "live-user-key-123");

    // 8. Refresh token works and yields a fresh access token
    const refreshRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
      }),
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = await refreshRes.json();
    assert.ok(refreshed.access_token.startsWith("mh_at_"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("update_domain_dnssec previews without confirm and sends dnssec on confirm", async () => {
  const { fetchImpl, calls } = createMockFetch(() => ({
    status: 200,
    body: { status: 200 },
  }));
  const client = new MijnHostClient({ apiKey: "test-key", fetchImpl });
  const call = (id, args) =>
    handleRpcMessage(
      { jsonrpc: "2.0", id, method: "tools/call", params: { name: "update_domain_dnssec", arguments: args } },
      { client, env: {} }
    );

  const preview = await call(1, { domain: "example.nl", enabled: false });
  assert.equal(JSON.parse(preview.result.content[0].text).status, "preview_only");
  assert.equal(calls.length, 0);

  const missingKey = await call(2, { domain: "example.nl", enabled: true, confirm: true });
  assert.equal(missingKey.result.isError, true);
  assert.equal(calls.length, 0);

  await call(3, { domain: "example.nl", enabled: false, confirm: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "PUT");
  assert.equal(calls[0].url, "https://mijn.host/api/v2/domains/example.nl");
  assert.deepEqual(calls[0].body, { dnssec: { enabled: false } });
});
