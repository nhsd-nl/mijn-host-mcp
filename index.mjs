#!/usr/bin/env node
import { timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import http from "node:http";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MijnHostClient } from "./client.mjs";
import { McpOAuthProvider, getPublicOrigin } from "./oauth.mjs";
import { TOOLS, callTool } from "./tools.mjs";

const SERVER_INFO = {
  name: "mijn-host-mcp",
  version: "1.1.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
]);

function makeResponse(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function makeError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) {
    err.data = data;
  }
  return { jsonrpc: "2.0", id, error: err };
}

export async function handleRpcMessage(message, { client, env = process.env } = {}) {
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
    return makeError(null, -32600, "Invalid Request");
  }

  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : "2025-03-26";
        return makeResponse(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: SERVER_INFO,
        });
      }

      case "notifications/initialized":
      case "notifications/cancelled":
        return null;

      case "ping":
        return isNotification ? null : makeResponse(id, {});

      case "tools/list":
        return makeResponse(id, { tools: TOOLS });

      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (!toolName || typeof toolName !== "string") {
          return makeError(id, -32602, "Missing required parameter: name");
        }
        try {
          const text = await callTool(toolName, toolArgs, client, env);
          return makeResponse(id, {
            content: [{ type: "text", text }],
            isError: false,
          });
        } catch (err) {
          return makeResponse(id, {
            content: [{ type: "text", text: `Error: ${err.message}` }],
            isError: true,
          });
        }
      }

      default:
        if (isNotification) {
          return null;
        }
        return makeError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (isNotification) {
      return null;
    }
    return makeError(id, -32603, err?.message || "Internal error");
  }
}

function safeBearerEquals(headerValue, expectedToken) {
  if (!headerValue || !expectedToken) return false;
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  if (!match) return false;
  const a = Buffer.from(match[1], "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readRequestBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

// Browsers also apply form-action to the redirect that follows a form POST, so
// the login page must allow the client's (already validated) redirect_uri origin.
function redirectOrigin(redirectUri) {
  try {
    const u = new URL(redirectUri);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : "";
  } catch {
    return "";
  }
}

function sendHtml(res, statusCode, html, redirectUri = "") {
  const formAction = ["'self'", "https://github.com", redirectOrigin(redirectUri)]
    .filter(Boolean)
    .join(" ");
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}`,
  });
  res.end(html);
}

function sendRedirect(res, location) {
  res.writeHead(302, {
    Location: location,
    "Cache-Control": "no-store",
  });
  res.end();
}

export function createHttpServer({ client, env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const staticToken = (env.MCP_AUTH_TOKEN || "").trim();
  const allowUnauthenticated =
    String(env.MCP_ALLOW_UNAUTHENTICATED || "").toLowerCase() === "true";
  const oauth = new McpOAuthProvider({ env, fetchImpl });

  if (!oauth.enabled && !staticToken && !allowUnauthenticated) {
    throw new Error(
      "Set MCP_OAUTH_SECRET (for browser OAuth login) or MCP_AUTH_TOKEN (for static Bearer auth) in HTTP mode."
    );
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const origin = getPublicOrigin(req, env);

    // Health endpoint
    if (url.pathname === "/healthz" && req.method === "GET") {
      return sendJson(res, 200, {
        ok: true,
        server: SERVER_INFO.name,
        version: SERVER_INFO.version,
        oauth: oauth.enabled ? oauth.mode : false,
      });
    }

    // OAuth 2.1 Discovery & Endpoints (RFC 9728, RFC 8414, RFC 7591)
    if (oauth.enabled) {
      if (
        req.method === "GET" &&
        (url.pathname === "/.well-known/oauth-protected-resource" ||
          url.pathname === "/.well-known/oauth-protected-resource/mcp")
      ) {
        return sendJson(res, 200, oauth.protectedResourceMetadata(origin));
      }

      if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
        return sendJson(res, 200, oauth.authorizationServerMetadata(origin));
      }

      if (req.method === "POST" && url.pathname === "/oauth/register") {
        let raw;
        try {
          raw = await readRequestBody(req, 64 * 1024);
        } catch (err) {
          return sendJson(res, 413, { error: "invalid_request", error_description: err.message });
        }
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          return sendJson(res, 400, { error: "invalid_request", error_description: "Invalid JSON." });
        }
        const reg = oauth.registerClient(body);
        return sendJson(res, reg.status, reg.body);
      }

      if (req.method === "GET" && url.pathname === "/oauth/authorize") {
        const responseType = url.searchParams.get("response_type");
        const clientId = url.searchParams.get("client_id") || "";
        const redirectUri = url.searchParams.get("redirect_uri") || "";
        const state = url.searchParams.get("state") || "";
        const codeChallenge = url.searchParams.get("code_challenge") || "";
        const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "";
        const resource = url.searchParams.get("resource") || "";

        if (responseType !== "code") {
          return sendJson(res, 400, {
            error: "unsupported_response_type",
            error_description: "Only response_type=code is supported.",
          });
        }
        if (codeChallengeMethod !== "S256" || !codeChallenge) {
          return sendJson(res, 400, {
            error: "invalid_request",
            error_description: "PKCE with code_challenge_method=S256 is required.",
          });
        }

        const resolved = oauth.resolveClient(clientId, redirectUri);
        if (!resolved) {
          return sendJson(res, 400, {
            error: "invalid_client",
            error_description: "Invalid client_id or redirect_uri.",
          });
        }

        const csrf = oauth.signCsrf({
          clientId,
          clientName: resolved.name,
          redirectUri,
          state,
          codeChallenge,
          resource,
        });

        return sendHtml(
          res,
          200,
          oauth.renderLoginPage({ csrf, clientName: resolved.name }),
          redirectUri
        );
      }

      if (req.method === "POST" && url.pathname === "/oauth/authorize") {
        let raw;
        try {
          raw = await readRequestBody(req, 64 * 1024);
        } catch (err) {
          return sendHtml(res, 413, `<h1>Error</h1><p>${err.message}</p>`);
        }
        const formParams = new URLSearchParams(raw);
        const result = await oauth.verifyLoginSubmission(formParams, origin);
        if (!result.ok) {
          if (result.csrfData) {
            const freshCsrf = oauth.signCsrf(result.csrfData);
            return sendHtml(
              res,
              401,
              oauth.renderLoginPage({
                csrf: freshCsrf,
                clientName: result.csrfData.clientName || "MCP Client",
                errorMessage: result.error,
              }),
              result.csrfData.redirectUri
            );
          }
          return sendJson(res, result.status || 400, {
            error: "access_denied",
            error_description: result.error,
          });
        }
        return sendRedirect(res, result.redirectLocation);
      }

      if (req.method === "GET" && url.pathname === "/oauth/github/callback") {
        const result = await oauth.handleGithubCallback(url, origin);
        if (!result.ok) {
          return sendJson(res, result.status || 401, {
            error: "access_denied",
            error_description: result.error,
          });
        }
        return sendRedirect(res, result.redirectLocation);
      }

      if (req.method === "POST" && url.pathname === "/oauth/token") {
        let raw;
        try {
          raw = await readRequestBody(req, 64 * 1024);
        } catch (err) {
          return sendJson(res, 413, { error: "invalid_request", error_description: err.message });
        }
        let params;
        const ct = String(req.headers["content-type"] || "").toLowerCase();
        if (ct.includes("application/json")) {
          try {
            const obj = JSON.parse(raw);
            params = new URLSearchParams(
              Object.entries(obj).map(([k, v]) => [k, String(v ?? "")])
            );
          } catch {
            return sendJson(res, 400, { error: "invalid_request", error_description: "Invalid JSON." });
          }
        } else {
          params = new URLSearchParams(raw);
        }
        const exchanged = oauth.exchangeToken(params);
        return sendJson(res, exchanged.status, exchanged.body);
      }
    }

    // MCP Endpoint
    if (url.pathname !== "/mcp") {
      return sendJson(res, 404, { error: "Not found" });
    }

    let requestClient = client;
    let requestEnv = env;

    if (!allowUnauthenticated) {
      const oauthSession = oauth.enabled ? oauth.verifyAccessToken(req.headers.authorization) : null;
      const staticOk = staticToken && safeBearerEquals(req.headers.authorization, staticToken);

      if (!oauthSession && !staticOk) {
        const challenge = oauth.enabled
          ? `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`
          : 'Bearer realm="mijn-host-mcp"';
        res.setHeader("WWW-Authenticate", challenge);
        return sendJson(res, 401, { error: "Unauthorized" });
      }

      if (oauthSession) {
        if (oauthSession.apiKey) {
          requestClient = new MijnHostClient({
            apiKey: oauthSession.apiKey,
            baseUrl: env.MIJN_HOST_API_BASE_URL,
            userAgent: env.MIJN_HOST_USER_AGENT,
            fetchImpl,
          });
        }
        if (oauth.mode === "apikey" && oauthSession.allowOrders) {
          requestEnv = { ...env, MIJN_HOST_ALLOW_ORDERS: "true" };
        }
      }
    }

    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== "POST") {
      res.setHeader("Allow", "POST, DELETE");
      return sendJson(res, 405, { error: "Method not allowed" });
    }

    let raw;
    try {
      raw = await readRequestBody(req);
    } catch (err) {
      return sendJson(res, 413, makeError(null, -32600, err.message));
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, makeError(null, -32700, "Parse error"));
    }

    if (Array.isArray(parsed)) {
      const results = [];
      for (const item of parsed) {
        const out = await handleRpcMessage(item, { client: requestClient, env: requestEnv });
        if (out) results.push(out);
      }
      if (results.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      return sendJson(res, 200, results);
    }

    const out = await handleRpcMessage(parsed, { client: requestClient, env: requestEnv });
    if (!out) {
      res.writeHead(202);
      res.end();
      return;
    }
    return sendJson(res, 200, out);
  });
}

function startStdioServer() {
  const client = new MijnHostClient();
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      process.stdout.write(`${JSON.stringify(makeError(null, -32700, "Parse error"))}\n`);
      return;
    }

    const response = await handleRpcMessage(message, { client, env: process.env });
    if (response) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });

  rl.on("close", () => {
    process.exit(0);
  });
}

function startHttpServer() {
  const client = new MijnHostClient();
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 8787);
  const server = createHttpServer({ client, env: process.env });

  server.listen(port, host, () => {
    process.stderr.write(
      `mijn-host-mcp listening on http://${host}:${port}/mcp (health: /healthz)\n`
    );
  });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      server.close(() => process.exit(0));
    });
  }
}

// Run when executed directly as a CLI/MCP server
let isDirectExecution = false;
if (process.argv[1]) {
  try {
    isDirectExecution =
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    isDirectExecution = pathToFileURL(process.argv[1]).href === import.meta.url;
  }
}

if (isDirectExecution) {
  const useHttp =
    process.argv.includes("--http") ||
    String(process.env.MCP_TRANSPORT || "").toLowerCase() === "http";
  if (useHttp) {
    startHttpServer();
  } else {
    startStdioServer();
  }
}
