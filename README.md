# mijn-host-mcp

Zero-dependency **Model Context Protocol (MCP)** server for the **mijn.host API v2** (Node.js 18+, no `npm install` required).

Supports **both** local **stdio** mode and remote **Streamable HTTP** (`--http` / Docker) with Bearer-token authentication.

## Features (19 tools)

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

### Domain Orders & Lifecycle (Safety-Gated)
- `order_domain` — register a new domain or transfer one in (`auth_code`), with automatic `Idempotency-Key`
  - **Safe by default:** runs an availability check + dry-run preview unless **both** `MIJN_HOST_ALLOW_ORDERS=true` **and** `confirm: true` are set.
- `cancel_domain` — schedule cancellation *(requires **both** `MIJN_HOST_ALLOW_DESTRUCTIVE=true` **and** `confirm: true`)*
- `undo_cancel_domain` — reverse a scheduled cancellation

---

## Mode 1: Local stdio (Mac / Desktop)

1. Generate an API key in your mijn.host dashboard: **Mijn Account → API**.
2. Add to your MCP client (Claude Desktop, Cursor, Claude Code, or T3 Code):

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

## Mode 2: Remote Streamable HTTP (Docker / Server)

Ideal for hosting on your own server (e.g. behind Caddy / Tailscale):

```bash
cp .env.example .env
# Fill in MIJN_HOST_API_KEY and MCP_AUTH_TOKEN (openssl rand -hex 32)
docker compose up -d --build
```

Endpoints:
- `POST /mcp` — Streamable HTTP MCP endpoint (`Authorization: Bearer <MCP_AUTH_TOKEN>`)
- `GET /healthz` — unauthenticated health check (`{"ok":true,...}`)

Example Caddy reverse proxy snippet:

```caddyfile
mcp.nhsd.nl {
    reverse_proxy 127.0.0.1:8787
}
```

---

## Environment Variables

| Variable | Required | Default | Purpose |
|---|:---:|---|---|
| `MIJN_HOST_API_KEY` | Yes | — | API key from mijn.host (`Mijn Account -> API`) |
| `MCP_TRANSPORT` | No | `stdio` | Set `http` (or pass `--http`) for Streamable HTTP mode |
| `MCP_AUTH_TOKEN` | HTTP only | — | Bearer token required on `/mcp` in HTTP mode |
| `HOST` / `PORT` | No | `127.0.0.1` / `8787` | HTTP bind host and port |
| `MIJN_HOST_ALLOW_ORDERS` | No | `false` | Set `true` to allow real billable `order_domain` calls |
| `MIJN_HOST_ALLOW_DESTRUCTIVE` | No | `false` | Set `true` to allow `cancel_domain` |
| `MIJN_HOST_API_BASE_URL` | No | `https://mijn.host/api/v2` | Override API base URL |
| `MIJN_HOST_USER_AGENT` | No | `mijn-host-mcp/1.0.0` | Custom `User-Agent` header |

## Running Tests

```bash
npm test
```
