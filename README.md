# mijn-host-mcp

Zero-dependency **Model Context Protocol (MCP)** server for the **mijn.host API v2** (Node.js 18+, no `npm install` required).

Supports:
- **Local stdio** mode (desktop clients)
- **Remote Streamable HTTP (`--http` / Docker)** with full **MCP OAuth 2.1 (PKCE + Dynamic Client Registration)** browser login — works out of the box with **Claude.ai, Claude Desktop, Claude Code, Cursor, and T3 Code**.

## Features (20 tools)

### Read-Only
- `list_domains` — list all domains in your account
- `get_domain` — inspect a single domain
- `check_availability` — check 1–20 domains at once (with pricing/premium metadata)
- `get_auth_code` — retrieve EPP / transfer code
- `list_dns_records` — list DNS records for a domain
- `get_dns_zone` — export full BIND zonefile
- `get_dns_history` — inspect DNS audit logs
- `list_nameserver_profiles` — view saved nameserver profiles
- `list_dns_templates` — view saved DNS templates
- `list_orders` / `get_order` — track registrations and transfers

### DNS & Nameserver Management
- `add_dns_record` — add A/AAAA/CNAME/MX/TXT/CAA/SRV/NS/PTR/TLSA records *(auto-normalizes `@`, `www`, or bare FQDNs to trailing-dot format)*
- `update_dns_record` — update an existing DNS record
- `delete_dns_record` — remove a matching DNS record
- `replace_dns_zone` — import/overwrite full BIND zonefile *(requires `confirm: true`)*
- `update_domain_nameservers` — switch nameservers (explicit list or saved profile alias)
- `update_domain_dnssec` — set or remove DNSSEC keys (DS) at the registry *(requires `confirm: true`)*

### Domain Orders & Lifecycle (Safety-Gated)
- `order_domain` — register a new domain or transfer one in (`auth_code`), with automatic `Idempotency-Key`
  - **Safe by default:** runs an availability check + dry-run preview unless orders are allowed (the **"Allow billable domain orders"** box at sign-in, or `MIJN_HOST_ALLOW_ORDERS=true` on the server) **and** `confirm: true` is passed.
- `cancel_domain` — schedule cancellation *(requires **both** `MIJN_HOST_ALLOW_DESTRUCTIVE=true` **and** `confirm: true`)*
- `undo_cancel_domain` — reverse a scheduled cancellation

---

## Remote Deployment with Browser OAuth 2.1 Login (Recommended for `delta` / Server)

Set `MCP_OAUTH_SECRET` (`openssl rand -hex 32`) and `MCP_PUBLIC_URL` in `.env`, then pick your login mode:

### Login Modes
1. **`apikey` (default when `MIJN_HOST_API_KEY` is omitted — zero-secret server):**
   - On connect, your browser opens a login screen asking for your **mijn.host API key** (plus optional `MCP_LOGIN_PASSWORD`).
   - The key is verified live against mijn.host and sealed with **AES-256-GCM** inside your stateless OAuth access/refresh tokens — **never stored on disk**.
2. **`password`:**
   - Set `MIJN_HOST_API_KEY` + `MCP_LOGIN_PASSWORD` on the server; sign in with your password on the OAuth screen.
3. **`github`:**
   - Set `MIJN_HOST_API_KEY` + `GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET` + `GITHUB_ALLOWED_USERS=nheisterkamp`.
   - Callback URL in GitHub OAuth App: `https://<your-domain>/oauth/github/callback`.

```bash
cp .env.example .env
# Edit .env
docker compose up -d --build
```

Example Caddy reverse proxy config:

```caddyfile
mcp.nhsd.nl {
    reverse_proxy 127.0.0.1:8787
}
```

Then connect any MCP client directly to **`https://mcp.nhsd.nl/mcp`** — OAuth discovery (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`), Dynamic Client Registration (`/oauth/register`), PKCE `S256`, and refresh tokens are handled automatically.

---

## Local stdio Mode (Mac / Desktop)

```json
{
  "mcpServers": {
    "mijn-host": {
      "command": "node",
      "args": ["/path/to/mijn-host-mcp/index.mjs"],
      "env": {
        "MIJN_HOST_API_KEY": "your-api-key-here",
        "MIJN_HOST_ALLOW_ORDERS": "false",
        "MIJN_HOST_ALLOW_DESTRUCTIVE": "false"
      }
    }
  }
}
```

## Running Tests

```bash
npm test
```
