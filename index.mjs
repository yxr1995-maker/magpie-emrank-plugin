import {
  DEFAULT_ORIGIN,
  EmrankApiError,
  claimCheckIn,
  formatReward,
  formatTokenQuota,
  getAccount,
  getCatalogModels,
  getCheckInStatus,
  getGatewayModels,
  getSession,
  normalizeOrigin,
  normalizeSessionCookie,
  resolveOrCreateApiKey,
} from "./lib/emrank-api.mjs";
import { startBrowserLogin } from "./lib/browser-login.mjs";

const PROVIDER_ID = "emrank";
const PROVIDER_NAME = "EMRank";
const DEFAULT_NPM = "@ai-sdk/openai-compatible";
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;

function inferModelKind(id) {
  const lower = String(id || "").toLowerCase();
  if (lower.includes("rerank")) return "reranker";
  if (lower.startsWith("jev-") || lower.includes("decision")) return "decision";
  return "embedding";
}

function buildModelTag(m) {
  const kind = m.kind || inferModelKind(m.id);
  if (kind === "reranker") return "rerank";
  if (kind === "decision") return "decision";
  const parts = ["embed"];
  if (m.default_dimensions) parts.push(`${m.default_dimensions}d`);
  else if (m.supports_images) parts.push("img");
  return parts.join(" · ").slice(0, 16);
}

/**
 * Convert an EMRank catalog model into a Magpie/OpenCode Model object.
 *
 * IMPORTANT (Magpie `internal/provider/plugins.go` `pluginTalks`):
 * Do NOT set `capabilities.output = { text: false }` here! In upstream Magpie,
 * `pluginCatalog()` drops any plugin model whose `outputs` lacks `"text"`, `"image"`,
 * or `"video"`, causing the provider modal to display `0 个模型` and preventing
 * `/v1/embeddings`, `/v1/rerank`, and `/v1/systemone` from resolving the model.
 * Keeping `output: { text: true }` exposes all models in the provider list and
 * retrieval routes while `decides: true` marks System One classifier models.
 */
function mapCatalogModel(m, origin) {
  const id = String(m.id);
  const kind = m.kind || inferModelKind(id);
  const ratio = Number(m.modelratio);
  const isDecision = kind === "decision";

  const model = {
    id,
    name: id,
    api: {
      id,
      url: `${origin}/v1`,
      npm: DEFAULT_NPM,
    },
    limit: {
      context: Number(m.context_tokens) > 0 ? Number(m.context_tokens) : 8192,
      output: 0,
    },
    capabilities: {
      reasoning: false,
      toolcall: false,
      attachment: Boolean(m.supports_images),
      input: {
        text: true,
        image: Boolean(m.supports_images),
      },
      output: {
        text: true,
      },
    },
    cost: {
      input: 0,
      output: 0,
      cache: { read: 0, write: 0 },
    },
    tag: buildModelTag({ ...m, kind }),
  };

  if (m.modelratio !== undefined && m.modelratio !== null && m.modelratio !== "") {
    if (Number.isFinite(ratio) && ratio > 0) {
      model.rate = ratio;
    } else if (ratio === 0) {
      model.free = true;
    }
  }
  if (m.released_on) {
    model.release_date = String(m.released_on);
  }
  if (isDecision) {
    model.decides = true;
  }

  return model;
}

function mapGatewayModel(m, origin) {
  const id = String(m.id);
  const kind = m.kind || inferModelKind(id);
  return mapCatalogModel({ id, kind, available: true }, origin);
}

function buildSessionAuthSuccess({ origin, sessionCookie, user, apiKey, keyName, authMode }) {
  const accountLabel =
    user.display_name || user.username || (user.id ? `emrank-${user.id}` : "emrank-user");
  const uid = user.id !== undefined && user.id !== null ? String(user.id) : undefined;

  return {
    type: "success",
    key: apiKey,
    accountId: String(accountLabel),
    ...(uid ? { uid } : {}),
    metadata: {
      accountId: String(accountLabel),
      userId: user.id,
      username: user.username,
      displayName: user.display_name,
      sessionCookie,
      origin,
      keyName,
      authMode,
    },
  };
}

async function executeCheckIn(auth) {
  const sessionCookie = auth?.metadata?.sessionCookie;
  const origin = normalizeOrigin(auth?.metadata?.origin);

  if (!sessionCookie) {
    return {
      outcome: "ineligible",
      message: "当前账号仅使用 API Key 登录，未保存会话，无法执行签到；请通过「浏览器登录 EMRank」重新登录。",
    };
  }

  try {
    const statusRes = await getCheckInStatus(origin, sessionCookie);

    if (statusRes?.available === false) {
      return {
        outcome: "inactive",
        message: statusRes?.state?.message || "EMRank 当前未开放签到活动。",
      };
    }

    const state = statusRes?.state || {};
    const status = state.status;

    if (status === "already_claimed") {
      const rewardText = formatReward(state.record?.reward);
      return {
        outcome: "done",
        ...(rewardText ? { credit: rewardText } : {}),
        message:
          state.message ||
          `今日（${statusRes?.today || "今天"}）已签到${rewardText ? `，已领取 ${rewardText}` : ""}`,
      };
    }

    if (status === "before_open") {
      return {
        outcome: "failed",
        message: state.message || "尚未到今日签到开放时间，Magpie 稍后将自动重试。",
      };
    }

    if (state.can_claim === false && status && status !== "ready") {
      return {
        outcome: "ineligible",
        message: state.message || `当前状态（${status}）不可签到。`,
      };
    }

    const claimRes = await claimCheckIn(origin, sessionCookie);
    const reward = claimRes?.record?.reward ?? claimRes?.state?.record?.reward;
    const rewardText = formatReward(reward);

    return {
      outcome: "claimed",
      ...(rewardText ? { credit: rewardText } : {}),
      message:
        claimRes?.message ||
        (rewardText ? `签到成功，获得 ${rewardText}` : "签到成功"),
    };
  } catch (err) {
    if (err instanceof EmrankApiError && err.code === "CLOUDFLARE_CHALLENGE") {
      return {
        outcome: "failed",
        message: err.message,
      };
    }
    if (err instanceof EmrankApiError && (err.status === 401 || err.status === 403)) {
      return {
        outcome: "failed",
        message: "EMRank 登录会话已过期，请在 Magpie 中重新使用浏览器登录。",
      };
    }
    return {
      outcome: "failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function EMRankPlugin(input = {}, options = {}) {
  const defaultOrigin = normalizeOrigin(options?.origin || DEFAULT_ORIGIN);
  const loginTimeoutMs = Number(options?.loginTimeoutMs) || DEFAULT_LOGIN_TIMEOUT_MS;
  const runBrowserLogin =
    typeof options?.browserLogin === "function" ? options.browserLogin : startBrowserLogin;

  const log = (message) => {
    try {
      input?.client?.app?.log?.({
        body: { service: PROVIDER_ID, level: "info", message },
      });
    } catch {}
  };

  function makeBrowserOAuthMethod({ label, ephemeral }) {
    return {
      type: "oauth",
      label,
      authorize: async (_inputs, { signal } = {}) => {
        if (signal?.aborted) {
          return {
            type: "failed",
            error: "登录已取消",
          };
        }

        let callbackConsumed = false;

        return {
          url: "",
          opened: true,
          instructions: ephemeral
            ? "已打开独立无痕登录窗口（无调试端口模式，用于添加多个账号）：请在窗口中完成人机验证与 LinuxDo / 密码登录，完成后窗口会自动关闭并同步密钥。若 Cloudflare 验证持续阻拦，可关闭窗口并改用「粘贴 Session Cookie」。"
            : "已打开持久化登录窗口（无调试端口模式，配置保存在 ~/.config/magpie/emrank-browser-profile，首次登录 LinuxDo 后会自动记住登录态）：请在窗口中完成人机验证与登录，完成后窗口会自动关闭并同步密钥。若在 macOS 上手动关闭窗口，请按 Cmd+Q 退出；若 Cloudflare 验证持续阻拦，可改用「粘贴 Session Cookie」。",
          method: "auto",
          callback: async (_code, { signal: callbackSignal } = {}) => {
            if (callbackConsumed) {
              return {
                type: "failed",
                error: "本次登录回调已处理，请勿重复提交；如需重新登录请重新发起。",
              };
            }
            callbackConsumed = true;

            if (callbackSignal?.aborted) {
              return {
                type: "failed",
                error: "登录已取消",
              };
            }

            let sessionFlow = null;
            const onAbort = () => {
              sessionFlow?.abort?.().catch(() => {});
            };
            callbackSignal?.addEventListener?.("abort", onAbort, { once: true });

            try {
              sessionFlow = await runBrowserLogin({
                origin: defaultOrigin,
                browser: options?.browser,
                profileDir: options?.profileDir,
                ephemeral,
                timeoutMs: loginTimeoutMs,
                verifySession: getSession,
                log,
                signal: callbackSignal,
              });
              if (callbackSignal?.aborted) {
                onAbort();
              }
              const { cookieHeader, session } = await sessionFlow.promise;
              const resolved = await resolveOrCreateApiKey(defaultOrigin, cookieHeader);
              return buildSessionAuthSuccess({
                origin: defaultOrigin,
                sessionCookie: cookieHeader,
                user: session.user,
                apiKey: resolved.apiKey,
                keyName: resolved.keyName,
                authMode: "browser",
              });
            } catch (err) {
              return {
                type: "failed",
                error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
              };
            } finally {
              callbackSignal?.removeEventListener?.("abort", onAbort);
              await sessionFlow?.abort?.().catch(() => {});
            }
          },
        };
      },
    };
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] ??= {
        name: PROVIDER_NAME,
        npm: DEFAULT_NPM,
        api: `${defaultOrigin}/v1`,
        decide: true,
        models: {},
      };
    },

    auth: {
      provider: PROVIDER_ID,
      maxConcurrency: 8,

      methods: [
        makeBrowserOAuthMethod({
          label: "浏览器登录 EMRank（推荐：持久化记住 LinuxDo 登录态、自动取 Key 与签到）",
          ephemeral: false,
        }),
        makeBrowserOAuthMethod({
          label: "浏览器登录新小号（干净无痕窗口，用于添加多个 EMRank 账号）",
          ephemeral: true,
        }),
        {
          type: "api",
          label: "粘贴 Session Cookie（直接从默认浏览器 F12 复制，支持签到与查额度）",
          prompts: [
            {
              type: "password",
              key: "sessionCookie",
              message: "输入默认浏览器中 emrank.tech 的 __Host-gateway_session Cookie（值或整行 Cookie 均可）",
              placeholder: "__Host-gateway_session=...",
              validate: (v) =>
                v && String(v).trim().length > 0 ? undefined : "请输入有效的 Session Cookie",
            },
            {
              type: "password",
              key: "apiKey",
              message: "EMRank API Key（可选：留空将自动复用现有密钥或创建 magpie-auto 密钥）",
              placeholder: "留空自动获取 / 创建",
            },
            {
              type: "text",
              key: "origin",
              message: "EMRank 站点地址（可选，默认 https://emrank.tech）",
              placeholder: DEFAULT_ORIGIN,
            },
          ],
          authorize: async (inputs) => {
            const origin = normalizeOrigin(inputs?.origin || defaultOrigin);
            const sessionCookie = normalizeSessionCookie(inputs?.sessionCookie);
            if (!sessionCookie) {
              return { type: "failed", error: "Session Cookie 不能为空" };
            }

            try {
              const session = await getSession(origin, sessionCookie);
              if (!session?.authenticated || !session?.user) {
                return {
                  type: "failed",
                  error:
                    "Session Cookie 未通过身份验证，请确认已在浏览器登录 emrank.tech 并复制最新的 __Host-gateway_session。",
                };
              }

              let apiKey = (inputs?.apiKey || "").trim();
              let keyName = "custom";

              if (apiKey) {
                await getGatewayModels(origin, apiKey);
              } else {
                const resolved = await resolveOrCreateApiKey(origin, sessionCookie);
                apiKey = resolved.apiKey;
                keyName = resolved.keyName;
              }

              return buildSessionAuthSuccess({
                origin,
                sessionCookie,
                user: session.user,
                apiKey,
                keyName,
                authMode: "session",
              });
            } catch (err) {
              return {
                type: "failed",
                error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
              };
            }
          },
        },
        {
          type: "api",
          label: "仅使用 API Key（仅调用模型，不支持签到和余额查询）",
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "输入在 EMRank 控制台创建的 API Key",
              placeholder: "sk-...",
              validate: (v) =>
                v && String(v).trim().length > 0 ? undefined : "请输入有效的 API Key",
            },
            {
              type: "text",
              key: "origin",
              message: "EMRank 站点地址（可选，默认 https://emrank.tech）",
              placeholder: DEFAULT_ORIGIN,
            },
          ],
          authorize: async (inputs) => {
            const origin = normalizeOrigin(inputs?.origin || defaultOrigin);
            const apiKey = (inputs?.apiKey || "").trim();
            if (!apiKey) {
              return { type: "failed", error: "API Key 不能为空" };
            }

            try {
              await getGatewayModels(origin, apiKey);
              return {
                type: "success",
                key: apiKey,
                metadata: {
                  origin,
                  authMode: "apikey",
                },
              };
            } catch (err) {
              return {
                type: "failed",
                error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
              };
            }
          },
        },
      ],

      loader: async (getAuth) => {
        const auth = await getAuth();
        const origin = normalizeOrigin(auth?.metadata?.origin || defaultOrigin);
        const apiKey = auth?.key || "";
        if (!apiKey) return {};

        return {
          baseURL: `${origin}/v1`,
          apiKey,
          headers: {
            Authorization: `Bearer ${apiKey}`,
          },
          fetch: async (url, init = {}) => {
            const headers = new Headers(init.headers || {});
            if (apiKey && !headers.has("Authorization")) {
              headers.set("Authorization", `Bearer ${apiKey}`);
            }

            let targetUrl = typeof url === "string" ? url : url.toString();
            if (targetUrl.endsWith("/systemone")) {
              targetUrl = targetUrl.replace(/\/systemone$/, "/decisions");
            }

            return fetch(targetUrl, {
              ...init,
              headers,
            });
          },
        };
      },

      usage: async (getAuth) => {
        const auth = await getAuth();
        const origin = normalizeOrigin(auth?.metadata?.origin || defaultOrigin);
        const sessionCookie = auth?.metadata?.sessionCookie;
        const userLabel =
          auth?.metadata?.displayName || auth?.metadata?.username || auth?.metadata?.accountId;

        if (!sessionCookie) {
          return {
            plan: "API Key",
            ...(userLabel ? { user: userLabel } : {}),
            windows: [],
          };
        }

        try {
          const [account, checkInStatus] = await Promise.all([
            getAccount(origin, sessionCookie),
            getCheckInStatus(origin, sessionCookie).catch(() => null),
          ]);

          const quotaInfo = formatTokenQuota(account?.quota);
          const windows = [
            {
              name: "Token 余额",
              balance: quotaInfo.mTokens,
              unit: "M Tokens",
              display: quotaInfo.text,
              aside: true,
            },
          ];

          const actions = [];
          const checkInState = checkInStatus?.state;
          if (checkInStatus?.available !== false && checkInState?.can_claim) {
            actions.push({
              id: "checkin",
              label: "立即签到",
            });
          }

          return {
            plan: PROVIDER_NAME,
            ...(userLabel ? { user: userLabel } : {}),
            balance: quotaInfo.text,
            windows,
            ...(actions.length > 0 ? { actions } : {}),
          };
        } catch (err) {
          if (err instanceof EmrankApiError && err.code === "CLOUDFLARE_CHALLENGE") {
            return {
              plan: PROVIDER_NAME,
              ...(userLabel ? { user: userLabel } : {}),
              error: err.message,
              windows: [],
            };
          }
          if (err instanceof EmrankApiError && (err.status === 401 || err.status === 403)) {
            return {
              plan: PROVIDER_NAME,
              ...(userLabel ? { user: userLabel } : {}),
              error: "EMRank 登录会话已过期，请点击重新通过浏览器登录。",
              signIn: "expired",
              windows: [],
            };
          }
          return {
            plan: PROVIDER_NAME,
            ...(userLabel ? { user: userLabel } : {}),
            error: err instanceof Error ? err.message : String(err),
            windows: [],
          };
        }
      },

      checkin: async (getAuth) => {
        const auth = await getAuth();
        return executeCheckIn(auth);
      },

      action: async (getAuth, _provider, actionId) => {
        if (actionId === "checkin") {
          const auth = await getAuth();
          const res = await executeCheckIn(auth);
          if (res.outcome === "failed" || res.outcome === "ineligible") {
            throw new Error(res.message || "签到失败");
          }
        }
      },
    },

    provider: {
      id: PROVIDER_ID,
      models: async (provider, { auth } = {}) => {
        const origin = normalizeOrigin(auth?.metadata?.origin || defaultOrigin);
        const sessionCookie = auth?.metadata?.sessionCookie;
        const apiKey = auth?.key;

        if (sessionCookie) {
          try {
            const catalog = await getCatalogModels(origin, sessionCookie);
            const result = {};
            for (const m of catalog) {
              if (!m?.id || m.available === false) continue;
              result[m.id] = mapCatalogModel(m, origin);
            }
            if (Object.keys(result).length > 0) {
              return result;
            }
          } catch {
            // Fall through to /v1/models
          }
        }

        if (apiKey) {
          try {
            const list = await getGatewayModels(origin, apiKey);
            const result = {};
            for (const m of list) {
              if (!m?.id) continue;
              result[m.id] = mapGatewayModel(m, origin);
            }
            if (Object.keys(result).length > 0) {
              return result;
            }
          } catch (err) {
            if (err instanceof EmrankApiError && (err.status === 401 || err.status === 403)) {
              throw Object.assign(new Error("EMRank API Key 无效或已失效，请重新登录"), {
                signIn: "expired",
              });
            }
            return provider?.models || {};
          }
        }

        return provider?.models || {};
      },
    },
  };
}

export const _internal = {
  inferModelKind,
  buildModelTag,
  mapCatalogModel,
  mapGatewayModel,
  executeCheckIn,
};
