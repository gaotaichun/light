#!/usr/bin/env node
// light —— 把 LightVela 账号里那把 OpenAI 兼容 API key 读出来。
//
//   国内版 https://lightvela.com   手机号 + 短信验证码登录
//   国际版 https://lightvela.ai    只有 Google 登录，网页登录后粘 lc_session
//
// 用法见 README 或 `light --help`。

import { createInterface } from "node:readline/promises"
import { stdin, stdout } from "node:process"
import process from "node:process"

import { EDITIONS, editionOf } from "../src/editions.mjs"
import { readAccount, smsSend, smsVerify } from "../src/api.mjs"
import { resolveKey, maskKey } from "../src/key.mjs"
import { clearSession, readSession, sessionPath, writeSession } from "../src/session.mjs"

const VERSION = "0.1.0"
const SITE_CN = EDITIONS.cn.site
const SITE_INTL = EDITIONS.intl.site

const HELP = `light ${VERSION} · 从 LightVela 账号里读出 OpenAI 兼容 API key

LightVela 两个版本：
  国内版  ${SITE_CN}   手机号 + 短信验证码登录（接口 ${EDITIONS.cn.api}）
  国际版  ${SITE_INTL}   只有 Google 登录，网页登录后粘 lc_session（接口 ${EDITIONS.intl.api}）

命令：
  light login [--edition cn|intl] [--phone 手机号] [--code 验证码]
        国内版：短信验证码登录并记住会话。国际版：粘贴 lc_session。
  light key [--json] [--edition cn|intl] [--token lc_session]
        [--instance ins-xxx] [--env-path /home/<实例登录用户>/.hermes/.env]
        用已记住的会话把 key 读出来并打印 key 与 base URL。
  light info     打印两个版本的站点 / 接口 / key 端点地址
  light logout   删掉本机记住的会话

选项：
  --json     机器可读输出（key、baseURL、实例、模型）
  --token    不走本机会话，直接用这次的 lc_session
  --quiet    不打印进度，只要结果
  -h, --help / -v, --version

会话存在 ${sessionPath()}（权限 600），不上传、不外发。
`

function parseArgs(argv) {
  const out = { _: [], flags: {} }
  const takesValue = new Set(["edition", "phone", "code", "token", "instance", "env-path", "env"])
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith("-")) {
      out._.push(arg)
      continue
    }
    if (arg === "-h" || arg === "--help") {
      out.flags.help = true
      continue
    }
    if (arg === "-v" || arg === "--version") {
      out.flags.version = true
      continue
    }
    const equal = arg.indexOf("=")
    if (equal > 0) {
      out.flags[arg.slice(2, equal)] = arg.slice(equal + 1)
      continue
    }
    const name = arg.replace(/^--?/, "")
    if (takesValue.has(name)) {
      const next = argv[i + 1]
      if (next === undefined) throw new Error(`--${name} 后面要跟一个值`)
      out.flags[name] = next
      i++
      continue
    }
    if (name === "intl") {
      out.flags.edition = "intl"
      continue
    }
    out.flags[name] = true
  }
  return out
}

async function ask(question) {
  if (!stdin.isTTY) throw new Error("当前不是交互终端，请用参数把值传进来（见 --help）")
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    return (await rl.question(question)).trim()
  } finally {
    rl.close()
  }
}

function printResult(info, { json }) {
  if (json) {
    stdout.write(
      JSON.stringify(
        {
          edition: info.edition,
          editionLabel: info.editionLabel,
          site: info.site,
          apiBase: info.apiBase,
          tokenBase: info.tokenBase,
          baseURL: info.baseURL,
          apiKey: info.apiKey,
          instanceId: info.instanceId,
          instanceName: info.instanceName,
          envPath: info.envPath,
          account: info.account,
          models: info.models,
        },
        null,
        2,
      ) + "\n",
    )
    return
  }
  const lines = [
    `会话账号 : ${info.account || "（接口没返回账号名）"}`,
    `版本     : ${info.editionLabel}（控制台 ${info.site}）`,
    `接口     : ${info.apiBase}`,
    `Key 端点 : ${info.tokenBase}`,
    `实例     : ${info.instanceName}（${info.instanceId}，${info.status || "状态未知"}）`,
    `.env     : ${info.envPath || "（按实例用户推）"}`,
    `API Key  : ${info.apiKey}`,
    `Base URL : ${info.baseURL}`,
    `模型     : ${info.models.length ? info.models.join(", ") : "（目录没拉到，key 仍可用）"}`,
  ]
  stdout.write(lines.join("\n") + "\n")
}

async function commandLogin(flags) {
  const edition = editionOf(flags.edition)

  // 国际版：没有短信，只能粘 lc_session
  if (!edition.sms) {
    stdout.write(`国际版 ${edition.site} 只有 Google 登录，没有短信验证码。\n`)
    stdout.write(`请在浏览器登录 ${edition.site}，然后：F12 → Application → Cookies → ${edition.api} → 复制 lc_session 的值。\n`)
    const token = (flags.token && String(flags.token).trim()) || (await ask("lc_session（粘贴后回车，内容不会回显到日志）："))
    if (!token) throw new Error("没有拿到 lc_session")
    const account = await readAccount(edition, token)
    if (!account.raw) throw new Error("这把 lc_session 校验不通过（/auth/session 没返回账号）")
    const file = writeSession({ edition: edition.id, token, account: account.name })
    stdout.write(`已记住国际版会话（${account.name || "账号信息为空"}）→ ${file}\n\n`)
    return token
  }

  // 国内版：手机号 + 短信验证码
  const phone = (flags.phone && String(flags.phone).trim()) || (await ask("手机号（国内版 lightvela.com）："))
  if (!phone) throw new Error("没有手机号")
  await smsSend(edition, phone)
  stdout.write(`验证码已发到 ${phone}（${edition.site}）\n`)
  const code = (flags.code && String(flags.code).trim()) || (await ask("短信验证码："))
  if (!code) throw new Error("没有验证码")
  const { token, user } = await smsVerify(edition, phone, code)
  const account = (user && (user.name || user.email || user.phone)) || ""
  const file = writeSession({ edition: edition.id, token, phone, account })
  stdout.write(`登录成功${account ? `：${account}` : ""}，会话已记住 → ${file}\n\n`)
  return token
}

async function commandKey(flags) {
  const session = readSession()
  const edition = editionOf(flags.edition ?? session?.edition ?? "cn")
  const token = (flags.token && String(flags.token).trim()) || session?.token || ""
  if (!token) throw new Error("本机没有记住会话：先 light login，或用 --token 传 lc_session")
  const log = flags.quiet || flags.json ? () => {} : (msg) => stdout.write(`· ${msg}\n`)
  const info = await resolveKey(edition, token, {
    instanceId: flags.instance,
    envPath: flags["env-path"] || flags.env,
    log,
  })
  printResult(info, { json: Boolean(flags.json) })
  if (!flags.json && !flags.quiet) {
    stdout.write(`\n把上面这两行接到任何 OpenAI 兼容客户端即可；截图/发帖请自行打码（例如 ${maskKey(info.apiKey)}）。\n`)
  }
  return info
}

function commandInfo() {
  for (const edition of Object.values(EDITIONS)) {
    stdout.write(`${edition.label}\n`)
    stdout.write(`  控制台   ${edition.site}\n`)
    stdout.write(`  接口     ${edition.api}\n`)
    stdout.write(`  Key 端点 ${edition.tokenBase}\n`)
    stdout.write(`  登录方式 ${edition.sms ? "手机号 + 短信验证码" : "Google 登录后粘 lc_session"}\n`)
  }
}

async function main(argv) {
  const { _, flags } = parseArgs(argv)
  if (flags.help) {
    stdout.write(HELP)
    return 0
  }
  if (flags.version) {
    stdout.write(`light ${VERSION}\n`)
    return 0
  }
  const command = _[0] ?? "key"

  if (command === "login") {
    const token = await commandLogin(flags)
    // 登录完直接顺手把 key 读出来，省得再敲一条命令
    const edition = editionOf(flags.edition)
    const info = await resolveKey(edition, token, {
      instanceId: flags.instance,
      envPath: flags["env-path"] || flags.env,
      log: flags.quiet || flags.json ? () => {} : (msg) => stdout.write(`· ${msg}\n`),
    })
    printResult(info, { json: Boolean(flags.json) })
    return 0
  }
  if (command === "key") {
    await commandKey(flags)
    return 0
  }
  if (command === "info") {
    commandInfo()
    return 0
  }
  if (command === "logout" || command === "clear") {
    const file = sessionPath()
    const gone = clearSession()
    stdout.write(gone ? `已删除 ${file}\n` : `本机本来就没有会话（${file}）\n`)
    return 0
  }
  if (command === "help") {
    stdout.write(HELP)
    return 0
  }
  throw new Error(`不认识的命令「${command}」，试试 light --help`)
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error) => {
    const message = error?.message ?? String(error)
    process.stderr.write(`light: ${message}\n`)
    if (process.env.LIGHT_DEBUG) process.stderr.write(`${error?.stack ?? ""}\n`)
    process.exit(1)
  },
)
