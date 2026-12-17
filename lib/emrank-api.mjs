export const DEFAULT_ORIGIN = "https://emrank.tech";
export const SESSION_COOKIE_NAME = "__Host-gateway_session";
export const CSRF_HEADER_NAME = "X-Gateway-CSRF";
export const CSRF_HEADER_VALUE = "1";
export const TOKENS_PER_M_TOKEN = 1_000_000;

export const ENDPOINTS = {
  // Public Gateway API (/v1)
  GATEWAY_MODELS: "/v1/models",
  EMBEDDINGS: "/v1/embeddings",
  RERANK: "/v1/rerank",
  DECISIONS: "/v1/decisions",
  // Console / Account API (/api)
  SESSION: "/api/auth/session",
  ACCOUNT: "/api/account",
  CHECK_INS: "/api/account/check-ins",
  CATALOG_MODELS: "/api/catalog/models?page=0",
  ANNOUNCEMENTS: "/api/announcements?page=0",
  ACCESS_KEYS: "/api/access-keys",
  ACCESS_KEY_SECRETS: "/api/access-keys/secrets",
  ACCESS_KEY_BATCH_DELETE: "/api/access-keys/batch-delete",
  REDEEM: "/api/user/topup",
};

export function normalizeOrigin(rawOrigin) {
  const trimmed = (rawOrigin || DEFAULT_ORIGIN).trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_ORIGIN;
  if (!/^https?:\/\//i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

export function normalizeSessionCookie(rawCookie) {
  const trimmed = (rawCookie || "").trim();
  if (!trimmed) return "";

  const prefix = `${SESSION_COOKIE_NAME}=`;
  if (trimmed.includes("=")) {
    const stripped = trimmed.replace(/^cookie\s*:\s*/i, "").trim();
    const parts = stripped
      .split(";")
      .map((p) => p.trim())
      .filter(Boolean);
    const matched = parts.find((p) => p.startsWith(prefix));
    if (matched) {
      return matched;
    }
  }

  return `${prefix}${trimmed}`;
}

/**
 * Format atomic token count into a concise human-readable string.
 * EMRank stores atomic tokens where 1 M Token = 1,000,000 atomic tokens.
 */
export function formatTokenQuota(atomicTokens) {
  const numeric = Number(atomicTokens);
  if (!Number.isFinite(numeric)) {
    return { mTokens: 0, text: "未知" };
  }
  const mTokens = numeric / TOKENS_PER_M_TOKEN;
  if (Math.abs(mTokens) >= 0.01 || numeric === 0) {
    return {
      mTokens: Number(mTokens.toFixed(4)),
      text: `${mTokens.toFixed(2)} M Tokens`,
    };
  }
  return {
    mTokens: Number(mTokens.toFixed(6)),
    text: `${Math.round(numeric).toLocaleString("en-US")} Tokens`,
  };
}

/**
 * Format check-in reward value.
 * EMRank's `/api/account/check-ins` returns `record.reward` as atomic tokens
 * (integer string/number, e.g. 1000000 = 1.00 M Tokens). Also handles already-scaled decimals.
 */
export function formatReward(reward) {
  if (reward === undefined || reward === null || reward === "") {
    return undefined;
  }
  const str = String(reward).trim();
  if (!str) return undefined;
  if (/token/i.test(str)) return str;

  if (/^\d+$/.test(str)) {
    const count = Number(str);
    if (Number.isFinite(count) && count >= 1_000) {
      return formatTokenQuota(count).text;
    }
  }

  return `${str} M Tokens`;
}

const CLOUDFLARE_MARKER_RE = /just a moment|attention required|cdn-cgi\/challenge-platform|cf-turnstile|cf_chl_/i;

function isCloudflareResponse(res, text = "") {
  if (res?.headers?.get?.("cf-mitigated")) return true;
  return CLOUDFLARE_MARKER_RE.test(text);
}

async function extractError(res) {
  let code;
  let message = `HTTP ${res.status}`;
  try {
    const text = await res.text();
    if (text) {
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error?.message) {
          message = String(parsed.error.message);
          code = parsed.error.code ? String(parsed.error.code) : undefined;
        } else if (parsed?.message) {
          message = String(parsed.message);
        } else {
          message = text.slice(0, 300);
        }
      } catch {
        if ((res.status === 403 || res.status === 503) && isCloudflareResponse(res, text)) {
          code = "CLOUDFLARE_CHALLENGE";
          message = "EMRank 返回了 Cloudflare 验证页（非账号凭据失效）：请检查 Magpie 代理出口或稍后重试。";
        } else if (/^\s*</.test(text)) {
          const stripped = text
            .slice(0, 8192)
            .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
            .replace(/<[^>]*>/g, " ")
            .replace(/\s+/g, " ")
            .trim();
          message = stripped ? `HTTP ${res.status}：${stripped.slice(0, 200)}` : `HTTP ${res.status}`;
        } else {
          message = text.slice(0, 300);
        }
      }
    }
  } catch {
    // ignore body read errors
  }
  return { status: res.status, code, message };
}

export class EmrankApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "EmrankApiError";
    this.status = status;
    this.code = code;
  }
}

export async function consoleRequest(origin, sessionCookie, path, options = {}) {
  const method = (options.method || "GET").toUpperCase();
  const cookieHeader = normalizeSessionCookie(sessionCookie);
  if (!cookieHeader) {
    throw new EmrankApiError("缺少 __Host-gateway_session Cookie", 401, "MISSING_COOKIE");
  }

  const headers = new Headers(options.headers || {});
  headers.set("Cookie", cookieHeader);
  headers.set("Accept", "application/json");

  const isSafeMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
  if (!isSafeMethod) {
    headers.set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
  }

  let body = options.body;
  if (body !== undefined && typeof body !== "string") {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(body);
  } else if (!isSafeMethod && body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const url = `${normalizeOrigin(origin)}${path}`;
  const res = await fetch(url, {
    method,
    headers,
    body,
    signal: options.signal,
  });

  if (!res.ok) {
    const err = await extractError(res);
    throw new EmrankApiError(err.message, err.status, err.code);
  }

  if (res.status === 204) {
    return null;
  }

  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const cf = isCloudflareResponse(res, text);
    throw new EmrankApiError(
      cf
        ? "EMRank 返回了 Cloudflare 验证页（非 JSON），请检查网络出口或稍后重试。"
        : "EMRank 返回了非 JSON 响应，无法解析会话或接口数据。",
      res.status,
      cf ? "CLOUDFLARE_CHALLENGE" : "INVALID_JSON"
    );
  }
}

export async function getSession(origin, sessionCookie, options = {}) {
  return consoleRequest(origin, sessionCookie, ENDPOINTS.SESSION, options);
}

export async function getAccount(origin, sessionCookie) {
  return consoleRequest(origin, sessionCookie, ENDPOINTS.ACCOUNT);
}

export async function getCheckInStatus(origin, sessionCookie) {
  return consoleRequest(origin, sessionCookie, ENDPOINTS.CHECK_INS);
}

export async function claimCheckIn(origin, sessionCookie) {
  return consoleRequest(origin, sessionCookie, ENDPOINTS.CHECK_INS, {
    method: "POST",
    body: {},
  });
}

export async function getCatalogModels(origin, sessionCookie) {
  const data = await consoleRequest(origin, sessionCookie, ENDPOINTS.CATALOG_MODELS);
  return Array.isArray(data?.data) ? data.data : [];
}

export async function getGatewayModels(origin, apiKey) {
  const url = `${normalizeOrigin(origin)}${ENDPOINTS.GATEWAY_MODELS}`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
  });

  if (!res.ok) {
    const err = await extractError(res);
    throw new EmrankApiError(err.message, err.status, err.code);
  }

  const data = await res.json();
  return Array.isArray(data?.data) ? data.data : [];
}

export async function listAccessKeys(origin, sessionCookie, page = 1, pageSize = 50) {
  const query = `?page=${encodeURIComponent(page)}&page_size=${encodeURIComponent(pageSize)}`;
  const data = await consoleRequest(origin, sessionCookie, `${ENDPOINTS.ACCESS_KEYS}${query}`);
  return Array.isArray(data?.data) ? data.data : [];
}

export async function revealAccessKeySecrets(origin, sessionCookie, ids) {
  const numericIds = ids
    .map((id) => Number(id))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
  if (!numericIds.length) return [];
  const data = await consoleRequest(origin, sessionCookie, ENDPOINTS.ACCESS_KEY_SECRETS, {
    method: "POST",
    body: { ids: numericIds },
  });
  return Array.isArray(data?.data) ? data.data : [];
}

export async function createAccessKey(origin, sessionCookie, name = "magpie-auto") {
  return consoleRequest(origin, sessionCookie, ENDPOINTS.ACCESS_KEYS, {
    method: "POST",
    body: {
      name,
      expiration: { mode: "never" },
    },
  });
}

export async function resolveOrCreateApiKey(origin, sessionCookie) {
  const keys = await listAccessKeys(origin, sessionCookie, 1, 50);
  const candidate = keys.find(
    (k) =>
      k &&
      k.enabled !== false &&
      (k.status === undefined || k.status === "enabled") &&
      k.can_copy !== false &&
      k.id !== undefined
  );

  if (candidate) {
    try {
      const secrets = await revealAccessKeySecrets(origin, sessionCookie, [candidate.id]);
      const match = secrets.find((s) => String(s.id) === String(candidate.id) && s.secret);
      if (match?.secret) {
        return {
          apiKey: String(match.secret).trim(),
          keyName: candidate.name || `key-${candidate.id}`,
          created: false,
        };
      }
    } catch {
      // Fall through to creating a fresh key if secret reveal fails
    }
  }

  const created = await createAccessKey(origin, sessionCookie, "magpie-auto");
  if (!created?.secret) {
    throw new EmrankApiError("自动创建 API Key 失败：响应中未返回明文密钥", 500, "MISSING_SECRET");
  }
  return {
    apiKey: String(created.secret).trim(),
    keyName: created.key?.name || "magpie-auto",
    created: true,
  };
}
