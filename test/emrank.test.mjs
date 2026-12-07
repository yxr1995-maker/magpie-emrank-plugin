import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { EMRankPlugin, _internal } from "../index.mjs";
import {
  CSRF_HEADER_NAME,
  CSRF_HEADER_VALUE,
  formatReward,
  formatTokenQuota,
  normalizeOrigin,
  normalizeSessionCookie,
} from "../lib/emrank-api.mjs";
import {
  NO_DISPLAY_MESSAGE,
  buildBrowserArgs,
  defaultProfileDir,
  domainMatchesHost,
  extractExeFromCommand,
  extractSessionFromCdpCookies,
  findBrowserExecutables,
  parseDevToolsPort,
} from "../lib/browser-login.mjs";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockJsonResponse(body, status = 200) {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("emrank-api & browser-login helpers", () => {
  it("normalizes origin URLs and cookies cleanly", () => {
    assert.equal(normalizeOrigin(undefined), "https://emrank.tech");
    assert.equal(normalizeOrigin("https://emrank.tech///"), "https://emrank.tech");
    assert.equal(normalizeSessionCookie("abc123"), "__Host-gateway_session=abc123");
    assert.equal(
      normalizeSessionCookie("foo=bar; __Host-gateway_session=xyz789; theme=dark"),
      "__Host-gateway_session=xyz789"
    );
  });

  it("formats atomic token quotas and check-in rewards using 1 M Token = 1,000,000", () => {
    assert.deepEqual(formatTokenQuota(5_720_000), {
      mTokens: 5.72,
      text: "5.72 M Tokens",
    });
    assert.equal(formatReward("1000000"), "1.00 M Tokens");
    assert.equal(formatReward(500000), "0.50 M Tokens");
    assert.equal(formatReward("1.5"), "1.5 M Tokens");
  });

  it("computes persistent profile dir and discovers macOS Chrome/Arc bundles", async () => {
    assert.equal(
      defaultProfileDir({ platform: "darwin", env: {}, homedir: "/Users/demo" }),
      "/Users/demo/.config/magpie/emrank-browser-profile"
    );

    const macFound = await findBrowserExecutables({
      platform: "darwin",
      homedir: "/Users/demo",
      env: {},
      stat: (p) =>
        p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ||
        p === "/Users/demo/Applications/Arc.app/Contents/MacOS/Arc"
          ? "file"
          : null,
    });
    assert.deepEqual(macFound, [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Users/demo/Applications/Arc.app/Contents/MacOS/Arc",
    ]);

    await assert.rejects(
      () =>
        findBrowserExecutables({
          platform: "linux",
          env: {},
          stat: () => "file",
        }),
      (err) => err.message === NO_DISPLAY_MESSAGE
    );
  });

  it("parses Windows registry command, DevToolsActivePort, and CDP __Host-gateway_session cookies", () => {
    assert.equal(
      extractExeFromCommand('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" -- "%1"'),
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
    );
    assert.equal(parseDevToolsPort("54321\n/devtools/browser/uuid"), 54321);
    assert.equal(domainMatchesHost("emrank.tech", "emrank.tech"), true);

    const extracted = extractSessionFromCdpCookies(
      [{ name: "__Host-gateway_session", value: "cdp_sess_999", domain: "emrank.tech" }],
      "emrank.tech"
    );
    assert.deepEqual(extracted, {
      sessionValue: "cdp_sess_999",
      cookieHeader: "__Host-gateway_session=cdp_sess_999",
    });

    const args = buildBrowserArgs("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", {
      userDataDir: "/Users/demo/.config/magpie/emrank-browser-profile",
      url: "https://emrank.tech/login",
      platform: "darwin",
      stat: () => null,
    });
    assert.ok(args.includes("--remote-debugging-port=0"));
  });
});

describe("EMRankPlugin browser sign-in, cookie auth, models, usage & checkin", () => {
  it("uses persistent profile (ephemeral: false) on primary method and ephemeral: true on multi-account method", async () => {
    const seenCalls = [];
    globalThis.fetch = async (url) => {
      if (String(url).includes("/api/access-keys?")) {
        return mockJsonResponse({
          data: [{ id: "11", name: "main-key", enabled: true, status: "enabled", can_copy: true }],
          total: 1,
        });
      }
      if (String(url).endsWith("/api/access-keys/secrets")) {
        return mockJsonResponse({
          data: [{ id: 11, secret: "sk-emr-browser-777" }],
        });
      }
      return mockJsonResponse({ error: { message: "Unexpected" } }, 404);
    };

    const hooks = await EMRankPlugin(
      {},
      {
        browserLogin: async (opts) => {
          seenCalls.push(opts.ephemeral);
          return {
            loginUrl: "https://emrank.tech/login",
            promise: Promise.resolve({
              cookieHeader: "__Host-gateway_session=browser_cookie_abc",
              session: {
                authenticated: true,
                user: { id: 88, username: "eran", display_name: "Eran" },
              },
            }),
            abort: async () => {},
          };
        },
      }
    );

    const primary = await hooks.auth.methods[0].authorize(undefined, {});
    const primaryRes = await primary.callback(undefined, {});
    assert.equal(primaryRes.type, "success");
    assert.equal(primaryRes.accountId, "Eran");
    assert.equal(primaryRes.key, "sk-emr-browser-777");

    const secondary = await hooks.auth.methods[1].authorize(undefined, {});
    await secondary.callback(undefined, {});
    assert.deepEqual(seenCalls, [false, true]);
  });

  it("performs daily check-in with atomic token reward conversion and X-Gateway-CSRF: 1", async () => {
    let sawCsrf = false;
    globalThis.fetch = async (url, init = {}) => {
      const method = (init.method || "GET").toUpperCase();
      if (String(url).endsWith("/api/account/check-ins") && method === "GET") {
        return mockJsonResponse({
          available: true,
          today: "2026-12-06",
          state: { can_claim: true, status: "ready", message: "可签到" },
        });
      }
      if (String(url).endsWith("/api/account/check-ins") && method === "POST") {
        sawCsrf = new Headers(init.headers).get(CSRF_HEADER_NAME) === CSRF_HEADER_VALUE;
        return mockJsonResponse({
          record: { day: "2026-12-06", reward: 1000000 },
          message: "签到成功",
        });
      }
      return mockJsonResponse({ error: { message: "Unexpected" } }, 404);
    };

    const hooks = await EMRankPlugin({}, {});
    const res = await hooks.auth.checkin(async () => ({
      type: "api",
      key: "sk-emr-123",
      metadata: {
        origin: "https://emrank.tech",
        sessionCookie: "__Host-gateway_session=sess_token_abc",
      },
    }));

    assert.equal(sawCsrf, true);
    assert.equal(res.outcome, "claimed");
    assert.equal(res.credit, "1.00 M Tokens");
  });

  it("exposes all available EMRank models with output.text=true so Magpie pluginTalks retains them", async () => {
    let seenDecisionUrl = "";
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/api/catalog/models?page=0")) {
        return mockJsonResponse({
          data: [
            {
              id: "Qwen/Qwen3-Embedding-8B",
              kind: "embedding",
              available: true,
              modelratio: "0.5",
              context_tokens: 32768,
              default_dimensions: 4096,
              supports_images: false,
            },
            {
              id: "BAAI/bge-reranker-v2-m3",
              kind: "reranker",
              available: true,
              modelratio: 0,
              context_tokens: 8192,
            },
            {
              id: "typesafe/jev-1.14.0",
              kind: "decision",
              available: true,
              modelratio: 0.2,
              context_tokens: 16384,
            },
            {
              id: "disabled/model",
              kind: "embedding",
              available: false,
              modelratio: 1,
            },
          ],
        });
      }
      seenDecisionUrl = String(url);
      return mockJsonResponse({ ok: true });
    };

    const hooks = await EMRankPlugin({}, {});
    const models = await hooks.provider.models(
      { models: {} },
      {
        auth: {
          key: "sk-emr-123",
          metadata: { sessionCookie: "__Host-gateway_session=sess_token_abc" },
        },
      }
    );

    assert.equal(Object.keys(models).length, 3);
    assert.equal(models["Qwen/Qwen3-Embedding-8B"].capabilities.output.text, true);
    assert.equal(models["Qwen/Qwen3-Embedding-8B"].rate, 0.5);
    assert.equal(models["Qwen/Qwen3-Embedding-8B"].tag, "embed · 4096d");
    assert.equal(models["BAAI/bge-reranker-v2-m3"].capabilities.output.text, true);
    assert.equal(models["BAAI/bge-reranker-v2-m3"].free, true);
    assert.equal(models["typesafe/jev-1.14.0"].decides, true);

    const loaded = await hooks.auth.loader(async () => ({
      key: "sk-emr-secret",
      metadata: { origin: "https://emrank.tech" },
    }));
    await loaded.fetch("https://emrank.tech/v1/systemone", { method: "POST", body: "{}" });
    assert.equal(seenDecisionUrl, "https://emrank.tech/v1/decisions");
  });

  it("exports only one plugin function from index.mjs (Magpie host requirement)", async () => {
    const mod = await import("../index.mjs");
    const exportedFunctions = Object.entries(mod).filter(([, v]) => typeof v === "function");
    assert.equal(exportedFunctions.length, 1);
    assert.equal(exportedFunctions[0][0], "EMRankPlugin");
    assert.ok(_internal);
  });
});
