# OCI Flare 跨区 NLB 组网与通用网络管理（方案 A + B）实现计划

> **For agentic workers:** 按任务顺序采用 TDD（先写失败测试 → 确认红灯 → 最小实现 → 绿灯验证）逐项推进，保持零新增依赖、零修改核心入口 `web-dist/assets/index-DwZEqr4A.js`。

**Goal:** 在 `oci-flare` 中补齐通用网络管理（路由表、DRG/RPC、精简 NLB、Home Region 区域订阅）与同账号跨区域 NLB 组网（5 步正向建网 + 4 步逆序安全拆除 + D1 共享引用保护 + Cloudflare DNS 联动 + 浏览器本地测速），并完整适配 6 套主题。

**Architecture:** 后端新增两个独立 ESM 模块 `dist/oci-nlb.js`（复用 `oci-common` 签名器直调 NLB `20200501` REST）与 `dist/network-ext.js`（通用网络 API、区域订阅与 `nlb_relay` D1 状态机），在 `dist/index.js` 仅做 ~30 行极薄挂接并同步 `migrations/0001_init.sql`。前端零触碰 `web-dist/assets/index-DwZEqr4A.js`，将「虚拟云网络」更名为「网络与组网」，在 `NetworkView-B5MET1oN.js` 内拆出 4 个符合无障碍规范的分区并按职责拆分为 `network-api.js`、`network-ext-panels.js`、`network-relay-panel.js`。

**Tech Stack:** Cloudflare Workers ESM (`dist/oci-nlb.js`, `dist/network-ext.js`, `dist/index.js`), Hono, Cloudflare D1 (`nlb_relay`), `oci-common` (`composeRequest`, `FetchHttpClient`, `DefaultRequestSigner`, `EndpointBuilder`), `oci-core` (`VirtualNetworkClient`), `oci-identity` (`IdentityClient`), Vue 3 预编译模块 (`web-dist/assets/*.js`), Token 化 CSS (`web-dist/assets/theme-system.css`), Node.js `node --test`。

**Spec:** [docs/superpowers/specs/2026-11-29-cross-region-nlb-network-design.md](../specs/2026-11-29-cross-region-nlb-network-design.md)

## Global Constraints

- 严禁修改 `wrangler.toml`、`wrangler.import.toml`、`package.json`、`web-dist/assets/index-DwZEqr4A.js`。
- 严禁引入新的 npm 依赖或前端构建工具链；全部新增 JS 文件必须通过 `node --check`。
- 严禁将新管理接口放入 `PUBLIC_API_PATHS`；所有 `/api/cfgs/:id/...` 接口均受全局 Bearer Token 鉴权保护。
- `dist/oci-nlb.js` 必须通过 `common.composeRequest(...)` + `FetchHttpClient.send(req)` 发起签名请求，且 `endpointServiceName` 固定传 `"network-load-balancer-api"`，非 2xx 错误透传 `statusCode` 与 `serviceError`。
- 跨区向导 A 区始终新建独立专用 VCN（无 `reuse_a_vcn`）；`listenPort > 0` 时按实际协议和端口收敛入站；`enableIpv6 === true` 时同步补齐 A/B 两端 IPv6 出站规则；B 端 VCN/DRG/路由/安全列表读写一律走 `vcn.compartmentId`。
- 通用路由表新建下拉仅列 CIDR 兼容网关（IGW / DRG / NAT，不含 Service Gateway）；通用 NLB 仅保留列表/详情/内联创建/删除 4 接口且列表页仅发 1 次子请求。
- 新增前端 CSS 必须写入 `web-dist/assets/theme-system.css` 并全部使用既有语义 Token（禁止 `!important` 补丁）。

## Review Focus

1. **NLB REST 签名与列表响应兼容性**：验证 `composeRequest` 生成含 `uri` 的请求对象、`endpointServiceName = "network-load-balancer-api"`、兼容 `{ items }` 与数组列表及 `opc-next-page` 翻页、非 2xx 透传 `statusCode`/`serviceError`（固定在 Task 1）。
2. **CIDR 32 位无符号边界与防冲突算法**：覆盖 `0.0.0.0/0`、`/32`、包含/相邻网段重叠、连续占用跳过及非法 IPv4/IPv6 CIDR 拦截（固定在 Task 1）。
3. **跨区间归属 + 双栈 IPv6 出站 + 端口收敛**：验证 B 实例在子区间而 VCN/DRG 在根区间时使用 `vcnCompartmentId` 复用既有 DRG、`listenPort = 443` 仅放行 443 端口、`enableIpv6 = true` 同时写入并回滚 A/B IPv6 出站规则（固定在 Task 3）。
4. **同对区域多链路共享、乐观锁、断点重试与引用保护拆除**：验证并发 `/step` 返回 `locked: true`、中途失败 `/retry` 续跑、同账号同对区域两条链路共存及拆第 1 条时仅清自身资源（含可选清理 CF DNS）而不误删第 2 条共享的 DRG/RPC（固定在 Task 3）。
5. **区域订阅 Home Region 路由、`IN_PROGRESS` 拦截与前端缓存重置**：验证缺少 `confirmRegion` 返回 `400`、自动路由至 `isHomeRegion === true` 主区且 `regionName` 映射 `regionKey`、阻止用 `IN_PROGRESS` 区域建网、前端订阅后调用 `resetScope()` + `ensureScope()` 与 `401` 登出（固定在 Task 2、Task 3、Task 4）。

---

### Task 1: 轻量 OCI NLB `20200501` 客户端与 CIDR 纯函数 (`dist/oci-nlb.js`)
- [ ] **Step 1**: 在 `tests/network-ext.test.mjs` 编写 CIDR 防冲突、IPv6 CIDR 校验、`extractNlbIps` 与 `createNlbClient` 失败单测并确认红灯。
- [ ] **Step 2**: 实现 `dist/oci-nlb.js`（导出 `NLB_ENDPOINT_TEMPLATE`、`createNlbClient`、`parseIpv4Cidr`、`cidrsOverlap`、`pickAvailableRelayCidrs`、`isValidIpv4Cidr`、`isValidIpv6Cidr`、`isValidAnyCidr`、`extractNlbIps`）。
- [ ] **Step 3**: 运行 `node --test tests/network-ext.test.mjs` 确认绿灯通过。

### Task 2: 通用网络管理、Home Region 区域订阅、`migrations/0001_init.sql` 与 `dist/index.js` 挂接
- [ ] **Step 1**: 在 `tests/network-ext.test.mjs` 追加鉴权、建表、路由表（无 Service Gateway 目标）、DRG/RPC（拦截 DRG OCID 误填）、4 个 NLB 接口（列表仅 1 次子请求）、区域目录与 Home Region 订阅失败测试并确认红灯。
- [ ] **Step 2**: 同步更新 `migrations/0001_init.sql`、创建 `dist/network-ext.js`（Part 1）并在 `dist/index.js` 完成 ~30 行极薄挂接。
- [ ] **Step 3**: 运行 `node --test tests/network-ext.test.mjs tests/worker-core.test.mjs` 确认全部通过。

### Task 3: 跨区 NLB 组网 5+4 幂等状态机、D1 引用保护与 CF DNS 联动
- [ ] **Step 1**: 在 `tests/network-ext.test.mjs` 追加双栈 IPv6 正向 5 步、指定端口收敛、跨区间 `vcnCompartmentId`、并发锁、失败断点重试、双链路共存 + D1 引用保护拆除、CF DNS 绑定与拆网可选清理失败测试并确认红灯。
- [ ] **Step 2**: 在 `dist/network-ext.js` 完成 `/relays` 全套路由与 5+4 状态机实现。
- [ ] **Step 3**: 运行 `node --test tests/network-ext.test.mjs` 确认全部通过。

### Task 4: 前端 4 分区组件与 6 主题样式 (`web-dist/`)
- [ ] **Step 1**: 更新 `web-dist/assets/CfgDetailView-Dlm4x8bL.js` 标签为「网络与组网」，在 `web-dist/assets/theme-system.css` 追加语义 Token 样式（遵循 `modern-web-guidance` `tabs`/`forms`/`accessibility` 规则）。
- [ ] **Step 2**: 新建 `web-dist/assets/network-api.js`、`web-dist/assets/network-ext-panels.js`、`web-dist/assets/network-relay-panel.js`，并重构 `web-dist/assets/NetworkView-B5MET1oN.js` 保留原有基础网络能力并整合 4 分区。

### Task 5: 文档、边界测试、全量回归验收与记忆沉淀
- [ ] **Step 1**: 更新 `README.md` 与 `tests/vnc-theme.test.mjs`，并在 `tests/network-ext.test.mjs` 补齐前端契约与受保护文件零改动校验。
- [ ] **Step 2**: 运行全量 `npm test` 与 `git status --short` 验证 0 失败、0 语法错误、核心受保护文件零改动。
- [ ] **Step 3**: 调用 `memory-service` 存储本次架构成果（`project:oci-flare`）。
