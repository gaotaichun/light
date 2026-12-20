import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { EDITIONS, editionOf } from "../src/editions.mjs"
import { bsonDecode, bsonEncode } from "../src/bson.mjs"
import { lightCall, pickInstance, smsSend, tokenOf } from "../src/api.mjs"
import { defaultEnvPath, parseEnvText, parseExecOutput } from "../src/channel.mjs"
import { maskKey, resolveKey } from "../src/key.mjs"
import { clearSession, readSession, sessionPath, writeSession } from "../src/session.mjs"

const ed = EDITIONS.cn

// ---------------------------------------------------------------- BSON

test("bson 往返：字符串 / 整数 / 布尔 / 数组 / 二进制 / 子文档", () => {
  const doc = {
    Type: "PtyReadFile",
    Data: {
      SessionId: "sess-1",
      ChannelId: "file-sess-1",
      CustomData: "file_abc_env",
      Data: { Path: "/home/agent01/.hermes/.env", Offset: 0, Size: 1024 },
      Big: 9007199254740991,
      Ok: true,
      Chunks: [new Uint8Array([1, 2, 3]), new Uint8Array([4])],
    },
  }
  const bytes = bsonEncode(doc)
  const decoded = bsonDecode(bytes)
  assert.equal(decoded.length, bytes.length)
  assert.equal(decoded.value.Type, "PtyReadFile")
  assert.equal(decoded.value.Data.Data.Path, "/home/agent01/.hermes/.env")
  assert.equal(decoded.value.Data.Ok, true)
  assert.equal(decoded.value.Data.Chunks.length, 2)
  assert.deepEqual([...decoded.value.Data.Chunks[0]], [1, 2, 3])
})

test("bson 越界文档抛错", () => {
  const bytes = bsonEncode({ a: "1" })
  assert.throws(() => bsonDecode(bytes.subarray(0, bytes.length - 2)), /bson/)
})

// ---------------------------------------------------------------- .env 解析

test("parseEnvText 只抓 CUSTOM_API_KEY / CUSTOM_BASE_URL，去掉引号和 \\r", () => {
  const text = [
    "# Hermes home",
    "ANTHROPIC_API_KEY=keep-me",
    'CUSTOM_API_KEY="sk-live-123456"',
    "CUSTOM_BASE_URL=https://token.lightvela.com/v1\r",
    "OTHER=1",
  ].join("\n")
  const env = parseEnvText(text)
  assert.equal(env.key, "sk-live-123456")
  assert.equal(env.base, "https://token.lightvela.com/v1")
})

test("parseEnvText 没有 key 时返回空串", () => {
  const env = parseEnvText("CUSTOM_BASE_URL=https://x/v1\n")
  assert.equal(env.key, "")
  assert.equal(env.base, "https://x/v1")
})

test("parseExecOutput 认 NO_ENV 与 KEY/BASE", () => {
  assert.deepEqual(parseExecOutput("NO_ENV\n"), { missing: true, key: "", base: "" })
  const out = parseExecOutput("KEY=sk-abc\nBASE=https://token.lightvela.com/v1\n")
  assert.equal(out.missing, false)
  assert.equal(out.key, "sk-abc")
  assert.equal(out.base, "https://token.lightvela.com/v1")
})

// ---------------------------------------------------------------- 版本 / 工具

test("editionOf 认中英文别名，认不出的报错", () => {
  assert.equal(editionOf("cn").id, "cn")
  assert.equal(editionOf("国内版").id, "cn")
  assert.equal(editionOf("lightvela.com").id, "cn")
  assert.equal(editionOf("intl").id, "intl")
  assert.equal(editionOf("国外").id, "intl")
  assert.equal(editionOf("lightvela.ai").id, "intl")
  assert.throws(() => editionOf("火星"), /不认识的版本[\s\S]*只支持 cn/)
})

test("defaultEnvPath：按实例用户推 .env，用户名不合法退回默认", () => {
  assert.equal(defaultEnvPath("agent07"), "/home/agent07/.hermes/.env")
  assert.equal(defaultEnvPath(""), "")
  assert.equal(defaultEnvPath("../etc"), "")
  assert.equal(defaultEnvPath("a b"), "")
})

test("两个版本的地址就这四个，别互相串", () => {
  assert.equal(EDITIONS.cn.api, "https://api.lightvela.com")
  assert.equal(EDITIONS.cn.tokenBase, "https://token.lightvela.com/v1")
  assert.equal(EDITIONS.intl.api, "https://api.lightvela.ai")
  assert.equal(EDITIONS.intl.tokenBase, "https://token.lightvela.ai/v1")
  assert.equal(EDITIONS.cn.sms, true)
  assert.equal(EDITIONS.intl.sms, false)
})

test("maskKey 不留完整 key", () => {
  assert.equal(maskKey(""), "")
  assert.equal(maskKey("sk-1234567890abcdef"), "sk-123…cdef")
  assert.ok(!maskKey("sk-1234567890abcdef").includes("7890abc"))
})

test("tokenOf 认三种外形", () => {
  assert.equal(tokenOf({ sessionToken: "a" }), "a")
  assert.equal(tokenOf({ data: { session_token: "b" } }), "b")
  assert.equal(tokenOf({ session: { token: "c" } }), "c")
  assert.equal(tokenOf({}), "")
})

test("pickInstance：Running 优先、指定优先、空列表报错", () => {
  const items = [
    { instance_id: "ins-a", status: "stopped" },
    { instance_id: "ins-b", status: "Running" },
  ]
  assert.equal(pickInstance(items).instance_id, "ins-b")
  assert.equal(pickInstance(items, { instanceId: "ins-a" }).instance_id, "ins-a")
  assert.throws(() => pickInstance([]), /还没有 Agent 实例/)
  assert.throws(() => pickInstance(items, { instanceId: "ins-x" }), /没有实例/)
})

test("国际版没有短信登录，smsSend 直接拒绝", async () => {
  await assert.rejects(() => smsSend(EDITIONS.intl, "100000000"), /没有短信登录/)
})

// ---------------------------------------------------------------- 会话存储

test("会话读写删：权限 600，读回来字段一致", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "light-test-"))
  process.env.LIGHT_CONFIG_DIR = dir
  try {
    assert.equal(readSession(), null)
    const file = writeSession({ edition: "intl", token: "tok-123", account: "用户1" })
    assert.equal(file, sessionPath())
    const got = readSession()
    assert.equal(got.edition, "intl")
    assert.equal(got.token, "tok-123")
    assert.equal(got.account, "用户1")
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    }
    assert.equal(clearSession(), true)
    assert.equal(readSession(), null)
  } finally {
    delete process.env.LIGHT_CONFIG_DIR
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 网络（全假 fetch）

function fakeFetch(routes) {
  const calls = []
  const impl = async (url, init = {}) => {
    const textUrl = String(url)
    calls.push({ url: textUrl, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body })
    for (const [pattern, reply] of routes) {
      if (textUrl.includes(pattern)) {
        const out = typeof reply === "function" ? reply(init, textUrl) : reply
        return {
          ok: out.status ? out.status >= 200 && out.status < 300 : true,
          status: out.status ?? 200,
          text: async () => (typeof out.body === "string" ? out.body : JSON.stringify(out.body ?? {})),
        }
      }
    }
    return { ok: false, status: 404, text: async () => "not found" }
  }
  return { impl, calls }
}

test("lightCall：Bearer 被 401 后换 Cookie 重试", async () => {
  let attempt = 0
  const { impl, calls } = fakeFetch([
    ["/auth/session", () => {
      attempt++
      return attempt === 1 ? { status: 401, body: { message: "no" } } : { body: { user: { name: "用户1234" } } }
    }],
  ])
  const payload = await lightCall(ed, "/auth/session", { token: "tok", fetchImpl: impl })
  assert.equal(payload.user.name, "用户1234")
  assert.equal(calls.length, 2)
  assert.equal(calls[0].headers.Authorization, "Bearer tok")
  assert.equal(calls[1].headers.Cookie, "lc_session=tok")
})

test("lightCall：非 2xx 抛错带上服务端消息", async () => {
  const { impl } = fakeFetch([["/v1/instances", { status: 403, body: { error: { message: "forbidden" } } }]])
  await assert.rejects(() => lightCall(ed, "/v1/instances", { token: "t", fetchImpl: impl }), /forbidden/)
})

test("resolveKey：文件通道失败时回退 exec，最终给出 key 与 base", async () => {
  const { impl } = fakeFetch([
    ["/auth/session", { body: { user: { name: "用户1234" } } }],
    ["/v1/instances?page=1&page_size=100", { body: { data: { total: 1, items: [{ instance_id: "ins-1", name: "主 Bot", status: "running" }] } } }],
    ["/tat/session", { body: { data: { wsUrl: "ws://127.0.0.1:9/none", sessionId: "sess-1" } } }],
    ["/debug/exec", { body: { data: { output: "KEY=sk-live-abcdef\nBASE=https://token.lightvela.com/v1\n" } } }],
    ["/models", { body: { data: [{ id: "auto", owned_by: "openai" }, { id: "llmgw-mock-chat" }, { id: "ep-internal" }] } }],
  ])
  // 假的 WebSocket：连上就报错，逼它走 debug/exec 回退
  class FakeWs {
    constructor() {
      setTimeout(() => this.onerror?.(new Error("boom")), 5)
    }
    send() {}
    close() {}
  }
  const log = []
  const info = await resolveKey(ed, "tok", {
    fetchImpl: impl,
    WebSocketImpl: FakeWs,
    log: (m) => log.push(m),
  })
  assert.equal(info.apiKey, "sk-live-abcdef")
  assert.equal(info.baseURL, "https://token.lightvela.com/v1")
  assert.equal(info.instanceId, "ins-1")
  assert.equal(info.account, "用户1234")
  assert.deepEqual(info.models, ["auto"])
  assert.equal(info.source, "exec")
  assert.ok(log.some((m) => m.includes("文件通道不可用")))
})

test("resolveKey：没有会话 token 直接报错", async () => {
  await assert.rejects(() => resolveKey(ed, "  "), /没有会话 token/)
})
