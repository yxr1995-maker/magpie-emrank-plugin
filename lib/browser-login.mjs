import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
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

const MAC_APP_BUNDLES = [
  ["Google Chrome.app", "Google Chrome"],
  ["Microsoft Edge.app", "Microsoft Edge"],
  ["Brave Browser.app", "Brave Browser"],
  ["Arc.app", "Arc"],
  ["Chromium.app", "Chromium"],
  ["Vivaldi.app", "Vivaldi"],
  ["Helium.app", "Helium"],
  ["Google Chrome Canary.app", "Google Chrome Canary"],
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

export const NO_BROWSER_MESSAGE =
  "未检测到可用的 Chromium 内核浏览器（Chrome / Edge / Brave / Arc / Chromium）。可安装上述任一浏览器，或在插件选项中配置 {\"browser\": \"浏览器可执行文件完整路径\"}，或改用「粘贴 Session Cookie」方式登录。";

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
 * Build CLI arguments for launching a dedicated Chromium login window with CDP enabled.
 * Note: Chrome 136+ explicitly prohibits `--remote-debugging-port` on the default User Data Dir,
 * and an already-running default browser ignores debug flags when opening a tab, so a dedicated
 * persistent `--user-data-dir` is required.
 */
export function buildBrowserArgs(
  executable,
  { userDataDir, url, platform = process.platform, stat = statKind }
) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const isPortableChromePlus =
    platform === "win32" &&
    ["chrome++.ini", "version.dll"].some(
      (marker) => stat(p.join(p.dirname(executable), marker)) === "file"
    );

  return [
    ...(isPortableChromePlus ? ["--portable"] : []),
    `--user-data-dir=${userDataDir}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    "--new-window",
    url,
  ];
}

export function parseDevToolsPort(content) {
  const port = Number(String(content || "").split(/\r?\n/)[0]);
  return Number.isInteger(port) && port > 0 ? port : null;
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

async function openCdpSession(port, signal, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let wsUrl = null;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("登录已取消");
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2_500),
      });
      if (res.ok) {
        const targets = await res.json();
        const page = Array.isArray(targets)
          ? targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
          : null;
        if (page?.webSocketDebuggerUrl) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {
      // wait for DevTools HTTP endpoint
    }
    await new Promise((r) => setTimeout(r, 350));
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
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("无法连接到浏览器调试 WebSocket")), {
      once: true,
    });
  });

  return {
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
    if (signal?.aborted) {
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

/**
 * Start a browser login window using a persistent plugin profile directory by default
 * (`~/.config/magpie/emrank-browser-profile`) so LinuxDo / EMRank login sessions are
 * remembered across future renewals, or an ephemeral profile when `ephemeral: true`
 * (useful for signing in a second distinct EMRank account).
 */
export async function startBrowserLogin({
  origin = "https://emrank.tech",
  browser,
  profileDir,
  ephemeral = false,
  timeoutMs = 5 * 60_000,
  verifySession,
  log = () => {},
} = {}) {
  const normalizedOrigin = normalizeOrigin(origin);
  const targetHost = new URL(normalizedOrigin).hostname.toLowerCase();
  const loginUrl = `${normalizedOrigin}/login`;

  const executables = await findBrowserExecutables({ browser });
  if (!executables.length) {
    throw new Error(NO_BROWSER_MESSAGE);
  }

  const executable = executables[0];
  const userDataDir = ephemeral
    ? fs.mkdtempSync(path.join(os.tmpdir(), "magpie-emrank-browser-"))
    : profileDir || defaultProfileDir();

  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  for (const staleFile of ["DevToolsActivePort", "SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try {
      fs.rmSync(path.join(userDataDir, staleFile), { force: true });
    } catch {}
  }

  const abortController = new AbortController();
  const { signal } = abortController;

  let child = null;
  let cdp = null;
  let cleanedUp = false;
  let childExited = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      cdp?.close();
    } catch {}
    try {
      if (child && !childExited) {
        child.kill();
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
    if (ephemeral) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 });
      } catch {}
    }
  };

  log(`启动浏览器登录窗口：${executable} (profile: ${userDataDir})`);
  child = spawn(executable, buildBrowserArgs(executable, { userDataDir, url: loginUrl }), {
    stdio: "ignore",
    detached: false,
  });

  let spawnError = null;
  child.on("error", (err) => {
    spawnError = err;
  });
  child.on("exit", () => {
    childExited = true;
  });

  const waitForLogin = (async () => {
    try {
      const portFile = path.join(userDataDir, "DevToolsActivePort");
      const portDeadline = Date.now() + 25_000;
      let port = null;

      while (Date.now() < portDeadline && !port) {
        if (signal.aborted) throw new Error("登录已取消");
        if (spawnError) throw new Error(`浏览器启动失败：${spawnError.message}`);
        if (childExited) throw new Error("浏览器窗口在就绪前已退出，请重试。");
        try {
          port = parseDevToolsPort(fs.readFileSync(portFile, "utf8"));
        } catch {
          // file not written yet
        }
        if (!port) await sleepWithAbort(250, signal);
      }

      if (!port) {
        throw new Error("未获取到浏览器调试端口，请关闭重试或改用粘贴 Session Cookie 登录。");
      }

      cdp = await openCdpSession(port, signal);
      await cdp.send("Network.enable");

      // If switching/adding a new account (`ephemeral`), clean cookies already empty;
      // in persistent mode, if an expired EMRank cookie exists, clear only EMRank's stale cookie once so login page doesn't loop.
      let clearedExpiredOnce = false;
      const deadline = Date.now() + timeoutMs;
      let lastRejectedToken = "";

      while (Date.now() < deadline) {
        if (signal.aborted) throw new Error("登录已取消");
        if (childExited) throw new Error("浏览器窗口已关闭，登录未完成。");

        let cookiesResult;
        try {
          cookiesResult = await cdp.send("Network.getAllCookies");
        } catch {
          if (childExited || signal.aborted) {
            throw new Error(signal.aborted ? "登录已取消" : "浏览器窗口已关闭，登录未完成。");
          }
          await sleepWithAbort(800, signal);
          continue;
        }

        const extracted = extractSessionFromCdpCookies(cookiesResult?.cookies, targetHost);
        if (extracted && extracted.sessionValue !== lastRejectedToken) {
          try {
            const session = await verifySession(normalizedOrigin, extracted.cookieHeader);
            if (session?.authenticated && session?.user) {
              log("检测到 EMRank 登录成功，正在自动同步密钥并关闭窗口");
              try {
                await cdp.send("Browser.close");
              } catch {}
              return {
                cookieHeader: extracted.cookieHeader,
                session,
              };
            }
            lastRejectedToken = extracted.sessionValue;
            if (!clearedExpiredOnce) {
              clearedExpiredOnce = true;
              try {
                await cdp.send("Network.deleteCookies", {
                  name: SESSION_COOKIE_NAME,
                  domain: targetHost,
                });
              } catch {}
            }
          } catch {
            // Transient error or unauthenticated 401
            lastRejectedToken = extracted.sessionValue;
          }
        }

        await sleepWithAbort(1_200, signal);
      }

      throw new Error("等待浏览器登录超时（5 分钟），请重试。");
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
