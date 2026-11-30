// OCI Flare —— 通用网络扩展（路由表 / DRG & RPC / NLB / 区域订阅）与跨区 NLB 组网 5+4 状态机
import {
  createNlbClient,
  parseIpv4,
  isValidIpv6Address,
  isValidAnyCidr,
  pickAvailableRelayCidrs,
  extractNlbIps,
} from "./oci-nlb.js";

const VALID_PROTOCOLS = new Set(["TCP_AND_UDP", "TCP", "UDP"]);

function isOcidPrefix(val, prefix) {
  return typeof val === "string" && val.trim().startsWith(prefix);
}

function inferEntityType(ocid) {
  const s = String(ocid || "");
  if (s.startsWith("ocid1.internetgateway.")) return "IGW";
  if (s.startsWith("ocid1.drg.")) return "DRG";
  if (s.startsWith("ocid1.natgateway.")) return "NAT";
  if (s.startsWith("ocid1.servicegateway.")) return "SGW";
  if (s.startsWith("ocid1.localpeeringgateway.")) return "LPG";
  return "OTHER";
}

function parsePort(val, { allowZero = false } = {}) {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  if (!Number.isInteger(n)) return null;
  if (allowZero ? (n < 0 || n > 65535) : (n < 1 || n > 65535)) return null;
  return n;
}

export function buildInlineNlbDetails({
  compartmentId,
  displayName,
  subnetId,
  isPrivate = false,
  enableIpv6 = false,
  subnetIpv6Cidr = "",
  protocol = "TCP_AND_UDP",
  listenPort = 0,
  healthPort = 22,
  isPreserveSource = false,
  isFailOpen = true,
  backendIp,
  backendIpv6 = "",
}) {
  const backendSets = {
    "bs-v4": {
      policy: "FIVE_TUPLE",
      ipVersion: "IPV4",
      isPreserveSource: !!isPreserveSource,
      isFailOpen: !!isFailOpen,
      healthChecker: { protocol: "TCP", port: healthPort },
      backends: [
        {
          name: "backend-v4",
          ipAddress: backendIp,
          port: listenPort,
          weight: 1,
        },
      ],
    },
  };
  const listeners = {
    "ls-v4": {
      name: "ls-v4",
      protocol,
      port: listenPort,
      defaultBackendSetName: "bs-v4",
      ipVersion: "IPV4",
    },
  };

  if (enableIpv6 && backendIpv6) {
    backendSets["bs-v6"] = {
      policy: "FIVE_TUPLE",
      ipVersion: "IPV6",
      isPreserveSource: !!isPreserveSource,
      isFailOpen: !!isFailOpen,
      healthChecker: { protocol: "TCP", port: healthPort },
      backends: [
        {
          name: "backend-v6",
          ipAddress: backendIpv6,
          port: listenPort,
          weight: 1,
        },
      ],
    };
    listeners["ls-v6"] = {
      name: "ls-v6",
      protocol,
      port: listenPort,
      defaultBackendSetName: "bs-v6",
      ipVersion: "IPV6",
    };
  }

  const details = {
    compartmentId,
    displayName,
    subnetId,
    isPrivate: !!isPrivate,
    nlbIpVersion: enableIpv6 && backendIpv6 ? "IPV4_AND_IPV6" : "IPV4",
    backendSets,
    listeners,
  };
  if (enableIpv6 && backendIpv6 && subnetIpv6Cidr) {
    details.subnetIpv6Cidr = subnetIpv6Cidr;
  }
  return details;
}

export function registerNetworkExt(app, deps) {
  const {
    common,
    core,
    getCfg,
    clientsFor,
    resolveScope,
    badRequest,
    errorMessage,
    traceFor,
    runTraced,
    listAll,
    firstSubnetIpv6Cidr,
    nowIso,
    randomId,
    sysGet,
    resolveZoneId,
    listDnsRecords,
    createDnsRecord,
    updateDnsRecord,
    deleteDnsRecord,
  } = deps;

  async function requireCfg(c) {
    const row = await getCfg(c.env, c.req.param("id"));
    if (!row) return { row: null, resp: Response.json({ error: "配置不存在" }, { status: 404 }) };
    return { row, resp: null };
  }

  // -------------------------------------------------------------------------
  // 1) 通用路由表管理（支持展示/删除任意存量规则；新建下拉仅列 CIDR 兼容网关）
  // -------------------------------------------------------------------------
  app.get("/api/cfgs/:id/route-tables", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    try {
      const { region, compartment } = resolveScope(c, row);
      const clients = await clientsFor(c.env, row, region, compartment);
      const data = await runTraced(traceFor(c, row.id), async () => {
        const [rts, vcns, igws, drgs, nats] = await Promise.all([
          listAll((page) => clients.vnet.listRouteTables({ compartmentId: clients.compartmentId, page })),
          listAll((page) => clients.vnet.listVcns({ compartmentId: clients.compartmentId, page })),
          listAll((page) => clients.vnet.listInternetGateways({ compartmentId: clients.compartmentId, page })).catch(() => []),
          listAll((page) => clients.vnet.listDrgs({ compartmentId: clients.compartmentId, page })).catch(() => []),
          listAll((page) => clients.vnet.listNatGateways({ compartmentId: clients.compartmentId, page })).catch(() => []),
        ]);
        const vcnName = new Map(vcns.map((v) => [v.id, v.displayName ?? ""]));
        const entityMap = new Map();
        const targets = [];
        for (const g of igws) {
          if (!g?.id || g.lifecycleState === "TERMINATED") continue;
          const item = { id: g.id, name: g.displayName || "Internet Gateway", type: "IGW", vcnId: g.vcnId || "" };
          entityMap.set(g.id, item);
          targets.push(item);
        }
        for (const d of drgs) {
          if (!d?.id || d.lifecycleState === "TERMINATED") continue;
          const item = { id: d.id, name: d.displayName || "DRG", type: "DRG", vcnId: "" };
          entityMap.set(d.id, item);
          targets.push(item);
        }
        for (const n of nats) {
          if (!n?.id || n.lifecycleState === "TERMINATED") continue;
          const item = { id: n.id, name: n.displayName || "NAT Gateway", type: "NAT", vcnId: n.vcnId || "" };
          entityMap.set(n.id, item);
          targets.push(item);
        }
        const routeTables = rts
          .filter((rt) => rt.lifecycleState !== "TERMINATED")
          .map((rt) => ({
            id: rt.id,
            name: rt.displayName ?? "",
            vcnId: rt.vcnId ?? "",
            vcnName: vcnName.get(rt.vcnId ?? "") ?? "",
            state: rt.lifecycleState ?? "",
            rules: (rt.routeRules ?? []).map((r, index) => {
              const target = entityMap.get(r.networkEntityId);
              return {
                index,
                destination: r.destination ?? r.cidrBlock ?? "",
                destinationType: r.destinationType ?? "CIDR_BLOCK",
                networkEntityId: r.networkEntityId ?? "",
                targetName: target?.name || r.networkEntityId || "",
                targetType: target?.type || inferEntityType(r.networkEntityId),
                description: r.description ?? "",
              };
            }),
          }));
        return { routeTables, targets, region };
      });
      return c.json(data);
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.post("/api/cfgs/:id/route-tables/:rtId/rules", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    const body = await c.req.json().catch(() => ({}));
    const destination = String(body.destination ?? "").trim();
    const networkEntityId = String(body.networkEntityId ?? "").trim();
    const description = String(body.description ?? "").trim();
    if (!isValidAnyCidr(destination)) {
      return badRequest("目的地 CIDR 格式不正确（支持 IPv4 如 10.0.0.0/16 或 IPv6 如 2603:...::/56）");
    }
    if (!isOcidPrefix(networkEntityId, "ocid1.")) {
      return badRequest("目标网关 OCID 不合法");
    }
    if (isOcidPrefix(networkEntityId, "ocid1.servicegateway.")) {
      return badRequest("新建 CIDR 路由规则不支持选择 Service Gateway（请选择 IGW、DRG 或 NAT 网关）");
    }
    try {
      const { region, compartment } = resolveScope(c, row, body);
      const clients = await clientsFor(c.env, row, region, compartment);
      const result = await runTraced(traceFor(c, row.id), async () => {
        const rtId = c.req.param("rtId");
        const cur = (await clients.vnet.getRouteTable({ rtId })).routeTable;
        if (!cur) throw new Error("路由表不存在");
        const rules = [...(cur.routeRules ?? [])];
        const exists = rules.some(
          (r) =>
            (r.destination ?? r.cidrBlock ?? "").toLowerCase() === destination.toLowerCase() &&
            r.networkEntityId === networkEntityId
        );
        if (exists) return { added: false };
        rules.push({
          destination,
          destinationType: core?.models?.RouteRule?.DestinationType?.CidrBlock || "CIDR_BLOCK",
          networkEntityId,
          ...(description ? { description } : {}),
        });
        await clients.vnet.updateRouteTable({
          rtId,
          updateRouteTableDetails: { routeRules: rules },
        });
        return { added: true };
      });
      return c.json(result);
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.delete("/api/cfgs/:id/route-tables/:rtId/rules", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    const index = Number(c.req.query("index"));
    if (!Number.isInteger(index) || index < 0) return badRequest("规则索引不合法");
    const expectedDest = String(c.req.query("destination") ?? "").trim();
    const expectedTarget = String(c.req.query("networkEntityId") ?? "").trim();
    try {
      const { region, compartment } = resolveScope(c, row);
      const clients = await clientsFor(c.env, row, region, compartment);
      await runTraced(traceFor(c, row.id), async () => {
        const rtId = c.req.param("rtId");
        const cur = (await clients.vnet.getRouteTable({ rtId })).routeTable;
        if (!cur) throw new Error("路由表不存在");
        const rules = [...(cur.routeRules ?? [])];
        if (index >= rules.length) throw new Error("规则索引不存在");
        const targetRule = rules[index];
        const curDest = String(targetRule.destination ?? targetRule.cidrBlock ?? "");
        if (expectedDest && curDest !== expectedDest) {
          throw new Error("路由表规则已变更，请刷新后重试");
        }
        if (expectedTarget && String(targetRule.networkEntityId ?? "") !== expectedTarget) {
          throw new Error("路由表规则目标网关已变更，请刷新后重试");
        }
        rules.splice(index, 1);
        await clients.vnet.updateRouteTable({
          rtId,
          updateRouteTableDetails: { routeRules: rules },
        });
      });
      return c.json({ ok: true });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  // -------------------------------------------------------------------------
  // 2) DRG 与 RPC 通用管理
  // -------------------------------------------------------------------------
  app.get("/api/cfgs/:id/drgs", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    try {
      const { region, compartment } = resolveScope(c, row);
      const clients = await clientsFor(c.env, row, region, compartment);
      const data = await runTraced(traceFor(c, row.id), async () => {
        const [drgs, attachments, rpcs, vcns] = await Promise.all([
          listAll((page) => clients.vnet.listDrgs({ compartmentId: clients.compartmentId, page })),
          listAll((page) => clients.vnet.listDrgAttachments({ compartmentId: clients.compartmentId, page })).catch(() => []),
          listAll((page) => clients.vnet.listRemotePeeringConnections({ compartmentId: clients.compartmentId, page })).catch(() => []),
          listAll((page) => clients.vnet.listVcns({ compartmentId: clients.compartmentId, page })).catch(() => []),
        ]);
        const vcnName = new Map(vcns.map((v) => [v.id, v.displayName ?? ""]));
        const drgName = new Map(drgs.map((d) => [d.id, d.displayName ?? ""]));
        return {
          region,
          drgs: drgs
            .filter((d) => d.lifecycleState !== "TERMINATED")
            .map((d) => ({
              id: d.id,
              name: d.displayName ?? "",
              state: d.lifecycleState ?? "",
              timeCreated: d.timeCreated ? new Date(d.timeCreated).toISOString() : "",
            })),
          attachments: attachments
            .filter((a) => a.lifecycleState !== "DETACHED")
            .map((a) => ({
              id: a.id,
              name: a.displayName ?? "",
              drgId: a.drgId ?? "",
              drgName: drgName.get(a.drgId ?? "") ?? "",
              vcnId: a.vcnId ?? a.networkDetails?.id ?? "",
              vcnName: vcnName.get(a.vcnId ?? a.networkDetails?.id ?? "") ?? "",
              state: a.lifecycleState ?? "",
            })),
          rpcs: rpcs
            .filter((r) => r.lifecycleState !== "TERMINATED")
            .map((r) => ({
              id: r.id,
              name: r.displayName ?? "",
              drgId: r.drgId ?? "",
              drgName: drgName.get(r.drgId ?? "") ?? "",
              state: r.lifecycleState ?? "",
              peeringStatus: r.peeringStatus ?? "NEW",
              peerId: r.peerId ?? "",
              peerRegionName: r.peerRegionName ?? "",
            })),
          vcns: vcns
            .filter((v) => v.lifecycleState === "AVAILABLE")
            .map((v) => ({ id: v.id, name: v.displayName ?? "", cidr: v.cidrBlock ?? "" })),
        };
      });
      return c.json(data);
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.post("/api/cfgs/:id/drgs", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    const body = await c.req.json().catch(() => ({}));
    const displayName = String(body.displayName ?? "").trim() || `drg-${Date.now().toString(36)}`;
    try {
      const { region, compartment } = resolveScope(c, row, body);
      const clients = await clientsFor(c.env, row, region, compartment);
      const item = await runTraced(traceFor(c, row.id), async () => {
        const res = await clients.vnet.createDrg({
          createDrgDetails: { compartmentId: clients.compartmentId, displayName },
        });
        return res.drg;
      });
      return c.json({ item });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.delete("/api/cfgs/:id/drgs/:drgId", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    try {
      const { region, compartment } = resolveScope(c, row);
      const clients = await clientsFor(c.env, row, region, compartment);
      await runTraced(traceFor(c, row.id), () => clients.vnet.deleteDrg({ drgId: c.req.param("drgId") }));
      return c.json({ ok: true });
    } catch (e) {
      const msg = errorMessage(e);
      if (/conflict|409|attach|peering/i.test(msg)) {
        return Response.json({ error: `无法删除 DRG（请先删除其下所有 RPC 并分离 VCN 附加）：${msg}` }, { status: 400 });
      }
      return Response.json({ error: msg }, { status: 400 });
    }
  });

  app.post("/api/cfgs/:id/drg-attachments", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    const body = await c.req.json().catch(() => ({}));
    const drgId = String(body.drgId ?? "").trim();
    const vcnId = String(body.vcnId ?? "").trim();
    const displayName = String(body.displayName ?? "").trim() || undefined;
    if (!isOcidPrefix(drgId, "ocid1.drg.")) return badRequest("请选择有效的 DRG");
    if (!isOcidPrefix(vcnId, "ocid1.vcn.")) return badRequest("请选择有效的 VCN");
    try {
      const { region, compartment } = resolveScope(c, row, body);
      const clients = await clientsFor(c.env, row, region, compartment);
      const item = await runTraced(traceFor(c, row.id), async () => {
        const res = await clients.vnet.createDrgAttachment({
          createDrgAttachmentDetails: {
            drgId,
            vcnId,
            ...(displayName ? { displayName } : {}),
          },
        });
        return res.drgAttachment;
      });
      return c.json({ item });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.delete("/api/cfgs/:id/drg-attachments/:attId", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    try {
      const { region, compartment } = resolveScope(c, row);
      const clients = await clientsFor(c.env, row, region, compartment);
      await runTraced(traceFor(c, row.id), () =>
        clients.vnet.deleteDrgAttachment({ drgAttachmentId: c.req.param("attId") })
      );
      return c.json({ ok: true });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.post("/api/cfgs/:id/rpcs", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    const body = await c.req.json().catch(() => ({}));
    const drgId = String(body.drgId ?? "").trim();
    const displayName = String(body.displayName ?? "").trim() || `rpc-${Date.now().toString(36)}`;
    if (!isOcidPrefix(drgId, "ocid1.drg.")) return badRequest("请选择有效的 DRG");
    try {
      const { region, compartment } = resolveScope(c, row, body);
      const clients = await clientsFor(c.env, row, region, compartment);
      const item = await runTraced(traceFor(c, row.id), async () => {
        const res = await clients.vnet.createRemotePeeringConnection({
          createRemotePeeringConnectionDetails: {
            compartmentId: clients.compartmentId,
            drgId,
            displayName,
          },
        });
        return res.remotePeeringConnection;
      });
      return c.json({ item });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.delete("/api/cfgs/:id/rpcs/:rpcId", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    try {
      const { region, compartment } = resolveScope(c, row);
      const clients = await clientsFor(c.env, row, region, compartment);
      await runTraced(traceFor(c, row.id), () =>
        clients.vnet.deleteRemotePeeringConnection({ remotePeeringConnectionId: c.req.param("rpcId") })
      );
      return c.json({ ok: true });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.post("/api/cfgs/:id/rpcs/:rpcId/connect", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    const body = await c.req.json().catch(() => ({}));
    const peerId = String(body.peerId ?? "").trim();
    const peerRegionName = String(body.peerRegionName ?? "").trim();
    if (isOcidPrefix(peerId, "ocid1.drg.")) {
      return badRequest("请填写对端远程对等连接（RPC）的 OCID（ocid1.remotepeeringconnection...），不要填写 DRG OCID");
    }
    if (!isOcidPrefix(peerId, "ocid1.remotepeeringconnection.")) {
      return badRequest("对端 RPC OCID 格式不正确（应以 ocid1.remotepeeringconnection. 开头）");
    }
    if (!peerRegionName) return badRequest("请选择对端区域");
    try {
      const { region, compartment } = resolveScope(c, row, body);
      const clients = await clientsFor(c.env, row, region, compartment);
      await runTraced(traceFor(c, row.id), () =>
        clients.vnet.connectRemotePeeringConnections({
          remotePeeringConnectionId: c.req.param("rpcId"),
          connectRemotePeeringConnectionsDetails: { peerId, peerRegionName },
        })
      );
      return c.json({ ok: true });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  // -------------------------------------------------------------------------
  // 3) 通用 NLB 管理（精简 4 接口：列表仅 1 次子请求，详情按需查健康）
  // -------------------------------------------------------------------------
  app.get("/api/cfgs/:id/nlbs", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    try {
      const { region, compartment } = resolveScope(c, row);
      const clients = await clientsFor(c.env, row, region, compartment);
      const nlb = createNlbClient(clients, common);
      const items = await runTraced(traceFor(c, row.id), async () => {
        const list = await listAll((page) =>
          nlb.listNetworkLoadBalancers({ compartmentId: clients.compartmentId, page })
        );
        return list
          .filter((x) => x.lifecycleState !== "DELETED")
          .map((x) => {
            const ips = extractNlbIps(x);
            return {
              id: x.id,
              name: x.displayName ?? "",
              state: x.lifecycleState ?? "",
              isPrivate: !!x.isPrivate,
              nlbIpVersion: x.nlbIpVersion ?? "IPV4",
              subnetId: x.subnetId ?? "",
              publicIpv4: ips.publicIpv4,
              privateIpv4: ips.privateIpv4,
              publicIpv6: ips.publicIpv6,
              ipAddresses: ips.allIps,
              listenerCount: x.listeners ? Object.keys(x.listeners).length : 0,
              backendSetCount: x.backendSets ? Object.keys(x.backendSets).length : 0,
              timeCreated: x.timeCreated ? new Date(x.timeCreated).toISOString() : "",
            };
          });
      });
      return c.json({ items, region });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.get("/api/cfgs/:id/nlbs/:nlbId", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    try {
      const { region, compartment } = resolveScope(c, row);
      const clients = await clientsFor(c.env, row, region, compartment);
      const nlb = createNlbClient(clients, common);
      const nlbId = c.req.param("nlbId");
      const item = await runTraced(traceFor(c, row.id), async () => {
        const [detailResp, healthResp] = await Promise.all([
          nlb.getNetworkLoadBalancer({ networkLoadBalancerId: nlbId }),
          nlb.getNetworkLoadBalancerHealth({ networkLoadBalancerId: nlbId }).catch(() => null),
        ]);
        const d = detailResp.networkLoadBalancer;
        if (!d) throw new Error("网络负载均衡器不存在");
        const ips = extractNlbIps(d);
        return {
          id: d.id,
          name: d.displayName ?? "",
          state: d.lifecycleState ?? "",
          isPrivate: !!d.isPrivate,
          nlbIpVersion: d.nlbIpVersion ?? "IPV4",
          subnetId: d.subnetId ?? "",
          publicIpv4: ips.publicIpv4,
          privateIpv4: ips.privateIpv4,
          publicIpv6: ips.publicIpv6,
          ipAddresses: ips.allIps,
          listeners: d.listeners ?? {},
          backendSets: d.backendSets ?? {},
          health: healthResp?.networkLoadBalancerHealth ?? null,
          timeCreated: d.timeCreated ? new Date(d.timeCreated).toISOString() : "",
        };
      });
      return c.json({ item, region });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.post("/api/cfgs/:id/nlbs", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    const body = await c.req.json().catch(() => ({}));
    const displayName = String(body.displayName ?? "").trim();
    const subnetId = String(body.subnetId ?? "").trim();
    const backendIp = String(body.backendIp ?? "").trim();
    const backendIpv6 = String(body.backendIpv6 ?? "").trim();
    const subnetIpv6Cidr = String(body.subnetIpv6Cidr ?? "").trim();
    const enableIpv6 = body.enableIpv6 === true;
    const protocol = String(body.protocol ?? "TCP_AND_UDP").trim().toUpperCase();
    const listenPort = parsePort(body.listenPort ?? 0, { allowZero: true });
    const healthPort = parsePort(body.healthPort ?? 22, { allowZero: false });

    if (!displayName) return badRequest("请填写 NLB 名称");
    if (!isOcidPrefix(subnetId, "ocid1.subnet.")) return badRequest("请选择有效的子网");
    if (!parseIpv4(backendIp)) return badRequest("后端 IPv4 地址格式不正确（请填写实例专用内网 IPv4）");
    if (enableIpv6 && !isValidIpv6Address(backendIpv6)) {
      return badRequest("开启 IPv6 双栈时必须填写合法的后端 IPv6 地址");
    }
    if (!VALID_PROTOCOLS.has(protocol)) return badRequest("监听协议仅支持 TCP_AND_UDP / TCP / UDP");
    if (listenPort === null) return badRequest("监听端口须为 0-65535（0 表示任意端口）");
    if (healthPort === null) return badRequest("健康检查 TCP 端口须为 1-65535（不能填 0）");

    try {
      const { region, compartment } = resolveScope(c, row, body);
      const clients = await clientsFor(c.env, row, region, compartment);
      const nlb = createNlbClient(clients, common);
      const details = buildInlineNlbDetails({
        compartmentId: clients.compartmentId,
        displayName,
        subnetId,
        isPrivate: body.isPrivate === true,
        enableIpv6,
        subnetIpv6Cidr,
        protocol,
        listenPort,
        healthPort,
        isPreserveSource: body.isPreserveSource === true,
        isFailOpen: body.isFailOpen !== false,
        backendIp,
        backendIpv6,
      });
      const created = await runTraced(traceFor(c, row.id), () =>
        nlb.createNetworkLoadBalancer({ createNetworkLoadBalancerDetails: details })
      );
      return c.json({ item: created.networkLoadBalancer, opcWorkRequestId: created.opcWorkRequestId });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.delete("/api/cfgs/:id/nlbs/:nlbId", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    try {
      const { region, compartment } = resolveScope(c, row);
      const clients = await clientsFor(c.env, row, region, compartment);
      const nlb = createNlbClient(clients, common);
      const res = await runTraced(traceFor(c, row.id), () =>
        nlb.deleteNetworkLoadBalancer({ networkLoadBalancerId: c.req.param("nlbId") })
      );
      return c.json({ ok: true, opcWorkRequestId: res.opcWorkRequestId });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  // -------------------------------------------------------------------------
  // 4) 区域目录与 Home Region 强确认区域订阅
  // -------------------------------------------------------------------------
  app.get("/api/cfgs/:id/region-catalog", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    try {
      const clients = await clientsFor(c.env, row);
      const data = await runTraced(traceFor(c, row.id), async () => {
        const [allResp, subResp] = await Promise.all([
          clients.identity.listRegions({}),
          clients.identity.listRegionSubscriptions({ tenancyId: row.tenancy_ocid }),
        ]);
        const subscribed = (subResp.items ?? [])
          .filter((r) => (r.status ?? "").toUpperCase() !== "INACTIVE")
          .map((r) => ({
            regionName: r.regionName ?? "",
            regionKey: r.regionKey ?? "",
            status: (r.status ?? "READY").toUpperCase(),
            isHomeRegion: !!r.isHomeRegion,
          }))
          .filter((r) => r.regionName);
        const subSet = new Set(subscribed.map((r) => r.regionName));
        const available = (allResp.items ?? [])
          .map((r) => ({ regionName: r.name ?? "", regionKey: r.key ?? "" }))
          .filter((r) => r.regionName && !subSet.has(r.regionName))
          .sort((a, b) => a.regionName.localeCompare(b.regionName));
        const homeRegion = subscribed.find((r) => r.isHomeRegion)?.regionName || row.region;
        const readyRegions = subscribed.filter((r) => r.status === "READY").map((r) => r.regionName);

        // 增量自愈：若 OCI 已返回新增订阅区域但 D1 oci_cfg.regions 尚未包含（如被早期缓存覆盖或在控制台订阅），只增不减补齐
        let cachedRegions = [];
        try {
          const parsed = JSON.parse(row.regions || "[]");
          if (Array.isArray(parsed)) cachedRegions = parsed.filter(Boolean);
        } catch {}
        const cachedSet = new Set(cachedRegions);
        const activeNames = subscribed.map((r) => r.regionName).filter(Boolean);
        const missing = activeNames.filter((n) => !cachedSet.has(n));
        if (missing.length > 0) {
          const merged = [...cachedRegions];
          if (row.region && !cachedSet.has(row.region)) {
            merged.unshift(row.region);
            cachedSet.add(row.region);
          }
          for (const n of missing) {
            if (!cachedSet.has(n)) {
              merged.push(n);
              cachedSet.add(n);
            }
          }
          await c.env.DB.prepare("UPDATE oci_cfg SET regions = ?, updated_at = ? WHERE id = ?")
            .bind(JSON.stringify(merged), nowIso(), row.id)
            .run();
        }

        return {
          subscribed,
          available,
          homeRegion,
          readyCount: readyRegions.length,
          totalSubscribed: subscribed.length,
        };
      });
      return c.json(data);
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.post("/api/cfgs/:id/region-subscriptions", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    const body = await c.req.json().catch(() => ({}));
    const regionName = String(body.regionName ?? "").trim();
    const confirmRegion = String(body.confirmRegion ?? "").trim();
    if (!regionName) return badRequest("请选择要订阅的目标区域");
    if (confirmRegion !== regionName) {
      return badRequest(`二次确认不匹配：请完整输入目标区域代码「${regionName}」`);
    }
    try {
      const baseClients = await clientsFor(c.env, row);
      const result = await runTraced(traceFor(c, row.id), async () => {
        const [allResp, subResp] = await Promise.all([
          baseClients.identity.listRegions({}),
          baseClients.identity.listRegionSubscriptions({ tenancyId: row.tenancy_ocid }),
        ]);
        const subs = subResp.items ?? [];
        const existing = subs.find(
          (r) => r.regionName === regionName && (r.status ?? "").toUpperCase() !== "INACTIVE"
        );
        if (existing) {
          throw new Error(`区域 ${regionName} 已订阅（当前状态：${existing.status ?? "READY"}）`);
        }
        const target = (allResp.items ?? []).find((r) => r.name === regionName);
        if (!target?.key) {
          throw new Error(`未找到可订阅区域 ${regionName}`);
        }
        const homeRegion = subs.find((r) => r.isHomeRegion)?.regionName || row.region;
        const homeClients = await clientsFor(c.env, row, homeRegion);
        const created = await homeClients.identity.createRegionSubscription({
          tenancyId: row.tenancy_ocid,
          createRegionSubscriptionDetails: { regionKey: target.key },
        });
        const item = created.regionSubscription ?? {
          regionKey: target.key,
          regionName,
          status: "IN_PROGRESS",
          isHomeRegion: false,
        };
        const activeNames = subs
          .filter((r) => (r.status ?? "").toUpperCase() !== "INACTIVE")
          .map((r) => r.regionName)
          .filter(Boolean);
        if (!activeNames.includes(regionName)) activeNames.push(regionName);
        if (row.region && !activeNames.includes(row.region)) activeNames.unshift(row.region);
        await c.env.DB.prepare("UPDATE oci_cfg SET regions = ?, updated_at = ? WHERE id = ?")
          .bind(JSON.stringify(activeNames), nowIso(), row.id)
          .run();
        return { item, homeRegion };
      });
      return c.json(result);
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  // -------------------------------------------------------------------------
  // 5) 跨区 NLB 组网 5+4 幂等状态机、D1 引用保护与 Cloudflare DNS 联动
  // -------------------------------------------------------------------------
  const RELAY_LOCK_MS = 25000;
  const MAX_STEP_TRANSIENT_RETRIES = 8;
  const TEARDOWN_PHASES = new Set(["nlb_del", "routes_sec_clean", "rpc_drg_del", "a_net_del", "deleted"]);

  function isRetryableStepError(err, state) {
    const status = Number(err?.statusCode ?? err?.status ?? 0) || 0;
    const msg = String(err?.serviceError?.message ?? err?.message ?? err ?? "").toLowerCase();
    const code = String(err?.serviceError?.code ?? err?.code ?? "").toLowerCase();
    const text = `${code} ${msg}`;
    if (
      status === 429 ||
      status === 408 ||
      status >= 500 ||
      text.includes("toomanyrequests") ||
      text.includes("too many requests") ||
      text.includes("timeout") ||
      text.includes("timed out") ||
      text.includes("fetch failed") ||
      text.includes("econnreset") ||
      text.includes("service unavailable") ||
      text.includes("internalerror")
    ) {
      return true;
    }
    if (text.includes("calling the auth service")) {
      return true;
    }
    if (
      state?.b?.vcnId &&
      (status === 401 || text.includes("notauthenticated") || text.includes("complete authentication"))
    ) {
      return true;
    }
    return false;
  }

  function parseState(raw) {
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function isNotFound(err) {
    const status = Number(err?.statusCode ?? err?.status ?? 0) || 0;
    if (status === 404) return true;
    const msg = String(err?.serviceError?.code ?? err?.message ?? err ?? "");
    return /NotAuthorizedOrNotFound|NotFound|\b404\b/i.test(msg);
  }

  function isConflict(err) {
    const status = Number(err?.statusCode ?? err?.status ?? 0) || 0;
    if (status === 409) return true;
    const msg = String(err?.serviceError?.code ?? err?.message ?? err ?? "");
    return /Conflict|\b409\b|has associated|cannot be deleted/i.test(msg);
  }

  function publicRelay(row) {
    const st = parseState(row.state_json);
    return {
      id: row.id,
      cfgId: row.cfg_id,
      name: row.name,
      status: row.status,
      phase: row.phase,
      failedPhase: st.failedPhase || null,
      lastMessage: st.lastMessage || "",
      lastError: row.last_error || "",
      regionA: row.region_a,
      regionB: row.region_b,
      instanceBId: row.instance_b_id,
      instanceBName: st.config?.instanceBName || "",
      nlbPublicIpv4: row.nlb_public_ipv4 || "",
      nlbPublicIpv6: row.nlb_public_ipv6 || "",
      config: st.config || {},
      dns: st.dns || null,
      live: st.live || null,
      state: st,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function isRelayLocked(row) {
    return Boolean(row?.locked_until && Number(row.locked_until) > Date.now());
  }

  async function saveRelay(env, row, patch, expectedLock = undefined) {
    const nextStatus = patch.status ?? row.status;
    const nextPhase = patch.phase ?? row.phase;
    const nextIpv4 = patch.nlbPublicIpv4 !== undefined ? patch.nlbPublicIpv4 : row.nlb_public_ipv4;
    const nextIpv6 = patch.nlbPublicIpv6 !== undefined ? patch.nlbPublicIpv6 : row.nlb_public_ipv6;
    const nextStateJson = patch.state !== undefined ? JSON.stringify(patch.state) : row.state_json;
    const nextError = patch.lastError !== undefined ? patch.lastError : row.last_error;
    const ts = nowIso();
    const sql = expectedLock !== undefined
      ? "UPDATE nlb_relay SET status = ?, phase = ?, nlb_public_ipv4 = ?, nlb_public_ipv6 = ?, state_json = ?, last_error = ?, updated_at = ? WHERE id = ? AND cfg_id = ? AND locked_until = ?"
      : "UPDATE nlb_relay SET status = ?, phase = ?, nlb_public_ipv4 = ?, nlb_public_ipv6 = ?, state_json = ?, last_error = ?, updated_at = ? WHERE id = ? AND cfg_id = ?";
    const binds = expectedLock !== undefined
      ? [nextStatus, nextPhase, nextIpv4, nextIpv6, nextStateJson, nextError, ts, row.id, row.cfg_id, expectedLock]
      : [nextStatus, nextPhase, nextIpv4, nextIpv6, nextStateJson, nextError, ts, row.id, row.cfg_id];
    const res = await env.DB.prepare(sql).bind(...binds).run();
    if (expectedLock !== undefined && (res.meta?.changes ?? 1) === 0) {
      const fresh = await env.DB.prepare("SELECT * FROM nlb_relay WHERE id = ? AND cfg_id = ?")
        .bind(row.id, row.cfg_id)
        .first();
      if (fresh) return fresh;
    }
    return {
      ...row,
      status: nextStatus,
      phase: nextPhase,
      nlb_public_ipv4: nextIpv4,
      nlb_public_ipv6: nextIpv6,
      state_json: nextStateJson,
      last_error: nextError,
      updated_at: ts,
    };
  }

  async function loadPeerStates(env, cfgId, excludeId) {
    const res = await env.DB.prepare(
      "SELECT id, state_json FROM nlb_relay WHERE cfg_id = ? AND id != ? AND status != 'deleted'"
    )
      .bind(cfgId, excludeId)
      .all();
    return (res.results ?? []).map((r) => parseState(r.state_json));
  }

  async function collectReferencedIds(env, cfgId, excludeId) {
    const peers = await loadPeerStates(env, cfgId, excludeId);
    const refs = new Set();
    for (const s of peers) {
      for (const side of [s.a, s.b]) {
        if (!side || typeof side !== "object") continue;
        for (const k of ["vcnId", "subnetId", "igwId", "drgId", "drgAttachmentId", "rpcId", "nlbId"]) {
          if (side[k]) refs.add(side[k]);
        }
      }
    }
    return refs;
  }

  async function ensureRouteRules(clients, rtId, wantedRules) {
    const cur = (await clients.vnet.getRouteTable({ rtId })).routeTable;
    if (!cur) throw new Error(`路由表不存在：${rtId}`);
    const rules = [...(cur.routeRules ?? [])];
    let changed = false;
    for (const w of wantedRules) {
      if (!w?.destination || !w?.networkEntityId) continue;
      const exists = rules.some(
        (r) =>
          (r.destination ?? r.cidrBlock ?? "").toLowerCase() === w.destination.toLowerCase() &&
          r.networkEntityId === w.networkEntityId
      );
      if (!exists) {
        rules.push({
          destination: w.destination,
          destinationType: core?.models?.RouteRule?.DestinationType?.CidrBlock || "CIDR_BLOCK",
          networkEntityId: w.networkEntityId,
          description: w.description,
        });
        changed = true;
      }
    }
    if (changed) {
      await clients.vnet.updateRouteTable({ rtId, updateRouteTableDetails: { routeRules: rules } });
    }
  }

  function secRuleKey(r, dir) {
    let port = "";
    if (r.protocol === "6" || r.protocol === "17") {
      const rg = (r.tcpOptions ?? r.udpOptions)?.destinationPortRange;
      port = rg ? `${rg.min}-${rg.max}` : "all";
    }
    const target = dir === "ingress" ? (r.source ?? "") : (r.destination ?? "");
    return `${r.protocol}|${port}|${target.toLowerCase()}`;
  }

  async function ensureSecurityRules(clients, slId, { ingress = [], egress = [] }) {
    const cur = (await clients.vnet.getSecurityList({ securityListId: slId })).securityList;
    if (!cur) throw new Error(`安全列表不存在：${slId}`);
    const nextIn = [...(cur.ingressSecurityRules ?? [])];
    const nextOut = [...(cur.egressSecurityRules ?? [])];
    let changed = false;
    for (const r of ingress) {
      const k = secRuleKey(r, "ingress");
      if (!nextIn.some((x) => secRuleKey(x, "ingress") === k)) {
        nextIn.push(r);
        changed = true;
      }
    }
    for (const r of egress) {
      const k = secRuleKey(r, "egress");
      if (!nextOut.some((x) => secRuleKey(x, "egress") === k)) {
        nextOut.push(r);
        changed = true;
      }
    }
    if (changed) {
      await clients.vnet.updateSecurityList({
        securityListId: slId,
        updateSecurityListDetails: { ingressSecurityRules: nextIn, egressSecurityRules: nextOut },
      });
    }
  }

  function buildPublicIngressRules(protocol, listenPort, source, description) {
    const srcType = core?.models?.IngressSecurityRule?.SourceType?.CidrBlock || "CIDR_BLOCK";
    if (listenPort === 0) {
      return [{ protocol: "all", source, sourceType: srcType, isStateless: false, description }];
    }
    const protos = protocol === "TCP" ? ["6"] : protocol === "UDP" ? ["17"] : ["6", "17"];
    return protos.map((p) => ({
      protocol: p,
      source,
      sourceType: srcType,
      isStateless: false,
      description,
      ...(p === "6"
        ? { tcpOptions: { destinationPortRange: { min: listenPort, max: listenPort } } }
        : { udpOptions: { destinationPortRange: { min: listenPort, max: listenPort } } }),
    }));
  }

  async function removeTaggedRules(clients, rtId, slId, tag) {
    if (!tag) return;
    if (rtId) {
      try {
        const cur = (await clients.vnet.getRouteTable({ rtId })).routeTable;
        const rules = cur?.routeRules ?? [];
        const kept = rules.filter((r) => !(r.description || "").includes(tag));
        if (kept.length !== rules.length) {
          await clients.vnet.updateRouteTable({ rtId, updateRouteTableDetails: { routeRules: kept } });
        }
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
    if (slId) {
      try {
        const cur = (await clients.vnet.getSecurityList({ securityListId: slId })).securityList;
        const oldIn = cur?.ingressSecurityRules ?? [];
        const oldOut = cur?.egressSecurityRules ?? [];
        const keptIn = oldIn.filter((r) => !(r.description || "").includes(tag));
        const keptOut = oldOut.filter((r) => !(r.description || "").includes(tag));
        if (keptIn.length !== oldIn.length || keptOut.length !== oldOut.length) {
          await clients.vnet.updateSecurityList({
            securityListId: slId,
            updateSecurityListDetails: { ingressSecurityRules: keptIn, egressSecurityRules: keptOut },
          });
        }
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
  }

  async function advanceProvisionStep(env, cfgRow, relayRow, state, expectedLock) {
    const cfg = state.config || {};
    const compA = cfg.compartmentId || cfgRow.compartment_id || cfgRow.tenancy_ocid;
    const tag = state.ruleTag || `[oci-flare-relay:${relayRow.id}]`;
    state.ruleTag = tag;
    state.a = state.a || {};
    state.b = state.b || {};

    // Phase 1: prep_net (采集 B 实例网络含 vcnCompartmentId + 新建 A 独立专网，每步即时落盘防半途泄漏)
    if (relayRow.phase === "prep_net") {
      const clientsB = await clientsFor(env, cfgRow, relayRow.region_b, compA);
      if (!state.b.vcnId) {
        const inst = (await clientsB.compute.getInstance({ instanceId: relayRow.instance_b_id })).instance;
        if (!inst) throw new Error("落地区域 B 实例不存在");
        cfg.instanceBName = inst.displayName || cfg.instanceBName || "";
        const instComp = inst.compartmentId || compA;
        const bInstClients = instComp === clientsB.compartmentId
          ? clientsB
          : await clientsFor(env, cfgRow, relayRow.region_b, instComp);
        const atts = await listAll((page) =>
          bInstClients.compute.listVnicAttachments({ compartmentId: instComp, instanceId: relayRow.instance_b_id, page })
        );
        const attached = atts.filter((a) => !a.lifecycleState || a.lifecycleState === "ATTACHED");
        let primaryVnic = null;
        for (const att of attached) {
          if (!att.vnicId) continue;
          const v = (await bInstClients.vnet.getVnic({ vnicId: att.vnicId })).vnic;
          if (!v) continue;
          if (v.isPrimary || !primaryVnic) primaryVnic = v;
          if (v.isPrimary) break;
        }
        if (!primaryVnic?.privateIp || !primaryVnic?.subnetId) {
          throw new Error("未找到落地实例的主 VNIC 专用 IPv4 或所属子网");
        }
        const subnet = (await bInstClients.vnet.getSubnet({ subnetId: primaryVnic.subnetId })).subnet;
        if (!subnet?.vcnId) throw new Error("未找到落地实例所属子网或 VCN");
        const vcn = (await bInstClients.vnet.getVcn({ vcnId: subnet.vcnId })).vcn;
        if (!vcn?.cidrBlock) throw new Error("未找到落地实例所属 VCN CIDR");

        state.b.privateIpv4 = primaryVnic.privateIp;
        state.b.ipv6 = (primaryVnic.ipv6Addresses ?? []).find(Boolean) || "";
        state.b.subnetId = subnet.id;
        state.b.routeTableId = subnet.routeTableId || vcn.defaultRouteTableId || "";
        state.b.securityListId = subnet.securityListIds?.[0] || vcn.defaultSecurityListId || "";
        state.b.vcnId = vcn.id;
        state.b.vcnCompartmentId = vcn.compartmentId || subnet.compartmentId || cfgRow.tenancy_ocid;
        state.b.vcnCidr = vcn.cidrBlock;
        state.b.vcnIpv6Cidr = vcn.ipv6CidrBlocks?.[0] || "";

        if (cfg.enableIpv6 && (!state.b.ipv6 || !state.b.vcnIpv6Cidr)) {
          throw new Error("开启 IPv6 双栈失败：B 区域实例缺少 IPv6 地址，或所属 VCN 未分配 IPv6 /56 前缀");
        }
      }

      if (!state.a.vcnId || !state.a.igwId || !state.a.routeTableId || !state.a.securityListId || !state.a.subnetId) {
        const clientsA = await clientsFor(env, cfgRow, relayRow.region_a, compA);
        if (!state.a.vcnId) {
          const existingVcns = await listAll((page) =>
            clientsA.vnet.listVcns({ compartmentId: clientsA.compartmentId, page })
          );
          const usedCidrs = [
            state.b.vcnCidr,
            ...existingVcns.filter((v) => v.lifecycleState !== "TERMINATED").map((v) => v.cidrBlock),
          ].filter(Boolean);
          const { vcnCidr, subnetCidr } = pickAvailableRelayCidrs(usedCidrs);
          const vcnResp = await clientsA.vnet.createVcn({
            createVcnDetails: {
              compartmentId: clientsA.compartmentId,
              displayName: `relay-${relayRow.name}`,
              cidrBlock: vcnCidr,
              isIpv6Enabled: !!cfg.enableIpv6,
            },
          });
          const vcnA = vcnResp.vcn;
          if (!vcnA?.id) throw new Error("入口区域 A 创建独立 VCN 失败");
          const vcnIpv6 = vcnA.ipv6CidrBlocks?.[0] || "";
          Object.assign(state.a, {
            vcnId: vcnA.id,
            vcnOwned: true,
            vcnCidr,
            subnetCidr,
            vcnIpv6Cidr: vcnIpv6,
            defaultRtId: vcnA.defaultRouteTableId || "",
            defaultSlId: vcnA.defaultSecurityListId || "",
          });
          if (cfg.enableIpv6 && !vcnIpv6) {
            throw new Error("入口区域 A 新建 VCN 未获得 IPv6 /56 前缀");
          }
        }
        if (!state.a.igwId) {
          const igwResp = await clientsA.vnet.createInternetGateway({
            createInternetGatewayDetails: {
              compartmentId: clientsA.compartmentId,
              vcnId: state.a.vcnId,
              displayName: `igw-${relayRow.name}`,
              isEnabled: true,
            },
          });
          const igwA = igwResp.internetGateway;
          if (!igwA?.id) throw new Error("入口区域 A 创建 Internet 网关失败");
          state.a.igwId = igwA.id;
          state.a.igwOwned = true;
        }
        if (!state.a.routeTableId || !state.a.securityListId) {
          const rtIdA = state.a.routeTableId || state.a.defaultRtId
            || (await listAll((p) => clientsA.vnet.listRouteTables({ compartmentId: clientsA.compartmentId, vcnId: state.a.vcnId, page: p })))[0]?.id;
          const slIdA = state.a.securityListId || state.a.defaultSlId
            || (await listAll((p) => clientsA.vnet.listSecurityLists({ compartmentId: clientsA.compartmentId, vcnId: state.a.vcnId, page: p })))[0]?.id;
          if (!rtIdA || !slIdA) throw new Error("未获取到 A 区域 VCN 默认路由表或安全列表");
          state.a.routeTableId = rtIdA;
          state.a.routeTableOwned = true;
          state.a.securityListId = slIdA;
          state.a.securityListOwned = true;
        }
        if (!state.a.subnetId) {
          const subnetIpv6Cidr = cfg.enableIpv6 ? firstSubnetIpv6Cidr(state.a.vcnIpv6Cidr) : undefined;
          const subResp = await clientsA.vnet.createSubnet({
            createSubnetDetails: {
              compartmentId: clientsA.compartmentId,
              vcnId: state.a.vcnId,
              displayName: `pub-${relayRow.name}`,
              cidrBlock: state.a.subnetCidr,
              ...(subnetIpv6Cidr ? { ipv6CidrBlock: subnetIpv6Cidr } : {}),
              prohibitInternetIngress: false,
              routeTableId: state.a.routeTableId,
              securityListIds: [state.a.securityListId],
            },
          });
          const subA = subResp.subnet;
          if (!subA?.id) throw new Error("入口区域 A 创建公网子网失败");
          state.a.subnetId = subA.id;
          state.a.subnetOwned = true;
          state.a.subnetIpv6Cidr = subnetIpv6Cidr || "";
        }
      }

      state.lastMessage = `已完成 B 区网络采集（${state.b.vcnCidr}）并建好 A 区独立专网（${state.a.vcnCidr}）`;
      const updated = await saveRelay(env, relayRow, { phase: "drg_attach", state, lastError: null }, expectedLock);
      return { item: publicRelay(updated), done: false, waitMs: 1000 };
    }

    // Phase 2: drg_attach (A/B 创建或复用 DRG 并完成 VCN 附加；B 端严格使用 vcnCompartmentId)
    if (relayRow.phase === "drg_attach") {
      const clientsA = await clientsFor(env, cfgRow, relayRow.region_a, compA);
      const clientsBNet = await clientsFor(env, cfgRow, relayRow.region_b, state.b.vcnCompartmentId || compA);
      let ready = true;
      let peerStates = null;

      for (const [label, side, clients] of [
        ["A", state.a, clientsA],
        ["B", state.b, clientsBNet],
      ]) {
        if (!side.drgAttachmentId) {
          const atts = await listAll((page) =>
            clients.vnet.listDrgAttachments({ compartmentId: clients.compartmentId, vcnId: side.vcnId, page })
          );
          const activeAtt = atts.find((a) => a.lifecycleState === "ATTACHED" || a.lifecycleState === "ATTACHING");
          if (activeAtt?.drgId) {
            if (!peerStates) peerStates = await loadPeerStates(env, relayRow.cfg_id, relayRow.id);
            const peerOwnsDrg = peerStates.some(
              (s) => (s.a?.drgId === activeAtt.drgId && s.a?.drgOwned) || (s.b?.drgId === activeAtt.drgId && s.b?.drgOwned)
            );
            const peerOwnsAtt = peerStates.some(
              (s) => (s.a?.drgAttachmentId === activeAtt.id && s.a?.drgAttachmentOwned) || (s.b?.drgAttachmentId === activeAtt.id && s.b?.drgAttachmentOwned)
            );
            side.drgId = activeAtt.drgId;
            side.drgOwned = Boolean(side.drgOwned || peerOwnsDrg);
            side.drgAttachmentId = activeAtt.id;
            side.drgAttachmentOwned = Boolean(side.drgAttachmentOwned || peerOwnsAtt);
            if (activeAtt.lifecycleState !== "ATTACHED") ready = false;
            continue;
          }
        }
        if (!side.drgId) {
          const dResp = await clients.vnet.createDrg({
            createDrgDetails: {
              compartmentId: clients.compartmentId,
              displayName: `drg-${relayRow.name}-${label.toLowerCase()}`,
            },
          });
          side.drgId = dResp.drg?.id || "";
          side.drgOwned = true;
          if (!side.drgId) throw new Error(`区域 ${label} 创建 DRG 失败`);
          ready = false;
          continue;
        }
        const drg = (await clients.vnet.getDrg({ drgId: side.drgId })).drg;
        if (drg?.lifecycleState !== "AVAILABLE") {
          ready = false;
          continue;
        }
        if (!side.drgAttachmentId) {
          const aResp = await clients.vnet.createDrgAttachment({
            createDrgAttachmentDetails: {
              drgId: side.drgId,
              vcnId: side.vcnId,
              displayName: `att-${relayRow.name}-${label.toLowerCase()}`,
            },
          });
          side.drgAttachmentId = aResp.drgAttachment?.id || "";
          side.drgAttachmentOwned = true;
          if (aResp.drgAttachment?.lifecycleState !== "ATTACHED") ready = false;
        } else {
          const att = (await clients.vnet.getDrgAttachment({ drgAttachmentId: side.drgAttachmentId })).drgAttachment;
          if (att?.lifecycleState !== "ATTACHED") ready = false;
        }
      }

      if (!ready) {
        state.lastMessage = "正在等待 A / B 两端 DRG 及 VCN 附加就绪…";
        const updated = await saveRelay(env, relayRow, { phase: "drg_attach", state, lastError: null }, expectedLock);
        return { item: publicRelay(updated), done: false, waitMs: 3000 };
      }
      state.lastMessage = "双端 DRG 与 VCN 附加已就绪，准备建立跨区 RPC 对等连接";
      const updated = await saveRelay(env, relayRow, { phase: "rpc_peer", state, lastError: null }, expectedLock);
      return { item: publicRelay(updated), done: false, waitMs: 800 };
    }

    // Phase 3: rpc_peer (仅双端均未建时尝试复用同对 DRG 已有 PEERED RPC；发起连接后防 NEW 状态重复 connect)
    if (relayRow.phase === "rpc_peer") {
      const clientsA = await clientsFor(env, cfgRow, relayRow.region_a, compA);
      const clientsBNet = await clientsFor(env, cfgRow, relayRow.region_b, state.b.vcnCompartmentId || compA);

      if (!state.a.rpcId && !state.b.rpcId) {
        const [rpcsA, rpcsB] = await Promise.all([
          listAll((p) => clientsA.vnet.listRemotePeeringConnections({ compartmentId: clientsA.compartmentId, drgId: state.a.drgId, page: p })),
          listAll((p) => clientsBNet.vnet.listRemotePeeringConnections({ compartmentId: clientsBNet.compartmentId, drgId: state.b.drgId, page: p })),
        ]);
        const rpcAMap = new Map(rpcsA.filter((r) => r.lifecycleState === "AVAILABLE").map((r) => [r.id, r]));
        const matchedB = rpcsB.find(
          (rb) =>
            rb.lifecycleState === "AVAILABLE" &&
            (rb.peeringStatus === "PEERED" || rb.peeringStatus === "PENDING") &&
            rb.peerId &&
            rpcAMap.has(rb.peerId)
        );
        if (matchedB) {
          state.a.rpcId = matchedB.peerId;
          state.a.rpcOwned = false;
          state.b.rpcId = matchedB.id;
          state.b.rpcOwned = false;
        }
      }
      if (!state.a.rpcId) {
        const ra = await clientsA.vnet.createRemotePeeringConnection({
          createRemotePeeringConnectionDetails: {
            compartmentId: clientsA.compartmentId,
            drgId: state.a.drgId,
            displayName: `rpc-${relayRow.name}-a`,
          },
        });
        state.a.rpcId = ra.remotePeeringConnection?.id || "";
        state.a.rpcOwned = true;
      }
      if (!state.b.rpcId) {
        const rb = await clientsBNet.vnet.createRemotePeeringConnection({
          createRemotePeeringConnectionDetails: {
            compartmentId: clientsBNet.compartmentId,
            drgId: state.b.drgId,
            displayName: `rpc-${relayRow.name}-b`,
          },
        });
        state.b.rpcId = rb.remotePeeringConnection?.id || "";
        state.b.rpcOwned = true;
      }

      const [rpcAResp, rpcBResp] = await Promise.all([
        clientsA.vnet.getRemotePeeringConnection({ remotePeeringConnectionId: state.a.rpcId }),
        clientsBNet.vnet.getRemotePeeringConnection({ remotePeeringConnectionId: state.b.rpcId }),
      ]);
      const rpcA = rpcAResp.remotePeeringConnection;
      const rpcB = rpcBResp.remotePeeringConnection;

      if (rpcA?.lifecycleState !== "AVAILABLE" || rpcB?.lifecycleState !== "AVAILABLE") {
        state.lastMessage = "正在等待双端 RPC 创建完成…";
        const updated = await saveRelay(env, relayRow, { phase: "rpc_peer", state, lastError: null }, expectedLock);
        return { item: publicRelay(updated), done: false, waitMs: 3000 };
      }

      const peeringStatus = (rpcB.peeringStatus || "NEW").toUpperCase();
      if (peeringStatus === "NEW" && !state.rpcConnectStartedAt) {
        await clientsBNet.vnet.connectRemotePeeringConnections({
          remotePeeringConnectionId: state.b.rpcId,
          connectRemotePeeringConnectionsDetails: {
            peerId: state.a.rpcId,
            peerRegionName: relayRow.region_a,
          },
        });
        state.rpcConnectStartedAt = Date.now();
        state.lastMessage = "已发起跨区 RPC 对等连接，等待对等生效…";
        const updated = await saveRelay(env, relayRow, { phase: "rpc_peer", state, lastError: null }, expectedLock);
        return { item: publicRelay(updated), done: false, waitMs: 3500 };
      }
      if (peeringStatus === "REVOKED") {
        throw new Error("RPC 对等连接状态为 REVOKED，请排查两端权限或重新建立连接");
      }
      if (peeringStatus !== "PEERED") {
        if (state.rpcConnectStartedAt && Date.now() - state.rpcConnectStartedAt > 180000) {
          throw new Error("等待跨区 RPC 对等超时（超过 3 分钟），可点击重试继续检查");
        }
        state.lastMessage = `正在等待跨区 RPC 对等生效（当前状态：${peeringStatus}）…`;
        const updated = await saveRelay(env, relayRow, { phase: "rpc_peer", state, lastError: null }, expectedLock);
        return { item: publicRelay(updated), done: false, waitMs: 3500 };
      }

      state.lastMessage = "跨区 RPC 已建立对等（PEERED），正在配置双向路由与安全规则";
      const updated = await saveRelay(env, relayRow, { phase: "routes_sec", state, lastError: null }, expectedLock);
      return { item: publicRelay(updated), done: false, waitMs: 500 };
    }

    // Phase 4: routes_sec (双向路由 + 端口收敛入站 + 双栈 IPv6 出站规则)
    if (relayRow.phase === "routes_sec") {
      const clientsA = await clientsFor(env, cfgRow, relayRow.region_a, compA);
      const clientsBNet = await clientsFor(env, cfgRow, relayRow.region_b, state.b.vcnCompartmentId || compA);
      const v6 = !!cfg.enableIpv6;

      await ensureRouteRules(clientsA, state.a.routeTableId, [
        { destination: "0.0.0.0/0", networkEntityId: state.a.igwId, description: `${tag} a default v4` },
        ...(v6 ? [{ destination: "::/0", networkEntityId: state.a.igwId, description: `${tag} a default v6` }] : []),
        { destination: state.b.vcnCidr, networkEntityId: state.a.drgId, description: `${tag} to B v4` },
        ...(v6 && state.b.vcnIpv6Cidr ? [{ destination: state.b.vcnIpv6Cidr, networkEntityId: state.a.drgId, description: `${tag} to B v6` }] : []),
      ]);

      await ensureRouteRules(clientsBNet, state.b.routeTableId, [
        { destination: state.a.vcnCidr, networkEntityId: state.b.drgId, description: `${tag} to A v4` },
        ...(v6 && state.a.vcnIpv6Cidr ? [{ destination: state.a.vcnIpv6Cidr, networkEntityId: state.b.drgId, description: `${tag} to A v6` }] : []),
      ]);

      const dstType = core?.models?.EgressSecurityRule?.DestinationType?.CidrBlock || "CIDR_BLOCK";
      const srcType = core?.models?.IngressSecurityRule?.SourceType?.CidrBlock || "CIDR_BLOCK";

      const ingressA = [
        ...buildPublicIngressRules(cfg.protocol, cfg.listenPort, "0.0.0.0/0", `${tag} public v4 ingress`),
        ...(v6 ? buildPublicIngressRules(cfg.protocol, cfg.listenPort, "::/0", `${tag} public v6 ingress`) : []),
      ];
      const egressA = v6
        ? [{ protocol: "all", destination: "::/0", destinationType: dstType, isStateless: false, description: `${tag} a v6 egress` }]
        : [];
      await ensureSecurityRules(clientsA, state.a.securityListId, { ingress: ingressA, egress: egressA });

      const ingressB = [
        { protocol: "all", source: state.a.vcnCidr, sourceType: srcType, isStateless: false, description: `${tag} from A v4` },
        ...(v6 && state.a.vcnIpv6Cidr ? [{ protocol: "all", source: state.a.vcnIpv6Cidr, sourceType: srcType, isStateless: false, description: `${tag} from A v6` }] : []),
      ];
      const egressB = v6 && state.a.vcnIpv6Cidr
        ? [{ protocol: "all", destination: state.a.vcnIpv6Cidr, destinationType: dstType, isStateless: false, description: `${tag} to A v6 egress` }]
        : [];
      await ensureSecurityRules(clientsBNet, state.b.securityListId, { ingress: ingressB, egress: egressB });

      state.lastMessage = "双向路由与安全列表规则已就绪，正在创建入口 NLB";
      const updated = await saveRelay(env, relayRow, { phase: "nlb_provision", state, lastError: null }, expectedLock);
      return { item: publicRelay(updated), done: false, waitMs: 500 };
    }

    // Phase 5a: nlb_rotate (仅删除旧入口 NLB 并无缝进入 nlb_provision 获取全新公网 IP，保留 VCN/DRG/RPC)
    if (relayRow.phase === "nlb_rotate") {
      if (state.a.nlbOwned && state.a.nlbId) {
        const clientsA = await clientsFor(env, cfgRow, relayRow.region_a, compA);
        const nlbA = createNlbClient(clientsA, common);
        if (!state.a.nlbDeleteRequested) {
          try {
            await nlbA.deleteNetworkLoadBalancer({ networkLoadBalancerId: state.a.nlbId });
          } catch (e) {
            if (!isNotFound(e)) throw e;
          }
          state.a.nlbDeleteRequested = true;
          state.lastMessage = "已发起释放旧入口 NLB，等待云端回收旧 IP…";
          const updated = await saveRelay(env, relayRow, { phase: "nlb_rotate", state, lastError: null }, expectedLock);
          return { item: publicRelay(updated), done: false, waitMs: 3000 };
        }
        try {
          const detail = (await nlbA.getNetworkLoadBalancer({ networkLoadBalancerId: state.a.nlbId })).networkLoadBalancer;
          if (detail && (detail.lifecycleState || "").toUpperCase() !== "DELETED") {
            state.lastMessage = `正在等待旧入口 NLB 释放完成（${detail.lifecycleState}）…`;
            const updated = await saveRelay(env, relayRow, { phase: "nlb_rotate", state, lastError: null }, expectedLock);
            return { item: publicRelay(updated), done: false, waitMs: 3000 };
          }
        } catch (e) {
          if (!isNotFound(e)) throw e;
        }
      }
      state.a.nlbId = "";
      state.a.nlbOwned = false;
      state.a.nlbDeleteRequested = false;
      state.nlbRotateSeq = Number(state.nlbRotateSeq || 0) + 1;
      state.lastMessage = "旧入口 NLB 已释放，正在创建新入口 NLB 分配全新公网 IP…";
      const updated = await saveRelay(env, relayRow, { phase: "nlb_provision", state, lastError: null }, expectedLock);
      return { item: publicRelay(updated), done: false, waitMs: 800 };
    }

    // Phase 5: nlb_provision (内联创建免费公网 NLB 并等待 ACTIVE 提取公网 IP)
    if (relayRow.phase === "nlb_provision") {
      const clientsA = await clientsFor(env, cfgRow, relayRow.region_a, compA);
      const nlbA = createNlbClient(clientsA, common);

      if (!state.a.nlbId) {
        const details = buildInlineNlbDetails({
          compartmentId: clientsA.compartmentId,
          displayName: `relay-${relayRow.name}`,
          subnetId: state.a.subnetId,
          isPrivate: false,
          enableIpv6: !!cfg.enableIpv6,
          subnetIpv6Cidr: state.a.subnetIpv6Cidr || "",
          protocol: cfg.protocol || "TCP_AND_UDP",
          listenPort: cfg.listenPort ?? 0,
          healthPort: cfg.healthPort,
          isPreserveSource: false,
          isFailOpen: cfg.failOpen !== false,
          backendIp: state.b.privateIpv4,
          backendIpv6: cfg.enableIpv6 ? state.b.ipv6 : "",
        });
        const retryToken = state.nlbRotateSeq
          ? `rly-${relayRow.id}-${state.nlbRotateSeq}`.slice(0, 64)
          : `rly-${relayRow.id}`.slice(0, 64);
        const created = await nlbA.createNetworkLoadBalancer({
          createNetworkLoadBalancerDetails: details,
          opcRetryToken: retryToken,
        });
        state.a.nlbId = created.networkLoadBalancer?.id || "";
        state.a.nlbOwned = true;
        if (!state.a.nlbId) throw new Error("创建入口 NLB 失败：未返回 NLB OCID");
        state.lastMessage = "已提交入口 NLB 创建请求，等待分配公网 IP…";
        const updated = await saveRelay(env, relayRow, { phase: "nlb_provision", state, lastError: null }, expectedLock);
        return { item: publicRelay(updated), done: false, waitMs: 4000 };
      }

      const detail = (await nlbA.getNetworkLoadBalancer({ networkLoadBalancerId: state.a.nlbId })).networkLoadBalancer;
      const life = (detail?.lifecycleState || "").toUpperCase();
      if (life === "FAILED") {
        throw new Error("入口 NLB 创建失败（FAILED）");
      }
      if (life !== "ACTIVE") {
        state.lastMessage = `正在等待入口 NLB 激活（当前状态：${life || "CREATING"}）…`;
        const updated = await saveRelay(env, relayRow, { phase: "nlb_provision", state, lastError: null }, expectedLock);
        return { item: publicRelay(updated), done: false, waitMs: 4000 };
      }

      const ips = extractNlbIps(detail);
      const initHealth = await nlbA
        .getNetworkLoadBalancerHealth({ networkLoadBalancerId: state.a.nlbId })
        .then((r) => r.networkLoadBalancerHealth || null)
        .catch(() => null);
      state.live = {
        checkedAt: nowIso(),
        rpcPeeringStatus: "PEERED",
        nlbState: detail?.lifecycleState || "ACTIVE",
        publicIpv4: ips.publicIpv4 || "",
        publicIpv6: ips.publicIpv6 || "",
        health: initHealth,
      };
      state.lastMessage = "跨区 NLB 组网已完成，可直接通过入口公网 IP 连接";
      const updated = await saveRelay(env, relayRow, {
        status: "active",
        phase: "active",
        nlbPublicIpv4: ips.publicIpv4 || "",
        nlbPublicIpv6: ips.publicIpv6 || "",
        state,
        lastError: null,
      }, expectedLock);
      return { item: publicRelay(updated), done: true, waitMs: 0 };
    }

    return { item: publicRelay(relayRow), done: true, waitMs: 0 };
  }

  async function advanceTeardownStep(env, cfgRow, relayRow, state, expectedLock) {
    const cfg = state.config || {};
    const compA = cfg.compartmentId || cfgRow.compartment_id || cfgRow.tenancy_ocid;
    state.a = state.a || {};
    state.b = state.b || {};

    // Teardown 1: nlb_del (可选先清 CF DNS，再删 owned NLB 直至 DELETED/404)
    if (relayRow.phase === "nlb_del") {
      if (state.teardownDeleteDns && state.dns?.zoneId && Array.isArray(state.dns?.recordIds) && state.dns.recordIds.length) {
        const token = await sysGet(env, "dns.cf_token");
        if (token && token.trim()) {
          for (const recId of state.dns.recordIds) {
            try {
              await deleteDnsRecord(token.trim(), state.dns.zoneId, recId);
            } catch (e) {
              if (!isNotFound(e)) {
                // 不阻塞云端资源拆除，记录提示并在收尾展示
                state.dnsCleanupWarning = errorMessage(e);
              }
            }
          }
        } else {
          state.dnsCleanupWarning = "未配置 Cloudflare API Token，请手动清理对应 DNS 记录";
        }
        state.dns.recordIds = [];
        state.dns.records = [];
      }

      if (state.a.nlbOwned && state.a.nlbId) {
        const clientsA = await clientsFor(env, cfgRow, relayRow.region_a, compA);
        const nlbA = createNlbClient(clientsA, common);
        if (!state.a.nlbDeleteRequested) {
          try {
            await nlbA.deleteNetworkLoadBalancer({ networkLoadBalancerId: state.a.nlbId });
          } catch (e) {
            if (!isNotFound(e)) throw e;
          }
          state.a.nlbDeleteRequested = true;
          state.lastMessage = "已发起删除入口 NLB，等待资源释放…";
          const updated = await saveRelay(env, relayRow, { phase: "nlb_del", state, lastError: null }, expectedLock);
          return { item: publicRelay(updated), done: false, waitMs: 3000 };
        }
        try {
          const detail = (await nlbA.getNetworkLoadBalancer({ networkLoadBalancerId: state.a.nlbId })).networkLoadBalancer;
          if (detail && (detail.lifecycleState || "").toUpperCase() !== "DELETED") {
            state.lastMessage = `正在等待入口 NLB 删除完成（${detail.lifecycleState}）…`;
            const updated = await saveRelay(env, relayRow, { phase: "nlb_del", state, lastError: null }, expectedLock);
            return { item: publicRelay(updated), done: false, waitMs: 3000 };
          }
        } catch (e) {
          if (!isNotFound(e)) throw e;
        }
      }

      state.lastMessage = "入口 NLB 已清理，正在精准回滚路由与安全规则";
      const updated = await saveRelay(env, relayRow, { phase: "routes_sec_clean", state, lastError: null }, expectedLock);
      return { item: publicRelay(updated), done: false, waitMs: 500 };
    }

    // Teardown 2: routes_sec_clean (按唯一 ruleTag 精准回滚 A/B 路由表与安全列表出入站规则)
    if (relayRow.phase === "routes_sec_clean") {
      const tag = state.ruleTag || `[oci-flare-relay:${relayRow.id}]`;
      if (state.a.routeTableId || state.a.securityListId) {
        const clientsA = await clientsFor(env, cfgRow, relayRow.region_a, compA);
        await removeTaggedRules(clientsA, state.a.routeTableId, state.a.securityListId, tag);
      }
      if (state.b.routeTableId || state.b.securityListId) {
        const clientsBNet = await clientsFor(env, cfgRow, relayRow.region_b, state.b.vcnCompartmentId || compA);
        await removeTaggedRules(clientsBNet, state.b.routeTableId, state.b.securityListId, tag);
      }
      state.lastMessage = "本链路路由与安全规则已清理，正在安全清理 RPC 与 DRG";
      const updated = await saveRelay(env, relayRow, { phase: "rpc_drg_del", state, lastError: null }, expectedLock);
      return { item: publicRelay(updated), done: false, waitMs: 500 };
    }

    // Teardown 3: rpc_drg_del (结合 D1 引用保护，绝不误删其他存活链路共享的 RPC / DRG)
    if (relayRow.phase === "rpc_drg_del") {
      const referencedIds = await collectReferencedIds(env, relayRow.cfg_id, relayRow.id);
      const clientsA = await clientsFor(env, cfgRow, relayRow.region_a, compA);
      const clientsBNet = await clientsFor(env, cfgRow, relayRow.region_b, state.b.vcnCompartmentId || compA);
      const sides = [
        [state.b, clientsBNet],
        [state.a, clientsA],
      ];

      // 3.1 Owned & unreferenced RPCs
      let waiting = false;
      for (const [side, clients] of sides) {
        if (!side.rpcOwned || !side.rpcId || referencedIds.has(side.rpcId)) continue;
        if (!side.rpcDeleteRequested) {
          try {
            await clients.vnet.deleteRemotePeeringConnection({ remotePeeringConnectionId: side.rpcId });
          } catch (e) {
            if (!isNotFound(e)) throw e;
          }
          side.rpcDeleteRequested = true;
        }
        try {
          const r = (await clients.vnet.getRemotePeeringConnection({ remotePeeringConnectionId: side.rpcId })).remotePeeringConnection;
          if (r && r.lifecycleState !== "TERMINATED") waiting = true;
        } catch (e) {
          if (!isNotFound(e)) throw e;
        }
      }
      if (waiting) {
        state.lastMessage = "正在等待 RPC 对等连接终止…";
        const updated = await saveRelay(env, relayRow, { phase: "rpc_drg_del", state, lastError: null }, expectedLock);
        return { item: publicRelay(updated), done: false, waitMs: 3000 };
      }

      // 3.2 Owned & unreferenced DRG Attachments
      for (const [side, clients] of sides) {
        if (!side.drgAttachmentOwned || !side.drgAttachmentId || referencedIds.has(side.drgAttachmentId)) continue;
        if (!side.attDeleteRequested) {
          try {
            await clients.vnet.deleteDrgAttachment({ drgAttachmentId: side.drgAttachmentId });
          } catch (e) {
            if (!isNotFound(e)) throw e;
          }
          side.attDeleteRequested = true;
        }
        try {
          const a = (await clients.vnet.getDrgAttachment({ drgAttachmentId: side.drgAttachmentId })).drgAttachment;
          if (a && a.lifecycleState !== "DETACHED") waiting = true;
        } catch (e) {
          if (!isNotFound(e)) throw e;
        }
      }
      if (waiting) {
        state.lastMessage = "正在等待 DRG VCN 附加分离…";
        const updated = await saveRelay(env, relayRow, { phase: "rpc_drg_del", state, lastError: null }, expectedLock);
        return { item: publicRelay(updated), done: false, waitMs: 3000 };
      }

      // 3.3 Owned & unreferenced DRGs (Conflict 时降级跳过不卡死)
      for (const [side, clients] of sides) {
        if (!side.drgOwned || !side.drgId || referencedIds.has(side.drgId)) continue;
        try {
          await clients.vnet.deleteDrg({ drgId: side.drgId });
        } catch (e) {
          if (!isNotFound(e) && !isConflict(e)) throw e;
        }
      }

      state.lastMessage = "RPC 与 DRG 已清理，正在清理 A 区独立网络";
      const updated = await saveRelay(env, relayRow, { phase: "a_net_del", state, lastError: null }, expectedLock);
      return { item: publicRelay(updated), done: false, waitMs: 800 };
    }

    // Teardown 4: a_net_del (等待子网异步销毁完成后再删 IGW 与 VCN，避免 409 误判残留)
    if (relayRow.phase === "a_net_del") {
      const referencedIds = await collectReferencedIds(env, relayRow.cfg_id, relayRow.id);
      const notes = [];
      if (state.dnsCleanupWarning) {
        notes.push(`DNS 清理失败：${state.dnsCleanupWarning}`);
      }
      if (state.a.vcnOwned && state.a.vcnId && !referencedIds.has(state.a.vcnId)) {
        const clientsA = await clientsFor(env, cfgRow, relayRow.region_a, compA);
        if (state.a.subnetOwned && state.a.subnetId && !state.a.subnetDeleted && !state.a.subnetConflict) {
          if (!state.a.subnetDeleteRequested) {
            try {
              await clientsA.vnet.deleteSubnet({ subnetId: state.a.subnetId });
            } catch (e) {
              if (isNotFound(e)) state.a.subnetDeleted = true;
              else if (isConflict(e)) state.a.subnetConflict = true;
              else throw e;
            }
            state.a.subnetDeleteRequested = true;
          }
          if (!state.a.subnetDeleted && !state.a.subnetConflict) {
            try {
              const sub = (await clientsA.vnet.getSubnet({ subnetId: state.a.subnetId })).subnet;
              if (!sub || sub.lifecycleState === "TERMINATED") {
                state.a.subnetDeleted = true;
              } else {
                state.a.subnetWaitCount = (state.a.subnetWaitCount || 0) + 1;
                if (state.a.subnetWaitCount <= 6) {
                  state.lastMessage = `正在等待 A 区公网子网销毁完成（${sub.lifecycleState || "TERMINATING"}）…`;
                  const updated = await saveRelay(env, relayRow, { phase: "a_net_del", state, lastError: null }, expectedLock);
                  return { item: publicRelay(updated), done: false, waitMs: 2500 };
                }
                state.a.subnetConflict = true;
              }
            } catch (e) {
              if (isNotFound(e)) state.a.subnetDeleted = true;
              else throw e;
            }
          }
        }
        if (state.a.subnetConflict) {
          notes.push("A 区子网下存在其他资源，已保留");
        } else {
          if (state.a.igwOwned && state.a.igwId && !state.a.igwDeleted && !state.a.igwConflict) {
            try {
              await clientsA.vnet.deleteInternetGateway({ igId: state.a.igwId });
              state.a.igwDeleted = true;
            } catch (e) {
              if (isNotFound(e)) state.a.igwDeleted = true;
              else if (isConflict(e)) state.a.igwConflict = true;
              else throw e;
            }
          }
          if (state.a.igwConflict) {
            notes.push("A 区 IGW 仍被引用，已保留");
          } else {
            try {
              await clientsA.vnet.deleteVcn({ vcnId: state.a.vcnId });
            } catch (e) {
              if (isConflict(e)) {
                state.a.vcnDeleteRetries = (state.a.vcnDeleteRetries || 0) + 1;
                if (state.a.vcnDeleteRetries <= 3) {
                  state.lastMessage = "正在等待 A 区独立 VCN 关联资源释放…";
                  const updated = await saveRelay(env, relayRow, { phase: "a_net_del", state, lastError: null }, expectedLock);
                  return { item: publicRelay(updated), done: false, waitMs: 2000 };
                }
                notes.push("A 区 VCN 下存在其他资源，已保留");
              } else if (!isNotFound(e)) {
                throw e;
              }
            }
          }
        }
      }
      state.lastMessage = notes.length
        ? `链路已拆除（注意事项：${notes.join("；")}）`
        : "跨区中转链路与向导新建资源已安全拆除完毕";
      const updated = await saveRelay(env, relayRow, {
        status: "deleted",
        phase: "deleted",
        nlbPublicIpv4: "",
        nlbPublicIpv6: "",
        state,
        lastError: null,
      }, expectedLock);
      return { item: publicRelay(updated), done: true, waitMs: 0 };
    }

    return { item: publicRelay(relayRow), done: true, waitMs: 0 };
  }

  app.get("/api/cfgs/:id/relays", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    const res = await c.env.DB.prepare(
      "SELECT * FROM nlb_relay WHERE cfg_id = ? ORDER BY created_at DESC"
    )
      .bind(row.id)
      .all();
    return c.json({ items: (res.results ?? []).map(publicRelay) });
  });

  app.post("/api/cfgs/:id/relays", async (c) => {
    const { row, resp } = await requireCfg(c);
    if (resp) return resp;
    const body = await c.req.json().catch(() => ({}));
    const regionA = String(body.regionA ?? "").trim();
    const regionB = String(body.regionB ?? "").trim();
    const instanceBId = String(body.instanceBId ?? "").trim();
    const name = String(body.name ?? "").trim() || `${regionA.split("-")[1] || regionA}-to-${regionB.split("-")[1] || regionB}`;
    const enableIpv6 = body.enableIpv6 === true;
    const protocol = String(body.protocol ?? "TCP_AND_UDP").trim().toUpperCase();
    const listenPort = parsePort(body.listenPort ?? 0, { allowZero: true });
    const healthPort = parsePort(body.healthPort ?? 22, { allowZero: false });
    const failOpen = body.failOpen !== false;
    const compartmentId = String(body.compartmentId ?? body.compartment ?? "").trim() || row.compartment_id || row.tenancy_ocid;

    if (!regionA || !regionB) return badRequest("请选择入口区域 A 和落地区域 B");
    if (regionA === regionB) return badRequest("入口区域 A 与落地区域 B 不能相同");
    if (!isOcidPrefix(instanceBId, "ocid1.instance.")) return badRequest("请选择有效的 B 区域目标实例");
    if (!VALID_PROTOCOLS.has(protocol)) return badRequest("协议仅支持 TCP_AND_UDP / TCP / UDP");
    if (listenPort === null) return badRequest("监听端口须为 0-65535（0 表示任意端口）");
    if (healthPort === null) return badRequest("健康检查 TCP 端口须为 1-65535（不能填 0）");

    try {
      const baseClients = await clientsFor(c.env, row);
      const subsResp = await runTraced(traceFor(c, row.id), () =>
        baseClients.identity.listRegionSubscriptions({ tenancyId: row.tenancy_ocid })
      );
      const subMap = new Map(
        (subsResp.items ?? []).map((r) => [r.regionName, (r.status ?? "").toUpperCase()])
      );
      for (const [label, reg] of [["入口区域 A", regionA], ["落地区域 B", regionB]]) {
        const st = subMap.get(reg);
        if (!st || st === "INACTIVE") return badRequest(`${label}（${reg}）尚未订阅`);
        if (st !== "READY") return badRequest(`${label}（${reg}）正在开通中（当前状态：${st}），请等待变为 READY 后再建网`);
      }

      const id = randomId("rly");
      const ts = nowIso();
      const initState = {
        config: {
          compartmentId,
          instanceBName: String(body.instanceBName ?? "").trim(),
          enableIpv6,
          listenPort,
          healthPort,
          failOpen,
          protocol,
        },
        failedPhase: null,
        lastMessage: "已创建组网任务，准备采集 B 区网络并搭建 A 区独立专网",
        teardownDeleteDns: false,
        dns: null,
        a: {},
        b: {},
        ruleTag: `[oci-flare-relay:${id}]`,
      };
      await c.env.DB.prepare(
        `INSERT INTO nlb_relay (id, cfg_id, name, status, phase, region_a, region_b, instance_b_id, nlb_public_ipv4, nlb_public_ipv6, state_json, last_error, locked_until, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(id, row.id, name, "provisioning", "prep_net", regionA, regionB, instanceBId, "", "", JSON.stringify(initState), null, null, ts, ts)
        .run();

      const createdRow = await c.env.DB.prepare("SELECT * FROM nlb_relay WHERE id = ? AND cfg_id = ?")
        .bind(id, row.id)
        .first();
      return c.json({ item: publicRelay(createdRow) });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.post("/api/cfgs/:id/relays/:relayId/step", async (c) => {
    const { row: cfgRow, resp } = await requireCfg(c);
    if (resp) return resp;
    const relayId = c.req.param("relayId");
    const relayRow = await c.env.DB.prepare("SELECT * FROM nlb_relay WHERE id = ? AND cfg_id = ?")
      .bind(relayId, cfgRow.id)
      .first();
    if (!relayRow) return Response.json({ error: "组网链路不存在" }, { status: 404 });
    if (relayRow.status === "active" || relayRow.status === "deleted" || relayRow.status === "failed") {
      return c.json({ item: publicRelay(relayRow), done: true, waitMs: 0 });
    }

    const now = Date.now();
    const lockUntil = now + RELAY_LOCK_MS;
    const lock = await c.env.DB.prepare(
      "UPDATE nlb_relay SET locked_until = ? WHERE id = ? AND cfg_id = ? AND (locked_until IS NULL OR locked_until < ?)"
    )
      .bind(lockUntil, relayId, cfgRow.id, now)
      .run();
    if (!lock.meta?.changes) {
      return c.json({ item: publicRelay(relayRow), done: false, locked: true, waitMs: 2000 });
    }

    const state = parseState(relayRow.state_json);
    const prevTransientRetries = Number(state.transientRetries || 0);
    state.transientRetries = 0;
    try {
      const result = await runTraced(traceFor(c, cfgRow.id), async () => {
        if (relayRow.status === "tearing_down") {
          return advanceTeardownStep(c.env, cfgRow, relayRow, state, lockUntil);
        }
        return advanceProvisionStep(c.env, cfgRow, relayRow, state, lockUntil);
      });
      return c.json(result);
    } catch (e) {
      const msg = errorMessage(e);
      if (isRetryableStepError(e, state) && prevTransientRetries < MAX_STEP_TRANSIENT_RETRIES) {
        const nextRetry = prevTransientRetries + 1;
        const waitMs = Math.min(12000, 3000 + nextRetry * 1500);
        state.transientRetries = nextRetry;
        state.lastMessage = `检测到新订阅区域 IAM 鉴权同步或云端瞬时抖动，正在自动退避重试（${nextRetry}/${MAX_STEP_TRANSIENT_RETRIES}）…`;
        const retryingRow = await saveRelay(c.env, relayRow, {
          state,
          lastError: null,
        }, lockUntil);
        return c.json({ item: publicRelay(retryingRow), done: false, waitMs });
      }
      const lower = msg.toLowerCase();
      const isNewRegionAuthLag =
        Boolean(state?.b?.vcnId) &&
        (lower.includes("401") || lower.includes("notauthenticated") || lower.includes("complete authentication"));
      const hint = isNewRegionAuthLag
        ? "（提示：新订阅区域的 IAM 密钥跨服务同步通常需 5–15 分钟完全生效，稍等 1–2 分钟后点击「断点重试」即可从当前进度继续，无需拆除重建）"
        : "";
      state.failedPhase = relayRow.phase;
      state.lastMessage = `阶段 ${relayRow.phase} 执行失败：${msg}${hint}`;
      const failedRow = await saveRelay(c.env, relayRow, {
        status: "failed",
        state,
        lastError: `${msg}${hint}`,
      }, lockUntil);
      return c.json({ item: publicRelay(failedRow), done: true, waitMs: 0, error: msg });
    } finally {
      await c.env.DB.prepare("UPDATE nlb_relay SET locked_until = NULL WHERE id = ? AND locked_until = ?")
        .bind(relayId, lockUntil)
        .run()
        .catch(() => {});
    }
  });

  app.post("/api/cfgs/:id/relays/:relayId/retry", async (c) => {
    const { row: cfgRow, resp } = await requireCfg(c);
    if (resp) return resp;
    const relayRow = await c.env.DB.prepare("SELECT * FROM nlb_relay WHERE id = ? AND cfg_id = ?")
      .bind(c.req.param("relayId"), cfgRow.id)
      .first();
    if (!relayRow) return Response.json({ error: "组网链路不存在" }, { status: 404 });
    if (isRelayLocked(relayRow)) {
      return Response.json({ error: "当前链路正在执行云端操作，请稍候 2 秒再试" }, { status: 409 });
    }
    if (relayRow.status !== "failed") return badRequest("仅失败状态的链路支持断点重试");
    const state = parseState(relayRow.state_json);
    const resumePhase = state.failedPhase || relayRow.phase || "prep_net";
    const resumeStatus = TEARDOWN_PHASES.has(resumePhase) ? "tearing_down" : "provisioning";
    state.failedPhase = null;
    state.transientRetries = 0;
    state.rpcConnectStartedAt = null;
    state.lastMessage = `正在从阶段 ${resumePhase} 断点续跑…`;
    const updated = await saveRelay(c.env, relayRow, {
      status: resumeStatus,
      phase: resumePhase,
      state,
      lastError: null,
    });
    return c.json({ item: publicRelay(updated) });
  });

  app.post("/api/cfgs/:id/relays/:relayId/refresh", async (c) => {
    const { row: cfgRow, resp } = await requireCfg(c);
    if (resp) return resp;
    const relayRow = await c.env.DB.prepare("SELECT * FROM nlb_relay WHERE id = ? AND cfg_id = ?")
      .bind(c.req.param("relayId"), cfgRow.id)
      .first();
    if (!relayRow) return Response.json({ error: "组网链路不存在" }, { status: 404 });
    if (relayRow.status !== "active") return badRequest("仅运行中（active）的链路支持刷新实时状态");
    if (isRelayLocked(relayRow)) {
      return Response.json({ error: "当前链路正在执行操作，请稍候重试" }, { status: 409 });
    }
    const state = parseState(relayRow.state_json);
    const compA = state.config?.compartmentId || cfgRow.compartment_id || cfgRow.tenancy_ocid;
    try {
      const live = await runTraced(traceFor(c, cfgRow.id), async () => {
        const [clientsA, clientsBNet] = await Promise.all([
          clientsFor(c.env, cfgRow, relayRow.region_a, compA),
          clientsFor(c.env, cfgRow, relayRow.region_b, state.b?.vcnCompartmentId || compA),
        ]);
        const nlbA = createNlbClient(clientsA, common);
        const [rpcBResp, nlbDetailResp, nlbHealthResp] = await Promise.all([
          state.b?.rpcId
            ? clientsBNet.vnet.getRemotePeeringConnection({ remotePeeringConnectionId: state.b.rpcId }).catch(() => null)
            : Promise.resolve(null),
          state.a?.nlbId
            ? nlbA.getNetworkLoadBalancer({ networkLoadBalancerId: state.a.nlbId }).catch(() => null)
            : Promise.resolve(null),
          state.a?.nlbId
            ? nlbA.getNetworkLoadBalancerHealth({ networkLoadBalancerId: state.a.nlbId }).catch(() => null)
            : Promise.resolve(null),
        ]);
        const nlbObj = nlbDetailResp?.networkLoadBalancer || null;
        const ips = nlbObj ? extractNlbIps(nlbObj) : { publicIpv4: relayRow.nlb_public_ipv4 || "", publicIpv6: relayRow.nlb_public_ipv6 || "" };
        return {
          checkedAt: nowIso(),
          rpcPeeringStatus: rpcBResp?.remotePeeringConnection?.peeringStatus || "UNKNOWN",
          nlbState: nlbObj?.lifecycleState || "UNKNOWN",
          publicIpv4: ips.publicIpv4,
          publicIpv6: ips.publicIpv6,
          health: nlbHealthResp?.networkLoadBalancerHealth || null,
        };
      });
      state.live = live;
      const updated = await saveRelay(c.env, relayRow, {
        nlbPublicIpv4: live.publicIpv4 || relayRow.nlb_public_ipv4,
        nlbPublicIpv6: live.publicIpv6 || relayRow.nlb_public_ipv6,
        state,
      });
      return c.json({ item: publicRelay(updated), live });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.post("/api/cfgs/:id/relays/:relayId/rotate-ip", async (c) => {
    const { row: cfgRow, resp } = await requireCfg(c);
    if (resp) return resp;
    const relayRow = await c.env.DB.prepare("SELECT * FROM nlb_relay WHERE id = ? AND cfg_id = ?")
      .bind(c.req.param("relayId"), cfgRow.id)
      .first();
    if (!relayRow) return Response.json({ error: "组网链路不存在" }, { status: 404 });
    if (isRelayLocked(relayRow)) {
      return Response.json({ error: "当前链路正在执行云端操作，请稍候 2 秒再试" }, { status: 409 });
    }
    if (relayRow.status !== "active") return badRequest("仅运行中（active）的链路支持更换入口公网 IP");
    const state = parseState(relayRow.state_json);
    state.a = state.a || {};
    state.a.nlbDeleteRequested = false;
    state.failedPhase = null;
    state.transientRetries = 0;
    state.live = null;
    state.lastMessage = "正在释放当前入口 NLB 并重新分配全新公网 IP（保留底层 VCN / DRG / RPC）…";
    const updated = await saveRelay(c.env, relayRow, {
      status: "provisioning",
      phase: "nlb_rotate",
      nlbPublicIpv4: "",
      nlbPublicIpv6: "",
      state,
      lastError: null,
    });
    return c.json({ item: publicRelay(updated) });
  });

  app.post("/api/cfgs/:id/relays/:relayId/health-port", async (c) => {
    const { row: cfgRow, resp } = await requireCfg(c);
    if (resp) return resp;
    const relayId = c.req.param("relayId");
    const relayRow = await c.env.DB.prepare("SELECT * FROM nlb_relay WHERE id = ? AND cfg_id = ?")
      .bind(relayId, cfgRow.id)
      .first();
    if (!relayRow) return Response.json({ error: "组网链路不存在" }, { status: 404 });
    if (relayRow.status !== "active") return badRequest("仅运行中（active）的链路支持在线修改健康检查端口");
    const body = await c.req.json().catch(() => ({}));
    const healthPort = parsePort(body.healthPort, { allowZero: false });
    if (healthPort === null) return badRequest("健康检查 TCP 端口须为 1-65535（不能填 0）");

    const now = Date.now();
    const lockUntil = now + RELAY_LOCK_MS;
    const lock = await c.env.DB.prepare(
      "UPDATE nlb_relay SET locked_until = ? WHERE id = ? AND cfg_id = ? AND (locked_until IS NULL OR locked_until < ?)"
    )
      .bind(lockUntil, relayId, cfgRow.id, now)
      .run();
    if (!lock.meta?.changes) {
      return Response.json({ error: "当前链路正在执行操作，请稍候重试" }, { status: 409 });
    }

    const state = parseState(relayRow.state_json);
    if (!state.a?.nlbId) {
      await c.env.DB.prepare("UPDATE nlb_relay SET locked_until = NULL WHERE id = ? AND locked_until = ?")
        .bind(relayId, lockUntil)
        .run()
        .catch(() => {});
      return badRequest("该链路缺少入口 NLB OCID，无法修改健康检查端口");
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    async function waitNlbIdle(nlbClient, nlbId) {
      for (let i = 0; i < 16; i++) {
        const d = (await nlbClient.getNetworkLoadBalancer({ networkLoadBalancerId: nlbId })).networkLoadBalancer;
        const st = (d?.lifecycleState || "").toUpperCase();
        if (st && st !== "UPDATING" && st !== "CREATING") return d;
        await sleep(1500);
      }
      return null;
    }

    const compA = state.config?.compartmentId || cfgRow.compartment_id || cfgRow.tenancy_ocid;
    try {
      await runTraced(traceFor(c, cfgRow.id), async () => {
        const clientsA = await clientsFor(c.env, cfgRow, relayRow.region_a, compA);
        const nlbA = createNlbClient(clientsA, common);
        const detail = await waitNlbIdle(nlbA, state.a.nlbId);
        const bsNames = Object.keys(detail?.backendSets || {});
        const targets = bsNames.length ? bsNames : (state.config?.enableIpv6 ? ["bs-v4", "bs-v6"] : ["bs-v4"]);
        for (let idx = 0; idx < targets.length; idx++) {
          const bsName = targets[idx];
          if (idx > 0) await waitNlbIdle(nlbA, state.a.nlbId);
          for (let attempt = 0; attempt < 6; attempt++) {
            try {
              await nlbA.updateHealthChecker({
                networkLoadBalancerId: state.a.nlbId,
                backendSetName: bsName,
                updateHealthCheckerDetails: { protocol: "TCP", port: healthPort },
              });
              break;
            } catch (err) {
              if (isConflict(err) && attempt < 5) {
                await sleep(1800);
                await waitNlbIdle(nlbA, state.a.nlbId);
                continue;
              }
              throw err;
            }
          }
        }
        await waitNlbIdle(nlbA, state.a.nlbId);
      });

      state.config = { ...(state.config || {}), healthPort };
      if (state.live?.health) {
        state.live = {
          ...state.live,
          checkedAt: nowIso(),
          health: { ...state.live.health, status: "UNKNOWN" },
        };
      }
      state.lastMessage = `已将入口 NLB 健康检查更新为 TCP ${healthPort}，约 15–30 秒探测生效后可点击「刷新健康」确认`;
      const updated = await saveRelay(c.env, relayRow, { state, lastError: null }, lockUntil);
      return c.json({ item: publicRelay(updated) });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    } finally {
      await c.env.DB.prepare("UPDATE nlb_relay SET locked_until = NULL WHERE id = ? AND locked_until = ?")
        .bind(relayId, lockUntil)
        .run()
        .catch(() => {});
    }
  });

  app.post("/api/cfgs/:id/relays/:relayId/dns", async (c) => {
    const { row: cfgRow, resp } = await requireCfg(c);
    if (resp) return resp;
    const relayRow = await c.env.DB.prepare("SELECT * FROM nlb_relay WHERE id = ? AND cfg_id = ?")
      .bind(c.req.param("relayId"), cfgRow.id)
      .first();
    if (!relayRow) return Response.json({ error: "组网链路不存在" }, { status: 404 });
    if (relayRow.status !== "active") return badRequest("仅运行中（active）的链路支持绑定 DNS");
    if (isRelayLocked(relayRow)) {
      return Response.json({ error: "当前链路正在执行操作，请稍候重试" }, { status: 409 });
    }
    const body = await c.req.json().catch(() => ({}));
    const record = String(body.record ?? "").trim().replace(/\.$/, "");
    const proxied = body.proxied === true;
    const mode = String(body.ipVersion ?? "both").trim().toLowerCase();
    if (!record) return badRequest("请填写要绑定的域名记录（如 kr.example.com）");

    const targets = [];
    if ((mode === "both" || mode === "ipv4") && relayRow.nlb_public_ipv4) {
      targets.push({ type: "A", ip: relayRow.nlb_public_ipv4 });
    }
    if ((mode === "both" || mode === "ipv6") && relayRow.nlb_public_ipv6) {
      targets.push({ type: "AAAA", ip: relayRow.nlb_public_ipv6 });
    }
    if (!targets.length) return badRequest("该链路尚无可用的 NLB 公网 IP，无法同步 DNS");

    try {
      const token = (await sysGet(c.env, "dns.cf_token"))?.trim();
      if (!token) return badRequest("请先在「系统设置」中配置 Cloudflare API Token");
      const state = parseState(relayRow.state_json);
      const prevDns = state.dns || null;
      const prevCreatedIds = new Set(
        (prevDns?.records ?? []).filter((r) => r?.createdByRelay && r?.id).map((r) => r.id)
      );
      const zoneId = await resolveZoneId(token, record, body.zoneId);
      const synced = [];
      for (const t of targets) {
        const listed = await listDnsRecords(token, zoneId, 1, 50, t.type, record);
        const existing = (listed.items ?? []).find(
          (x) => x.type === t.type && x.name.toLowerCase() === record.toLowerCase()
        );
        if (existing?.id) {
          const upd = await updateDnsRecord(token, zoneId, existing.id, {
            type: t.type,
            name: record,
            content: t.ip,
            ttl: 1,
            proxied,
          });
          const recId = upd?.id || existing.id;
          synced.push({
            id: recId,
            type: t.type,
            ip: t.ip,
            action: "updated",
            createdByRelay: prevCreatedIds.has(existing.id),
          });
        } else {
          const created = await createDnsRecord(token, zoneId, {
            type: t.type,
            name: record,
            content: t.ip,
            ttl: 1,
            proxied,
          });
          synced.push({ id: created?.id || "", type: t.type, ip: t.ip, action: "created", createdByRelay: true });
        }
      }
      const nextIdSet = new Set(synced.map((x) => x.id).filter(Boolean));
      if (prevDns?.zoneId && prevCreatedIds.size) {
        for (const oldId of prevCreatedIds) {
          if (!nextIdSet.has(oldId)) {
            await deleteDnsRecord(token, prevDns.zoneId, oldId).catch(() => {});
          }
        }
      }
      const recordIds = [...nextIdSet];
      state.dns = {
        record,
        zoneId,
        proxied,
        records: synced,
        recordIds,
        createdByRelay: synced.length > 0 && synced.every((x) => x.createdByRelay),
        updatedAt: nowIso(),
      };
      const updated = await saveRelay(c.env, relayRow, { state });
      return c.json({ item: publicRelay(updated), dns: state.dns });
    } catch (e) {
      return Response.json({ error: errorMessage(e) }, { status: 400 });
    }
  });

  app.post("/api/cfgs/:id/relays/:relayId/teardown", async (c) => {
    const { row: cfgRow, resp } = await requireCfg(c);
    if (resp) return resp;
    const relayRow = await c.env.DB.prepare("SELECT * FROM nlb_relay WHERE id = ? AND cfg_id = ?")
      .bind(c.req.param("relayId"), cfgRow.id)
      .first();
    if (!relayRow) return Response.json({ error: "组网链路不存在" }, { status: 404 });
    if (isRelayLocked(relayRow)) {
      return Response.json({ error: "当前链路正在执行云端操作，请稍候 2 秒再试" }, { status: 409 });
    }
    if (relayRow.status === "deleted") return badRequest("该链路已完成拆除");
    const body = await c.req.json().catch(() => ({}));
    const state = parseState(relayRow.state_json);
    state.teardownDeleteDns = body.deleteDns === true;
    state.failedPhase = null;
    state.lastMessage = "正在按安全逆序拆除跨区中转资源…";
    const updated = await saveRelay(c.env, relayRow, {
      status: "tearing_down",
      phase: "nlb_del",
      state,
      lastError: null,
    });
    return c.json({ item: publicRelay(updated) });
  });

  app.delete("/api/cfgs/:id/relays/:relayId", async (c) => {
    const { row: cfgRow, resp } = await requireCfg(c);
    if (resp) return resp;
    const relayRow = await c.env.DB.prepare("SELECT * FROM nlb_relay WHERE id = ? AND cfg_id = ?")
      .bind(c.req.param("relayId"), cfgRow.id)
      .first();
    if (!relayRow) return Response.json({ error: "组网链路不存在" }, { status: 404 });
    const state = parseState(relayRow.state_json);
    const hasOwnedCloud = Boolean(
      state.a?.nlbOwned && state.a?.nlbId ||
      state.a?.rpcOwned && state.a?.rpcId ||
      state.b?.rpcOwned && state.b?.rpcId ||
      state.a?.drgOwned && state.a?.drgId ||
      state.b?.drgOwned && state.b?.drgId ||
      state.a?.subnetOwned && state.a?.subnetId ||
      state.a?.igwOwned && state.a?.igwId ||
      state.a?.vcnOwned && state.a?.vcnId
    );
    if (relayRow.status !== "deleted" && !(relayRow.status === "failed" && !hasOwnedCloud)) {
      return badRequest("该链路仍关联云端资源，请先执行「一键拆除」清理云端资源后再删除记录");
    }
    await c.env.DB.prepare("DELETE FROM nlb_relay WHERE id = ? AND cfg_id = ?")
      .bind(relayRow.id, cfgRow.id)
      .run();
    return c.json({ ok: true });
  });
}
