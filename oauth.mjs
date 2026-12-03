import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { MijnHostClient } from "./client.mjs";

const ACCESS_TOKEN_TTL_SEC = 3600; // 1 hour
const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 3600; // 30 days
const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CSRF_TTL_SEC = 10 * 60; // 10 minutes

function b64urlEncode(buf) {
  return Buffer.from(buf).toString("base64url");
}

function b64urlDecode(str) {
  return Buffer.from(str, "base64url");
}

function sha256Hex(str) {
  return createHash("sha256").update(str, "utf8").digest("hex");
}

function sha256B64url(str) {
  return createHash("sha256").update(str, "utf8").digest("base64url");
}

function safeEqualString(a, b) {
  const ha = createHash("sha256").update(String(a ?? ""), "utf8").digest();
  const hb = createHash("sha256").update(String(b ?? ""), "utf8").digest();
  return timingSafeEqual(ha, hb);
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function isValidRedirectUri(uri) {
  try {
    const u = new URL(uri);
    if (u.protocol === "https:") return true;
    if (
      u.protocol === "http:" &&
      (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function getPublicOrigin(req, env = process.env) {
  if (env.MCP_PUBLIC_URL && env.MCP_PUBLIC_URL.trim()) {
    return env.MCP_PUBLIC_URL.trim().replace(/\/+$/, "");
  }
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim();
  const forwardedHost = String(req.headers["x-forwarded-host"] || "")
    .split(",")[0]
    .trim();
  const proto = forwardedProto || "http";
  const host = forwardedHost || req.headers.host || "127.0.0.1:8787";
  return `${proto}://${host}`;
}

export class McpOAuthProvider {
  constructor({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
    this.env = env;
    this.fetchImpl = fetchImpl;

    const secret = (env.MCP_OAUTH_SECRET || "").trim();
    this.enabled = Boolean(secret);
    if (!this.enabled) return;

    this.encKey = Buffer.from(
      hkdfSync("sha256", secret, "mijn-host-mcp-enc-v1", "aes-256-gcm", 32)
    );
    this.macKey = Buffer.from(
      hkdfSync("sha256", secret, "mijn-host-mcp-mac-v1", "hmac-sha256", 32)
    );

    this.serverApiKey = (env.MIJN_HOST_API_KEY || "").trim();
    this.loginPassword = (env.MCP_LOGIN_PASSWORD || "").trim();
    this.githubClientId = (env.GITHUB_CLIENT_ID || "").trim();
    this.githubClientSecret = (env.GITHUB_CLIENT_SECRET || "").trim();
    this.githubAllowedUsers = new Set(
      String(env.GITHUB_ALLOWED_USERS || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );

    const explicitMode = String(env.MCP_OAUTH_MODE || "").trim().toLowerCase();
    if (explicitMode) {
      this.mode = explicitMode;
    } else if (this.githubClientId && this.githubClientSecret && this.serverApiKey) {
      this.mode = "github";
    } else if (this.serverApiKey && this.loginPassword) {
      this.mode = "password";
    } else {
      // Zero-secret server mode: user authenticates with their own mijn.host API key at login!
      this.mode = "apikey";
    }

    if (this.mode === "password" && (!this.serverApiKey || !this.loginPassword)) {
      throw new Error(
        "MCP_OAUTH_MODE=password requires both MIJN_HOST_API_KEY and MCP_LOGIN_PASSWORD."
      );
    }
    if (
      this.mode === "github" &&
      (!this.serverApiKey ||
        !this.githubClientId ||
        !this.githubClientSecret ||
        this.githubAllowedUsers.size === 0)
    ) {
      throw new Error(
        "MCP_OAUTH_MODE=github requires MIJN_HOST_API_KEY, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, and GITHUB_ALLOWED_USERS."
      );
    }

    // Short-lived in-memory stores (auth codes & GitHub state nonces)
    this.authCodes = new Map();
    this.githubStates = new Map();
    this.registeredClients = new Map();
  }

  // MARK: - Authenticated Encryption (AES-256-GCM) for Stateless Tokens

  sealToken(prefix, payload) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encKey, iv);
    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${prefix}${b64urlEncode(Buffer.concat([iv, tag, ciphertext]))}`;
  }

  unsealToken(prefix, token) {
    if (typeof token !== "string" || !token.startsWith(prefix)) {
      return null;
    }
    try {
      const raw = b64urlDecode(token.slice(prefix.length));
      if (raw.length < 28) return null;
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const ciphertext = raw.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", this.encKey, iv);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return JSON.parse(plaintext.toString("utf8"));
    } catch {
      return null;
    }
  }

  signCsrf(params) {
    const exp = Math.floor(Date.now() / 1000) + CSRF_TTL_SEC;
    const payload = b64urlEncode(JSON.stringify({ ...params, exp }));
    const sig = createHmac("sha256", this.macKey).update(payload).digest("base64url");
    return `${payload}.${sig}`;
  }

  verifyCsrf(token) {
    if (typeof token !== "string" || !token.includes(".")) return null;
    const [payload, sig] = token.split(".");
    const expected = createHmac("sha256", this.macKey).update(payload).digest("base64url");
    if (!safeEqualString(sig, expected)) return null;
    try {
      const data = JSON.parse(b64urlDecode(payload).toString("utf8"));
      if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
      return data;
    } catch {
      return null;
    }
  }

  // MARK: - Token Verification for /mcp

  verifyAccessToken(authHeader) {
    if (!this.enabled || !authHeader) return null;
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match) return null;
    const payload = this.unsealToken("mh_at_", match[1]);
    if (!payload || payload.typ !== "access") return null;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  }

  // MARK: - Metadata (RFC 9728 & RFC 8414)

  protectedResourceMetadata(origin) {
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["domains:read", "dns:write", "orders:write"],
    };
  }

  authorizationServerMetadata(origin) {
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      scopes_supported: ["domains:read", "dns:write", "orders:write"],
    };
  }

  // MARK: - Dynamic Client Registration (RFC 7591)

  registerClient(body) {
    const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
    if (redirectUris.length === 0 || !redirectUris.every(isValidRedirectUri)) {
      return {
        status: 400,
        body: {
          error: "invalid_redirect_uri",
          error_description:
            "Provide at least one valid https:// or http://localhost redirect_uri.",
        },
      };
    }

    const clientName = String(body?.client_name || "MCP Client").slice(0, 120);
    // Stateless signed client_id so clients keep working across container restarts
    const clientPayload = {
      name: clientName,
      uris: redirectUris,
      iat: Math.floor(Date.now() / 1000),
    };
    const clientId = this.sealToken("mh_cid_", clientPayload);
    this.registeredClients.set(clientId, clientPayload);

    return {
      status: 201,
      body: {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    };
  }

  resolveClient(clientId, redirectUri) {
    if (!redirectUri || !isValidRedirectUri(redirectUri)) return null;
    const registered =
      this.registeredClients.get(clientId) || this.unsealToken("mh_cid_", clientId);
    if (registered) {
      if (!Array.isArray(registered.uris) || !registered.uris.includes(redirectUri)) {
        return null;
      }
      return registered;
    }
    // Also allow pre-configured public MCP clients using a URL client_id with valid redirect_uri
    if (typeof clientId === "string" && clientId.trim().length > 0) {
      return { name: clientId.slice(0, 120), uris: [redirectUri] };
    }
    return null;
  }

  // MARK: - Authorization Code Issuance & Exchange

  issueAuthCode({ clientId, redirectUri, codeChallenge, resource, sessionData }) {
    const now = Date.now();
    // Sweep expired codes
    for (const [k, v] of this.authCodes.entries()) {
      if (v.expiresAt <= now) this.authCodes.delete(k);
    }

    const code = b64urlEncode(randomBytes(32));
    this.authCodes.set(code, {
      clientId,
      redirectUri,
      codeChallenge,
      resource: resource || null,
      sessionData,
      expiresAt: now + AUTH_CODE_TTL_MS,
    });
    return code;
  }

  issueTokens(sessionData, clientId) {
    const now = Math.floor(Date.now() / 1000);
    const accessPayload = {
      typ: "access",
      client_id: clientId,
      sub: sessionData.sub,
      apiKey: sessionData.apiKey || null,
      allowOrders: Boolean(sessionData.allowOrders),
      allowDestructive: Boolean(sessionData.allowDestructive),
      iat: now,
      exp: now + ACCESS_TOKEN_TTL_SEC,
    };
    const refreshPayload = {
      ...accessPayload,
      typ: "refresh",
      exp: now + REFRESH_TOKEN_TTL_SEC,
    };
    return {
      access_token: this.sealToken("mh_at_", accessPayload),
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: this.sealToken("mh_rt_", refreshPayload),
      scope: "domains:read dns:write",
    };
  }

  exchangeToken(params) {
    const grantType = params.get("grant_type");

    if (grantType === "authorization_code") {
      const code = params.get("code") || "";
      const redirectUri = params.get("redirect_uri") || "";
      const codeVerifier = params.get("code_verifier") || "";
      const clientId = params.get("client_id") || "";

      const entry = this.authCodes.get(code);
      if (!entry) {
        return { status: 400, body: { error: "invalid_grant", error_description: "Invalid or expired code." } };
      }
      this.authCodes.delete(code); // single-use

      if (entry.expiresAt <= Date.now()) {
        return { status: 400, body: { error: "invalid_grant", error_description: "Authorization code expired." } };
      }
      if (entry.redirectUri !== redirectUri) {
        return { status: 400, body: { error: "invalid_grant", error_description: "redirect_uri mismatch." } };
      }
      if (clientId && entry.clientId !== clientId) {
        return { status: 400, body: { error: "invalid_grant", error_description: "client_id mismatch." } };
      }
      if (!codeVerifier) {
        return { status: 400, body: { error: "invalid_grant", error_description: "Missing code_verifier." } };
      }
      const computedChallenge = sha256B64url(codeVerifier);
      if (!safeEqualString(computedChallenge, entry.codeChallenge)) {
        return { status: 400, body: { error: "invalid_grant", error_description: "PKCE verification failed." } };
      }

      return { status: 200, body: this.issueTokens(entry.sessionData, entry.clientId) };
    }

    if (grantType === "refresh_token") {
      const refreshToken = params.get("refresh_token") || "";
      const payload = this.unsealToken("mh_rt_", refreshToken);
      if (!payload || payload.typ !== "refresh" || payload.exp < Math.floor(Date.now() / 1000)) {
        return { status: 400, body: { error: "invalid_grant", error_description: "Invalid or expired refresh_token." } };
      }
      return { status: 200, body: this.issueTokens(payload, payload.client_id) };
    }

    return {
      status: 400,
      body: { error: "unsupported_grant_type", error_description: `Unsupported grant_type: ${grantType}` },
    };
  }

  // MARK: - Login UI & Authentication Handlers

  renderLoginPage({ csrf, clientName, errorMessage }) {
    const isApiKeyMode = this.mode === "apikey";
    const isGithubMode = this.mode === "github";
    const requirePasswordToo = isApiKeyMode && Boolean(this.loginPassword);

    const errorBanner = errorMessage
      ? `<div class="err">${escapeHtml(errorMessage)}</div>`
      : "";

    const bodyForm = isGithubMode
      ? `<form method="POST" action="/oauth/authorize">
          <input type="hidden" name="csrf" value="${escapeHtml(csrf)}" />
          <input type="hidden" name="action" value="github" />
          <p class="desc">Sign in with your authorized GitHub account to connect <strong>${escapeHtml(clientName)}</strong> to mijn.host.</p>
          <button type="submit">Continue with GitHub</button>
        </form>`
      : `<form method="POST" action="/oauth/authorize">
          <input type="hidden" name="csrf" value="${escapeHtml(csrf)}" />
          ${
            isApiKeyMode
              ? `<label>mijn.host API Key
                  <input type="password" name="api_key" required autocomplete="off" placeholder="Mijn Account -> API" />
                </label>
                <p class="hint">Verified live against mijn.host and encrypted inside your session token (never stored on disk).</p>`
              : ""
          }
          ${
            this.mode === "password" || requirePasswordToo
              ? `<label>Server Password
                  <input type="password" name="password" required autocomplete="current-password" />
                </label>`
              : ""
          }
          <label class="chk">
            <input type="checkbox" name="allow_orders" value="1" />
            <span>Allow billable domain orders in this session</span>
          </label>
          <button type="submit">Authorize ${escapeHtml(clientName)}</button>
        </form>`;

    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in — mijn-host-mcp</title>
  <style>
    :root { color-scheme: dark; }
    body { margin:0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background:#0b0f17; color:#e5e7eb; display:grid; place-items:center; min-height:100vh; padding:20px; }
    .card { width:100%; max-width:420px; background:#111827; border:1px solid #1f2937; border-radius:14px; padding:28px; box-shadow:0 20px 50px rgba(0,0,0,.45); }
    h1 { margin:0 0 6px; font-size:20px; }
    .sub { margin:0 0 20px; color:#9ca3af; font-size:13px; }
    .desc { color:#d1d5db; font-size:14px; line-height:1.5; margin:0 0 18px; }
    label { display:block; font-size:13px; font-weight:600; margin-bottom:14px; color:#d1d5db; }
    input[type="password"] { display:block; width:100%; box-sizing:border-box; margin-top:6px; padding:10px 12px; border-radius:8px; border:1px solid #374151; background:#0b0f17; color:#f9fafb; font-size:14px; }
    .hint { margin:-8px 0 14px; font-size:12px; color:#9ca3af; }
    .chk { display:flex; align-items:center; gap:8px; font-weight:400; font-size:13px; margin:14px 0 18px; cursor:pointer; }
    button { width:100%; padding:11px 16px; border:0; border-radius:8px; background:#f97316; color:#0b0f17; font-weight:700; font-size:14px; cursor:pointer; }
    button:hover { background:#fb923c; }
    .err { background:#450a0a; border:1px solid #991b1b; color:#fecaca; padding:10px 12px; border-radius:8px; font-size:13px; margin-bottom:16px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>mijn-host MCP</h1>
    <p class="sub">Authorize <strong>${escapeHtml(clientName)}</strong></p>
    ${errorBanner}
    ${bodyForm}
  </div>
</body>
</html>`;
  }

  async verifyLoginSubmission(formParams, origin) {
    const csrfData = this.verifyCsrf(formParams.get("csrf") || "");
    if (!csrfData) {
      return { ok: false, status: 400, error: "Login session expired. Please restart authorization." };
    }

    if (this.mode === "github") {
      const ghState = b64urlEncode(randomBytes(24));
      this.githubStates.set(ghState, {
        ...csrfData,
        expiresAt: Date.now() + AUTH_CODE_TTL_MS,
      });
      const redirect = new URL("https://github.com/login/oauth/authorize");
      redirect.searchParams.set("client_id", this.githubClientId);
      redirect.searchParams.set("redirect_uri", `${origin}/oauth/github/callback`);
      redirect.searchParams.set("scope", "read:user");
      redirect.searchParams.set("state", ghState);
      return { ok: true, redirectLocation: redirect.toString() };
    }

    if (this.mode === "password" || (this.mode === "apikey" && this.loginPassword)) {
      const submittedPassword = formParams.get("password") || "";
      if (!safeEqualString(submittedPassword, this.loginPassword)) {
        return { ok: false, csrfData, error: "Invalid password." };
      }
    }

    let apiKeyToSeal = null;
    let sub = "owner";

    if (this.mode === "apikey") {
      const submittedKey = (formParams.get("api_key") || "").trim();
      if (!submittedKey) {
        return { ok: false, csrfData, error: "Please enter your mijn.host API key." };
      }
      // Verify the key live against mijn.host before issuing tokens
      const probeClient = new MijnHostClient({
        apiKey: submittedKey,
        baseUrl: this.env.MIJN_HOST_API_BASE_URL,
        fetchImpl: this.fetchImpl,
      });
      try {
        await probeClient.listDomains();
      } catch (err) {
        return {
          ok: false,
          csrfData,
          error: `mijn.host rejected that API key: ${err.message}`,
        };
      }
      apiKeyToSeal = submittedKey;
      sub = `apikey:${sha256Hex(submittedKey).slice(0, 12)}`;
    }

    const allowOrders = formParams.get("allow_orders") === "1";
    const code = this.issueAuthCode({
      clientId: csrfData.clientId,
      redirectUri: csrfData.redirectUri,
      codeChallenge: csrfData.codeChallenge,
      resource: csrfData.resource,
      sessionData: {
        sub,
        apiKey: apiKeyToSeal,
        allowOrders,
        allowDestructive: false,
      },
    });

    const redirect = new URL(csrfData.redirectUri);
    redirect.searchParams.set("code", code);
    if (csrfData.state) redirect.searchParams.set("state", csrfData.state);
    return { ok: true, redirectLocation: redirect.toString() };
  }

  async handleGithubCallback(url, origin) {
    const ghCode = url.searchParams.get("code") || "";
    const ghState = url.searchParams.get("state") || "";
    const entry = this.githubStates.get(ghState);
    if (!entry || entry.expiresAt <= Date.now()) {
      return { ok: false, status: 400, error: "Expired or invalid GitHub OAuth state." };
    }
    this.githubStates.delete(ghState);

    const tokenRes = await this.fetchImpl("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: this.githubClientId,
        client_secret: this.githubClientSecret,
        code: ghCode,
        redirect_uri: `${origin}/oauth/github/callback`,
      }),
    });
    const tokenJson = await tokenRes.json();
    if (!tokenJson.access_token) {
      return { ok: false, status: 401, error: "GitHub token exchange failed." };
    }

    const userRes = await this.fetchImpl("https://api.github.com/user", {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${tokenJson.access_token}`,
        "User-Agent": "mijn-host-mcp/1.0.0",
      },
    });
    const userJson = await userRes.json();
    const login = String(userJson.login || "").toLowerCase();
    if (!login || !this.githubAllowedUsers.has(login)) {
      return {
        ok: false,
        status: 403,
        error: `GitHub user '${login || "unknown"}' is not in GITHUB_ALLOWED_USERS.`,
      };
    }

    const code = this.issueAuthCode({
      clientId: entry.clientId,
      redirectUri: entry.redirectUri,
      codeChallenge: entry.codeChallenge,
      resource: entry.resource,
      sessionData: {
        sub: `github:${login}`,
        apiKey: null,
        allowOrders: false,
        allowDestructive: false,
      },
    });

    const redirect = new URL(entry.redirectUri);
    redirect.searchParams.set("code", code);
    if (entry.state) redirect.searchParams.set("state", entry.state);
    return { ok: true, redirectLocation: redirect.toString() };
  }
}
