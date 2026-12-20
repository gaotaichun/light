# light

把 **LightVela** 账号里那把 OpenAI 兼容 API key 读出来，打印 **key** 和 **base URL**。

LightVela 把模型藏在账号的云端 Agent 实例里：实例的 `.env` 里放着 `CUSTOM_API_KEY` / `CUSTOM_BASE_URL`，只有控制台的「云存储」能看到。`light` 做的事就是自动走一遍那条路，省掉「进控制台 → 云存储 → 下载 .env → 翻 key」这一串。

## 两个版本的地址（都不一样，别串）

| 版本 | 控制台 | 接口根 | Key 端点（OpenAI 兼容 base URL） | 登录方式 |
|---|---|---|---|---|
| 国内版 | https://lightvela.com | https://api.lightvela.com | https://token.lightvela.com/v1 | 手机号 + 短信验证码 |
| 国际版 | https://lightvela.ai | https://api.lightvela.ai | https://token.lightvela.ai/v1 | 只有 Google 登录 → 网页登录后粘 `lc_session` |

`light info` 会把这张表打一遍，省得记。

## 它到底做了什么

1. **拿会话**（`lc_session`）
   - 国内版：`POST https://api.lightvela.com/auth/sms/send` `{phone}` → `POST /auth/sms/verify` `{phone, code}` → 响应里的 `sessionToken`
   - 国际版：没有短信，只能你在 https://lightvela.ai 用 Google 登录后，从开发者工具 → Application → Cookies → `https://api.lightvela.ai` 复制 `lc_session`
   - 鉴权两种都兜住：先 `Authorization: Bearer <lc_session>`，被 401 再换 `Cookie: lc_session=<lc_session>` 重试一次
2. **列实例**：`GET https://api.lightvela.com/v1/instances?page=1&page_size=100`，Running 优先；多实例用 `--instance ins-xxx` 指定
3. **读 `.env`**：`POST /v1/instances/{id}/tat/session` 拿腾讯云 TAT 连接参数 → 连 `wsUrl` → BSON 帧 `SessionAuth` → `PtyStart(NoShell)` → `PtyReady` → `PtyReadFile /home/<实例登录用户>/.hermes/.env` → 分片拼回文本
   - 这个 `/home/<用户>` 不是写死的：从 `tat/session` 回的 `username` 推出来，换实例、换环境都不用改；想指别处就 `--env-path`
   - `debug/exec` 回退通道在推不出用户名时也会自己找：`ls -d /home/*/.hermes/.env`
   - 文件通道不可用时回退 `POST /v1/instances/{id}/debug/exec`，跑一段 shell 打 `KEY=` / `BASE=`
4. **验一下**：用这把 key 打 `{baseURL}/models`，既拿到真模型名单，也顺带证明 key 现在能用（`ep-*`、`llmgw-mock-*` 不算）

除了本机会话文件，全程只读；不改实例、不发对话请求。

## 安装

需要 **Node.js 22+**（用到全局 `WebSocket`，零依赖）。

```bash
git clone https://github.com/gaotaichun/light.git
cd light
node bin/light.mjs --help

# 想全局用 light 命令
npm link
```

## 用法

```bash
# 国内版：手机号 + 短信验证码，登录成功顺手就把 key 打出来
light login
light login --phone <你的手机号> --code 123456

# 国际版：提示你粘 lc_session
light login --edition intl
light login --edition intl --token '<lc_session 的值>'

# 之后随时再取（用本机记住的会话）
light key
light key --json

# 不落盘，一次性
light key --token '<lc_session>' --edition cn

# 多实例 / 自定义 .env 路径
light key --instance ins-0123456789abcdef0123456789abcdef
light key --env-path /home/<实例登录用户>/.hermes/.env

# 其他
light info      # 两个版本的站点 / 接口 / key 端点
light logout    # 删掉本机会话
```

输出长这样（key 已打码）：

```
会话账号 : 用户1234
版本     : 国内版（控制台 https://lightvela.com）
接口     : https://api.lightvela.com
Key 端点 : https://token.lightvela.com/v1
实例     : 主 Bot（ins-0123456789abcdef0123456789abcdef，running）
.env     : /home/<实例登录用户>/.hermes/.env
API Key  : <你的 API Key>…9f0e
Base URL : https://token.lightvela.com/v1
模型     : auto, deepseek-v4-pro-202606
```

`--json` 给出：

```json
{
  "edition": "cn",
  "editionLabel": "国内版",
  "site": "https://lightvela.com",
  "apiBase": "https://api.lightvela.com",
  "tokenBase": "https://token.lightvela.com/v1",
  "baseURL": "https://token.lightvela.com/v1",
  "apiKey": "sk-live-…",
  "instanceId": "ins-…",
  "instanceName": "主 Bot",
  "envPath": "/home/<实例登录用户>/.hermes/.env",
  "account": "用户1234",
  "models": ["auto", "deepseek-v4-pro-202606"]
}
```

接进任何 OpenAI 兼容客户端：

```bash
export OPENAI_BASE_URL=https://token.lightvela.com/v1
export OPENAI_API_KEY=$(light key --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).apiKey))')
```

## 环境变量

| 变量 | 作用 |
|---|---|
| `LIGHT_CONFIG_DIR` | 会话文件放哪（默认 `~/.config/light`） |
| `LIGHT_ENV_PATH` | 实例里 `.env` 的路径（默认按 `tat/session` 回的 username 推；推不出来就让实例自己 `ls -d /home/*/.hermes/.env` 找，仍找不到才需要你显式给 `--env-path`） |
| `LIGHT_DEBUG` | 出错时打完整堆栈 |

## 安全与边界

- `lc_session` 只存在本机 `~/.config/light/session.json`，权限 `600`；程序不往任何第三方发它，也不写日志。
- `light key` 默认**完整打印** key，方便复制；要贴截图/发帖自己打码（`--json` 也一样）。
- 这是「读你自己账号里已经配好的 key」，不创建账号、不改实例、不绕过任何计费。用之前请自己确认符合 LightVela 的服务条款。
- 会话会过期。`light key` 报 401 就重新 `light login` 一次。

## 限制

- Node **22+**（全局 `WebSocket`）；更老的版本文件通道起不来，只能走 `debug/exec` 回退。
- 实例必须是 **Running**，刚创建还没初始化完的实例读不到 `.env`。
- `.env` 默认路径按 `tat/session` 回的 `username` 推成 `/home/<用户>/.hermes/.env`；该字段缺失时回退通道会在实例里 `ls -d /home/*/.hermes/.env` 自己找，找不到才报错要你用 `--env-path`。程序里没有写死任何家目录。
- 国际版只有「粘 `lc_session`」这一条路——平台没有短信、也没有 CLI 登录。

## 测试

```bash
npm test         # node --test tests/light.test.mjs，17 个用例，全部离线
npm run check    # 语法检查
```

## 出处

协议细节（TAT 文件通道的 BSON 帧、`.env` 解析、实例选择、`Bearer` → `Cookie` 回退）来自 magpie 插件 **magpie-lightvela-plus**（MIT，Copyright (c) 2026 ikashana / alanbulan）。本仓库把这些从插件里抽出来做成独立 CLI，许可证见 [LICENSE](LICENSE)，三份版权声明都保留着。
