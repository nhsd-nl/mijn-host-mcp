#!/usr/bin/env node
import { timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import http from "node:http";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MijnHostClient } from "./client.mjs";
import { TOOLS, callTool } from "./tools.mjs";

const SERVER_INFO = {
  name: "mijn-host-mcp",
  version: "1.0.0",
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

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export function createHttpServer({ client, env = process.env } = {}) {
  const authToken = (env.MCP_AUTH_TOKEN || "").trim();
  const allowUnauthenticated =
    String(env.MCP_ALLOW_UNAUTHENTICATED || "").toLowerCase() === "true";

  if (!authToken && !allowUnauthenticated) {
    throw new Error(
      "MCP_AUTH_TOKEN is required in HTTP mode (or set MCP_ALLOW_UNAUTHENTICATED=true for trusted private networks only)."
    );
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");

    if (url.pathname === "/healthz" && req.method === "GET") {
      return sendJson(res, 200, {
        ok: true,
        server: SERVER_INFO.name,
        version: SERVER_INFO.version,
      });
    }

    if (url.pathname !== "/mcp") {
      return sendJson(res, 404, { error: "Not found" });
    }

    if (!allowUnauthenticated && !safeBearerEquals(req.headers.authorization, authToken)) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="mijn-host-mcp"');
      return sendJson(res, 401, { error: "Unauthorized" });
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
        const out = await handleRpcMessage(item, { client, env });
        if (out) results.push(out);
      }
      if (results.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      return sendJson(res, 200, results);
    }

    const out = await handleRpcMessage(parsed, { client, env });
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
