import { randomUUID } from "node:crypto";

export const DEFAULT_BASE_URL = "https://mijn.host/api/v2";
export const DEFAULT_USER_AGENT = "mijn-host-mcp/1.0.0";

/**
 * Normalizes a domain name (lowercase, trimmed, no trailing dot).
 */
export function normalizeDomain(domain) {
  if (typeof domain !== "string" || !domain.trim()) {
    throw new Error("Domain name is required.");
  }
  return domain.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Normalizes a DNS record name to an FQDN with a trailing dot, as expected by mijn.host API v2.
 * Examples for domain "example.nl":
 *   "@" or ""            -> "example.nl."
 *   "www"                -> "www.example.nl."
 *   "www.example.nl"     -> "www.example.nl."
 *   "www.example.nl."    -> "www.example.nl."
 *   "*"                  -> "*.example.nl."
 */
export function normalizeRecordName(name, domain) {
  const cleanDomain = normalizeDomain(domain);
  const raw = (name ?? "").trim().toLowerCase();

  if (!raw || raw === "@") {
    return `${cleanDomain}.`;
  }
  if (raw.endsWith(".")) {
    return raw;
  }
  if (raw === cleanDomain || raw.endsWith(`.${cleanDomain}`)) {
    return `${raw}.`;
  }
  return `${raw}.${cleanDomain}.`;
}

export class MijnHostApiError extends Error {
  constructor(message, { status, body, method, url } = {}) {
    super(message);
    this.name = "MijnHostApiError";
    this.status = status;
    this.body = body;
    this.method = method;
    this.url = url;
  }
}

export class MijnHostClient {
  constructor({
    apiKey = process.env.MIJN_HOST_API_KEY,
    baseUrl = process.env.MIJN_HOST_API_BASE_URL || DEFAULT_BASE_URL,
    userAgent = process.env.MIJN_HOST_USER_AGENT || DEFAULT_USER_AGENT,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.apiKey = apiKey?.trim() || "";
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.userAgent = userAgent;
    this.fetchImpl = fetchImpl;
  }

  requireApiKey() {
    if (!this.apiKey) {
      throw new Error(
        "MIJN_HOST_API_KEY is not set. Generate an API key in mijn.host (Mijn Account -> API) and pass it via environment variables."
      );
    }
  }

  async request(method, path, { body, query, idempotencyKey, extraHeaders } = {}) {
    this.requireApiKey();

    let url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== "") {
          params.set(key, String(value));
        }
      }
      const qs = params.toString();
      if (qs) {
        url += `?${qs}`;
      }
    }

    const headers = {
      Accept: "application/json",
      "User-Agent": this.userAgent,
      "API-Key": this.apiKey,
      ...extraHeaders,
    };

    if (idempotencyKey) {
      headers["Idempotency-Key"] = idempotencyKey;
    }

    const init = { method, headers };

    if (body !== undefined) {
      if (typeof body === "string") {
        headers["Content-Type"] = headers["Content-Type"] || "text/plain; charset=utf-8";
        init.body = body;
      } else {
        headers["Content-Type"] = headers["Content-Type"] || "application/json";
        init.body = JSON.stringify(body);
      }
    }

    const response = await this.fetchImpl(url, init);
    const rawText = await response.text();
    let parsed = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = rawText;
      }
    }

    if (!response.ok) {
      const detail =
        typeof parsed === "object" && parsed !== null
          ? parsed.status_description || parsed.message || JSON.stringify(parsed)
          : rawText || response.statusText;
      throw new MijnHostApiError(`mijn.host API ${method} ${path} failed (${response.status}): ${detail}`, {
        status: response.status,
        body: parsed,
        method,
        url,
      });
    }

    return parsed;
  }

  // MARK: - Domains

  listDomains() {
    return this.request("GET", "/domains");
  }

  getDomain(domain) {
    const d = normalizeDomain(domain);
    return this.request("GET", `/domains/${encodeURIComponent(d)}`);
  }

  getAuthCode(domain) {
    const d = normalizeDomain(domain);
    return this.request("GET", `/domains/${encodeURIComponent(d)}/auth-code`);
  }

  checkAvailability(domains) {
    const list = (Array.isArray(domains) ? domains : [domains]).map(normalizeDomain);
    if (list.length === 0) {
      throw new Error("Provide at least one domain to check.");
    }
    if (list.length === 1) {
      return this.request("GET", `/domains/availability/${encodeURIComponent(list[0])}`);
    }
    if (list.length > 20) {
      throw new Error("mijn.host allows checking at most 20 domains per request.");
    }
    return this.request("POST", "/domains/availability", { body: { domains: list } });
  }

  updateDomain(domain, payload) {
    const d = normalizeDomain(domain);
    return this.request("PUT", `/domains/${encodeURIComponent(d)}`, { body: payload });
  }

  orderDomain(payload, { waitSeconds, idempotencyKey } = {}) {
    const query = {};
    if (waitSeconds !== undefined) {
      query.wait = Math.min(60, Math.max(0, Math.floor(waitSeconds)));
    }
    return this.request("POST", "/domains/order", {
      body: payload,
      query,
      idempotencyKey: idempotencyKey || randomUUID(),
    });
  }

  cancelDomain(domain) {
    const d = normalizeDomain(domain);
    return this.request("POST", `/domains/${encodeURIComponent(d)}/cancel`);
  }

  undoCancelDomain(domain) {
    const d = normalizeDomain(domain);
    return this.request("DELETE", `/domains/${encodeURIComponent(d)}/cancel`);
  }

  // MARK: - Orders

  listOrders() {
    return this.request("GET", "/orders");
  }

  getOrder(orderId) {
    return this.request("GET", `/orders/${encodeURIComponent(String(orderId))}`);
  }

  // MARK: - Nameservers & Templates

  listNameserverProfiles() {
    return this.request("GET", "/domains/nameservers");
  }

  listDnsTemplates() {
    return this.request("GET", "/domains/dns-templates");
  }

  // MARK: - DNS

  listDnsRecords(domain) {
    const d = normalizeDomain(domain);
    return this.request("GET", `/domains/${encodeURIComponent(d)}/dns`);
  }

  getDnsHistory(domain) {
    const d = normalizeDomain(domain);
    return this.request("GET", `/domains/${encodeURIComponent(d)}/dns/history`);
  }

  getDnsZone(domain) {
    const d = normalizeDomain(domain);
    return this.request("GET", `/domains/${encodeURIComponent(d)}/dns/zone`);
  }

  replaceDnsZone(domain, zonefile) {
    const d = normalizeDomain(domain);
    return this.request("PUT", `/domains/${encodeURIComponent(d)}/dns/zone`, {
      body: { zone: zonefile },
    });
  }

  buildRecordPayload(domain, record) {
    const normalized = {
      type: String(record.type).trim().toUpperCase(),
      name: normalizeRecordName(record.name, domain),
      value: String(record.value),
    };
    if (record.ttl !== undefined && record.ttl !== null) {
      normalized.ttl = Number(record.ttl);
    }
    if (record.priority !== undefined && record.priority !== null) {
      normalized.priority = Number(record.priority);
    }
    return normalized;
  }

  addDnsRecord(domain, record) {
    const d = normalizeDomain(domain);
    return this.request("POST", `/domains/${encodeURIComponent(d)}/dns`, {
      body: { record: this.buildRecordPayload(d, record) },
    });
  }

  updateDnsRecord(domain, record) {
    const d = normalizeDomain(domain);
    return this.request("PATCH", `/domains/${encodeURIComponent(d)}/dns`, {
      body: { record: this.buildRecordPayload(d, record) },
    });
  }

  deleteDnsRecord(domain, record) {
    const d = normalizeDomain(domain);
    return this.request("DELETE", `/domains/${encodeURIComponent(d)}/dns`, {
      body: { record: this.buildRecordPayload(d, record) },
    });
  }
}
