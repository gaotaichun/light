// 「拿 key」的主流程：会话 token → 实例 → 读 .env → 校验 → 返回 key 与 base URL。

import { listInstances, listModels, pickInstance, readAccount } from "./api.mjs"
import { defaultEnvPath, parseEnvText, parseExecOutput, readEnvViaExec, readTextViaFileChannel } from "./channel.mjs"

export const trim = (v) => (typeof v === "string" ? v.trim() : "")

/** 打印时把 key 打码，日志里永远不出现完整 key。 */
export function maskKey(key) {
  const k = trim(key)
  if (!k) return ""
  if (k.length <= 10) return `${k.slice(0, 2)}…${k.slice(-2)}`
  return `${k.slice(0, 6)}…${k.slice(-4)}`
}

/**
 * 用会话 token 把账号里那把 OpenAI 兼容 key 读出来。
 *
 * @param {object} edition EDITIONS 里的版本对象
 * @param {string} token   lc_session（Cookie 里的值）
 * @param {object} options instanceId 指定实例 / envPath 远端 .env 路径（不给就按实例用户推） / log 进度回调
 * @returns {Promise<object>} { edition, account, instanceId, instanceName, baseURL, apiKey, models, source }
 */
export async function resolveKey(edition, token, options = {}) {
  const clean = trim(token)
  if (!clean) throw new Error("没有会话 token：先 light login，或用 --token 传 lc_session")
  const {
    instanceId,
    envPath = process.env.LIGHT_ENV_PATH || "",
    log = () => {},
    fetchImpl = fetch,
    WebSocketImpl = globalThis.WebSocket,
    maxBytes,
    timeoutMs,
  } = options
  // 只记用户显式给的路径；留空就让通道按实例的登录用户推 /home/<用户>/.hermes/.env
  const explicitPath = trim(envPath)

  const account = await readAccount(edition, clean, { fetchImpl })
  log(`${edition.label}（${edition.site}）：会话有效${account.name ? `，账号 ${account.name}` : ""}`)

  const { items } = await listInstances(edition, clean, { fetchImpl })
  const instance = pickInstance(items, { instanceId })
  const instanceName = trim(instance.name) || instance.instance_id
  log(`实例：${instanceName}（${instance.instance_id}，状态 ${instance.status ?? "?"}）`)
  if (instance.status && String(instance.status).toLowerCase() !== "running") {
    log("注意：这个实例当前不是 Running，文件通道大概率读不到内容")
  }

  let source = "file-channel"
  let usedPath = explicitPath || defaultEnvPath(instance.username)
  const pathLabel = () => usedPath || "实例里的 .env"
  let env = { key: "", base: "" }
  try {
    const { text, path } = await readTextViaFileChannel(edition, clean, instance, explicitPath, {
      fetchImpl,
      WebSocketImpl,
      ...(maxBytes ? { maxBytes } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    })
    usedPath = path
    env = parseEnvText(text)
    if (!env.key) {
      // 文件读到了但没有 key 是确定性结论，不再回退
      throw new Error(`实例里 ${pathLabel()} 没有 CUSTOM_API_KEY —— 这个账号可能还没配好模型`)
    }
  } catch (error) {
    if (/没有 CUSTOM_API_KEY/.test(error?.message ?? "")) throw error
    log(`文件通道不可用（${error?.message ?? error}），改用 debug/exec`)
    source = "exec"
    const exec = await readEnvViaExec(edition, clean, instance, { envPath: explicitPath, fetchImpl })
    usedPath = exec.path
    const out = parseExecOutput(exec.output)
    if (out.missing) throw new Error(`实例里还没有 ${pathLabel()}（实例可能刚建好、还没初始化完），过一会儿再试`)
    if (!out.key) throw new Error(`实例里 ${pathLabel()} 没有 CUSTOM_API_KEY —— 这个账号可能还没配好模型`)
    env = { key: out.key, base: out.base }
  }

  const baseURL = trim(env.base) || edition.tokenBase
  let models = []
  try {
    const catalog = await listModels(baseURL, env.key, { fetchImpl })
    models = catalog.ids
  } catch (error) {
    log(`key 读到了，但模型目录没拉通（${error?.message ?? error}）`)
  }

  return {
    edition: edition.id,
    editionLabel: edition.label,
    site: edition.site,
    apiBase: edition.api,
    tokenBase: edition.tokenBase,
    account: account.name,
    instanceId: instance.instance_id,
    instanceName,
    status: instance.status ?? "",
    envPath: usedPath,
    baseURL,
    apiKey: env.key,
    models,
    source,
  }
}
