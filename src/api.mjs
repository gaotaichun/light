// LightVela 控制台 API 的最小封装：会话鉴权、实例列表、模型目录、短信登录。
// 除了登录本身，全部调用都只读。

const trim = (v) => (typeof v === "string" ? v.trim() : "")

/**
 * 调一次 LightVela 控制台接口。
 * 鉴权两种外形都兜住：先 `Authorization: Bearer <lc_session>`，被 401 再换
 * `Cookie: lc_session=<lc_session>` 重试一次（国际版实测只有 Cookie 方式认）。
 */
export async function lightCall(edition, path, { method = "GET", body, token, signal, fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  const attempt = async (headers) => {
    const res = await fetchImpl(edition.api + path, {
      method,
      headers,
      signal: signal ?? (timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = text
    }
    return { res, data }
  }

  const headers = {}
  if (body !== undefined) headers["Content-Type"] = "application/json"

  let { res, data } = await attempt(token ? { ...headers, Authorization: `Bearer ${token}` } : headers)
  if (token && res.status === 401) {
    ;({ res, data } = await attempt({ ...headers, Cookie: `lc_session=${token}` }))
  }
  if (!res.ok) {
    const raw = data?.error?.message ?? data?.message ?? data?.error ?? (typeof data === "string" ? data : "")
    const err = new Error(trim(String(raw)) || `LightVela 返回 ${res.status}`)
    err.status = res.status
    err.body = data
    throw err
  }
  return data
}

/** 会话令牌的几种外形都见过：/auth/sms/verify 与 /auth/session 返回结构不同。 */
export function tokenOf(payload) {
  const boxes = [payload, payload?.session, payload?.data, payload?.data?.session]
  for (const box of boxes) {
    const t = trim(box?.sessionToken ?? box?.session_token ?? box?.token)
    if (t) return t
  }
  return ""
}

export function userOf(payload) {
  return payload?.user ?? payload?.session?.user ?? payload?.data?.user ?? null
}

// ---------------------------------------------------------------- 短信登录（国内版）

export async function smsSend(edition, phone, options = {}) {
  if (!edition.sms) throw new Error(`${edition.label}（${edition.site}）没有短信登录，只能粘 lc_session`)
  const p = trim(phone)
  if (!p) throw new Error("手机号不能为空")
  return await lightCall(edition, "/auth/sms/send", { method: "POST", body: { phone: p }, ...options })
}

export async function smsVerify(edition, phone, code, options = {}) {
  if (!edition.sms) throw new Error(`${edition.label}（${edition.site}）没有短信登录，只能粘 lc_session`)
  const p = trim(phone)
  const c = trim(code)
  if (!p) throw new Error("手机号不能为空")
  if (!c) throw new Error("验证码不能为空")
  const payload = await lightCall(edition, "/auth/sms/verify", { method: "POST", body: { phone: p, code: c }, ...options })
  const token = tokenOf(payload)
  if (!token) throw new Error("登录成功，但响应里没有会话 token")
  return { token, payload, user: userOf(payload) }
}

// ---------------------------------------------------------------- 账号 / 实例 / 模型

export async function readAccount(edition, token, options = {}) {
  try {
    const payload = await lightCall(edition, "/auth/session", { token, ...options })
    const user = userOf(payload)
    return {
      raw: user,
      name: trim(user?.name) || trim(user?.email) || trim(user?.phone) || "",
    }
  } catch {
    return { raw: null, name: "" }
  }
}

/** 列出账号下的 Agent 实例。接口分页参数固定按 100 取。 */
export async function listInstances(edition, token, options = {}) {
  const payload = await lightCall(edition, "/v1/instances?page=1&page_size=100", { token, ...options })
  const items = payload?.data?.items ?? payload?.items ?? []
  const total = Number(payload?.data?.total ?? payload?.total ?? (Array.isArray(items) ? items.length : 0))
  return { items: Array.isArray(items) ? items : [], total }
}

/**
 * 挑一个能读的实例：显式指定优先，否则 Running 优先，再否则第一个。
 * 只有状态确实是 Running 才走文件通道，所以这里把状态一并带回去。
 */
export function pickInstance(items, { instanceId } = {}) {
  const usable = (Array.isArray(items) ? items : []).filter((i) => i && i.instance_id)
  if (usable.length === 0) {
    throw new Error("这个账号下还没有 Agent 实例，先在控制台建一个再来")
  }
  const wanted = trim(instanceId)
  if (wanted) {
    const hit = usable.find((i) => i.instance_id === wanted)
    if (!hit) throw new Error(`账号里没有实例 ${wanted}；现有：${usable.map((i) => i.instance_id).join(", ")}`)
    return hit
  }
  const running = usable.find((i) => String(i.status).toLowerCase() === "running")
  return running ?? usable[0]
}

/**
 * 用 key 读一次模型列表：既拿到真名单，也顺带确认这把 key 现在能用。
 * `ep-*`（advanced_custom 内部端点）和 `llmgw-mock-*`（平台假模型）不算。
 */
export async function listModels(baseURL, apiKey, { timeoutMs = 20_000, fetchImpl = fetch } = {}) {
  const url = `${String(baseURL).replace(/\/+$/, "")}/models`
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`这把 key 现在调不通（${res.status}）：${trim(text).slice(0, 160)}`)
  let data = null
  try {
    data = JSON.parse(text)
  } catch {}
  const rows = Array.isArray(data?.data) ? data.data : []
  const ids = rows
    .filter((m) => m && typeof m.id === "string" && m.id)
    .filter((m) => !/mock/i.test(m.id))
    .filter((m) => m.owned_by !== "advanced_custom" && !/^ep-/.test(m.id))
    .map((m) => m.id)
  return { ids: [...new Set(ids)], raw: rows }
}
