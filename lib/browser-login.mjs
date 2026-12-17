import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { SESSION_COOKIE_NAME, normalizeOrigin } from "./emrank-api.mjs";

const WIN_BROWSER_FILES = [
  "chrome.exe",
  "msedge.exe",
  "brave.exe",
  "vivaldi.exe",
  "chromium.exe",
];

const POSIX_BROWSER_FILES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
  "microsoft-edge-stable",
  "brave-browser",
];

const DEFAULT_WIN_BROWSER_RE = /^(chrome|msedge|brave|vivaldi|chromium)\.exe$/i;
const EDGE_RE = /^(?:msedge|microsoft[- ]edge)(?:\.exe)?$/i;

const MAC_APP_BUNDLES = [
  ["Google Chrome.app", "Google Chrome"],
  ["Microsoft Edge.app", "Microsoft Edge"],
  ["Brave Browser.app", "Brave Browser"],
  ["Chromium.app", "Chromium"],
  ["Vivaldi.app", "Vivaldi"],
  ["Google Chrome Canary.app", "Google Chrome Canary"],
  ["Arc.app", "Arc"],
  ["Helium.app", "Helium"],
];

const LINUX_PATHS = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/microsoft-edge",
  "/usr/bin/microsoft-edge-stable",
  "/usr/bin/brave-browser",
  "/snap/bin/chromium",
];

const CHROMIUM_EPOCH_OFFSET_MS = 11644473600000;
const CHAIN_END = 0x20000000;
const CHALLENGE_TITLE_RE =
  /just a moment|attention required|checking your browser|请稍候|请稍等|正在验证/i;

const requireFromHere = createRequire(import.meta.url);

export const NO_BROWSER_MESSAGE =
  "未检测到可用的 Chromium 内核浏览器（Chrome / Edge / Brave / Chromium / Vivaldi / Arc）。可安装上述任一浏览器，或在插件选项中配置 {\"browser\": \"浏览器可执行文件完整路径\"}，或改用「粘贴 Session Cookie」方式登录。";

export const NO_DISPLAY_MESSAGE =
  "当前 Linux 环境未检测到图形界面（DISPLAY / WAYLAND_DISPLAY 为空），无法弹出登录窗口，请改用「粘贴 Session Cookie」方式登录。";

function statKind(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (st.isDirectory()) return "dir";
    if (st.isFile()) return "file";
    return null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function edgeCompatArgs(executable) {
  const base = String(executable ?? "").split(/[\\/]+/).pop() ?? "";
  return EDGE_RE.test(base) ? ["--edge-skip-compat-layer-relaunch"] : [];
}

export function isChallengeTitle(title) {
  return CHALLENGE_TITLE_RE.test(String(title || ""));
}

/**
 * Default persistent browser profile directory so LinuxDo / EMRank login state
 * is preserved across renewals without touching the user's main browser lock.
 */
export function defaultProfileDir({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  if (platform === "win32" && env.LOCALAPPDATA) {
    return path.win32.join(env.LOCALAPPDATA, "magpie", "emrank-browser-profile");
  }
  const configBase = env.XDG_CONFIG_HOME || path.join(homedir, ".config");
  return path.join(configBase, "magpie", "emrank-browser-profile");
}

function defaultLockRoot({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  if (platform === "win32" && env.LOCALAPPDATA) {
    return path.win32.join(env.LOCALAPPDATA, "magpie", "emrank-browser-locks");
  }
  const cacheBase = env.XDG_CACHE_HOME || path.join(homedir, ".cache");
  return path.join(cacheBase, "magpie", "emrank-browser-locks");
}

const WINDOWS_DEFAULT_BROWSER_PROBE = String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$choice = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice' -ErrorAction SilentlyContinue
if ($choice.ProgId) {
  $command = Get-ItemProperty ('Registry::HKEY_CLASSES_ROOT\' + $choice.ProgId + '\shell\open\command') -ErrorAction SilentlyContinue
  if ($command -and $command.'(default)') { $command.'(default)' }
}
`;

function queryWindowsDefaultBrowser() {
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_DEFAULT_BROWSER_PROBE],
      { encoding: "utf8", timeout: 10_000, windowsHide: true },
      (err, stdout) => resolve(err ? null : String(stdout || "").trim() || null)
    );
  });
}

export function extractExeFromCommand(command) {
  const text = String(command ?? "").trim();
  const quoted = /^"([^"]+\.exe)"/i.exec(text);
  if (quoted) return quoted[1];
  return /^(.+?\.exe)(?:\s|$)/i.exec(text)?.[1]?.trim() || null;
}

/**
 * Locate Chromium-family browser executables across macOS, Windows, and Linux.
 */
export async function findBrowserExecutables({
  browser,
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
  stat = statKind,
  defaultBrowser = queryWindowsDefaultBrowser,
} = {}) {
  const p = platform === "win32" ? path.win32 : path.posix;

  const custom = [browser, env.EMRANK_CHROME_PATH]
    .map((v) => (typeof v === "string" ? v.trim().replace(/^"(.*)"$/, "$1").trim() : ""))
    .find(Boolean);

  if (custom) {
    const kind = stat(custom);
    if (kind === "file") return [custom];
    if (kind === "dir") {
      if (/\.app$/i.test(custom)) {
        const appName = p.basename(custom).replace(/\.app$/i, "");
        const macBin = p.join(custom, "Contents", "MacOS", appName);
        if (stat(macBin) === "file") return [macBin];
      }
      const candidates = (platform === "win32" ? WIN_BROWSER_FILES : POSIX_BROWSER_FILES).map(
        (name) => p.join(custom, name)
      );
      const hit = candidates.find((file) => stat(file) === "file");
      if (hit) return [hit];
      throw new Error(`指定的浏览器目录中未找到可执行文件：${custom}`);
    }
    throw new Error(`指定的浏览器路径不存在：${custom}`);
  }

  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    throw new Error(NO_DISPLAY_MESSAGE);
  }

  const candidates = [];

  if (platform === "darwin") {
    const appRoots = ["/Applications", p.join(homedir, "Applications")];
    for (const root of appRoots) {
      for (const [bundle, bin] of MAC_APP_BUNDLES) {
        candidates.push(p.join(root, bundle, "Contents", "MacOS", bin));
      }
    }
  } else if (platform === "win32") {
    const fromDefault = extractExeFromCommand(await defaultBrowser());
    if (fromDefault && DEFAULT_WIN_BROWSER_RE.test(p.basename(fromDefault))) {
      candidates.push(fromDefault);
    }
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        p.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        p.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
        p.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        p.join(root, "Vivaldi", "Application", "vivaldi.exe"),
        p.join(root, "Chromium", "Application", "chromium.exe")
      );
    }
  } else {
    candidates.push(...LINUX_PATHS);
  }

  return [...new Set(candidates)].filter((file) => stat(file) === "file");
}

/**
 * Build CLI arguments for launching Chromium.
 *
 * Interactive login MUST default to `transport: "none"` (no `--remote-debugging-*` flags)
 * so Cloudflare Turnstile / LinuxDo SSO sees an ordinary browser without `navigator.webdriver = true`.
 * Only the short post-login headless cookie-reader pass uses `transport: "port"` on `about:blank`.
 */
export function buildBrowserArgs(
  executable,
  {
    userDataDir,
    url = "about:blank",
    transport = "none",
    headless = false,
    noStartupWindow = false,
    platform = process.platform,
    stat = statKind,
    extraArgs = [],
  }
) {
  if (!["none", "port"].includes(transport)) {
    throw new TypeError(`Unsupported browser transport: ${transport}`);
  }
  const p = platform === "win32" ? path.win32 : path.posix;
  const isPortableChromePlus =
    platform === "win32" &&
    ["chrome++.ini", "version.dll"].some(
      (marker) => stat(p.join(p.dirname(executable), marker)) === "file"
    );

  const debugFlags =
    transport === "port"
      ? ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"]
      : [];
  const hasHeadlessExtra = extraArgs.some((a) => a === "--headless" || a.startsWith("--headless="));
  const windowFlags = hasHeadlessExtra ? [] : [headless ? "--headless=new" : "--new-window"];

  return [
    ...(isPortableChromePlus ? ["--portable"] : []),
    `--user-data-dir=${userDataDir}`,
    ...debugFlags,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-background-mode",
    ...(noStartupWindow ? ["--no-startup-window"] : []),
    ...windowFlags,
    ...edgeCompatArgs(executable),
    ...extraArgs,
    ...(url ? [url] : []),
  ];
}

export function parseDevToolsInfo(content) {
  const lines = String(content || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port <= 0) return null;
  const wsPath = lines[1] && lines[1].startsWith("/") ? lines[1] : null;
  return { port, wsPath };
}

export function parseDevToolsPort(content) {
  return parseDevToolsInfo(content)?.port ?? null;
}

export function domainMatchesHost(cookieDomain, targetHost) {
  const cleanDomain = String(cookieDomain || "")
    .trim()
    .replace(/^\./, "")
    .toLowerCase();
  const cleanHost = String(targetHost || "").trim().toLowerCase();
  if (!cleanDomain || !cleanHost) return false;
  return cleanDomain === cleanHost || cleanHost.endsWith(`.${cleanDomain}`);
}

export function extractSessionFromCdpCookies(cookies, targetHost) {
  const list = Array.isArray(cookies) ? cookies : [];
  const hostCookies = list.filter(
    (c) => c && c.name && c.value && domainMatchesHost(c.domain, targetHost)
  );
  const sessionCookie = hostCookies.find((c) => c.name === SESSION_COOKIE_NAME);
  if (!sessionCookie?.value) {
    return null;
  }
  return {
    sessionValue: String(sessionCookie.value),
    cookieHeader: `${SESSION_COOKIE_NAME}=${sessionCookie.value}`,
  };
}

function readSqlite(dbPath, sql) {
  try {
    const { Database } = requireFromHere("bun:sqlite");
    const db = new Database(dbPath, { readonly: true });
    try {
      return db.query(sql).all();
    } finally {
      db.close();
    }
  } catch {
    // fallback to node:sqlite when running under Node 22.5+
  }
  try {
    const { DatabaseSync } = requireFromHere("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

const readSqliteCookies = (dbPath) =>
  readSqlite(
    dbPath,
    "SELECT host_key, name, expires_utc, creation_utc, last_update_utc FROM cookies"
  );

const readSqliteVisits = (dbPath) =>
  readSqlite(
    dbPath,
    "SELECT visits.id AS visit_id, urls.url AS url, urls.title AS title, visits.transition AS transition, visits.visit_time AS visit_time FROM visits JOIN urls ON urls.id = visits.url"
  );

/**
 * Copy a Chromium SQLite DB (and WAL/SHM/journal sidecars) to a temporary path
 * so probing never acquires locks on the running browser profile.
 */
export function readProfileDb(dbPath, readFn) {
  if (statKind(dbPath) !== "file") return [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-emrank-db-"));
  const tmpDb = path.join(tmpDir, path.basename(dbPath));
  try {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const src = dbPath + suffix;
      if (statKind(src) !== "file") continue;
      fs.writeFileSync(tmpDb + suffix, fs.readFileSync(src));
    }
    const rows = readFn(tmpDb);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

export function profileHasNewSessionCookie(
  profileDir,
  {
    targetHost = "emrank.tech",
    minTimestampUs = 0,
    nowMs = Date.now(),
    sqliteOpen = readSqliteCookies,
  } = {}
) {
  const candidates = [
    path.join(profileDir, "Default", "Network", "Cookies"),
    path.join(profileDir, "Default", "Cookies"),
  ];
  const dbPath = candidates.find((p) => statKind(p) === "file");
  if (!dbPath) return false;
  return readProfileDb(dbPath, sqliteOpen).some((row) => {
    if (!domainMatchesHost(row?.host_key, targetHost)) return false;
    if (String(row?.name ?? "") !== SESSION_COOKIE_NAME) return false;
    const expiresUtc = Number(row?.expires_utc ?? 0);
    if (expiresUtc > 0 && expiresUtc / 1000 - CHROMIUM_EPOCH_OFFSET_MS <= nowMs) {
      return false;
    }
    const updatedUs = Math.max(
      Number(row?.creation_utc ?? 0),
      Number(row?.last_update_utc ?? 0)
    );
    return updatedUs >= minTimestampUs;
  });
}

export function profileShowsConsole(
  profileDir,
  { origin = "https://emrank.tech", minTimestampUs = 0, sqliteOpen = readSqliteVisits } = {}
) {
  const dbPath = path.join(profileDir, "Default", "History");
  if (statKind(dbPath) !== "file") return false;
  const expectedOrigin = new URL(normalizeOrigin(origin)).origin;
  const rows = readProfileDb(dbPath, sqliteOpen);
  let latest = null;
  let latestOrder = -1;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const visitTime = Number(row?.visit_time ?? 0);
    if (visitTime < minTimestampUs) continue;
    if ((Number(row?.transition ?? 0) & CHAIN_END) === 0) continue;
    let parsed;
    try {
      parsed = new URL(String(row?.url ?? ""));
    } catch {
      continue;
    }
    if (parsed.origin !== expectedOrigin) continue;
    if (parsed.pathname.startsWith("/api/") || parsed.pathname.startsWith("/cdn-cgi/")) {
      continue;
    }
    const rowOrder = Number(row?.visit_id ?? i);
    if (
      !latest ||
      visitTime > Number(latest.visit_time ?? 0) ||
      (visitTime === Number(latest.visit_time ?? 0) && rowOrder >= latestOrder)
    ) {
      latest = { ...row, pathname: parsed.pathname };
      latestOrder = rowOrder;
    }
  }

  if (!latest) return false;
  if (latest.pathname === "/login" || latest.pathname.startsWith("/login/")) {
    return false;
  }
  return !isChallengeTitle(latest.title);
}

function readLaunchBaselineUs(
  profileDir,
  targetHost,
  { sqliteCookies = readSqliteCookies, sqliteVisits = readSqliteVisits } = {}
) {
  let maxTimeUs = 0;
  const historyDb = path.join(profileDir, "Default", "History");
  for (const row of readProfileDb(historyDb, sqliteVisits)) {
    const t = Number(row?.visit_time ?? 0);
    if (Number.isFinite(t) && t > maxTimeUs) maxTimeUs = t;
  }
  const cookieDb = [
    path.join(profileDir, "Default", "Network", "Cookies"),
    path.join(profileDir, "Default", "Cookies"),
  ].find((p) => statKind(p) === "file");
  if (cookieDb) {
    for (const row of readProfileDb(cookieDb, sqliteCookies)) {
      if (!domainMatchesHost(row?.host_key, targetHost)) continue;
      if (String(row?.name ?? "") !== SESSION_COOKIE_NAME) continue;
      const t = Math.max(Number(row?.creation_utc ?? 0), Number(row?.last_update_utc ?? 0));
      if (Number.isFinite(t) && t > maxTimeUs) maxTimeUs = t;
    }
  }
  return maxTimeUs;
}

export async function lockProfile(
  profileDir,
  { timeout = 0, lockRoot = defaultLockRoot() } = {}
) {
  let resolved;
  try {
    resolved = fs.realpathSync(profileDir);
  } catch {
    resolved = path.resolve(profileDir);
  }
  const lockDir = path.join(
    lockRoot,
    createHash("sha256").update(resolved).digest("hex").slice(0, 16)
  );
  fs.mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
  const candidate = fs.mkdtempSync(`${lockDir}-`);
  const owner = String(process.pid);
  const deadline = Date.now() + timeout;

  try {
    fs.writeFileSync(path.join(candidate, owner), "");
    for (;;) {
      try {
        fs.renameSync(candidate, lockDir);
        break;
      } catch (err) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(err?.code)) throw err;
      }
      let files;
      try {
        files = fs.readdirSync(lockDir);
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        throw err;
      }
      if (files.length === 1) {
        const pid = Number(files[0]);
        if (/^[1-9]\d*$/.test(files[0]) && !isPidAlive(pid)) {
          try {
            fs.unlinkSync(path.join(lockDir, files[0]));
          } catch {}
          continue;
        }
      }
      if (files.length === 0) {
        try {
          fs.rmdirSync(lockDir);
        } catch {}
        continue;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(
          new Error("已有 EMRank 浏览器登录窗口正在运行，请先完成或关闭该窗口后再重试。"),
          { code: "profile_busy" }
        );
      }
      await new Promise((r) => setTimeout(r, Math.min(250, deadline - Date.now())));
    }
  } catch (err) {
    try {
      fs.rmSync(candidate, { recursive: true, force: true });
    } catch {}
    throw err;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      fs.unlinkSync(path.join(lockDir, owner));
    } catch {}
    try {
      fs.rmdirSync(lockDir);
    } catch {}
  };
}

function checkAndCleanProfileLocks(userDataDir) {
  const singletonPath = path.join(userDataDir, "SingletonLock");
  if (process.platform !== "win32") {
    try {
      const target = fs.readlinkSync(singletonPath);
      const match = /-(\d+)$/.exec(target);
      if (match) {
        const pid = Number(match[1]);
        if (isPidAlive(pid)) {
          throw Object.assign(
            new Error("已有 EMRank 浏览器登录窗口正在运行，请先完成或关闭该窗口后再重试。"),
            { code: "profile_busy" }
          );
        }
      }
    } catch (err) {
      if (err?.code === "profile_busy") throw err;
    }
  }
  for (const staleFile of [
    "DevToolsActivePort",
    "SingletonLock",
    "SingletonCookie",
    "SingletonSocket",
  ]) {
    try {
      fs.rmSync(path.join(userDataDir, staleFile), { force: true });
    } catch {}
  }
}

async function openBrowserCdpSession({
  port,
  wsPath,
  signal,
  timeoutMs = 15_000,
}) {
  const deadline = Date.now() + timeoutMs;
  let wsUrl = wsPath ? `ws://127.0.0.1:${port}${wsPath}` : null;
  let targetKind = wsUrl ? "browser" : "page";

  while (Date.now() < deadline && !wsUrl) {
    if (signal?.aborted) throw new Error("登录已取消");
    try {
      const verRes = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(2_500),
      });
      if (verRes.ok) {
        const ver = await verRes.json();
        if (ver?.webSocketDebuggerUrl) {
          wsUrl = ver.webSocketDebuggerUrl;
          targetKind = "browser";
          break;
        }
      }
    } catch {
      // wait for DevTools endpoint
    }
    try {
      const listRes = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2_500),
      });
      if (listRes.ok) {
        const targets = await listRes.json();
        const page = Array.isArray(targets)
          ? targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
          : null;
        if (page?.webSocketDebuggerUrl) {
          wsUrl = page.webSocketDebuggerUrl;
          targetKind = "page";
          break;
        }
      }
    } catch {
      // wait for DevTools HTTP endpoint
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  if (!wsUrl) {
    throw new Error("无法连接浏览器的调试目标，请关闭重试或改用粘贴 Session Cookie 登录。");
  }

  const ws = new WebSocket(wsUrl);
  let seq = 0;
  const pending = new Map();

  ws.addEventListener("message", (event) => {
    try {
      const msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
      if (msg.id && pending.has(msg.id)) {
        const handler = pending.get(msg.id);
        pending.delete(msg.id);
        handler(msg);
      }
    } catch {
      // ignore malformed CDP event
    }
  });

  ws.addEventListener("close", () => {
    for (const [, handler] of pending) {
      handler({ error: { message: "浏览器窗口已关闭" } });
    }
    pending.clear();
  });

  await new Promise((resolve, reject) => {
    const onAbort = () => {
      try {
        ws.close();
      } catch {}
      reject(new Error("登录已取消"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
    ws.addEventListener(
      "open",
      () => {
        signal?.removeEventListener?.("abort", onAbort);
        resolve();
      },
      { once: true }
    );
    ws.addEventListener(
      "error",
      () => {
        signal?.removeEventListener?.("abort", onAbort);
        reject(new Error("无法连接到浏览器调试 WebSocket"));
      },
      { once: true }
    );
  });

  return {
    targetKind,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) {
          reject(new Error("浏览器连接已断开"));
          return;
        }
        const id = ++seq;
        pending.set(id, (msg) =>
          msg.error ? reject(new Error(msg.error.message || "CDP 错误")) : resolve(msg.result)
        );
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

function sleepWithAbort(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function waitForChildExit(child, ms) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener?.("exit", onExit);
      child.removeListener?.("error", onExit);
      resolve(ok);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(false), ms);
    child.once("exit", onExit);
    child.once("error", onExit);
  });
}

async function stopBrowserProcess(
  child,
  { cdp = null, transport = "none", gracefulMs = 5_000, forceMs = 2_000 } = {}
) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    try {
      cdp?.close?.();
    } catch {}
    return;
  }

  if (transport === "none" || (transport === "port" && process.platform === "darwin")) {
    if (process.platform === "win32" && child.pid) {
      await new Promise((resolve) => {
        execFile(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-Process -Id ${Number(child.pid)} -ErrorAction SilentlyContinue).CloseMainWindow()`,
          ],
          { windowsHide: true, timeout: 4_000 },
          () => resolve()
        );
      });
    } else {
      try {
        child.kill("SIGINT");
      } catch {}
    }
    try {
      cdp?.close?.();
    } catch {}
    if (await waitForChildExit(child, gracefulMs)) return;
  } else if (cdp) {
    try {
      await Promise.race([
        cdp.send("Browser.close").catch(() => {}),
        new Promise((r) => setTimeout(r, 1_500)),
      ]);
    } catch {}
    try {
      cdp.close?.();
    } catch {}
    if (await waitForChildExit(child, 3_000)) return;
  }

  for (const force of [false, true]) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === "win32" && child.pid) {
      await new Promise((resolve) => {
        execFile(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", ...(force ? ["/F"] : [])],
          { windowsHide: true, timeout: 3_000 },
          () => resolve()
        );
      });
      if (!force) {
        try {
          if (child.exitCode === null) child.kill("SIGTERM");
        } catch {}
      } else {
        try {
          if (child.exitCode === null) child.kill("SIGKILL");
        } catch {}
      }
    } else {
      const sig = force ? "SIGKILL" : "SIGTERM";
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {}
      }
    }
    if (await waitForChildExit(child, forceMs)) return;
  }
}

async function readCookiesViaHeadlessReader({
  executable,
  userDataDir,
  targetHost,
  headlessArgs = [],
  readerTimeoutMs = 15_000,
  signal,
  spawnProcess = spawn,
  connectCdp = openBrowserCdpSession,
  setActiveChild,
  setActiveCdp,
}) {
  try {
    fs.rmSync(path.join(userDataDir, "DevToolsActivePort"), { force: true });
  } catch {}

  const readerArgs = buildBrowserArgs(executable, {
    userDataDir,
    url: "about:blank",
    transport: "port",
    headless: true,
    noStartupWindow: true,
    extraArgs: ["--disable-background-networking", "--disable-component-update", ...headlessArgs],
  });

  const reader = spawnProcess(executable, readerArgs, {
    stdio: "ignore",
    detached: process.platform !== "win32",
  });
  setActiveChild?.(reader);

  let spawnError = null;
  let readerExited = false;
  reader.on("error", (err) => {
    spawnError = err;
  });
  reader.on("exit", () => {
    readerExited = true;
  });

  let cdp = null;
  try {
    const portFile = path.join(userDataDir, "DevToolsActivePort");
    const deadline = Date.now() + readerTimeoutMs;
    let dtInfo = null;

    while (Date.now() < deadline && !dtInfo) {
      if (signal?.aborted) throw new Error("登录已取消");
      if (spawnError) throw new Error(`读取登录态时浏览器启动失败：${spawnError.message}`);
      if (readerExited) {
        throw new Error("后台读取登录会话失败（浏览器已退出），请重试或改用「粘贴 Session Cookie」。");
      }
      try {
        dtInfo = parseDevToolsInfo(fs.readFileSync(portFile, "utf8"));
      } catch {
        // wait for DevToolsActivePort
      }
      if (!dtInfo) await sleepWithAbort(150, signal);
    }

    if (!dtInfo) {
      throw new Error("无法连接浏览器的调试目标读取 Cookie，请关闭重试或改用「粘贴 Session Cookie」登录。");
    }

    cdp = await connectCdp({
      port: dtInfo.port,
      wsPath: dtInfo.wsPath,
      signal,
      timeoutMs: Math.min(10_000, readerTimeoutMs),
    });
    setActiveCdp?.(cdp);

    const result =
      cdp.targetKind === "page"
        ? await cdp.send("Network.getAllCookies")
        : await cdp.send("Storage.getCookies");

    return extractSessionFromCdpCookies(result?.cookies, targetHost);
  } finally {
    await stopBrowserProcess(reader, { cdp, transport: "port" });
    setActiveCdp?.(null);
    setActiveChild?.(null);
  }
}

/**
 * Start a browser login window using a persistent plugin profile directory by default
 * (`~/.config/magpie/emrank-browser-profile`) so LinuxDo / EMRank login sessions are
 * remembered across future renewals, or an ephemeral profile when `ephemeral: true`
 * (useful for signing in a second distinct EMRank account).
 *
 * Interactive sign-in runs WITHOUT `--remote-debugging-port` so Cloudflare Turnstile /
 * LinuxDo SSO do not reject the browser with `navigator.webdriver = true`. Once login
 * completion is detected via profile History/Cookies or window exit, the window is
 * closed cleanly and a short loopback headless pass on `about:blank` extracts the
 * `__Host-gateway_session` cookie and verifies it once.
 */
export async function startBrowserLogin({
  origin = "https://emrank.tech",
  browser,
  profileDir,
  ephemeral = false,
  timeoutMs = 5 * 60_000,
  pollMs = 500,
  settleMs = 1_200,
  readerTimeoutMs = 15_000,
  verifySession,
  log = () => {},
  signal: externalSignal,
  launchArgs = [],
  headlessArgs = [],
  lockRoot,
  spawnProcess = spawn,
  findBrowsers = findBrowserExecutables,
  connectCdp = openBrowserCdpSession,
  sqliteOpen,
  sqliteVisitsOpen,
  now = () => Date.now(),
  stat = statKind,
} = {}) {
  const normalizedOrigin = normalizeOrigin(origin);
  const targetHost = new URL(normalizedOrigin).hostname.toLowerCase();
  const loginUrl = `${normalizedOrigin}/login`;

  const executables = await findBrowsers({ browser });
  if (!executables.length) {
    throw new Error(NO_BROWSER_MESSAGE);
  }
  const executable = executables[0];

  const userDataDir = ephemeral
    ? fs.mkdtempSync(path.join(os.tmpdir(), "magpie-emrank-browser-"))
    : profileDir || defaultProfileDir();

  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });

  let releaseLock = null;
  try {
    releaseLock = await lockProfile(userDataDir, {
      ...(lockRoot ? { lockRoot } : {}),
    });
    checkAndCleanProfileLocks(userDataDir);
  } catch (err) {
    await releaseLock?.().catch(() => {});
    if (ephemeral) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    }
    throw err;
  }

  const abortController = new AbortController();
  const { signal } = abortController;
  const onExternalAbort = () => abortController.abort();
  if (externalSignal?.aborted) abortController.abort();
  else externalSignal?.addEventListener?.("abort", onExternalAbort, { once: true });

  const baselineUs = readLaunchBaselineUs(userDataDir, targetHost, {
    ...(sqliteOpen ? { sqliteCookies: sqliteOpen } : {}),
    ...(sqliteVisitsOpen ? { sqliteVisits: sqliteVisitsOpen } : {}),
  });
  const nowUs = (now() + CHROMIUM_EPOCH_OFFSET_MS) * 1000;
  const minTimestampUs = Math.max(nowUs - 1_000_000, baselineUs + 1);

  let activeChild = null;
  let activeCdp = null;
  let activeTransport = "none";
  let cleanupPromise = null;

  const cleanup = () => {
    cleanupPromise ??= (async () => {
      externalSignal?.removeEventListener?.("abort", onExternalAbort);
      await stopBrowserProcess(activeChild, {
        cdp: activeCdp,
        transport: activeTransport,
      }).catch(() => {});
      activeCdp = null;
      activeChild = null;
      await releaseLock?.().catch(() => {});
      releaseLock = null;
      if (ephemeral) {
        try {
          fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 });
        } catch {}
      }
    })();
    return cleanupPromise;
  };

  log(`启动浏览器登录窗口（无调试端口模式）：${executable} (profile: ${userDataDir})`);
  const interactiveArgs = buildBrowserArgs(executable, {
    userDataDir,
    url: loginUrl,
    transport: "none",
    headless: false,
    stat,
    extraArgs: launchArgs,
  });

  const interactiveChild = spawnProcess(executable, interactiveArgs, {
    stdio: "ignore",
    detached: process.platform !== "win32",
  });
  activeChild = interactiveChild;
  activeTransport = "none";

  let spawnError = null;
  let childExited = false;
  interactiveChild.on("error", (err) => {
    spawnError = err;
  });
  interactiveChild.on("exit", () => {
    childExited = true;
  });

  const waitForLogin = (async () => {
    try {
      const deadline = now() + timeoutMs;
      let finishedBy = "";
      let lastLogBucket = 0;

      while (now() < deadline) {
        if (signal.aborted) throw new Error("登录已取消");
        if (spawnError) throw new Error(`浏览器启动失败：${spawnError.message}`);
        if (childExited) {
          finishedBy = "closed";
          break;
        }

        const consoleShown = profileShowsConsole(userDataDir, {
          origin: normalizedOrigin,
          minTimestampUs,
          ...(sqliteVisitsOpen ? { sqliteOpen: sqliteVisitsOpen } : {}),
        });
        const cookieSaved = profileHasNewSessionCookie(userDataDir, {
          targetHost,
          minTimestampUs,
          nowMs: now(),
          ...(sqliteOpen ? { sqliteOpen } : {}),
        });

        if (consoleShown || cookieSaved) {
          finishedBy = "detected";
          log("检测到 EMRank 登录完成，正在关闭登录窗口并校验会话");
          if (settleMs > 0) await sleepWithAbort(settleMs, signal);
          break;
        }

        const elapsedSec = Math.max(0, Math.round((timeoutMs - (deadline - now())) / 1000));
        const bucket = Math.floor(elapsedSec / 20);
        if (bucket > lastLogBucket) {
          lastLogBucket = bucket;
          log(`已等待 ${elapsedSec}s，请在浏览器中完成人机验证与 EMRank 登录`);
        }

        await sleepWithAbort(pollMs, signal);
      }

      if (signal.aborted) throw new Error("登录已取消");
      if (spawnError) throw new Error(`浏览器启动失败：${spawnError.message}`);
      if (!finishedBy) {
        throw new Error(
          "等待浏览器登录超时（5 分钟），请重试；若 Cloudflare 验证持续阻拦，可改用「粘贴 Session Cookie」方式登录。"
        );
      }

      await stopBrowserProcess(interactiveChild, { transport: "none" });
      activeChild = null;
      if (signal.aborted) throw new Error("登录已取消");

      activeTransport = "port";
      const extracted = await readCookiesViaHeadlessReader({
        executable,
        userDataDir,
        targetHost,
        headlessArgs,
        readerTimeoutMs,
        signal,
        spawnProcess,
        connectCdp,
        setActiveChild: (c) => {
          activeChild = c;
        },
        setActiveCdp: (c) => {
          activeCdp = c;
        },
      });

      if (!extracted) {
        if (finishedBy === "closed") {
          throw new Error(
            "登录窗口已关闭，未检测到已登录的 EMRank 会话（请先完成登录再关闭窗口，或改用「粘贴 Session Cookie」）。"
          );
        }
        throw new Error("未读取到 EMRank 登录会话 Cookie，请重试或改用「粘贴 Session Cookie」。");
      }

      if (signal.aborted) throw new Error("登录已取消");
      if (typeof verifySession !== "function") {
        throw new Error("内部错误：缺少会话校验函数");
      }

      let session;
      try {
        session = await verifySession(normalizedOrigin, extracted.cookieHeader, { signal });
      } catch (err) {
        if (signal.aborted) throw new Error("登录已取消");
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `EMRank 会话校验失败（${detail}）。请重新登录，或改用「粘贴 Session Cookie」。`
        );
      }

      if (!session?.authenticated || !session?.user) {
        throw new Error(
          "EMRank 登录会话无效或已过期，请在浏览器中重新完成登录后再试（或改用「粘贴 Session Cookie」）。"
        );
      }

      log("EMRank 会话校验通过，正在自动同步密钥");
      return {
        cookieHeader: extracted.cookieHeader,
        session,
      };
    } finally {
      await cleanup();
    }
  })();

  waitForLogin.catch(() => {});

  return {
    loginUrl,
    profileDir: userDataDir,
    promise: waitForLogin,
    async abort() {
      abortController.abort();
      await cleanup();
    },
  };
}
