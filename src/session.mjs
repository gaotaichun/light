// 会话（lc_session）本机存储：只放在用户配置目录，权限 600，不写日志、不外发。

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export function configDir() {
  const explicit = process.env.LIGHT_CONFIG_DIR
  if (explicit && explicit.trim()) return path.resolve(explicit.trim())
  return path.join(os.homedir(), ".config", "light")
}

export function sessionPath() {
  return path.join(configDir(), "session.json")
}

export function readSession() {
  try {
    const raw = fs.readFileSync(sessionPath(), "utf8")
    const data = JSON.parse(raw)
    if (!data || typeof data.token !== "string" || !data.token) return null
    return {
      edition: data.edition === "intl" ? "intl" : "cn",
      token: data.token,
      phone: typeof data.phone === "string" ? data.phone : "",
      account: typeof data.account === "string" ? data.account : "",
      savedAt: typeof data.savedAt === "string" ? data.savedAt : "",
    }
  } catch {
    return null
  }
}

export function writeSession({ edition, token, phone = "", account = "" }) {
  const dir = configDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = sessionPath()
  const body = JSON.stringify(
    { edition, token, phone, account, savedAt: new Date().toISOString() },
    null,
    2,
  )
  fs.writeFileSync(file, body, { mode: 0o600 })
  try {
    fs.chmodSync(file, 0o600)
  } catch {}
  return file
}

export function clearSession() {
  const file = sessionPath()
  try {
    fs.unlinkSync(file)
    return true
  } catch {
    return false
  }
}
