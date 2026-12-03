<div align="center">

# OCI Flare

**基于 Cloudflare Workers + D1 构建的 Oracle Cloud (OCI) 无服务器多租户运维面板**

零服务器成本 · 多账号集中纳管 · 定时抢机与自动换 IP · 浏览器直连 noVNC · Telegram 双向遥控

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](#快速部署)
[![Cloudflare D1](https://img.shields.io/badge/Database-Cloudflare%20D1-F38020?logo=sqlite&logoColor=white)](#快速部署)
[![Telegram Bot](https://img.shields.io/badge/Telegram-双向运维-26A5E4?logo=telegram&logoColor=white)](#telegram-机器人双向交互)
[![Zero VPS](https://img.shields.io/badge/架构-100%25%20Serverless-2563EB)](#架构与安全隐私)

<br />

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/brsbsc/oci-flare)

[功能亮点](#功能亮点) · [快速部署](#快速部署) · [必做安全配置](#必做安全配置) · [获取 OCI API Key](#获取-oci-api-key) · [Telegram 机器人](#telegram-机器人双向交互) · [权限与进阶配置](#权限与进阶配置) · [常见问题](#常见问题)

</div>

---

## 功能亮点

| 模块 | 核心能力 |
| :--- | :--- |
| **☁️ 多租户集中纳管** | 智能解析 OCI 配置文件与 PEM 私钥，支持一键测活、多区域与区间切换、免费/付费套餐识别、服务配额查询及租户 IAM 概览。 |
| **🖥️ 实例与网络运维** | 实例开关机、重启、重装系统、在线改配、引导卷扩容与 VPU 调整；支持 VCN/子网/安全列表/路由表、DRG & 跨区 RPC 对等、免费 NLB 管理与**同账号跨区域 NLB 一键中转组网**（含本地延迟测速与安全拆除）；内置 **noVNC 串口控制台**（支持一键重启进 BIOS 与移动端虚拟键盘）。 |
| **🚀 自动抢机与换 IP** | 基于 Workers Cron 定时执行免费/指定规格抢机，支持公网 IP 自动轮换（可按目标 CIDR 筛选，换 IP 后自动同步更新 **Cloudflare DNS** 记录），配套 WebSocket 实时日志流。 |
| **📊 流量与成本洞察** | 内置 VNIC 出入站流量趋势图与 OCI Usage 账单费用统计（ECharts），直观掌握各租户资源消耗。 |
| **🤖 Telegram 双向交互** | 无需额外部署中转服务，通过同一 Worker 处理 Webhook，在手机端即可查总览、账号测活、启停实例、换 IP 与管理任务。 |
| **🎨 现代运维控台** | 支持深浅双色模式、居中/宽屏布局切换、卡片/列表双视图及桌面端日志抽屉。 |

---

## 快速部署

面板首次收到请求时会自动执行 `CREATE TABLE IF NOT EXISTS` 完成建表，**无需手动执行任何 SQL 迁移**。请根据使用习惯任选一种方式：

### 方式一：一键按钮部署（最快上手）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/brsbsc/oci-flare)

1. 点击上方按钮，按向导授权 GitHub 与 Cloudflare 账号。
2. 确认 Worker 名称（默认 `oci-flare`），向导会自动 Fork 仓库、创建并绑定 D1 数据库。
3. 部署完成后，按下方 [必做安全配置](#必做安全配置) 添加机密变量，再按 [获取 OCI API Key](#获取-oci-api-key) 导入甲骨文云账号即可使用。

---

### 方式二：连接 GitHub 自动构建（长期维护推荐）

> [!TIP]
> Cloudflare Wrangler 每次部署都会以配置文件为准覆盖远端绑定。通过仓库内置的 [scripts/cf-deploy.mjs](scripts/cf-deploy.mjs) 配合加密构建变量，可在每次 `git push` 自动更新时**永久保留 D1 数据库绑定**，同时避免在公开仓库暴露数据库 ID。

1. **准备 D1 数据库**：进入 Cloudflare Dashboard → **Storage & Databases → D1 SQL Database**，新建数据库（或直接复用旧数据库）并复制其 **Database ID（UUID）**。
2. **连接仓库**：进入 **Workers & Pages → 创建 → 连接 GitHub**，选择 `brsbsc/oci-flare`。
3. **配置构建参数**（进入 Worker → **Settings → Build**）：
   - **Build command（构建命令）**：留空
   - **Deploy command（部署命令）**：
     ```bash
     node scripts/cf-deploy.mjs
     ```
   - **Build variables（构建变量，建议勾选 Encrypt 加密）**：

     | 构建变量名 | 必填 | 说明 |
     | :--- | :---: | :--- |
     | `D1_DATABASE_ID` | **是** | 你的 D1 数据库 UUID。缺失时脚本会主动中止部署，防止误清线上 `DB` 绑定。 |
     | `WORKER_NAME` | 否 | 默认为 `oci-flare`；若线上 Worker 使用了其他名称，在此填入对应名称即可。 |
     | `D1_DATABASE_NAME` | 否 | 默认为 `oci-flare`；与你的 D1 库名不同时可按需填写。 |

4. 保存并触发构建，此后每次推送代码都会自动完成无损更新。

<details>
<summary>备选方案：使用 <code>wrangler.import.toml</code> 手动绑定（仅适合一次性手动部署）</summary>

若不配置构建变量，可将部署命令设为 `npx wrangler deploy --config wrangler.import.toml`，部署完成后再到 Worker → **Settings → Bindings** 手动绑定 D1 数据库（变量名严格填大写 `DB`）。注意后续若再次通过 Git 触发该命令，需重新手动绑定 `DB`。

</details>

---

### 方式三：本地命令行部署

```bash
git clone https://github.com/brsbsc/oci-flare.git
cd oci-flare
npm install -g wrangler
wrangler login
wrangler d1 create oci-flare   # 将返回的 database_id 填入本地 wrangler.toml（勿提交到公开仓库）
wrangler deploy
```

---

## 必做安全配置

部署完成后，进入 Cloudflare Dashboard → **Workers & Pages → `oci-flare` → Settings → Variables and Secrets**，添加以下机密变量（重新部署不会清除 Secrets）：

| 变量名 | 必填 | 作用说明 |
| :--- | :---: | :--- |
| `KEY_SECRET` | **必填** | 主加密密钥（填一串随机长字符串），用于派生 AES-256-GCM 密钥加密 D1 中的 OCI 私钥、口令、root 密码及 Bot Token。未配置时 API 返回 `503`。 |
| `AUTH_PASSWORD` | 推荐 | Web 面板登录密码。修改后所有历史登录态立即失效；若未设置，首次访问会在 Worker 实时日志输出随机初始密码。 |
| `AUTH_SECRET` | 推荐 | 独立随机长字符串，专门用于签名登录会话令牌。 |

`KEY_SECRET` 与 `AUTH_SECRET` 均由你自己随机生成（**不是**从甲骨文云或 Cloudflare 后台获取的密钥，建议两者使用不同的随机字符串）。可在任意终端快速生成 64 位随机十六进制密钥：

```bash
# Linux / macOS / Git Bash
openssl rand -hex 32

# 跨平台（Node.js）
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

> [!IMPORTANT]
> `KEY_SECRET` 一旦投入使用**请勿随意更改**，否则已有 D1 数据库中加密保存的私钥与凭证将无法解密。建议登录面板后在「系统设置」中一并开启 **TOTP 二次验证**。

---

## 获取 OCI API Key

登录面板后，需要把甲骨文云（Oracle Cloud）的 API 签名密钥与配置信息导入 OCI Flare 才能管理实例与抢机。以下是需要准备的凭证项：

| 字段 | 必填 | 示例 | 来源 |
| :--- | :---: | :--- | :--- |
| `Tenancy OCID`（`tenancy`） | **是** | `ocid1.tenancy.oc1..aaaa...` | 控制台「配置文件预览」 |
| `User OCID`（`user`） | **是** | `ocid1.user.oc1..aaaa...` | 控制台「配置文件预览」 |
| `Fingerprint`（`fingerprint`） | **是** | `aa:bb:cc:dd:...`（16 组十六进制） | 控制台「配置文件预览」 |
| `区域`（`region`） | **是** | `ap-singapore-1`、`ap-tokyo-1` 等 | 控制台「配置文件预览」/ 右上角区域栏 |
| `API 私钥（PEM）` | **是** | `-----BEGIN PRIVATE KEY----- ...` | 创建密钥时下载的 `.pem` 私钥文件 |
| `Compartment OCID` | 否 | `ocid1.compartment.oc1..aaaa...` | 留空默认使用根区间（`= tenancy`） |
| `私钥口令`（`passphrase`） | 否 | — | 控制台直接生成的无口令，留空即可 |

### 第一步：打开 OCI 控制台 API 密钥页面

1. 登录 [Oracle Cloud 控制台](https://cloud.oracle.com/)。
2. 根据使用习惯二选一进入对应用户的密钥页：
   - **方式 A（当前管理员账号，个人自用最快）**：点击右上角 **概要信息（Profile）头像** → 点击 **我的概要信息（My Profile）** 或 **用户设置（User settings）** → 切换到 **令牌和密钥（Tokens and keys）** 标签页（旧版界面在左下角 **资源 / Resources → API 密钥 / API Keys**）。
   - **方式 B（独立 IAM 子账号，最小权限推荐）**：点击左上角导航菜单 → **身份和安全（Identity & Security）→ 域（Domains）→ Default**（或你使用的身份域）→ **用户（Users）**，新建或点进目标用户 → 打开 **API 密钥（API keys）**。创建后请务必按 [OCI 最小 IAM 权限策略](#oci-最小-iam-权限策略) 为其所属用户组授权。

> [!IMPORTANT]
> **老租户（同时存在 `OracleIdentityCloudService` 与 `Default` 两个域）特别注意**：如果你计划使用**订阅新区域**或**跨区域 NLB 中转**功能，建议通过 **方式 B** 进入 **`Default`（免费）域 → 用户管理**，选用不带 `oracleidentitycloudservice/` 前缀的 `Administrators` 管理员用户生成 API Key。OCI 仅会自动将 `Default` 域免费复制到新订阅区域；迁移自旧 IDCS 的 `OracleIdentityCloudService` 域不会自动跨区复制，使用其 API Key 访问新订阅区域会持续报 `401`。请勿删除原有的 `oracleidentitycloudservice/...` 用户（日常控制台 SSO 登录仍依赖它）。

### 第二步：生成密钥对并下载 `.pem` 私钥

1. 在 **API 密钥（API keys）** 区域点击 **添加 API 密钥（Add API key）**。
2. 保持默认选项 **生成 API 密钥对（Generate API key pair）**。
3. **务必先点击「下载私有密钥（Download private key）」**，将生成的 `.pem` 文件保存到本地安全位置（如 `oci_api_key.pem`）；公钥可按需下载。
4. 确认本地已经保存好 `.pem` 私钥文件后，再点击右下角 **添加（Add）**。

> [!CAUTION]
> 私钥**仅在点击「添加」前提供这一次下载机会**。如果忘记下载就点了「添加」，无法再次导出私钥，只能删除该密钥重新生成。另外，每个 OCI 用户最多绑定 **3 把** API Key，满额时需先删除闲置密钥。

### 第三步：复制「配置文件预览」

点击「添加」后，控制台会自动弹出 **配置文件预览（Configuration File Preview）**，点击 **复制（Copy）** 保存类似下面的整段配置：

```ini
[DEFAULT]
user=ocid1.user.oc1..aaaaaaaaxxxx
fingerprint=aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99
tenancy=ocid1.tenancy.oc1..aaaaaaaaxxxx
region=ap-singapore-1
key_file=<path to your private keyfile>
```

> [!TIP]
> 如果不小心关掉了弹窗，无需重新生成：在 **API 密钥** 列表中点击对应密钥右侧的 **⋮ → 查看配置文件（View Configuration File）** 即可随时再次查看并复制。如果片段里缺少 `region`，可点击控制台右上角当前区域查看对应的区域标识符（如 `ap-tokyo-1`、`ap-seoul-1`、`us-ashburn-1`）。

### 第四步：导入到 OCI Flare 面板

1. 登录 OCI Flare，进入 **OCI 配置** 页面，点击右上角 **新增配置**。
2. 将第三步复制的整段 `config` 文本直接粘贴到顶部虚线框 **「智能导入」** 中：面板会自动解析并填入 `Tenancy OCID`、`User OCID`、`Fingerprint`、`区域` 和默认配置名称。
3. 由于浏览器无法读取本地 `key_file` 路径，点击下方 **「选择私钥 / config 文件」** 按钮直接上传第二步下载的 `.pem` 文件（也可以用记事本/编辑器打开 `.pem`，把从 `-----BEGIN PRIVATE KEY-----` 到 `-----END PRIVATE KEY-----` 的全部内容完整粘贴进 **API 私钥（PEM）** 输入框）。
4. `私钥口令` 留空；`Compartment OCID` 留空即默认操作根区间（如需限定子区间，可在控制台 **身份和安全 → 区间（Compartments）** 复制对应 OCID）。
5. 点击 **保存并校验**，显示「已连接」即完成接入，面板会自动同步该账号已订阅的全部区域。

> [!NOTE]
> 新创建的 API Key 在甲骨文云侧偶尔需要 **2–10 分钟**同步生效。如果立即校验报错 `NotAuthenticated` / `401`，请稍等几分钟重试，或先勾选 **跳过连通性校验** 保存配置，稍后点击 **测活** 即可。

<details>
<summary>进阶方式：本地使用 OpenSSL 生成密钥对并上传公钥</summary>

如果你希望私钥完全在本地生成而不经由 OCI 控制台下载，可在终端执行：

```bash
# 1. 生成 2048 位 RSA 私钥（OCI Flare 存入 D1 时已做 AES-256-GCM 加密，推荐无口令以兼容全版本 OpenSSL）
openssl genrsa -out oci_api_key.pem 2048
chmod 600 oci_api_key.pem

# 2. 导出对应的 PEM 公钥
openssl rsa -pubout -in oci_api_key.pem -out oci_api_key_public.pem
```

随后在 OCI 控制台点击 **添加 API 密钥**，选择 **选择公钥文件（Choose public key file）** 或 **粘贴公钥（Paste a public key）** 上传 `oci_api_key_public.pem`，点击 **添加** 后同样复制「配置文件预览」，并在 OCI Flare 中上传或粘贴本地的 `oci_api_key.pem` 即可。

*如需为私钥额外加密口令，OpenSSL 3.x 请附加 `-traditional` 参数（如 `openssl genrsa -aes128 -traditional -out oci_api_key.pem 2048`），导入 OCI Flare 时在「私钥口令」框填入该口令。*

</details>

---

## Telegram 机器人双向交互

除单向消息推送外，OCI Flare 支持直接在 Telegram 内完成日常巡检与实例运维。

### 开启步骤

1. **获取 `Bot Token`**：在 Telegram 搜索并私聊 `@BotFather`，发送 `/newbot`，按提示依次输入机器人显示名与以 `bot` 结尾的用户名，创建成功后复制形如 `123456789:AAH...` 的 Token。
2. **获取 `Chat ID` 并激活对话**：搜索 `@userinfobot`（或 `@RawDataBot`）发送任意消息获取你自己的纯数字 `Id`；随后**先打开刚才创建的新机器人并发送一条 `/start`**（否则机器人无法主动给你发私聊消息）。
3. 登录面板进入 **系统设置**，保存 `Telegram Bot Token` 与 `Telegram Chat ID`（可先点击「发送 TG 机器人测试消息」验证连通性）。
4. 在「Telegram 通知」卡片点击 **开启 TG 交互**（需通过 HTTPS 域名访问面板）：系统会自动生成 64 位随机密钥、注册 `/api/tg/webhook` 并同步指令菜单；无需使用时点击 **关闭 TG 交互** 即可一键注销。

### 指令与操作一览

| 指令 | 视图内容 | 支持的内联按钮操作 |
| :--- | :--- | :--- |
| `/start` · `/status` | 全局运行总览（有效/失效账号数、抢机与换 IP 任务数） | 跳转配置列表、任务列表、刷新总览 |
| `/cfgs` | 分页浏览 OCI 账号配置与状态详情 | 在线测活、查看默认主区实例列表 |
| 实例控制（从 `/cfgs` 进入） | 实例实时状态、规格（OCPU/内存）与公网 IP | 直接开机；软关机、软重启、一键换公网 IP（**强制二次确认**） |
| `/tasks` | 抢机任务与换 IP 任务分页视图 | 抢机任务启停/立即执行；换 IP 任务暂停及恢复/立即执行（**强制二次确认**）。「立即执行」只做排队，由定时任务在 1 分钟内执行，暂停中的任务需先恢复 |
| `/help` | 查看指令速查与安全边界说明 | 返回主菜单 |

### 安全边界设计

- **双重鉴权**：所有 Webhook 请求均通过 `X-Telegram-Bot-Api-Secret-Token` 进行常量时间比对（不匹配直接返回 `401`），并严格限制仅响应已配置的单一 `Chat ID` 白名单，其余请求静默丢弃。
- **防误触隔离**：关机、重启、换 IP 等状态变更均需二次确认；删除账号配置、终止实例、删除任务等不可逆高危操作仅限 Web 面板执行，不在 Bot 端开放。

---

## 权限与进阶配置

### OCI 最小 IAM 权限策略

若按上文 [获取 OCI API Key](#获取-oci-api-key) 方式 B 创建了独立 IAM 子账号，建议为其所在用户组配置如下最小权限策略：

```text
Allow group <你的组名> to manage instance-family in tenancy
Allow group <你的组名> to manage volume-family in tenancy
Allow group <你的组名> to manage virtual-network-family in tenancy
Allow group <你的组名> to manage network-load-balancers in tenancy
Allow group <你的组名> to read identities in tenancy
Allow group <你的组名> to inspect limits in tenancy
```

> 如需使用「持续换公网 IP」功能，请额外追加一条：`Allow group <你的组名> to manage vnic-attachment-family in tenancy`；如需通过面板执行「订阅新区域」，需租户管理员（`manage tenancies`）权限。

### Cloudflare DNS API Token（可选）

用于面板内置的 **Cloudflare DNS 管理** 及「自动换 IP 后同步更新 DNS 记录」功能：

1. 前往 [Cloudflare API Tokens](https://dash.cloudflare.com/profile/api-tokens)（Dashboard 右上角头像 → **My Profile → API Tokens**），点击 **Create Token（创建令牌）**。
2. 选择内置模板 **Edit zone DNS（编辑区域 DNS）** 点击 **Use template**（若使用自定义令牌，需授予 **Zone → Zone → Read** 与 **Zone → DNS → Edit** 权限）。
3. 在 **Zone Resources（区域资源）** 中选择 **Include → All zones（所有区域）**（或限定为指定域名）。
4. 点击 **Continue to summary → Create Token**，立即复制生成的 Token（仅显示一次），在面板 **系统设置 → Cloudflare API Token** 中粘贴保存即可。

### Google 一键登录（可选）

1. 前往 [Google Cloud Console](https://console.cloud.google.com/apis/credentials) 创建 **OAuth 2.0 客户端 ID**（应用类型选择 **Web 应用**）。
2. 在 **已获授权的 JavaScript 来源** 中添加你的面板域名（如 `https://oci.example.com`）；认证采用浏览器弹窗模式，无需配置回调重定向 URI。
3. 复制生成的 **Client ID**，在面板 **系统设置 → Google 一键登录** 中填入 Client ID 与允许登录的邮箱白名单（多个邮箱用英文逗号分隔），勾选启用并保存即可。

### Cloudflare 套餐限制

面板可以跑在 Workers Free 上，但免费套餐有三条上限会影响定时任务：

| 上限（Workers Free） | 面板的处理方式 |
| :--- | :--- |
| 每次触发最多 50 个外部请求 | 每轮定时任务共用一个预算（45 个），先跑换 IP、再跑抢机；本轮排不上的任务保持到期状态，下一分钟接着跑 |
| 每次调用 10 ms CPU | 超出部分依赖平台的宽限；长期同时跑多个任务时，日志里出现 `exceededCpu` 就该升级 |
| Durable Objects 每天 10 万次请求 | 每个任务每轮只合并发送一次日志 |

升级到 Workers Paid 后，可以把 `dist/index.js` 里的 `SUBREQUEST_BUDGET` 调大，让一轮跑更多任务。

> [!WARNING]
> **root 密码也会以明文写进 OCI 实例标签**：用 root 密码方式开机时，为了以后能在面板里查看，密码会写入该实例的 `root-password` 自由标签（Freeform Tag）。租户内任何能读取实例的用户或 API Key 都能看到它。介意的话请改用 SSH 公钥登录，或开机后在 OCI 控制台删除该标签并修改密码。

---

## 常见问题

<details>
<summary><b>导入 OCI API Key 时提示「校验失败（401 / NotAuthenticated）」或「私钥格式不正确」？</b></summary>

请按顺序排查以下常见原因：
- **新密钥尚未生效**：刚在 OCI 控制台创建的 API Key 有时需要 **2–10 分钟**才能完成全球同步，请稍等重试，或先勾选「跳过连通性校验」保存后再测活。
- **误填了公钥或格式不完整**：必须填入下载的 **私钥（`.pem`）**，内容须完整保留 `-----BEGIN PRIVATE KEY-----`（或 `-----BEGIN RSA PRIVATE KEY-----`）及 `-----END ... PRIVATE KEY-----` 首尾行；误传公钥文件会直接报格式错误。
- **指纹与私钥不匹配**：若曾在控制台删除旧密钥重新生成，请核对粘贴的 `fingerprint` 与当前 `.pem` 私钥属于同一条记录。
- **IAM 子账号缺少权限**：使用非管理员子账号时，请先按 [OCI 最小 IAM 权限策略](#oci-最小-iam-权限策略) 为所属用户组配置策略。

</details>

<details>
<summary><b>订阅新区域或一键跨区中转时，持续报错 <code>401 The required information to complete authentication was not provided or was incorrect.</code>？</b></summary>

主区域一切正常但发往新订阅区域报 401，主要有以下两种原因：

1. **新订阅区域尚在 IAM 同步窗口内（< 15 分钟）**：OCI 在订阅新区域后通常很快显示 `READY`，但主区域 API Key 复制到新区域控制面一般需 **5–15 分钟**。无需拆除重建，稍等几分钟在失败卡片点击 **「断点重试」** 即可继续。
2. **超过 15 分钟仍持续 401（2021–2023 老租户高发：使用了非默认 IDCS 域用户）**：
   - 在 OCI Flare 租户页若看到两个用户（例如 `oracleidentitycloudservice/xxx@example.com` 与 `xxx@example.com`），且配置绑定的是带 `oracleidentitycloudservice/` 前缀的用户，则该用户属于迁移自旧 IDCS 的非默认域，**不会自动复制到新订阅区域**。
   - **推荐解法（100% 免费）**：登录 OCI 控制台并切回主区域 → 左上角菜单 **身份和安全 → 域（Domains）** → 点进域类型为 **免费** 的 **`Default`** 域 → 顶部 **用户管理** → 点进不带 `oracleidentitycloudservice/` 前缀的管理员用户（确认在 `Administrators` 组）→ 生成新 API 密钥对并替换到 OCI Flare 对应账号配置中（保留原有 IDCS 用户切勿删除），保存后点击 **「断点重试」** 即可。
   - **备选解法**：在 `OracleIdentityCloudService` 域的「区域管理」中查看是否允许免费为新区域开启 **启用复制（Enable replication）**（若提示需升级付费域类型，请勿升级，改用上面的 `Default` 域方案）。

</details>

<details>
<summary><b>跨区中转建好后，<code>ping</code> / <code>tcping</code> 入口公网 IP 不通或健康检查显示 <code>CRITICAL</code>？</b></summary>

请勿直接反复更换入口 IP，先按以下三点排查：

- **OCI 公网 NLB 不支持 ICMP（`ping` 必然全红超时）**：Oracle 仅在启用源/目的保留的专用 NLB 支持 ICMP。测连通性请使用 **`tcping`** 指向落地机上实际监听的 **TCP 端口**（如代理 TCP 端口、Web 端口；纯 UDP 协议如 Hysteria2 无法通过 `tcping` 检测）。
- **落地机系统防火墙未放行端口**：面板会自动放行两端 OCI 安全列表，但落地机内部的 `ufw` / `iptables` / `firewalld` 仍需手动放行你的业务 TCP/UDP 端口。
- **避开 `22` 端口触发 `fail2ban` 误杀，双栈需绑定 IPv6**：
  - 若落地机安装了 `fail2ban`，将健康检查设为 TCP `22`（SSH）会因 NLB 每 10 秒空连探测或公网扫描经 SNAT 触发 `f2b-sshd` 封禁 NLB 私网 IP（导致 `bs-v4` 变 `CRITICAL` 且 22 端口 `Connection refused`）。建议点击 **「改检测端口」** 换用常驻业务 TCP 端口，并在落地机执行 `fail2ban-client set sshd unbanip <NLB私网IP>` 解封。
  - 若开启了 **IPv4 + IPv6 双栈**，所选检测端口的服务须同时监听 IPv4 与 IPv6（`[::]` / `*`）；若仅监听 `0.0.0.0`，会出现 IPv4 正常但 `bs-v6` 报 `CRITICAL`。

</details>

<details>
<summary><b>推送更新后配置列表变空，或提示 <code>Cannot read properties of undefined (reading 'prepare')</code>？</b></summary>

数据仍在原 D1 数据库中并未丢失，原因是未使用构建脚本导致 Wrangler 部署时清空了 Worker 的 `DB` 绑定。请按上文「方式二」配置 `D1_DATABASE_ID` 并将部署命令设为 `node scripts/cf-deploy.mjs`，重新触发一次部署即可恢复并彻底避免复发。

</details>

<details>
<summary><b>Cloudflare 自动构建报错 <code>The build token selected for this build has been deleted or rolled</code>？</b></summary>

进入 Worker → **Settings → Build**，重新选择或生成一个新的 API Build Token，保存后在部署记录中点击 **Retry build** 即可。

</details>

<details>
<summary><b>忘记面板登录密码，或丢失了 TOTP 二次验证设备怎么办？</b></summary>

- **重置登录密码**：在 Worker → **Settings → Variables and Secrets** 中直接修改 `AUTH_PASSWORD`，新密码立即生效且旧会话全部登出。
- **关闭二次验证**：在 Cloudflare D1 控制台打开对应数据库，删除 `sys_cfg` 表中 `key = 'mfa.enabled'` 的记录即可恢复纯密码登录。

</details>

---

## 架构与安全隐私

```text
├── dist/
│   ├── index.js           # Worker 后端核心（Hono API、OCI SDK、LogHub & VncTunnel Durable Objects）
│   ├── oci-nlb.js         # 零依赖轻量 OCI Network Load Balancer REST 客户端与 CIDR 校验工具
│   ├── network-ext.js     # 通用路由表 / DRG & RPC / NLB / 区域订阅与跨区 NLB 组网状态机
│   └── tg-bot.js          # Telegram Webhook 鉴权、会话编排与内联键盘模块
├── web-dist/              # 前端静态资源（Vue 3、深浅双色 Token 系统、ECharts、noVNC）
├── scripts/
│   └── cf-deploy.mjs      # Cloudflare 自动构建 D1 绑定注入脚本
├── migrations/            # D1 初始化 SQL（Worker 首次请求亦会自动幂等建表）
├── tests/                 # Node.js 自动化回归测试套件
├── wrangler.toml          # 默认 Wrangler 部署配置
└── wrangler.import.toml   # 无 D1 声明的手动导入配置
```

本地运行全量自动化测试（需 Node.js 22.13+，测试用内置的 `node:sqlite` 真实执行 SQL）：

```bash
npm test
```

**隐私与加密说明**：存在 D1 里的敏感字段（OCI 私钥、私钥口令、抢机任务里的 root 密码、Telegram Bot Token、Webhook 密钥及第三方凭证）均通过你的专属 `KEY_SECRET` 经 **HKDF-SHA256 + AES-256-GCM** 加密后存储在你自己的 Cloudflare D1 数据库中；会话令牌内置 `jti` 与密码版本校验，改密即刻全端失效；第三方放货统计上报与公共频道广播均**默认关闭**，仅在你主动配置对应开关或凭证后才会启用。
