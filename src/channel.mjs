// 从云端 Agent 实例里读文件。
//
// 首选控制台「云存储」同款通道：先 POST /v1/instances/{id}/tat/session 拿连接参数，
// 再连腾讯云 TAT 的 websocket，用 BSON 帧发 PtyReadFile 把文件读回来。
// 通道不可用（实例刚创建、被拒绝）时回退到 /debug/exec 跑一段 shell。
//
// 协议细节来自 magpie-lightvela-plus（MIT, Copyright (c) 2026 ikashana）。

import { bsonDecode, bsonEncode } from "./bson.mjs"
import { lightCall } from "./api.mjs"

/** 平台把主 Bot 的配置放在 <用户家目录>/.hermes/ 下面。 */
export const ENV_RELATIVE_PATH = ".hermes/.env"
export const FILE_READ_MAX_BYTES = 1024 * 1024

const trim = (v) => (typeof v === "string" ? v.trim() : "")

/**
 * 按实例的登录用户推 .env 路径：/home/<用户>/.hermes/.env。
 * 用户名拿不到（或不是干净的类 UNIX 用户名）就返回空串——此时必须由调用方
 * 用 --env-path / LIGHT_ENV_PATH 指定，绝不猜一个写死的家目录。
 */
export function defaultEnvPath(username) {
  const u = trim(username)
  return /^[A-Za-z0-9._-]+$/.test(u) ? `/home/${u}/${ENV_RELATIVE_PATH}` : ""
}

/** 从 .env 文本里只抓 CUSTOM_API_KEY / CUSTOM_BASE_URL，别的行一概不碰。 */
export function parseEnvText(text) {
  const grab = (name) => {
    const m = new RegExp(`^[ \\t]*${name}=(.*)$`, "m").exec(String(text ?? ""))
    return trim(m?.[1]).replace(/"/g, "").replace(/\r$/, "")
  }
  return { key: grab("CUSTOM_API_KEY"), base: grab("CUSTOM_BASE_URL") }
}

/** 解析 exec 回显里的 KEY=/BASE= 两行（NO_ENV 表示没有 .env）。 */
export function parseExecOutput(text) {
  const body = String(text ?? "")
  if (body.includes("NO_ENV")) return { missing: true, key: "", base: "" }
  return {
    missing: false,
    key: trim(/^KEY=(.*)$/m.exec(body)?.[1]),
    base: trim(/^BASE=(.*)$/m.exec(body)?.[1]),
  }
}

/**
 * 走云存储文件通道读一个文件。
 * @param {object} edition 版本对象（取 api 域名）
 * @param {string} token   lc_session
 * @param {object} instance 实例（要 instance_id）
 * @param {string} [remotePath] 远端绝对路径；不给就按实例用户推 /home/<用户>/.hermes/.env
 * @returns {Promise<{ text: string, path: string }>} 文本 + 实际读的那个路径
 */
export async function readTextViaFileChannel(
  edition,
  token,
  instance,
  remotePath,
  { maxBytes = FILE_READ_MAX_BYTES, timeoutMs = 45_000, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket } = {},
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > FILE_READ_MAX_BYTES) {
    throw new Error("文件读取大小限制无效")
  }
  if (typeof WebSocketImpl !== "function") throw new Error("当前 Node 里没有 WebSocket，请用 Node 22 及以上")
  if (trim(remotePath) && !String(remotePath).startsWith("/")) throw new Error("远端路径必须是绝对路径")

  const boot = await lightCall(edition, `/v1/instances/${encodeURIComponent(instance.instance_id)}/tat/session`, {
    method: "POST",
    token,
    fetchImpl,
    timeoutMs: 20_000,
    signal: AbortSignal.timeout(20_000),
  })
  const b = boot?.data ?? boot
  if (!b?.wsUrl || !b?.sessionId) throw new Error("tat/session 没有返回连接信息")
  const target = trim(remotePath) || defaultEnvPath(b.username)
  if (!target) throw new Error("这个实例没给登录用户名，推不出 .env 路径；请用 --env-path 指定")

  const channelId = `file-${b.sessionId}`
  return await new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(b.wsUrl)
    ws.binaryType = "arraybuffer"
    let settled = false
    let startTimer
    let receivedBytes = 0
    let receivedFrameBytes = 0
    const chunks = []
    const reqId = `file_${Date.now().toString(36)}_env`
    const timer = setTimeout(() => done(new Error("文件通道超时")), timeoutMs)

    function done(err, text) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(startTimer)
      try {
        ws.send(JSON.stringify({ Type: "PtyStop", Data: { SessionId: b.sessionId, ChannelId: channelId } }))
      } catch {}
      try {
        ws.close()
      } catch {}
      if (err) reject(err)
      else resolve({ text, path: target })
    }

    ws.onopen = () => {
      try {
        ws.send(
          JSON.stringify({
            Type: "SessionAuth",
            Data: { Uin: b.ownerUin, AppId: b.appId, InstanceId: b.instanceId, SessionId: b.sessionId },
          }),
        )
        // 实例要求 UserName 非空，否则回 PtyError "username is empty"
        startTimer = setTimeout(() => {
          if (settled) return
          try {
            ws.send(
              JSON.stringify({
                Type: "PtyStart",
                Data: {
                  SessionId: b.sessionId,
                  ChannelId: channelId,
                  UserName: b.username ?? "",
                  Cols: b.cols ?? 120,
                  Rows: b.rows ?? 32,
                  NoShell: true,
                  MaxIdleTime: b.timeoutSeconds ?? 3600,
                },
              }),
            )
          } catch {}
        }, 300)
      } catch (e) {
        done(e)
      }
    }

    ws.onmessage = (ev) => {
      if (settled) return
      if (typeof ev.data !== "string") {
        const size = ev.data?.byteLength
        if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes + 65536 || receivedFrameBytes + size > maxBytes * 2 + 65536) {
          done(new Error("文件响应超过读取限制"))
          return
        }
        receivedFrameBytes += size
      }
      let doc = null
      try {
        if (typeof ev.data === "string") doc = JSON.parse(ev.data)
        else {
          const bytes = new Uint8Array(ev.data)
          const decoded = bsonDecode(bytes)
          if (decoded.length !== bytes.length) throw new Error("unexpected BSON trailing bytes")
          doc = decoded.value
        }
      } catch {
        done(new Error("文件通道响应格式无效"))
        return
      }
      const type = typeof doc?.Type === "string" ? doc.Type : ""
      if (type === "PtyError" || type === "Error") {
        done(new Error("文件通道被实例拒绝"))
        return
      }
      if (type === "PtyReady") {
        try {
          ws.send(
            bsonEncode({
              Type: "PtyReadFile",
              Data: {
                SessionId: b.sessionId,
                ChannelId: channelId,
                CustomData: reqId,
                Data: { Path: target, Offset: 0, Size: maxBytes },
              },
            }),
          )
        } catch (e) {
          done(e)
        }
        return
      }
      const inner = doc?.Data && typeof doc.Data === "object" ? doc.Data : null
      if (!inner || inner.CustomData !== reqId) return
      const payload = inner.Data && typeof inner.Data === "object" ? inner.Data : {}
      if (typeof payload.Error === "string" && payload.Error) {
        done(new Error("无法读取指定配置文件"))
        return
      }
      const bytes = payload.Data instanceof Uint8Array ? payload.Data : new Uint8Array(0)
      const offset = Number(payload.Offset ?? 0)
      const length = Number(payload.Length ?? bytes.length)
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length < 0 ||
        length > bytes.length ||
        offset + length > maxBytes ||
        receivedBytes + bytes.length > maxBytes ||
        chunks.length >= 4096
      ) {
        done(new Error("文件分片范围无效或超过读取限制"))
        return
      }
      receivedBytes += bytes.length
      chunks.push({ bytes, offset, length })
      if (payload.IsLast === true) {
        chunks.sort((x, y) => x.offset - y.offset)
        let total = 0
        for (const chunk of chunks) {
          if (chunk.offset !== total) {
            done(new Error("文件分片不完整或重复"))
            return
          }
          total += chunk.length
        }
        const buf = new Uint8Array(total)
        for (const c of chunks) buf.set(c.bytes.subarray(0, c.length), c.offset)
        try {
          done(null, new TextDecoder("utf-8", { fatal: true }).decode(buf))
        } catch {
          done(new Error("配置文件不是有效 UTF-8 文本"))
        }
      }
    }
    ws.onerror = () => done(new Error("文件通道连接失败"))
    ws.onclose = () => done(new Error("文件通道被关闭"))
  })
}

/**
 * 回退通道：在实例里跑一段 shell，把 .env 的两行打成 KEY=/BASE=。
 * 不知道家目录名字时让 shell 自己找（/home/*\/.hermes/.env），不猜写死路径。
 * @returns {Promise<{ output: string, path: string }>} 回显 + 实际读的那个路径
 */
export async function readEnvViaExec(edition, token, instance, { envPath = "", ...options } = {}) {
  const target = trim(envPath) || defaultEnvPath(instance?.username)
  if (target && !/^[A-Za-z0-9._/-]+$/.test(target)) throw new Error("env-path 只允许字母数字和 . _ / -")
  const head = target
    ? [`ENV="${target}"`]
    : ['ENV=$(ls -d /home/*/.hermes/.env 2>/dev/null | head -1)']
  const command = [
    ...head,
    'echo "PATH=$ENV"',
    'if [ ! -f "$ENV" ]; then echo "NO_ENV"; exit 0; fi',
    `K=$(grep -E '^[[:space:]]*CUSTOM_API_KEY=' "$ENV" | head -1 | cut -d= -f2- | tr -d '"' | tr -d '\\r')`,
    `B=$(grep -E '^[[:space:]]*CUSTOM_BASE_URL=' "$ENV" | head -1 | cut -d= -f2- | tr -d '"' | tr -d '\\r')`,
    `printf 'KEY=%s\\nBASE=%s\\n' "$K" "$B"`,
  ].join("\n")
  const out = await lightCall(edition, `/v1/instances/${encodeURIComponent(instance.instance_id)}/debug/exec`, {
    method: "POST",
    token,
    body: { command },
    ...options,
  })
  const output = String(out?.data?.output ?? out?.output ?? "")
  const found = /^PATH=(.*)$/m.exec(output)?.[1]?.trim() ?? ""
  return { output, path: target || found }
}
