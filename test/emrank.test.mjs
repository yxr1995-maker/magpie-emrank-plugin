import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { EMRankPlugin, _internal } from "../index.mjs";
import {
  CSRF_HEADER_NAME,
  CSRF_HEADER_VALUE,
  EmrankApiError,
  formatReward,
  formatTokenQuota,
  getSession,
  normalizeOrigin,
  normalizeSessionCookie,
} from "../lib/emrank-api.mjs";
import {
  NO_DISPLAY_MESSAGE,
  buildBrowserArgs,
  defaultProfileDir,
  domainMatchesHost,
  edgeCompatArgs,
  extractExeFromCommand,
  extractSessionFromCdpCookies,
  findBrowserExecutables,
  isChallengeTitle,
  lockProfile,
  parseDevToolsInfo,
  parseDevToolsPort,
  profileHasNewSessionCookie,
  profileShowsConsole,
  startBrowserLogin,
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
    assert.deepEqual(parseDevToolsInfo("54321\n/devtools/browser/uuid\n"), {
      port: 54321,
      wsPath: "/devtools/browser/uuid",
    });
    assert.equal(domainMatchesHost("emrank.tech", "emrank.tech"), true);

    const extracted = extractSessionFromCdpCookies(
      [{ name: "__Host-gateway_session", value: "cdp_sess_999", domain: "emrank.tech" }],
      "emrank.tech"
    );
    assert.deepEqual(extracted, {
      sessionValue: "cdp_sess_999",
      cookieHeader: "__Host-gateway_session=cdp_sess_999",
    });

    const interactiveArgs = buildBrowserArgs(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      {
        userDataDir: "/Users/demo/.config/magpie/emrank-browser-profile",
        url: "https://emrank.tech/login",
        platform: "darwin",
        stat: () => null,
      }
    );
    assert.equal(
      interactiveArgs.some((a) => a.startsWith("--remote-debugging-")),
      false
    );
    assert.ok(interactiveArgs.includes("--new-window"));
    assert.ok(interactiveArgs.includes("https://emrank.tech/login"));

    const readerArgs = buildBrowserArgs(
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      {
        userDataDir: "/Users/demo/.config/magpie/emrank-browser-profile",
        url: "about:blank",
        transport: "port",
        headless: true,
        noStartupWindow: true,
        platform: "darwin",
        stat: () => null,
      }
    );
    assert.ok(readerArgs.includes("--remote-debugging-port=0"));
    assert.ok(readerArgs.includes("--headless=new"));
    assert.ok(readerArgs.includes("--no-startup-window"));
    assert.ok(readerArgs.includes("--edge-skip-compat-layer-relaunch"));
    assert.deepEqual(edgeCompatArgs("C:\\Program Files\\Google\\Chrome\\chrome.exe"), []);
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

const CHROMIUM_EPOCH_OFFSET_MS = 11644473600000;
const CHAIN_END = 0x20000000;
const toChromiumUs = (ms) => (ms + CHROMIUM_EPOCH_OFFSET_MS) * 1000;

function createFakeChild({ autoExitOnSignal = true, exitCode = 0 } = {}) {
  const child = new EventEmitter();
  child.pid = 90000 + Math.floor(Math.random() * 1000);
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.kill = (sig = "SIGTERM") => {
    child.signals.push(sig);
    if (autoExitOnSignal && child.exitCode === null && child.signalCode === null) {
      queueMicrotask(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.exitCode = exitCode;
          child.emit("exit", exitCode, null);
        }
      });
    }
    return true;
  };
  child.forceExit = (code = exitCode) => {
    if (child.exitCode === null && child.signalCode === null) {
      child.exitCode = code;
      child.emit("exit", code, null);
    }
  };
  return child;
}

describe("no-CDP browser sign-in, Cloudflare challenge handling & anti-loop guards", () => {
  it("distinguishes Cloudflare challenges, login redirects, stale history, and real console arrival", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emrank-probe-test-"));
    try {
      const defDir = path.join(root, "Default");
      fs.mkdirSync(defDir, { recursive: true });
      fs.writeFileSync(path.join(defDir, "History"), "placeholder");
      fs.writeFileSync(path.join(defDir, "Cookies"), "placeholder");

      const launchMs = 1_797_520_000_000;
      const minUs = toChromiumUs(launchMs);

      assert.equal(isChallengeTitle("请稍候..."), true);
      assert.equal(isChallengeTitle("Just a moment..."), true);
      assert.equal(isChallengeTitle("EMRank"), false);

      // Stale pre-launch visit + LinuxDo challenge + /login + bounce to /login must NOT complete
      const staleAndChallengeVisits = [
        { visit_id: 1, url: "https://emrank.tech/", title: "EMRank", transition: CHAIN_END, visit_time: minUs - 5_000_000 },
        { visit_id: 2, url: "https://linux.do/session/sso_provider?sig=abc", title: "请稍候...", transition: CHAIN_END, visit_time: minUs + 1_000 },
        { visit_id: 3, url: "https://emrank.tech/login", title: "EMRank", transition: CHAIN_END, visit_time: minUs + 2_000 },
        { visit_id: 4, url: "https://emrank.tech/", title: "请稍候...", transition: CHAIN_END, visit_time: minUs + 3_000 },
        { visit_id: 5, url: "https://emrank.tech/", title: "EMRank", transition: CHAIN_END, visit_time: minUs + 4_000 },
        { visit_id: 6, url: "https://emrank.tech/login", title: "EMRank", transition: CHAIN_END, visit_time: minUs + 5_000 },
      ];
      assert.equal(
        profileShowsConsole(root, {
          origin: "https://emrank.tech",
          minTimestampUs: minUs,
          sqliteOpen: () => staleAndChallengeVisits,
        }),
        false
      );

      // Real landing on EMRank dashboard after LinuxDo callback triggers completion
      const completedVisits = [
        ...staleAndChallengeVisits,
        { visit_id: 7, url: "https://emrank.tech/api/auth/linuxdo/callback?code=ok", title: "", transition: 0, visit_time: minUs + 6_000 },
        { visit_id: 8, url: "https://emrank.tech/", title: "EMRank", transition: CHAIN_END, visit_time: minUs + 7_000 },
      ];
      assert.equal(
        profileShowsConsole(root, {
          origin: "https://emrank.tech",
          minTimestampUs: minUs,
          sqliteOpen: () => completedVisits,
        }),
        true
      );

      // Cookie probe rejects unrelated host, expired cookie, and stale pre-launch cookie
      const staleCookies = [
        { host_key: "linux.do", name: "__Host-gateway_session", expires_utc: 0, creation_utc: minUs + 5_000, last_update_utc: minUs + 5_000 },
        { host_key: "emrank.tech", name: "__Host-gateway_session", expires_utc: toChromiumUs(launchMs - 10_000), creation_utc: minUs + 5_000, last_update_utc: minUs + 5_000 },
        { host_key: "emrank.tech", name: "__Host-gateway_session", expires_utc: toChromiumUs(launchMs + 3_600_000), creation_utc: minUs - 5_000_000, last_update_utc: minUs - 5_000_000 },
      ];
      assert.equal(
        profileHasNewSessionCookie(root, {
          targetHost: "emrank.tech",
          minTimestampUs: minUs,
          nowMs: launchMs,
          sqliteOpen: () => staleCookies,
        }),
        false
      );
      assert.equal(
        profileHasNewSessionCookie(root, {
          targetHost: "emrank.tech",
          minTimestampUs: minUs,
          nowMs: launchMs,
          sqliteOpen: () => [
            ...staleCookies,
            {
              host_key: "emrank.tech",
              name: "__Host-gateway_session",
              expires_utc: toChromiumUs(launchMs + 3_600_000),
              creation_utc: minUs + 9_000,
              last_update_utc: minUs + 9_000,
            },
          ],
        }),
        true
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("launches interactive login without debugging flags, closes on console arrival, reads cookies headlessly, and verifies session once", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emrank-flow-ok-"));
    const lockRoot = path.join(root, "locks");
    const profileDir = path.join(root, "profile");
    fs.mkdirSync(path.join(profileDir, "Default"), { recursive: true });
    fs.writeFileSync(path.join(profileDir, "Default", "History"), "placeholder");

    const spawns = [];
    const cdpCalls = [];
    let verifyCalls = 0;
    let fakeTime = 1_797_520_000_000;
    const visitRows = [];

    try {
      const flow = await startBrowserLogin({
        origin: "https://emrank.tech",
        profileDir,
        ephemeral: false,
        lockRoot,
        pollMs: 10,
        settleMs: 10,
        timeoutMs: 5_000,
        now: () => fakeTime,
        findBrowsers: async () => ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
        sqliteVisitsOpen: () => visitRows,
        sqliteOpen: () => [],
        spawnProcess: (exe, args) => {
          const idx = spawns.length;
          const child = createFakeChild();
          spawns.push({ exe, args, child });
          if (idx === 0) {
            // Simulate user passing LinuxDo CF challenge in ordinary browser, then landing on /
            setTimeout(() => {
              visitRows.push({
                visit_id: 1,
                url: "https://linux.do/session/sso_provider?sig=xyz",
                title: "请稍候...",
                transition: CHAIN_END,
                visit_time: toChromiumUs(fakeTime + 100),
              });
            }, 15);
            setTimeout(() => {
              visitRows.push({
                visit_id: 2,
                url: "https://emrank.tech/",
                title: "EMRank",
                transition: CHAIN_END,
                visit_time: toChromiumUs(fakeTime + 500),
              });
            }, 40);
          } else if (idx === 1) {
            // Headless reader writes DevToolsActivePort
            fs.writeFileSync(
              path.join(profileDir, "DevToolsActivePort"),
              "55123\n/devtools/browser/test-id\n"
            );
          }
          return child;
        },
        connectCdp: async ({ port, wsPath }) => {
          cdpCalls.push({ port, wsPath });
          return {
            targetKind: "browser",
            send: async (method) => {
              cdpCalls.push({ method });
              if (method === "Storage.getCookies") {
                return {
                  cookies: [
                    { name: "cf_clearance", value: "cf_ok", domain: ".linux.do" },
                    { name: "__Host-gateway_session", value: "sess_live_456", domain: "emrank.tech" },
                  ],
                };
              }
              return {};
            },
            close: () => {},
          };
        },
        verifySession: async (origin, cookieHeader) => {
          verifyCalls++;
          assert.equal(origin, "https://emrank.tech");
          assert.equal(cookieHeader, "__Host-gateway_session=sess_live_456");
          return { authenticated: true, user: { id: 7, username: "alice", display_name: "Alice" } };
        },
      });

      const result = await flow.promise;
      assert.equal(result.cookieHeader, "__Host-gateway_session=sess_live_456");
      assert.equal(result.session.user.username, "alice");
      assert.equal(verifyCalls, 1);
      assert.equal(spawns.length, 2);

      // Phase 1 interactive browser: NO remote debugging flags
      assert.equal(
        spawns[0].args.some((a) => a.startsWith("--remote-debugging-")),
        false
      );
      assert.ok(spawns[0].args.includes("https://emrank.tech/login"));
      assert.ok(spawns[0].child.signals.includes("SIGINT"));

      // Phase 2 headless cookie reader: loopback port + headless=new + about:blank + --no-startup-window
      assert.ok(spawns[1].args.includes("--remote-debugging-port=0"));
      assert.ok(spawns[1].args.includes("--headless=new"));
      assert.ok(spawns[1].args.includes("--no-startup-window"));
      assert.ok(spawns[1].args.includes("about:blank"));
      assert.equal(cdpCalls[0].port, 55123);
      assert.equal(cdpCalls[0].wsPath, "/devtools/browser/test-id");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("aborts cleanly when user cancels during Cloudflare challenge and removes ephemeral profile", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emrank-flow-cancel-"));
    const lockRoot = path.join(root, "locks");
    let spawnedChild = null;
    const ac = new AbortController();

    try {
      const flow = await startBrowserLogin({
        origin: "https://emrank.tech",
        ephemeral: true,
        lockRoot,
        pollMs: 15,
        timeoutMs: 10_000,
        signal: ac.signal,
        findBrowsers: async () => ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
        spawnProcess: () => {
          spawnedChild = createFakeChild();
          return spawnedChild;
        },
        verifySession: async () => {
          throw new Error("should not verify when cancelled");
        },
      });

      setTimeout(() => ac.abort(), 30);
      await assert.rejects(() => flow.promise, (err) => err.message === "登录已取消");
      assert.ok(spawnedChild.signals.includes("SIGINT"));
      assert.equal(fs.existsSync(flow.profileDir), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles browser close before login cleanly and harvests cookie if user manually closed after login", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emrank-flow-close-"));
    const lockRoot = path.join(root, "locks");

    try {
      // Subcase A: User closes window before signing in (no cookie stored)
      let spawnCountA = 0;
      const flowNoCookie = await startBrowserLogin({
        origin: "https://emrank.tech",
        profileDir: path.join(root, "prof-a"),
        ephemeral: false,
        lockRoot,
        pollMs: 10,
        timeoutMs: 5_000,
        findBrowsers: async () => ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
        spawnProcess: () => {
          const child = createFakeChild();
          if (spawnCountA++ === 0) {
            setTimeout(() => child.forceExit(0), 20);
          } else {
            fs.writeFileSync(
              path.join(root, "prof-a", "DevToolsActivePort"),
              "55124\n/devtools/browser/a\n"
            );
          }
          return child;
        },
        connectCdp: async () => ({
          targetKind: "browser",
          send: async () => ({ cookies: [] }),
          close: () => {},
        }),
        verifySession: async () => ({ authenticated: false }),
      });

      await assert.rejects(
        () => flowNoCookie.promise,
        (err) => err.message.includes("登录窗口已关闭") && err.message.includes("粘贴 Session Cookie")
      );

      // Subcase B: User finishes login and manually quits browser before History flush
      let spawnCountB = 0;
      const flowManualCloseSuccess = await startBrowserLogin({
        origin: "https://emrank.tech",
        profileDir: path.join(root, "prof-b"),
        ephemeral: false,
        lockRoot,
        pollMs: 10,
        timeoutMs: 5_000,
        findBrowsers: async () => ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
        spawnProcess: () => {
          const child = createFakeChild();
          if (spawnCountB++ === 0) {
            setTimeout(() => child.forceExit(0), 20);
          } else {
            fs.writeFileSync(
              path.join(root, "prof-b", "DevToolsActivePort"),
              "55125\n/devtools/browser/b\n"
            );
          }
          return child;
        },
        connectCdp: async () => ({
          targetKind: "browser",
          send: async () => ({
            cookies: [{ name: "__Host-gateway_session", value: "manual_quit_ok", domain: "emrank.tech" }],
          }),
          close: () => {},
        }),
        verifySession: async () => ({
          authenticated: true,
          user: { id: 9, username: "bob", display_name: "Bob" },
        }),
      });

      const ok = await flowManualCloseSuccess.promise;
      assert.equal(ok.cookieHeader, "__Host-gateway_session=manual_quit_ok");
      assert.equal(ok.session.user.username, "bob");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("never enters an infinite verification loop on expired cookies, stale persistent visits, or duplicate callbacks", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emrank-no-loop-"));
    const lockRoot = path.join(root, "locks");
    const profileDir = path.join(root, "persistent");
    fs.mkdirSync(path.join(profileDir, "Default"), { recursive: true });
    fs.writeFileSync(path.join(profileDir, "Default", "History"), "placeholder");

    const nowMs = 1_797_520_000_000;
    const staleVisitTime = toChromiumUs(nowMs - 120_000);
    let verifyCalls = 0;
    let spawnCount = 0;

    try {
      const flow = await startBrowserLogin({
        origin: "https://emrank.tech",
        profileDir,
        ephemeral: false,
        lockRoot,
        pollMs: 10,
        timeoutMs: 5_000,
        now: () => nowMs,
        findBrowsers: async () => ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
        // Stale prior visit from 2 minutes ago must NOT trigger auto-completion
        sqliteVisitsOpen: () => [
          {
            visit_id: 1,
            url: "https://emrank.tech/",
            title: "EMRank",
            transition: CHAIN_END,
            visit_time: staleVisitTime,
          },
        ],
        sqliteOpen: () => [],
        spawnProcess: () => {
          const child = createFakeChild();
          if (spawnCount++ === 0) {
            // User closes window without logging in; old expired cookie remains on disk
            setTimeout(() => child.forceExit(0), 35);
          } else {
            fs.writeFileSync(
              path.join(profileDir, "DevToolsActivePort"),
              "55126\n/devtools/browser/c\n"
            );
          }
          return child;
        },
        connectCdp: async () => ({
          targetKind: "browser",
          send: async () => ({
            cookies: [{ name: "__Host-gateway_session", value: "expired_cookie_123", domain: "emrank.tech" }],
          }),
          close: () => {},
        }),
        verifySession: async () => {
          verifyCalls++;
          return { authenticated: false, user: null };
        },
      });

      await assert.rejects(
        () => flow.promise,
        (err) => err.message.includes("无效或已过期")
      );
      assert.equal(verifyCalls, 1);

      // Also verify EMRankPlugin rejects duplicate callback() invocations without spawning twice
      let pluginLoginStarts = 0;
      globalThis.fetch = async (url) => {
        if (String(url).includes("/api/access-keys?")) {
          return mockJsonResponse({
            data: [{ id: "1", name: "k", enabled: true, status: "enabled", can_copy: true }],
          });
        }
        if (String(url).endsWith("/api/access-keys/secrets")) {
          return mockJsonResponse({ data: [{ id: 1, secret: "sk-once" }] });
        }
        return mockJsonResponse({}, 404);
      };
      const hooks = await EMRankPlugin(
        {},
        {
          browserLogin: async () => {
            pluginLoginStarts++;
            return {
              loginUrl: "https://emrank.tech/login",
              promise: Promise.resolve({
                cookieHeader: "__Host-gateway_session=ok_once",
                session: { authenticated: true, user: { id: 1, username: "u" } },
              }),
              abort: async () => {},
            };
          },
        }
      );

      const authFlow = await hooks.auth.methods[0].authorize(undefined, {});
      const first = await authFlow.callback(undefined, {});
      const second = await authFlow.callback(undefined, {});
      assert.equal(first.type, "success");
      assert.equal(second.type, "failed");
      assert.ok(second.error.includes("请勿重复提交"));
      assert.equal(pluginLoginStarts, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("prevents concurrent login windows on the same profile and handles Cloudflare HTML 403 cleanly", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emrank-lock-cf-"));
    const lockRoot = path.join(root, "locks");
    const profileDir = path.join(root, "shared-prof");
    fs.mkdirSync(profileDir, { recursive: true });

    try {
      const release = await lockProfile(profileDir, { lockRoot });
      try {
        await assert.rejects(
          () =>
            startBrowserLogin({
              profileDir,
              ephemeral: false,
              lockRoot,
              findBrowsers: async () => ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
            }),
          (err) => err.code === "profile_busy"
        );
      } finally {
        await release();
      }

      // Cloudflare HTML 403 from API must produce CLOUDFLARE_CHALLENGE, not false expired signIn
      globalThis.fetch = async () =>
        new Response("<!DOCTYPE html><title>Just a moment...</title>", {
          status: 403,
          headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
        });

      await assert.rejects(
        () => getSession("https://emrank.tech", "__Host-gateway_session=still_valid"),
        (err) => err instanceof EmrankApiError && err.code === "CLOUDFLARE_CHALLENGE"
      );

      const hooks = await EMRankPlugin({}, {});
      const usage = await hooks.auth.usage(async () => ({
        type: "api",
        key: "sk-1",
        metadata: { sessionCookie: "__Host-gateway_session=still_valid" },
      }));
      assert.equal(usage.signIn, undefined);
      assert.match(usage.error, /Cloudflare/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
