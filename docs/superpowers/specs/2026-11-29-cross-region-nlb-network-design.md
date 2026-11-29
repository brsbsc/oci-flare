# OCI Flare 跨区 NLB 组网与通用网络管理（方案 A + B）设计方案

- **日期**：2026-11-29
- **项目**：`oci-flare`（Cloudflare Workers + D1 + Durable Objects）
- **选定方案**：方案 1 — 后端独立 ESM 模块（`dist/oci-nlb.js` + `dist/network-ext.js`）极薄挂接 `dist/index.js` + 前端零触碰 `index-DwZEqr4A.js`，在「网络与组网」页内拆分为 4 个模块化分区
- **范围约束**：仅同账号（同一 `oci_cfg`）跨区域组网 + 通用网络资源管理（路由表 / DRG & RPC / NLB / 区域订阅）

---

## 1. 意图与背景（Why）

用户在日常运维多区域 Oracle Cloud（PAYG 按量付费）账号时，常见需求是将本地连接延迟更低、晚高峰更稳定的入口区域 A（如韩国春川 `ap-chuncheon-1`、日本大阪 `ap-osaka-1`）上的免费 **网络负载均衡器（Network Load Balancer, NLB）** 作为公网入口，经由 **动态路由网关（DRG）+ 远程对等连接（RPC）** 走 Oracle 私有骨干网转发到落地区域 B（如美西圣何塞 `us-sanjose-1`、新加坡 `ap-singapore-1`）的既有实例。

手工在 OCI 控制台完成这套组网需要跨 2 个区域操作 9 大步骤（A 建 VCN/子网/IGW/默认路由 → 双区 DRG/VCN 附加/RPC 互联 → 双向路由表 IPv4 & IPv6 `/56` → 双向安全列表含双栈出站 → 公网 NLB 关闭源 IP 保留 + IP 后端 + 开启 Fail Open + 可选 IPv6 监听），极易配错网段、错复制 DRG OCID、忘记关源 IP 保留、漏开 IPv6 出站或漏删关联资源导致残留。

同时，`oci-flare` 当前的「虚拟云网络」页仅支持查看/删除 VCN、子网和管理安全列表，缺少路由表、DRG/RPC 与 NLB 的通用管理能力。本次改造一次性补齐底层网络通用管理（方案 B）与一键跨区 NLB 组网/安全拆除闭环（方案 A）。

---

## 2. 目标、非目标与反目标

### 目标（Goals）
1. **一键跨区 NLB 组网向导（同账号区域 A → 区域 B）**：
   - 自动采集 B 区域落地实例的主 VNIC 专用 IPv4 / IPv6、所属子网/路由表/安全列表、VCN IPv4 CIDR、IPv6 `/56` 前缀以及 VCN 真实所属区间 `vcnCompartmentId`。
   - 入口区域 A 统一按防冲突算法新建独立专用 VCN（`/16` + 公网子网 `/24` + 可选 IPv6 `/56` & `/64`），与 A 区既有业务机器彻底物理隔离；当 `listenPort > 0` 时按实际协议与端口精准收敛 A 区入站规则（仅 `listenPort === 0` 时全协议放行）；开启 IPv6 双栈时自动补齐 A/B 两端 IPv6 出站规则。
   - 遵守 OCI「单 VCN 仅可附加 1 个 DRG」约束，支持同账号在同对区域（含同一 B 区 VCN 下多台实例）创建多条中转链路共存：已有 DRG 自动复用、同对 DRG 间已有 `PEERED` RPC 自动复用，拆除时结合 D1 引用保护绝不误拆其他存活链路依赖的共享资源。
   - 基于 D1 状态机分 5 个正向幂等阶段、4 个逆向拆除阶段推进，单次请求严格控制在 ≤ 6 次 OCI API 子请求，支持实时进度展示、失败断点重试与一键逆序无残留拆除（可选联动清理已绑定的 Cloudflare DNS 记录）。
   - 创建公网 NLB 时自动应用关键避坑项：`isPreserveSource = false`（IP 后端必需）、`isFailOpen = true`（默认开启，可调整）、支持 `TCP_AND_UDP` 端口 `0`（任意端口）或指定端口、支持纯 IPv4 或 IPv4 + IPv6 双栈。
   - 组网完成后展示 NLB 公网 IPv4 / IPv6、RPC 对等状态、后端健康状态，并支持**一键同步绑定到 Cloudflare DNS**（A / AAAA 记录）。
2. **向导准备辅助能力**：
   - **浏览器端本地延迟测速**：由用户浏览器直接探测各 OCI 区域公开对象存储端点（HTTPS `no-cors` 多次采样取中位/最小 RTT），帮助选择最优入口区域 A，同时附带直达 OCI 控制台「区域间延迟（Inter-Region Latency）」页面的快捷链接。
   - **区域订阅管理**：查看租户已订阅区域（含真实 `READY` / `IN_PROGRESS` 状态）与全部可用区域，提供独立的「订阅新区域」强警示弹窗（明确提示 PAYG 默认上限 3 个且**不可退订**，要求手动输入目标区域代码二次确认，后端自动路由至租户 Home Region 调用 `createRegionSubscription`，订阅后清除前端缓存并强制仅允许 `READY` 区域建网）。
   - **账单风控提醒**：界面内明确提示「NLB 本体免费，但跨区 RPC 流量与双区出站可能计入出站额度或产生跨区计费」，并附带一键跳转本面板「成本分析」子标签的入口。
3. **通用网络管理补齐（方案 B）**：
   - **路由表管理**：查看当前区域各 VCN 路由表及全部规则（含存量 `SERVICE_CIDR_BLOCK` 规则展示与按索引删除），新增 IPv4 / IPv6 CIDR 路由规则时目标下拉仅列出 CIDR 兼容网关（IGW / DRG / NAT Gateway）。
   - **DRG 与 RPC 管理**：查看/创建/删除 DRG、VCN 附加（DRG Attachment）、远程对等连接（RPC），支持一键复制 RPC OCID、发起跨区连接（`ConnectRemotePeeringConnections`，防误粘 DRG OCID）与实时查看对等状态。
   - **NLB 通用管理**：精简聚焦高频操作——当前区域 NLB 列表（1 次请求快速渲染）、单条详情与按需健康度查询、单请求内联创建（支持双栈/IP 后端/关闭源 IP 保留/Fail Open）、删除 NLB。
4. **全面兼容现有 6 套主题与测试规范**：所有新 UI 完整适配 `precision` / `bento` / `cockpit` × `dark` / `light` 6 套主题与移动端响应式，全量通过 `npm test`（`node --test`）与 `node --check`。

### 非目标（Non-Goals）
- **不做跨账号（两个不同 `oci_cfg` 租户）组网**：跨租户 RPC 需双端配置 `Define/Endorse/Admit` IAM Policy，本次聚焦同账号多区域。
- **不做通用 NLB 子资源单独增删改**（单改 Listener / BackendSet / Backend 易触发 OCI `409 Updating` 锁死，统一采用单请求内联创建或删建替代）。
- **不在通用路由表新建表单中接入 Service Gateway 服务标签**（列表照常展示并可删除存量规则，新建仅面向 CIDR 网关）。
- **不在 Telegram Bot 中开放跨区组网或删除网络资源**；**不引入新 npm 依赖或前端打包工具链**；**不通过 Worker 后端代理测速**。

### 反目标（Anti-Goals）
- **绝不触发 Cloudflare Workers 50 子请求上限或同步超时**：严禁在单个 HTTP 请求里 `sleep + 轮询` 跑完多步建网或拆网。
- **绝不暴露 A 区原有业务机器**：A 区中转网络统一新建独立 VCN，绝不修改用户既有业务子网的安全列表。
- **绝不误删用户原有资源或其他在线中转链路的共享资源**：拆除链路时严格校验资源所有权与 D1 存活引用计数，规则仅按唯一 `ruleTag` 移除。
- **绝不静默订阅区域或拿 `IN_PROGRESS` 未就绪区域发起建网**。
- **绝不修改 `web-dist/assets/index-DwZEqr4A.js`**，且**绝不将新管理接口暴露在免鉴权白名单中**。

---

## 3. 工程约束与 OCI 平台前提

1. **后端体量与签名复用约束**：[dist/index.js](file:///j:/abu_workspace/github/oci-flare/dist/index.js) 已达 ~9.9 MB，已完整打包 `oci-core`（含 `VirtualNetworkClient` 全部 VCN/子网/IGW/路由表/安全列表/DRG/DRG Attachment/RPC 方法）、`oci-identity`（含 `listRegions`、`listRegionSubscriptions`、`createRegionSubscription`）与 `oci-common`（`DefaultRequestSigner`、`FetchHttpClient`、`composeRequest`、`EndpointBuilder`、`Region`、`Realm`）。NLB 客户端必须复用 `oci-common` 的 `composeRequest` + `FetchHttpClient` 签名直调 REST API `20200501`，不得引入额外 SDK 包。
2. **OCI NLB REST 规范约束**：
   - 服务域名模板：`https://network-load-balancer-api.{region}.oci.{secondLevelDomain}`，`endpointServiceName` 固定传 `"network-load-balancer-api"`，基础路径 `/20200501`。
   - 跨区 IP 后端必须 `isPreserveSource: false`，后端对象使用 `ipAddress`（B 实例专用内网 IPv4 或 IPv6，不可填公网 IP），不能传 `targetId`。
   - `CreateNetworkLoadBalancerDetails` 的 `backendSets` 和 `listeners` 为以名称为键的 JSON 对象（Map），单次 `POST /20200501/networkLoadBalancers` 可内联创建双栈（`nlbIpVersion: "IPV4_AND_IPV6"` + `subnetIpv6Cidr`）的 IPv4 与 IPv6 监听及后端集。
   - 监听端口可为 `0`（任意端口，`protocol: "TCP_AND_UDP"`），健康检查 `healthChecker.port` 必须为 `1–65535` 的真实监听端口（不能为 `0`）。
3. **OCI 单 VCN 单 DRG 与跨区间归属约束**：同一 VCN 同时仅能附加 1 个 DRG（`DrgAttachment`），且查询/操作 VCN 附加、路由表、安全列表时必须使用该 VCN 自身所属的 `vcn.compartmentId`（而非实例所在子区间），否则会漏查已挂载 DRG 导致 `409 Conflict`。
4. **OCI 区域订阅 Home Region 与生效等待约束**：`IdentityClient.createRegionSubscription` 必须在租户的 **Home Region**（通过 `listRegionSubscriptions` 中 `isHomeRegion === true` 识别）发起调用；新订阅区域在前数分钟处于 `status: "IN_PROGRESS"`，必须待其变为 `"READY"` 后才能用于建网。
5. **前端零编译约束**：`web-dist/assets/index-BbaPobom.css` 为预编译 Tailwind 产物，所有新增布局与组件样式必须以语义化 CSS 类写入 [theme-system.css](file:///j:/abu_workspace/github/oci-flare/web-dist/assets/theme-system.css)（遵循 Token 驱动，禁止 `!important` 补丁）；所有 `.js` 模块必须通过 `node --check`。
6. **最小 IAM 权限约束**：使用独立 IAM 子账号时，需在 [README.md](file:///j:/abu_workspace/github/oci-flare/README.md) 的最小权限策略中追加 `Allow group <你的组名> to manage network-load-balancers in tenancy`（DRG/RPC/路由表已包含在现有的 `virtual-network-family` 中；区域订阅需要租户管理员权限 `manage tenancies`）。

---

## 4. 方案对比与选型（Approaches）

| 方案 | 架构做法 | 权衡与结论 |
| :--- | :--- | :--- |
| **方案 1（已选定）** | 后端新增独立 ESM 模块 `dist/oci-nlb.js` + `dist/network-ext.js`，极薄挂接 `dist/index.js`；前端零改动 `index-DwZEqr4A.js`，将「虚拟云网络」标签改名为「网络与组网」，在 `NetworkView-B5MET1oN.js` 内做 4 分区 Tab 并拆出 3 个独立 ESM 模块 | 回归风险最低、完全契合 `dist/tg-bot.js` + `theme-system.css` 既有架构、不增加租户顶栏拥挤度；通过 `?tab=relay` 即可快速直达。 |
| 方案 2 | 后端同方案 1；前端在 `CfgDetailView` 新增第 8 个一级 Tab「跨区中转」，并原地修补 136 KB 混淆打包的 `index-DwZEqr4A.js` 注入新路由 | 跨区中转有独立一级路径，但需手术式修改混淆主入口，违背既有零侵入边界且窄屏 8 个顶栏标签过挤。 |
| 已淘汰做法 | ① 安装 `oci-networkloadbalancer` 重打包 `dist/index.js`；② 用 1 分钟粒度 Cron 推进建网状态机；③ 在通用 NLB 暴露 7 个子资源单独写接口（易撞 `409 Updating`） | 均存在明显包体膨胀、交互慢或过度设计问题，直接淘汰。 |

---

## 5. 详细系统设计

### 5.1 文件改动边界与模块职责

| 文件 | 变更类型 | 职责 |
| :--- | :--- | :--- |
| `dist/oci-nlb.js` | **新增**（独立 ESM） | 轻量零依赖 OCI NLB `20200501` REST 客户端（复用 `oci-common` 的 `composeRequest` + `FetchHttpClient` + `DefaultRequestSigner` + `EndpointBuilder`，覆盖列表、详情、内联创建、删除、健康检查 5 个方法） |
| `dist/network-ext.js` | **新增**（独立 ESM） | 通用路由表、DRG/RPC、NLB、Home Region 区域订阅接口，以及跨区 NLB 组网 5 步正向 / 4 步逆序状态机、CIDR 防冲突算法、D1 引用保护与 Cloudflare DNS 同步/清理接口 |
| `dist/index.js` | **极薄挂接**（~30 行） | ① 顶部导入 `registerNetworkExt`；② `ensureSchema` 追加 `CREATE TABLE IF NOT EXISTS nlb_relay` 及索引；③ 路由末尾调用 `registerNetworkExt(app, deps)` 传入内部工具函数（含 `common`、`clientsFor`、`resolveScope`、`syncDnsRecord`、`cfToken`、`deleteDnsRecord` 等） |
| `migrations/0001_init.sql` | **同步更新** | 追加幂等的 `CREATE TABLE IF NOT EXISTS nlb_relay` 与索引（与 `ensureSchema` 保持完全一致） |
| `web-dist/assets/CfgDetailView-Dlm4x8bL.js` | **局部文案更新** | 将子标签 `虚拟云网络` 更名为 `网络与组网`（路由名 `cfgNetwork` 不变） |
| `web-dist/assets/NetworkView-B5MET1oN.js` | **模块化重构** | 升级为 4 分区容器（`基础网络与路由` / `DRG 与对等` / `负载均衡 NLB` / `跨区中转`），支持 `?tab=` URL 同步；原有 VCN / 子网 / 安全列表功能原样保留并补充「路由表管理」卡片 |
| `web-dist/assets/network-api.js` | **新增**（独立 ESM） | 封装所有新增网络与跨区中转 REST API 调用（通过 `index-DwZEqr4A.js` 导出的 `getToken` 携带 Bearer Token，统一处理 401/错误文案） |
| `web-dist/assets/network-relay-panel.js` | **新增**（独立 ESM） | 「跨区中转」分区 UI：向导创建弹窗、浏览器本地测速弹窗、强警示区域订阅弹窗（订阅后自动重置并刷新 `useCfgScope`）、链路卡片列表（进度条/断点重试/健康刷新/CF DNS 绑定/带 DNS 可选清理的一键拆除弹窗）、跨区计费提示横幅 |
| `web-dist/assets/network-ext-panels.js` | **新增**（独立 ESM） | 合并导出「DRG 与对等」分区 UI（DRG / VCN 附加 / RPC 列表、复制 OCID 与跨区连接弹窗）与「负载均衡 NLB」分区 UI（NLB 列表、内联创建弹窗、详情与按需健康检查弹窗） |
| `web-dist/assets/theme-system.css` | **样式追加** | 新增网络 4 分区 Tab、步骤条、测速胶囊、风险警示条、链路拓扑卡片等语义化 CSS 类（100% 走既有主题 CSS 变量） |
| `README.md` | **文档补充** | 更新功能亮点、架构目录与 OCI 最小 IAM 权限（追加 `network-load-balancers`） |
| `tests/network-ext.test.mjs` | **新增** | 后端全覆盖单测：NLB `composeRequest` 签名/端点/错误处理、CIDR 防冲突、跨区间 VCN 归属、双栈 IPv6 出站规则、同对区域多链路共享与引用保护拆网、状态机 5+4 阶段推进/并发锁/重试、CF DNS 绑定与拆网可选清理、通用路由表/DRG/RPC/NLB/Home Region 区域订阅（含 `IN_PROGRESS` 拦截） |
| `tests/vnc-theme.test.mjs` | **边界更新** | 将 `dist/oci-nlb.js`、`dist/network-ext.js` 加入 `node --check` 校验列表（`web-dist/assets/*.js` 已自动全目录扫描校验） |

---

### 5.2 D1 数据模型（`nlb_relay` 表）

在 `migrations/0001_init.sql` 与 `dist/index.js` 的 `ensureSchema` 中新增精简的幂等表 `nlb_relay`（仅保留查询与列表核心列，非索引配置与扩展状态统一收进 `state_json`）：

```sql
CREATE TABLE IF NOT EXISTS nlb_relay (
  id                  TEXT PRIMARY KEY,          -- 前缀 rly_<11位随机>
  cfg_id              TEXT NOT NULL,             -- 关联 oci_cfg.id
  name                TEXT NOT NULL,             -- 用户自定义链路名称（如 chuncheon-to-sjc）
  status              TEXT NOT NULL DEFAULT 'provisioning',
                                                 -- provisioning | active | failed | tearing_down | deleted
  phase               TEXT NOT NULL DEFAULT 'prep_net',
                                                 -- 当前状态机阶段名
  region_a            TEXT NOT NULL,             -- 入口区域 A（如 ap-chuncheon-1）
  region_b            TEXT NOT NULL,             -- 落地区域 B（如 us-sanjose-1）
  instance_b_id       TEXT NOT NULL,             -- 区域 B 目标实例 OCID
  nlb_public_ipv4     TEXT,                      -- 产出的 A 区 NLB 公网 IPv4
  nlb_public_ipv6     TEXT,                      -- 产出的 A 区 NLB 公网 IPv6
  state_json          TEXT NOT NULL DEFAULT '{}',-- 配置参数、进度文案、DNS 绑定与资源所有权账本
  last_error          TEXT,                      -- 最近一次错误说明
  locked_until        INTEGER,                   -- 毫秒级乐观锁，防止并发轮询重入推进
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  FOREIGN KEY (cfg_id) REFERENCES oci_cfg (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_nlb_relay_cfg ON nlb_relay (cfg_id, created_at DESC);
```

#### `state_json` 结构契约（配置 + 资源所有权账本）

每个资源严格区分 `Owned`（本向导新建）与 `false`（复用已有资源），并记录 B 端 VCN 真实区间与 DNS 记录所有权：

```json
{
  "config": {
    "compartmentId": "ocid1.compartment...",
    "instanceBName": "sjc-proxy-1",
    "enableIpv6": true,
    "listenPort": 0,
    "healthPort": 443,
    "failOpen": true,
    "protocol": "TCP_AND_UDP"
  },
  "failedPhase": null,
  "lastMessage": "已建立跨区对等连接，正在写入双向路由与安全规则",
  "teardownDeleteDns": false,
  "dns": {
    "record": "kr.example.com",
    "zoneId": "cf-zone-id",
    "proxied": false,
    "recordIds": ["cf-rec-a-id", "cf-rec-aaaa-id"],
    "createdByRelay": true
  },
  "b": {
    "privateIpv4": "10.0.0.114",
    "ipv6": "2603:c024:...",
    "vcnId": "ocid1.vcn...",
    "vcnCompartmentId": "ocid1.tenancy...",
    "vcnCidr": "10.0.0.0/16",
    "vcnIpv6Cidr": "2603:c024:c218:2200::/56",
    "subnetId": "ocid1.subnet...",
    "routeTableId": "ocid1.routetable...",
    "securityListId": "ocid1.securitylist...",
    "drgId": "ocid1.drg...",
    "drgOwned": false,
    "drgAttachmentId": "ocid1.drgattachment...",
    "drgAttachmentOwned": false,
    "rpcId": "ocid1.remotepeeringconnection...",
    "rpcOwned": true
  },
  "a": {
    "vcnId": "ocid1.vcn...",
    "vcnOwned": true,
    "vcnCidr": "10.1.0.0/16",
    "vcnIpv6Cidr": "2603:c023:17:6900::/56",
    "igwId": "ocid1.internetgateway...",
    "igwOwned": true,
    "subnetId": "ocid1.subnet...",
    "subnetOwned": true,
    "subnetCidr": "10.1.0.0/24",
    "subnetIpv6Cidr": "2603:c023:17:6900::/64",
    "routeTableId": "ocid1.routetable...",
    "routeTableOwned": true,
    "securityListId": "ocid1.securitylist...",
    "securityListOwned": true,
    "drgId": "ocid1.drg...",
    "drgOwned": true,
    "drgAttachmentId": "ocid1.drgattachment...",
    "drgAttachmentOwned": true,
    "rpcId": "ocid1.remotepeeringconnection...",
    "rpcOwned": true,
    "nlbId": "ocid1.networkloadbalancer...",
    "nlbOwned": true
  },
  "ruleTag": "[oci-flare-relay:rly_xxxxxxxxxxx]",
  "addedRoutes": {
    "a": ["10.0.0.0/16", "2603:c024:c218:2200::/56"],
    "b": ["10.1.0.0/16", "2603:c023:17:6900::/56"]
  },
  "addedSecRules": {
    "a": ["ingress:all:0.0.0.0/0", "ingress:all:::/0", "egress:all:::/0"],
    "b": ["ingress:all:10.1.0.0/16", "ingress:all:2603:c023:17:6900::/56", "egress:all:2603:c023:17:6900::/56"]
  }
}
```

> **规则无损回滚设计**：向导写入到 A/B 路由表和安全列表（含入站与双栈 IPv6 出站）的每条规则，其 `description` 均带有唯一标记 `[oci-flare-relay:<relayId>]`；拆除时仅按该标记精确移除本链路写入的规则，不影响用户原有规则或其他在线中转链路的规则。

---

### 5.3 轻量 OCI NLB `20200501` REST 客户端（`dist/oci-nlb.js`）

`dist/oci-nlb.js` 不依赖任何新增 npm 包，通过 `createNlbClient(clients, common)` 严格复用 `dist/index.js` 已内置的 `oci-common` 组件：

- **端点解析**：
  ```js
  const baseEndpoint =
    common.EndpointBuilder.createEndpointFromRegion(
      "https://network-load-balancer-api.{region}.oci.{secondLevelDomain}",
      clients.region,
      "network-load-balancer-api"
    ) || `https://network-load-balancer-api.${clients.region.regionId}.oci.oraclecloud.com`;
  ```
  固定传入第 3 参数 `"network-load-balancer-api"`，同时兼容标准商业区与带点号的专用区域。
- **请求构造与签名契约（严禁传 Web `Request`）**：
  - 每次请求必须通过 `await common.composeRequest({ baseEndpoint, defaultHeaders: {}, path, method, pathParams, queryParams, headerParams, bodyContent })` 生成 OCI 内部请求对象 `{ method, headers, uri, body }`。
  - 由 `new common.FetchHttpClient(new common.DefaultRequestSigner(clients.authProvider)).send(req)` 执行 HTTP 签名与发送（确保 `req.uri` 存在，避免 `validateRequestUri` 抛错）。
- **标准错误处理**：非 2xx 响应解析 OCI 错误 JSON `{ code, message }`，抛出标准 `Error(message)` 并显式挂载 `err.statusCode = res.status` 与 `err.serviceError = { code, message }`，无缝复用 `dist/index.js` 的 `classifyError()`、`errorMessage()` 与 `LogHub` 链路追踪。
- **精简方法清单**（仅保留真正高频的 5 个 `/20200501` 操作）：
  - `listNetworkLoadBalancers({ compartmentId, lifecycleState, page })` → `GET /20200501/networkLoadBalancers`
  - `getNetworkLoadBalancer({ networkLoadBalancerId })` → `GET /20200501/networkLoadBalancers/{id}`
  - `createNetworkLoadBalancer({ createNetworkLoadBalancerDetails, opcRetryToken })` → `POST /20200501/networkLoadBalancers`
  - `deleteNetworkLoadBalancer({ networkLoadBalancerId })` → `DELETE /20200501/networkLoadBalancers/{id}`
  - `getNetworkLoadBalancerHealth({ networkLoadBalancerId })` → `GET /20200501/networkLoadBalancers/{id}/health`

---

### 5.4 通用网络管理与区域订阅 API（方案 B）

所有接口均位于 `/api/cfgs/:id/...` 下（默认受 Bearer Token 保护），统一通过现有 `resolveScope(c, row, body)` 解析 `?region=` 与 `?compartment=`，并包裹 `runTraced(traceFor(c, row.id), ...)` 写入实时日志。

#### 1) 路由表管理（补齐基础网络）
- `GET /api/cfgs/:id/route-tables`：拉取当前区域/区间的所有路由表（列表中完整展示全部存量规则，包括已有的 `SERVICE_CIDR_BLOCK` 规则），同时下发各 VCN 下**支持 IP CIDR 的可选目标实体列表**（仅包含 Internet Gateway、DRG、NAT Gateway，**不包含 Service Gateway**，避免提交 CIDR 规则时触发 `400 InvalidParameter`）。
- `POST /api/cfgs/:id/route-tables/:rtId/rules`：向指定路由表幂等追加一条 CIDR 路由规则（校验 `destination` 为合法 IPv4/IPv6 CIDR、`networkEntityId` 非 Service Gateway，自动去重相同 `destination + networkEntityId`）。
- `DELETE /api/cfgs/:id/route-tables/:rtId/rules?index=<n>`：按索引移除路由规则（支持删除任意存量规则，与现有安全列表规则删除交互一致）。

#### 2) DRG 与 RPC 管理
- `GET /api/cfgs/:id/drgs`：并发拉取当前区域的 DRG 列表、DRG VCN 附加列表、RPC 列表及 VCN 名称映射（单次 ≤ 4 次子请求）。
- `POST /api/cfgs/:id/drgs` / `DELETE /api/cfgs/:id/drgs/:drgId`：创建与删除 DRG（仍有 RPC 或 VCN 附加时返回清晰中文提示）。
- `POST /api/cfgs/:id/drg-attachments` / `DELETE /api/cfgs/:id/drg-attachments/:attId`：创建与分离 VCN 附加。
- `POST /api/cfgs/:id/rpcs` / `DELETE /api/cfgs/:id/rpcs/:rpcId`：在指定 DRG 上创建与删除 RPC。
- `POST /api/cfgs/:id/rpcs/:rpcId/connect`：发起跨区对等连接（参数 `peerId`、`peerRegionName`；后端强制校验 `peerId` 前缀为 `ocid1.remotepeeringconnection.`，误粘 `ocid1.drg.` 直接拦截报错）。

#### 3) NLB 通用管理（精简 4 接口）
- `GET /api/cfgs/:id/nlbs`：**仅发 1 次** `listNetworkLoadBalancers` 子请求，返回当前区域 NLB 列表（公私网 IPv4/IPv6、生命周期、子网信息、监听/后端集计数），不在列表接口并发刷健康检查，保证切页秒开。
- `GET /api/cfgs/:id/nlbs/:nlbId`：按需拉取单个 NLB 完整详情（监听、后端集、后端列表）并附带 1 次 `getNetworkLoadBalancerHealth` 实时健康明细。
- `POST /api/cfgs/:id/nlbs`：单次请求内联创建 NLB（支持公网/私网、子网、IPv4/双栈、`TCP_AND_UDP`/TCP/UDP、监听端口 `0..65535`、`isPreserveSource`、`isFailOpen`、后端 IP + 端口、健康检查 TCP 端口）。
- `DELETE /api/cfgs/:id/nlbs/:nlbId`：删除 NLB。

#### 4) 区域订阅管理（强二次确认 + Home Region 路由 + 状态区分）
- `GET /api/cfgs/:id/region-catalog`：返回 OCI 全部商业区域列表（`identity.listRegions()`）、当前租户已订阅列表（`identity.listRegionSubscriptions`，保留每个区域的真实 `status` 如 `READY` / `IN_PROGRESS` 及 `isHomeRegion`）与已订阅总数；仅将 `READY` 区域同步写入 `oci_cfg.regions` 缓存（或附带状态供向导过滤）。
- `POST /api/cfgs/:id/region-subscriptions`：
  - 请求体：`{ regionName, confirmRegion }`。
  - **强安全校验**：`confirmRegion` 必须严格等于 `regionName`；已订阅则直接提示。
  - **Home Region 路由**：先经 `listRegionSubscriptions` 定位 `isHomeRegion === true` 的主区域，再以主区域实例化 `IdentityClient` 调用 `createRegionSubscription({ tenancyId, createRegionSubscriptionDetails: { regionKey } })`（自动从 `listRegions` 将 `regionName` 映射为 `regionKey`）；成功后刷新 `oci_cfg.regions` 并返回新订阅记录（前端随即执行 `resetScope()` + `/api/cfgs/:id/regions?refresh=1` + `ensureScope()` 刷新全局下拉框）。

---

### 5.5 跨区 NLB 组网分步状态机与安全拆除（方案 A）

#### 接口清单
- `GET /api/cfgs/:id/relays`：列出当前账号下跨区中转记录（自动解析 `state_json` 吐出可读配置、进度文案、DNS 信息与资源摘要）。
- `POST /api/cfgs/:id/relays`：校验入参（`regionA !== regionB`、通过 `listRegionSubscriptions` 确认 `regionA` 与 `regionB` 均已订阅且 `status === 'READY'`、`instanceBId` 合法、`listenPort` `0..65535`、`healthPort` `1..65535`、`name` 合法），在 D1 创建 `nlb_relay` 记录（`status = 'provisioning'`, `phase = 'prep_net'`）。
- `POST /api/cfgs/:id/relays/:relayId/step`：**推进单个幂等状态机步骤**（同时驱动正向建网与逆序拆除；使用 D1 条件更新 `locked_until` 乐观锁防止并发轮询重入，锁时长 25 秒，执行完立即释放）。返回 `{ item, done, waitMs }`。
- `POST /api/cfgs/:id/relays/:relayId/retry`：仅在 `status === 'failed'` 时可用，从 `state_json.failedPhase` 恢复对应状态（正向为 `provisioning`，拆网为 `tearing_down`）并清空 `last_error`，继续由 `/step` 断点续跑。
- `POST /api/cfgs/:id/relays/:relayId/refresh`：按需只读刷新该链路实时状态（B/A RPC `peeringStatus`、NLB `lifecycleState`、公网 IPv4/IPv6、NLB 总体及各后端集健康状态，单次仅 3 次子请求）。
- `POST /api/cfgs/:id/relays/:relayId/dns`：复用 `dist/index.js` 已有的 `syncDnsRecord`，按用户选择同步 NLB 公网 IPv4（A）和/或公网 IPv6（AAAA）到 Cloudflare DNS，并在 `state_json.dns` 持久化 `{ record, zoneId, proxied, recordIds, createdByRelay }`。
- `POST /api/cfgs/:id/relays/:relayId/teardown`：接收 `{ deleteDns?: boolean }` 写入 `state_json.teardownDeleteDns`，将链路切入 `status = 'tearing_down'`、`phase = 'nlb_del'`，随后由前端轮询 `/step` 逆序安全拆除。
- `DELETE /api/cfgs/:id/relays/:relayId`：仅允许删除已 `deleted` 或尚未创建任何云端资源的 `failed` 本地记录。

#### 正向建网状态机（5 个幂等阶段，每阶段 ≤ 6 次 OCI API 调用）

| 阶段（`phase`） | 操作区域 | 核心动作与幂等/避坑逻辑 | 推进与等待策略 |
| :--- | :---: | :--- | :--- |
| `prep_net` | B → A | ① **采集 B**：若 `state.b.vcnId` 为空，查 B 实例主 VNIC（`privateIpv4`、`ipv6`、`subnetId`）→ 查子网（`vcnId`、`routeTableId`、`securityListIds[0]`）→ 查 VCN（`cidrBlock`、`ipv6CidrBlocks[0]`、**`vcnCompartmentId = vcn.compartmentId`**）。若开 IPv6 但 B 实例无 IPv6 或 B VCN 无 `/56`，立即报错提示。<br>② **建 A 独立专网**：若 `state.a.vcnId` 为空，列出 A 区现有 VCN CIDR，连同 B 的 CIDR 用防冲突算法挑出未占用 `/16` 与 `/24`，在 A 区新建独立专用 VCN（按需开 `isIpv6Enabled`）、IGW、默认路由表（`0.0.0.0/0` 及可选 `::/0 → IGW`）、默认安全列表与公网子网（`/24` + 可选 `firstSubnetIpv6Cidr` `/64`），全部记 `Owned: true`（绝不复用 A 区业务 VCN）。 | 完成后转 `drg_attach` (`waitMs: 1000`) |
| `drg_attach` | A & B | A 端用 `config.compartmentId`，**B 端一律用 `b.vcnCompartmentId`**。<br>分别检查 A、B 的 `listDrgAttachments({ vcnId })`：若 VCN 已有 `ATTACHED` 的 DRG 直接复用（`drgOwned: false, drgAttachmentOwned: false`）；否则若无 `drgId` 则 `createDrg`（`drgOwned: true`），待 DRG `AVAILABLE` 后若未附加则 `createDrgAttachment`（`drgAttachmentOwned: true`）。 | 任一 DRG 非 `AVAILABLE` 或附加非 `ATTACHED` 时停本阶段 `waitMs: 3000`；双端就绪转 `rpc_peer` |
| `rpc_peer` | A & B | ① 若 `a.rpcId`/`b.rpcId` 未记录，先查 A、B 两端 DRG 的 `listRemotePeeringConnections`：若存在互连且对端 ID 匹配（`PEERED` 或 `PENDING`）的既有 RPC 对，直接复用（`rpcOwned: false`），绝不在同一对 DRG 间建第二条 RPC；否则在缺失端新建 RPC（`rpcOwned: true`）。<br>② 双端 RPC 均 `AVAILABLE` 后，若 B 端 `peeringStatus === 'NEW'`，调用 `connectRemotePeeringConnections(b.rpcId → { peerId: a.rpcId, peerRegionName: regionA })`。<br>③ 检查 B 端 `peeringStatus`：`PEERED` 则推进，`REVOKED` 则报错，超过 3 分钟超时报错可重试。 | 未到 `PEERED` 停本阶段 `waitMs: 3500`；`PEERED` 后转 `routes_sec` |
| `routes_sec` | A & B | A 端用 `config.compartmentId`，**B 端用 `b.vcnCompartmentId`**，所有新增规则 `description` 携带 `[oci-flare-relay:<relayId>]`：<br>① A 路由表幂等追加：`b.vcnCidr → a.drgId`、可选 `b.vcnIpv6Cidr(/56) → a.drgId`（并确认默认公网出路由指向 `a.igwId`）；<br>② B 路由表幂等追加：`a.vcnCidr → b.drgId`、可选 `a.vcnIpv6Cidr(/56) → b.drgId`；<br>③ A 安全列表入站：若 `listenPort === 0` 放行 `0.0.0.0/0`（及可选 `::/0`）`all`；若 `listenPort > 0` 仅按 `protocol`（TCP `6` / UDP `17` / TCP+UDP 双条）精准放行 `listenPort`；<br>④ B 安全列表入站：放行源 `a.vcnCidr`（及可选 `a.vcnIpv6Cidr(/56)`）全协议；<br>⑤ **双栈 IPv6 出站（必需）**：若 `enableIpv6 === true`，向 A 安全列表幂等追加出站 `::/0` 全协议、向 B 安全列表幂等追加出站 `a.vcnIpv6Cidr` 全协议。 | 完成后转 `nlb_provision` (`waitMs: 500`) |
| `nlb_provision` | A | ① 若 `state.a.nlbId` 为空，调用 `nlb.createNetworkLoadBalancer` 内联建公网 NLB（`isPrivate: false`、`nlbIpVersion: enableIpv6 ? "IPV4_AND_IPV6" : "IPV4"`、开 IPv6 传 `subnetIpv6Cidr: a.subnetIpv6Cidr`；IPv4 及可选 IPv6 后端集均为 `policy: "FIVE_TUPLE"`, `isPreserveSource: false`, `isFailOpen`, `healthChecker: { protocol: "TCP", port: healthPort }`, `backends: [{ ipAddress: b.privateIpv4 / b.ipv6, port: listenPort, weight: 1 }]`；监听为 `protocol`, `port: listenPort`）并保存 `a.nlbId`。<br>② 若已有 `a.nlbId`，调用 `getNetworkLoadBalancer(a.nlbId)`：`ACTIVE` 时提取公网 IPv4 / IPv6 写回主表并置 `status = 'active', phase = 'active'`；`FAILED` 报错；其余继续等待。 | 未 `ACTIVE` 停本阶段 `waitMs: 4000`；`ACTIVE` 后 `done: true` |

#### 逆序安全拆除状态机（4 个幂等阶段 + D1 共享引用保护）

每步均对 404 / 已删除状态幂等跳过；在删除可能被多条链路共享的资源前，先查 D1：`SELECT id, state_json FROM nlb_relay WHERE cfg_id = ? AND id != ? AND status != 'deleted'`，构建存活引用集合 `referencedIds`。

| 阶段（`phase`） | 核心动作 |
| :--- | :--- |
| `nlb_del` | ① 若 `state.teardownDeleteDns === true` 且 `state.dns?.recordIds?.length`，先逐条调用 `deleteDnsRecord` 幂等清理已绑定的 Cloudflare DNS 记录（404 忽略，清空 `recordIds`）。<br>② 若 `a.nlbOwned && a.nlbId`，首次调 `deleteNetworkLoadBalancer`，后续轮询 `getNetworkLoadBalancer` 直到 `DELETED`/404；完成后转 `routes_sec_clean`。 |
| `routes_sec_clean` | 按 `state.ruleTag` 分别从 A 安全列表/路由表与 B（使用 `b.vcnCompartmentId`）安全列表/路由表中**精确移除带本链路标记的出入站和路由规则**（不影响用户规则及其他链路），完成后转 `rpc_drg_del`。 |
| `rpc_drg_del` | 结合 `referencedIds` 引用保护，按 OCI 依赖顺序分步推进（未终止则停本阶段 `waitMs: 3000`）：<br>① 对 `rpcOwned && !referencedIds.has(rpcId)` 的 A/B RPC 发起 `deleteRemotePeeringConnection` 并等待均 `TERMINATED`/404；<br>② 对 `drgAttachmentOwned && !referencedIds.has(attId)` 的 A/B 附加发起 `deleteDrgAttachment` 并等待 `DETACHED`/404；<br>③ 对 `drgOwned && !referencedIds.has(drgId)` 的 A/B DRG 发起 `deleteDrg`（若因用户手动挂了其他资源报 Conflict，记录提示并跳过），全部处理完转 `a_net_del`。 |
| `a_net_del` | 仅当 `a.vcnOwned && !referencedIds.has(a.vcnId)` 时，按 OCI 顺序删除 A 区新建的子网 → IGW → VCN（若用户后续手动在该 VCN 内新建了实例导致冲突，则保留并在 `lastMessage` 明确告知）→ 标记 `status = 'deleted', phase = 'deleted'`，`done: true`。 |

#### IPv4 CIDR 防冲突算法（确定性纯函数）
- 将 CIDR（`a.b.c.d/prefix`）解析为 32 位无符号整型 `[start, end]` 闭区间，判断两网段是否重叠：`start1 <= end2 && start2 <= end1`。
- 收集 B 目标 VCN CIDR 与 A 区域全部现有 VCN CIDR；按 `i = 1..250` 依次尝试 `10.${i}.0.0/16`，取首个无重叠 `/16` 作为 A 的独立 VCN CIDR，`10.${i}.0.0/24` 作为其公网子网 CIDR。

---

### 5.6 前端 UI/UX 与 6 主题集成

1. **顶层导航零侵入**：
   - [CfgDetailView-Dlm4x8bL.js](file:///j:/abu_workspace/github/oci-flare/web-dist/assets/CfgDetailView-Dlm4x8bL.js) 中原 `{ name: "cfgNetwork", label: "虚拟云网络" }` 文案改为 `网络与组网`，其余 6 个标签及路由不变。
   - [NetworkView-B5MET1oN.js](file:///j:/abu_workspace/github/oci-flare/web-dist/assets/NetworkView-B5MET1oN.js) 顶部新增 4 分区切换栏：`基础网络与路由`、`DRG 与对等`、`负载均衡 NLB`、`跨区中转（高亮角标）`，与 `?tab=base|drg|nlb|relay` 双向同步（无参默认 `base`，保持老用户肌肉记忆同时一击直达）。
2. **「跨区中转」分区（`network-relay-panel.js`）核心交互**：
   - **顶部提示条**：明示「NLB 本体免费，跨区 RPC 流量可能计入出站额度或产生跨区费用，建议开启后 1–2 天核对账单」，附带 `<RouterLink to="cfgCost">前往成本分析</RouterLink>` 与 OCI 区域间延迟控制台外链（`https://cloud.oracle.com/networking/inter-region-latency`）。
   - **顶部工具栏**：`+ 新建跨区中转`、`本地延迟测速`、`管理/订阅区域`、`刷新`。
   - **链路卡片列表**：展示 `区域 A（NLB 公网 IPv4/IPv6 + 一键复制） ⇄ 区域 B（实例名 + 专用 IP）`、端口/协议/Fail Open 徽章、RPC 与健康状态；`provisioning`/`tearing_down` 时自动展示 5 步/4 步进度条并每 3 秒轮询推进（`onUnmounted` 清理定时器）；支持 `刷新健康`、`绑定 CF DNS`、`重试`、`一键拆除`（确认弹窗列出将被删除与将被保留的资源清单；若已绑定 CF DNS，提供「同步删除已绑定的 Cloudflare DNS 记录」勾选框，新建记录默认勾选，覆盖更新既有记录默认不勾选并提示悬空 IP 风险）。
   - **新建向导弹窗**：
     - 入口区域 A（下拉仅允许选 `status === 'READY'` 的已订阅区域，`IN_PROGRESS` 区域标「开通中（需数分钟）」并禁用；跑过测速时附带本地延迟 ms）；
     - 落地区域 B（排除 A 且仅限 `READY` 区域，选中后自动加载 B 区 `RUNNING` 实例并预览专用 IPv4/IPv6）；
     - 参数区：链路名称（自动生成如 `chuncheon-to-sanjose`）、IPv6 双栈开关（B 实例无 IPv6 时置灰提示）、协议（默认 `TCP_AND_UDP`）、监听端口（默认 `0` 任意端口，填具体端口时自动按端口收敛 A 区防火墙）、健康检查 TCP 端口（必填 `1–65535`，提示不能为 0）、失败时打开 `Fail Open`（默认勾选）。说明 A 区自动新建独立 VCN 隔离既有机器。
   - **浏览器本地延迟测速弹窗**：4 路并发请求 `https://objectstorage.<region>.oraclecloud.com/`（`mode: "no-cors", cache: "no-store"`），预热 1 次 + 采样 3 次取中位/最小 RTT 排序，支持一键设为入口区域 A。
   - **区域订阅管理弹窗**：展示已订阅区域（标出 Home Region 与 `READY`/`IN_PROGRESS` 状态、总数 `N / 3` 提示）与可搜索的未订阅区域；点击「订阅」弹出红色高危二次确认框（须手动键入目标区域代码如 `ap-chuncheon-1`），提交成功后依次调用 `resetScope()`、刷新 `/api/cfgs/:id/regions?refresh=1` 与 `ensureScope()` 即刻更新全局区域下拉框。
3. **「基础网络与路由」与 `network-ext-panels.js`（DRG/RPC + NLB）**：
   - 均自动响应顶部「作用范围：区域 + 区间」切换器（`useCfgScope`）。
   - 「基础网络与路由」在既有 VCN / 子网 / 安全列表基础上新增「路由表」卡片与规则弹窗（添加规则目标下拉仅列 IGW / DRG / NAT Gateway）。
   - 「负载均衡 NLB」列表页仅发 1 次列表请求，点击「查看详情 / 健康状况」弹窗按需拉取健康与监听/后端集明细。
   - 所有样式统一采用 [theme-system.css](file:///j:/abu_workspace/github/oci-flare/web-dist/assets/theme-system.css) 语义 Token，完整兼容 6 套主题与移动端响应式。

---

### 5.7 安全边界、IAM 策略与验证计划

1. **鉴权与输入校验**：
   - 所有新接口全部挂在受 Bearer Token 保护的 Hono `app` 上，绝不加入 `PUBLIC_API_PATHS`。
   - 严格校验 OCID 前缀（含防误填 DRG OCID 到 RPC 连接）、IPv4/IPv6 CIDR 格式、端口范围（监听 `0–65535`，健康检查 `1–65535`）、A/B 区域不可相同且必须均处于 `READY` 状态、区域订阅强制 `confirmRegion === regionName`。
2. **文档同步**：更新 [README.md](file:///j:/abu_workspace/github/oci-flare/README.md) 的「功能亮点」、「OCI 最小 IAM 权限策略」（追加 `Allow group <你的组名> to manage network-load-balancers in tenancy`）与「架构与安全隐私」目录树。
3. **自动化回归测试（`tests/network-ext.test.mjs` + 现有全套 `npm test`）**：
   - 离线 Mock OCI SDK / `fetch` + 内存 D1，完整验证：
     - `dist/oci-nlb.js`：`composeRequest` + `FetchHttpClient` 签名流、`endpointServiceName = "network-load-balancer-api"`、双栈创建序列化、错误 `statusCode`/`serviceError` 透传；
     - CIDR 防冲突算法（重叠/包含/相邻边界、IPv6 `/56`→`/64` 派生）；
     - 5+4 状态机全路径：纯 IPv4 与双栈 IPv6（含 IPv6 出站规则写入与精准回滚）、指定端口 vs 0 端口入站收敛、跨区间 `vcnCompartmentId` 查 DRG、同对区域多条链路共享 RPC 且拆除时 D1 引用保护不误删共享资源、并发锁防重入、失败断点重试、拆网联动可选清理 CF DNS 记录；
     - 通用路由表（验证 Service Gateway 不出现在可选目标且存量规则正常展示/删除）、DRG/RPC（误填 DRG OCID 拦截）、精简 4 个 NLB 接口（确认列表页仅 1 次子请求）、Home Region 区域订阅（未二次确认拦截、`IN_PROGRESS` 区域禁止建网）；
     - 全部后端与 `web-dist/assets/*.js` 通过 `node --check`，以及既有全部测试零回归。

---

## 6. 留给实现阶段决定的细节（Left to the Builder）

- 前端具体图标 SVG 路径（可复用既有 Lucide 图标模块或按同风格内联轻量图标定义）。
- `network-ext.js` 与 `oci-nlb.js` 内部辅助函数的拆分粒度与错误文案微调。
- 测速弹窗中默认预置的常用 OCI 区域候选清单（至少覆盖全部已订阅区域 + 亚太/欧美常用商业区）。
- `waitMs` 轮询间隔的具体退避微调（范围在 1–5 秒内，兼顾响应速度与请求节制）。
