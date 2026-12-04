import { normalizeDomain } from "./client.mjs";

const DNS_RECORD_TYPES = [
  "A",
  "AAAA",
  "CAA",
  "CNAME",
  "MX",
  "NS",
  "PTR",
  "SRV",
  "TLSA",
  "TXT",
];

function isEnvEnabled(name, env = process.env) {
  const value = String(env[name] ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

function formatJson(data) {
  return JSON.stringify(data, null, 2);
}

export const TOOLS = [
  // MARK: - Domain Read Tools
  {
    name: "list_domains",
    description: "List all domains registered in your mijn.host account.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_domain",
    description: "Get details for a single domain (status, renewal date, nameservers, tags).",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name, e.g. girafana.app" },
      },
      required: ["domain"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "check_availability",
    description:
      "Check availability and pricing for 1 to 20 domain names via mijn.host.",
    inputSchema: {
      type: "object",
      properties: {
        domains: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 20,
          description: "List of 1-20 domain names to check, e.g. [\"girafana.app\", \"giraffana.app\"]",
        },
      },
      required: ["domains"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_auth_code",
    description: "Retrieve the EPP / transfer authorization code for a domain at mijn.host.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name, e.g. example.nl" },
      },
      required: ["domain"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },

  // MARK: - DNS Read Tools
  {
    name: "list_dns_records",
    description: "List all DNS records for a domain managed by mijn.host DNS.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name, e.g. girafana.app" },
      },
      required: ["domain"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_dns_zone",
    description: "Fetch the full BIND-format DNS zonefile for a domain.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name, e.g. girafana.app" },
      },
      required: ["domain"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_dns_history",
    description: "View recent DNS change history / audit logs for a domain.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name, e.g. girafana.app" },
      },
      required: ["domain"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_nameserver_profiles",
    description: "List saved nameserver profiles in your mijn.host account.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_dns_templates",
    description: "List available DNS templates in your mijn.host account.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_orders",
    description: "List domain and product orders in your mijn.host account.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_order",
    description: "Check the status and details of a specific mijn.host order by ID.",
    inputSchema: {
      type: "object",
      properties: {
        order_id: {
          type: "string",
          description: "The order ID returned by order_domain or list_orders.",
        },
      },
      required: ["order_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },

  // MARK: - DNS & Nameserver Write Tools
  {
    name: "add_dns_record",
    description:
      "Add a DNS record to a domain at mijn.host. Record names like '@' or 'www' are automatically normalized to FQDN with trailing dot.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name, e.g. girafana.app" },
        type: { type: "string", enum: DNS_RECORD_TYPES, description: "DNS record type" },
        name: {
          type: "string",
          description: "Record host ('@' for apex, 'www', or FQDN 'www.girafana.app.')",
        },
        value: { type: "string", description: "Record target/value (IP, hostname, TXT string, etc.)" },
        ttl: { type: "integer", minimum: 60, description: "Optional TTL in seconds (e.g. 900 or 3600)" },
        priority: { type: "integer", minimum: 0, description: "Optional priority (for MX / SRV records)" },
      },
      required: ["domain", "type", "name", "value"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "update_dns_record",
    description:
      "Update an existing DNS record on a domain at mijn.host (PATCH /domains/{domain}/dns).",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name, e.g. girafana.app" },
        type: { type: "string", enum: DNS_RECORD_TYPES, description: "DNS record type" },
        name: {
          type: "string",
          description: "Record host ('@' for apex, 'www', or FQDN 'www.girafana.app.')",
        },
        value: { type: "string", description: "New record target/value" },
        ttl: { type: "integer", minimum: 60, description: "Optional TTL in seconds" },
        priority: { type: "integer", minimum: 0, description: "Optional priority (for MX / SRV)" },
      },
      required: ["domain", "type", "name", "value"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "delete_dns_record",
    description: "Delete a specific DNS record matching type, name, and value from a domain.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name, e.g. girafana.app" },
        type: { type: "string", enum: DNS_RECORD_TYPES, description: "DNS record type" },
        name: {
          type: "string",
          description: "Record host ('@' for apex, 'www', or FQDN 'www.girafana.app.')",
        },
        value: { type: "string", description: "Exact value of the record to delete" },
      },
      required: ["domain", "type", "name", "value"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "replace_dns_zone",
    description:
      "Overwrite a domain's entire DNS zone using a BIND zonefile. Requires confirm=true because existing records may be replaced.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name, e.g. girafana.app" },
        zonefile: { type: "string", description: "Full BIND-format zonefile contents" },
        confirm: {
          type: "boolean",
          description: "Must be true to execute the zone overwrite; otherwise returns a preview.",
        },
      },
      required: ["domain", "zonefile"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "update_domain_nameservers",
    description:
      "Update a domain's nameservers using either an explicit list of nameserver hostnames or a saved mijn.host nameserver profile alias.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name, e.g. girafana.app" },
        nameservers: {
          type: "array",
          items: { type: "string" },
          minItems: 2,
          description: "Explicit list of nameserver hostnames (e.g. Hetzner DNS nameservers)",
        },
        nameserver_profile: {
          type: "string",
          description: "Saved mijn.host nameserver profile alias (alternative to nameservers array)",
        },
      },
      required: ["domain"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },

  {
    name: "update_domain_dnssec",
    description:
      "Set or remove a domain's DNSSEC keys (DS) at the registry. enabled=false removes all keys; enabled=true sets a key and needs flags, alg, protocol and pubKey. Removing keys while the zone is signed, or setting a key the nameservers don't sign with, can break resolution for validating resolvers, so this requires confirm=true; otherwise it returns a preview.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name, e.g. girafana.app" },
        enabled: { type: "boolean", description: "false removes all DNSSEC keys at the registry; true sets the key below" },
        flags: { type: "integer", enum: [256, 257], description: "DNSKEY flags (257 = KSK)" },
        alg: { type: "integer", description: "DNSKEY algorithm number, e.g. 13 (ECDSAP256SHA256)" },
        protocol: { type: "integer", description: "DNSKEY protocol, always 3" },
        pubKey: { type: "string", description: "DNSKEY public key (base64)" },
        confirm: { type: "boolean", description: "Must be true to change the keys at the registry." },
      },
      required: ["domain", "enabled"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },

  // MARK: - Billable / Destructive Domain Lifecycle Tools
  {
    name: "order_domain",
    description:
      "Register a new domain or transfer an existing domain (provide auth_code for transfers). Safety guard: places a billable order only with confirm=true, and only when orders are allowed: the 'Allow billable domain orders' box was ticked at sign-in, or the server sets MIJN_HOST_ALLOW_ORDERS=true. Otherwise it runs an availability check and dry-run preview.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name to register or transfer, e.g. girafana.app" },
        auth_code: {
          type: "string",
          description: "EPP/transfer code. Omit to register a new domain; provide to transfer in.",
        },
        nameserver: {
          type: "string",
          description: "Optional nameserver profile alias (or 'retrieve' on transfer to keep current nameservers).",
        },
        nameservers: {
          type: "array",
          items: { type: "string" },
          description: "Optional explicit list of nameserver hostnames.",
        },
        period: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "Optional registration period in years (default determined by TLD, usually 1).",
        },
        wait_seconds: {
          type: "integer",
          minimum: 0,
          maximum: 60,
          description: "Optional seconds (0-60) to wait for initial order processing.",
        },
        idempotency_key: {
          type: "string",
          description: "Optional custom Idempotency-Key header to prevent duplicate orders on retry.",
        },
        confirm: {
          type: "boolean",
          description: "Must be true to place the real paid order (orders must also be allowed at sign-in or by MIJN_HOST_ALLOW_ORDERS=true).",
        },
      },
      required: ["domain"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "cancel_domain",
    description:
      "Schedule cancellation for a domain at mijn.host. Safety guard: requires confirm=true AND env MIJN_HOST_ALLOW_DESTRUCTIVE=true.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name to cancel" },
        confirm: {
          type: "boolean",
          description: "Must be true (along with MIJN_HOST_ALLOW_DESTRUCTIVE=true) to cancel.",
        },
      },
      required: ["domain"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "undo_cancel_domain",
    description: "Reverse a scheduled domain cancellation at mijn.host.",
    inputSchema: {
      type: "object",
      properties: {
        domain: { type: "string", description: "Domain name to un-cancel" },
      },
      required: ["domain"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
];

export async function callTool(name, args = {}, client, env = process.env) {
  switch (name) {
    case "list_domains":
      return formatJson(await client.listDomains());

    case "get_domain":
      return formatJson(await client.getDomain(args.domain));

    case "check_availability":
      return formatJson(await client.checkAvailability(args.domains));

    case "get_auth_code":
      return formatJson(await client.getAuthCode(args.domain));

    case "list_dns_records":
      return formatJson(await client.listDnsRecords(args.domain));

    case "get_dns_zone":
      return formatJson(await client.getDnsZone(args.domain));

    case "get_dns_history":
      return formatJson(await client.getDnsHistory(args.domain));

    case "list_nameserver_profiles":
      return formatJson(await client.listNameserverProfiles());

    case "list_dns_templates":
      return formatJson(await client.listDnsTemplates());

    case "list_orders":
      return formatJson(await client.listOrders());

    case "get_order":
      return formatJson(await client.getOrder(args.order_id));

    case "add_dns_record":
      return formatJson(await client.addDnsRecord(args.domain, args));

    case "update_dns_record":
      return formatJson(await client.updateDnsRecord(args.domain, args));

    case "delete_dns_record":
      return formatJson(await client.deleteDnsRecord(args.domain, args));

    case "replace_dns_zone": {
      const domain = normalizeDomain(args.domain);
      if (args.confirm !== true) {
        return formatJson({
          status: "preview_only",
          message:
            "Zone overwrite not executed. Re-run with confirm=true to overwrite the entire DNS zone.",
          domain,
          zonefile_bytes: Buffer.byteLength(String(args.zonefile || ""), "utf8"),
        });
      }
      return formatJson(await client.replaceDnsZone(domain, args.zonefile));
    }

    case "update_domain_dnssec": {
      const domain = normalizeDomain(args.domain);
      let dnssec;
      if (args.enabled === false) {
        dnssec = { enabled: false };
      } else {
        for (const k of ["flags", "alg", "protocol", "pubKey"]) {
          if (args[k] === undefined || args[k] === "") {
            throw new Error(`enabled=true needs '${k}'.`);
          }
        }
        dnssec = {
          enabled: true,
          flags: args.flags,
          alg: args.alg,
          protocol: args.protocol,
          pubKey: args.pubKey,
        };
      }
      if (args.confirm !== true) {
        return formatJson({
          status: "preview_only",
          message: "DNSSEC not changed. Re-run with confirm=true to send this to the registry.",
          domain,
          would_send_payload: { dnssec },
        });
      }
      return formatJson(await client.updateDomain(domain, { dnssec }));
    }

    case "update_domain_nameservers": {
      const domain = normalizeDomain(args.domain);
      const payload = {};
      if (args.nameserver_profile) {
        payload.nameserver = args.nameserver_profile;
      } else if (Array.isArray(args.nameservers) && args.nameservers.length >= 2) {
        payload.nameservers = args.nameservers;
      } else {
        throw new Error(
          "Provide either 'nameserver_profile' or at least 2 entries in 'nameservers'."
        );
      }
      return formatJson(await client.updateDomain(domain, payload));
    }

    case "order_domain": {
      const domain = normalizeDomain(args.domain);
      const payload = { domain, type: args.auth_code ? "transfer" : "register" };
      if (args.auth_code) payload.transfer_code = args.auth_code;
      if (args.nameserver) payload.nameserver = args.nameserver;
      if (Array.isArray(args.nameservers) && args.nameservers.length > 0) {
        payload.nameservers = args.nameservers;
      }
      if (args.period !== undefined) payload.period = args.period;

      const ordersAllowed = isEnvEnabled("MIJN_HOST_ALLOW_ORDERS", env);
      if (!ordersAllowed || args.confirm !== true) {
        let availability = null;
        try {
          availability = await client.checkAvailability([domain]);
        } catch (err) {
          availability = { error: err.message };
        }
        return formatJson({
          status: "dry_run",
          action: args.auth_code ? "transfer" : "register",
          blocked_reason: !ordersAllowed
            ? "Orders are not allowed in this session. Sign in again and tick 'Allow billable domain orders' (or set MIJN_HOST_ALLOW_ORDERS=true on the server), then pass confirm=true."
            : "Pass confirm=true to place the real billable order.",
          would_send_payload: payload,
          availability,
        });
      }

      return formatJson(
        await client.orderDomain(payload, {
          waitSeconds: args.wait_seconds,
          idempotencyKey: args.idempotency_key,
        })
      );
    }

    case "cancel_domain": {
      const domain = normalizeDomain(args.domain);
      const destructiveAllowed = isEnvEnabled("MIJN_HOST_ALLOW_DESTRUCTIVE", env);
      if (!destructiveAllowed || args.confirm !== true) {
        return formatJson({
          status: "dry_run",
          blocked_reason: !destructiveAllowed
            ? "MIJN_HOST_ALLOW_DESTRUCTIVE is not set to 'true'. Set MIJN_HOST_ALLOW_DESTRUCTIVE=true and pass confirm=true to cancel domains."
            : "Pass confirm=true to execute domain cancellation.",
          domain,
        });
      }
      return formatJson(await client.cancelDomain(domain));
    }

    case "undo_cancel_domain":
      return formatJson(await client.undoCancelDomain(args.domain));

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
