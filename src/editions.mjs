// LightVela 两个版本的地址表。国内版与国外（国际）版的接口域名、控制台域名、
// OpenAI 兼容端点都不是同一个，所以凡是调用 API 的地方都从这里取地址。

export const EDITIONS = {
  cn: {
    id: "cn",
    label: "国内版",
    site: "https://lightvela.com",
    api: "https://api.lightvela.com",
    tokenBase: "https://token.lightvela.com/v1",
    // 国内版有手机号 + 短信验证码登录
    sms: true,
  },
  intl: {
    id: "intl",
    label: "国际版",
    site: "https://lightvela.ai",
    api: "https://api.lightvela.ai",
    tokenBase: "https://token.lightvela.ai/v1",
    // 国际版只有 Google 登录，没有短信验证码，只能粘 lc_session
    sms: false,
  },
}

export const EDITION_IDS = Object.keys(EDITIONS)

/**
 * 把用户输入的版本名归一化成 edition 对象。
 * 接受 cn / 国内 / 国内版 / lightvela.com，intl / intl / 国际 / 国外 / 海外 / lightvela.ai。
 */
export function editionOf(name) {
  const key = String(name ?? "").trim().toLowerCase()
  if (!key) return EDITIONS.cn
  if (["cn", "china", "国内", "国内版", "lightvela.com", "com"].includes(key)) return EDITIONS.cn
  if (["intl", "international", "国际", "国际版", "国外", "海外", "lightvela.ai", "ai"].includes(key)) return EDITIONS.intl
  throw new Error(`不认识的版本「${name}」，只支持 cn（国内版 lightvela.com）或 intl（国际版 lightvela.ai）`)
}
