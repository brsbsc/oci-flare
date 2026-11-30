import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  NLB_ENDPOINT_TEMPLATE,
  createNlbClient,
  parseIpv4Cidr,
  cidrsOverlap,
  pickAvailableRelayCidrs,
  isValidIpv4Cidr,
  isValidIpv6Cidr,
  isValidAnyCidr,
  extractNlbIps,
} from "../dist/oci-nlb.js";

test("CIDR utilities parse IPv4 boundaries, detect overlaps, validate IPv6, and pick conflict-free /16 + /24", () => {
  assert.deepEqual(parseIpv4Cidr("0.0.0.0/0"), {
    ipInt: 0,
    mask: 0,
    start: 0,
    end: 0xffffffff,
    prefix: 0,
  });
  assert.deepEqual(parseIpv4Cidr("10.0.0.114/32"), {
    ipInt: 0x0a000072,
    mask: 0xffffffff,
    start: 0x0a000072,
    end: 0x0a000072,
    prefix: 32,
  });
  assert.equal(parseIpv4Cidr("256.0.0.1/24"), null);
  assert.equal(parseIpv4Cidr("10.0.0.0/33"), null);
  assert.equal(parseIpv4Cidr("not-a-cidr"), null);

  assert.equal(cidrsOverlap("10.0.0.0/16", "10.0.1.0/24"), true);
  assert.equal(cidrsOverlap("10.1.0.0/16", "10.2.0.0/16"), false);
  assert.equal(cidrsOverlap("0.0.0.0/0", "10.9.0.0/16"), true);

  assert.equal(isValidIpv4Cidr("10.1.0.0/16"), true);
  assert.equal(isValidIpv4Cidr("10.1.0.0"), false);
  assert.equal(isValidIpv6Cidr("::/0"), true);
  assert.equal(isValidIpv6Cidr("2603:c024:c218:2200::/56"), true);
  assert.equal(isValidIpv6Cidr("2603:c024::/129"), false);
  assert.equal(isValidAnyCidr("10.1.0.0/16"), true);
  assert.equal(isValidAnyCidr("2603:c024:c218:2200::/56"), true);
  assert.equal(isValidAnyCidr("all-icn-services-in-oracle-services-network"), false);

  assert.deepEqual(
    pickAvailableRelayCidrs(["10.0.0.0/16", "10.1.0.0/16", "10.2.5.0/24"]),
    { vcnCidr: "10.3.0.0/16", subnetCidr: "10.3.0.0/24" }
  );
  assert.throws(
    () => pickAvailableRelayCidrs(["10.0.0.0/8"]),
    /可用.*网段|冲突/
  );
});

test("extractNlbIps extracts public/private IPv4 and public IPv6 cleanly", () => {
  const res = extractNlbIps({
    ipAddresses: [
      { ipAddress: "129.213.10.20", isPublic: true, ipVersion: "IPV4" },
      { ipAddress: "10.1.0.5", isPublic: false, ipVersion: "IPV4" },
      { ipAddress: "2603:c023:17:6900::10", isPublic: true, ipVersion: "IPV6" },
    ],
  });
  assert.equal(res.publicIpv4, "129.213.10.20");
  assert.equal(res.privateIpv4, "10.1.0.5");
  assert.equal(res.publicIpv6, "2603:c023:17:6900::10");
  assert.equal(res.allIps.length, 3);
});

test("createNlbClient uses composeRequest + FetchHttpClient with endpointServiceName, handles list/create/health, and preserves OCI errors", async () => {
  const sentRequests = [];
  let capturedEndpointCall = null;
  let capturedSignerProvider = null;

  const mockCommon = {
    EndpointBuilder: {
      createEndpointFromRegion(template, region, serviceName) {
        capturedEndpointCall = { template, region, serviceName };
        return template
          .replace("{region}", region.regionId)
          .replace("{secondLevelDomain}", region.realm.secondLevelDomain);
      },
    },
    DefaultRequestSigner: class {
      constructor(provider) {
        capturedSignerProvider = provider;
      }
    },
    FetchHttpClient: class {
      constructor(signer) {
        this.signer = signer;
      }
      async send(req) {
        sentRequests.push(req);
        if (req.method === "GET" && req.uri.endsWith("/networkLoadBalancers?compartmentId=ocid1.comp.1&page=p1")) {
          return new Response(
            JSON.stringify({ items: [{ id: "ocid1.networkloadbalancer.1", displayName: "nlb-1" }] }),
            { status: 200, headers: { "content-type": "application/json", "opc-next-page": "p2" } }
          );
        }
        if (req.method === "POST" && req.uri.endsWith("/20200501/networkLoadBalancers")) {
          return new Response(
            JSON.stringify({ id: "ocid1.networkloadbalancer.new", lifecycleState: "CREATING" }),
            { status: 200, headers: { "content-type": "application/json", "opc-work-request-id": "ocid1.wr.1" } }
          );
        }
        if (req.method === "GET" && req.uri.endsWith("/health")) {
          return new Response(
            JSON.stringify({ status: "OK", backendSetHealths: { "bs-v4": { status: "OK" } } }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (req.method === "PUT" && req.uri.includes("/backendSets/") && req.uri.endsWith("/healthChecker")) {
          return new Response("", {
            status: 202,
            headers: { "opc-work-request-id": "ocid1.wr.hc1", "opc-request-id": "req-hc-1" },
          });
        }
        if (req.method === "DELETE") {
          return new Response(
            JSON.stringify({ code: "NotAuthorizedOrNotFound", message: "NLB not found" }),
            { status: 404, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }
    },
    async composeRequest(params) {
      let path = params.path;
      for (const [k, v] of Object.entries(params.pathParams || {})) {
        path = path.replace(k, encodeURIComponent(String(v)));
      }
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params.queryParams || {})) {
        if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
      }
      const query = qs.toString();
      const uri = `${params.baseEndpoint}${path}${query ? `?${query}` : ""}`;
      return {
        method: params.method,
        headers: new Headers(params.headerParams || {}),
        uri,
        ...(params.bodyContent !== undefined ? { body: params.bodyContent } : {}),
      };
    },
  };

  const mockProvider = { id: "auth-provider" };
  const nlb = createNlbClient(
    {
      authProvider: mockProvider,
      region: { regionId: "ap-chuncheon-1", realm: { secondLevelDomain: "oraclecloud.com" } },
    },
    mockCommon
  );

  assert.equal(capturedEndpointCall.template, NLB_ENDPOINT_TEMPLATE);
  assert.equal(capturedEndpointCall.serviceName, "network-load-balancer-api");
  assert.equal(capturedSignerProvider, mockProvider);
  assert.equal(nlb.endpoint, "https://network-load-balancer-api.ap-chuncheon-1.oci.oraclecloud.com");

  const listed = await nlb.listNetworkLoadBalancers({ compartmentId: "ocid1.comp.1", page: "p1" });
  assert.equal(listed.items.length, 1);
  assert.equal(listed.opcNextPage, "p2");
  assert.ok(sentRequests[0].uri.includes("/20200501/networkLoadBalancers"));
  assert.equal(sentRequests[0].body, undefined);

  const created = await nlb.createNetworkLoadBalancer({
    opcRetryToken: "retry-1",
    createNetworkLoadBalancerDetails: {
      compartmentId: "ocid1.comp.1",
      displayName: "relay-nlb",
      subnetId: "ocid1.subnet.1",
      isPrivate: false,
      nlbIpVersion: "IPV4_AND_IPV6",
      backendSets: {
        "bs-v4": { isPreserveSource: false, isFailOpen: true, policy: "FIVE_TUPLE", ipVersion: "IPV4" },
      },
      listeners: {
        "ls-v4": { protocol: "TCP_AND_UDP", port: 0, defaultBackendSetName: "bs-v4", ipVersion: "IPV4" },
      },
    },
  });
  assert.equal(created.networkLoadBalancer.id, "ocid1.networkloadbalancer.new");
  assert.equal(created.opcWorkRequestId, "ocid1.wr.1");
  assert.equal(sentRequests[1].headers.get("opc-retry-token"), "retry-1");
  const parsedBody = JSON.parse(sentRequests[1].body);
  assert.equal(parsedBody.backendSets["bs-v4"].isPreserveSource, false);
  assert.equal(parsedBody.backendSets["bs-v4"].isFailOpen, true);

  const health = await nlb.getNetworkLoadBalancerHealth({ networkLoadBalancerId: "ocid1.networkloadbalancer.1" });
  assert.equal(health.networkLoadBalancerHealth.status, "OK");

  const hcUpdated = await nlb.updateHealthChecker({
    networkLoadBalancerId: "ocid1.networkloadbalancer.1",
    backendSetName: "bs-v4",
    updateHealthCheckerDetails: { protocol: "TCP", port: 22 },
  });
  assert.equal(hcUpdated.opcWorkRequestId, "ocid1.wr.hc1");
  assert.equal(sentRequests[3].method, "PUT");
  assert.ok(sentRequests[3].uri.endsWith("/20200501/networkLoadBalancers/ocid1.networkloadbalancer.1/backendSets/bs-v4/healthChecker"));
  assert.deepEqual(JSON.parse(sentRequests[3].body), { protocol: "TCP", port: 22 });

  await assert.rejects(
    () => nlb.deleteNetworkLoadBalancer({ networkLoadBalancerId: "ocid1.networkloadbalancer.missing" }),
    (err) => err.statusCode === 404 && err.serviceError?.code === "NotAuthorizedOrNotFound" && /NLB not found/.test(err.message)
  );
});

// ---------------------------------------------------------------------------
// Task 2: 通用网络管理、区域订阅与 Worker 鉴权/建表测试
// ---------------------------------------------------------------------------

import { buildInlineNlbDetails, registerNetworkExt } from "../dist/network-ext.js";

test("buildInlineNlbDetails defaults healthPort to 22 (SSH) so fresh Linux VMs pass OCI initial health check", () => {
  const details = buildInlineNlbDetails({
    compartmentId: "ocid1.comp.1",
    displayName: "nlb-default-hc",
    subnetId: "ocid1.subnet.1",
    backendIp: "10.0.0.8",
  });
  assert.equal(details.backendSets["bs-v4"].healthChecker.port, 22);
});

function createTestApp() {
  const routes = [];
  function add(method, pattern, handler) {
    const keys = [];
    const regexStr = "^" + pattern.replace(/:([A-Za-z0-9_]+)/g, (_, k) => {
      keys.push(k);
      return "([^/]+)";
    }) + "$";
    routes.push({ method, regex: new RegExp(regexStr), keys, handler });
  }
  const app = {
    get: (p, h) => add("GET", p, h),
    post: (p, h) => add("POST", p, h),
    delete: (p, h) => add("DELETE", p, h),
    async request(urlStr, opts = {}, env = {}) {
      const url = new URL(urlStr, "https://panel.local");
      const method = (opts.method || "GET").toUpperCase();
      for (const r of routes) {
        if (r.method !== method) continue;
        const m = url.pathname.match(r.regex);
        if (!m) continue;
        const params = {};
        r.keys.forEach((k, idx) => { params[k] = decodeURIComponent(m[idx + 1]); });
        const bodyText = opts.body ? (typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body)) : "";
        const c = {
          env,
          req: {
            param: (k) => params[k],
            query: (k) => url.searchParams.get(k) ?? undefined,
            json: async () => (bodyText ? JSON.parse(bodyText) : {}),
          },
          json: (obj, status = 200) => new Response(JSON.stringify(obj), {
            status,
            headers: { "content-type": "application/json" },
          }),
        };
        return r.handler(c);
      }
      return new Response(JSON.stringify({ error: "Not Found" }), { status: 404 });
    },
  };
  return app;
}

function createRelayD1() {
  const cfgs = new Map();
  const relays = new Map();
  const sysCfg = new Map();
  const prepare = (rawSql) => {
    const sql = rawSql.replace(/\s+/g, " ").trim();
    let args = [];
    const stmt = {
      sql,
      bind(...p) { args = p; return stmt; },
      async first() {
        const res = await stmt.all();
        return res.results?.[0] ?? null;
      },
      async all() {
        if (sql === "SELECT * FROM nlb_relay WHERE cfg_id = ? ORDER BY created_at DESC") {
          const results = [...relays.values()]
            .filter((r) => r.cfg_id === args[0])
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
            .map((r) => ({ ...r }));
          return { results };
        }
        if (sql === "SELECT * FROM nlb_relay WHERE id = ? AND cfg_id = ?") {
          const r = relays.get(args[0]);
          return { results: r && r.cfg_id === args[1] ? [{ ...r }] : [] };
        }
        if (sql === "SELECT id, state_json FROM nlb_relay WHERE cfg_id = ? AND id != ? AND status != 'deleted'") {
          const results = [...relays.values()]
            .filter((r) => r.cfg_id === args[0] && r.id !== args[1] && r.status !== "deleted")
            .map((r) => ({ id: r.id, state_json: r.state_json }));
          return { results };
        }
        throw new Error(`Unexpected all SQL: ${sql}`);
      },
      async run() {
        if (sql.startsWith("UPDATE oci_cfg SET regions = ?, updated_at = ? WHERE id = ?")) {
          const c = cfgs.get(args[2]);
          if (c) { c.regions = args[0]; c.updated_at = args[1]; }
          return { meta: { changes: c ? 1 : 0 } };
        }
        if (sql.startsWith("INSERT INTO nlb_relay")) {
          const row = {
            id: args[0], cfg_id: args[1], name: args[2], status: args[3], phase: args[4],
            region_a: args[5], region_b: args[6], instance_b_id: args[7],
            nlb_public_ipv4: args[8], nlb_public_ipv6: args[9], state_json: args[10],
            last_error: args[11], locked_until: args[12], created_at: args[13], updated_at: args[14],
          };
          relays.set(row.id, row);
          return { meta: { changes: 1 } };
        }
        if (sql === "UPDATE nlb_relay SET locked_until = ? WHERE id = ? AND cfg_id = ? AND (locked_until IS NULL OR locked_until < ?)") {
          const r = relays.get(args[1]);
          if (!r || r.cfg_id !== args[2]) return { meta: { changes: 0 } };
          if (r.locked_until !== null && r.locked_until >= args[3]) return { meta: { changes: 0 } };
          r.locked_until = args[0];
          return { meta: { changes: 1 } };
        }
        if (sql === "UPDATE nlb_relay SET locked_until = NULL WHERE id = ? AND locked_until = ?") {
          const r = relays.get(args[0]);
          if (!r || r.locked_until !== args[1]) return { meta: { changes: 0 } };
          r.locked_until = null;
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE nlb_relay SET status = ?, phase = ?, nlb_public_ipv4 = ?, nlb_public_ipv6 = ?, state_json = ?, last_error = ?, updated_at = ? WHERE id = ? AND cfg_id = ?")) {
          const r = relays.get(args[7]);
          if (!r || r.cfg_id !== args[8]) return { meta: { changes: 0 } };
          if (sql.includes("AND locked_until = ?") && r.locked_until !== args[9]) {
            return { meta: { changes: 0 } };
          }
          r.status = args[0]; r.phase = args[1]; r.nlb_public_ipv4 = args[2];
          r.nlb_public_ipv6 = args[3]; r.state_json = args[4]; r.last_error = args[5];
          r.updated_at = args[6];
          return { meta: { changes: 1 } };
        }
        if (sql === "DELETE FROM nlb_relay WHERE id = ? AND cfg_id = ?") {
          const r = relays.get(args[0]);
          if (!r || r.cfg_id !== args[1]) return { meta: { changes: 0 } };
          relays.delete(args[0]);
          return { meta: { changes: 1 } };
        }
        throw new Error(`Unexpected run SQL: ${sql}`);
      },
    };
    return stmt;
  };
  return { prepare, cfgs, relays, sysCfg };
}

test("Generic network APIs: route tables filter SGW targets, DRG/RPC validates peer OCID, NLB list uses 1 subrequest, region subscription routes to Home Region", async () => {
  const db = createRelayD1();
  const cfgRow = {
    id: "cfg_test1",
    name: "MainPAYG",
    tenancy_ocid: "ocid1.tenancy.oc1..root",
    region: "us-sanjose-1",
    compartment_id: "ocid1.compartment.oc1..sub",
    regions: JSON.stringify(["us-sanjose-1", "ap-osaka-1"]),
  };
  db.cfgs.set(cfgRow.id, cfgRow);

  const routeRules = [
    {
      destination: "all-sjc-services-in-oracle-services-network",
      destinationType: "SERVICE_CIDR_BLOCK",
      networkEntityId: "ocid1.servicegateway.oc1..sgw1",
      description: "existing sgw rule",
    },
  ];
  let nlbListCalls = 0;
  let nlbHealthCalls = 0;
  let lastCreatedNlbBody = null;
  let regionSubRegionCalled = null;
  let regionSubDetails = null;
  let connectedRpcPayload = null;

  const mockCommon = {
    EndpointBuilder: {
      createEndpointFromRegion(tpl, region, svc) {
        return tpl.replace("{region}", region.regionId).replace("{secondLevelDomain}", region.realm.secondLevelDomain);
      },
    },
    DefaultRequestSigner: class {},
    FetchHttpClient: class {
      async send(req) {
        if (req.method === "GET" && req.uri.includes("/20200501/networkLoadBalancers?") && !req.uri.includes("/health")) {
          nlbListCalls++;
          return new Response(JSON.stringify({
            items: [
              {
                id: "ocid1.networkloadbalancer.oc1..nlb1",
                displayName: "ToSjc",
                lifecycleState: "ACTIVE",
                isPrivate: false,
                nlbIpVersion: "IPV4_AND_IPV6",
                subnetId: "ocid1.subnet.oc1..s1",
                ipAddresses: [
                  { ipAddress: "129.1.2.3", isPublic: true, ipVersion: "IPV4" },
                  { ipAddress: "10.1.0.8", isPublic: false, ipVersion: "IPV4" },
                  { ipAddress: "2603:c023:1::9", isPublic: true, ipVersion: "IPV6" },
                ],
                listeners: { "ls-v4": { protocol: "TCP_AND_UDP", port: 0, ipVersion: "IPV4", defaultBackendSetName: "bs-v4" } },
                backendSets: { "bs-v4": { isPreserveSource: false, isFailOpen: true, backends: [{ name: "b1", ipAddress: "10.0.0.114", port: 0 }] } },
              },
            ],
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (req.method === "GET" && req.uri.endsWith("/ocid1.networkloadbalancer.oc1..nlb1")) {
          return new Response(JSON.stringify({
            id: "ocid1.networkloadbalancer.oc1..nlb1",
            displayName: "ToSjc",
            lifecycleState: "ACTIVE",
            isPrivate: false,
            ipAddresses: [{ ipAddress: "129.1.2.3", isPublic: true, ipVersion: "IPV4" }],
            listeners: { "ls-v4": { protocol: "TCP_AND_UDP", port: 0, ipVersion: "IPV4", defaultBackendSetName: "bs-v4" } },
            backendSets: { "bs-v4": { isPreserveSource: false, isFailOpen: true, backends: [{ name: "b1", ipAddress: "10.0.0.114", port: 0 }] } },
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (req.method === "GET" && req.uri.endsWith("/ocid1.networkloadbalancer.oc1..nlb1/health")) {
          nlbHealthCalls++;
          return new Response(JSON.stringify({ status: "OK", backendSetHealths: { "bs-v4": { status: "OK" } } }), {
            status: 200, headers: { "content-type": "application/json" },
          });
        }
        if (req.method === "POST" && req.uri.endsWith("/20200501/networkLoadBalancers")) {
          lastCreatedNlbBody = JSON.parse(req.body);
          const lsErrors = Object.entries(lastCreatedNlbBody.listeners || {})
            .filter(([k, v]) => !v?.name || v.name !== k)
            .map(([k]) => `listeners[${k}].name must not be null`);
          if (lsErrors.length) {
            return new Response(JSON.stringify({ code: "InvalidParameter", message: lsErrors.join("; ") }), {
              status: 400, headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ id: "ocid1.networkloadbalancer.oc1..nlb2", lifecycleState: "CREATING" }), {
            status: 200, headers: { "content-type": "application/json" },
          });
        }
        if (req.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        return new Response("{}", { status: 200 });
      }
    },
    async composeRequest(params) {
      let path = params.path;
      for (const [k, v] of Object.entries(params.pathParams || {})) path = path.replace(k, encodeURIComponent(String(v)));
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params.queryParams || {})) {
        if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
      }
      const query = qs.toString();
      return {
        method: params.method,
        headers: new Headers(params.headerParams || {}),
        uri: `${params.baseEndpoint}${path}${query ? `?${query}` : ""}`,
        ...(params.bodyContent !== undefined ? { body: params.bodyContent } : {}),
      };
    },
  };

  const makeMockClient = (regionId, compartmentId) => ({
    region: { regionId, realm: { secondLevelDomain: "oraclecloud.com" } },
    authProvider: { key: "mock" },
    compartmentId: compartmentId || cfgRow.compartment_id,
    tenancyId: cfgRow.tenancy_ocid,
    vnet: {
      listVcns: async () => ({ items: [{ id: "ocid1.vcn.oc1..v1", displayName: "vcn-1", cidrBlock: "10.0.0.0/16", lifecycleState: "AVAILABLE" }] }),
      listRouteTables: async () => ({ items: [{ id: "ocid1.routetable.oc1..rt1", displayName: "Default RT", vcnId: "ocid1.vcn.oc1..v1", lifecycleState: "AVAILABLE", routeRules: [...routeRules] }] }),
      getRouteTable: async () => ({ routeTable: { id: "ocid1.routetable.oc1..rt1", displayName: "Default RT", vcnId: "ocid1.vcn.oc1..v1", routeRules: [...routeRules] } }),
      updateRouteTable: async ({ updateRouteTableDetails }) => {
        routeRules.length = 0;
        routeRules.push(...updateRouteTableDetails.routeRules);
        return { routeTable: { id: "ocid1.routetable.oc1..rt1", routeRules: [...routeRules] } };
      },
      listInternetGateways: async () => ({ items: [{ id: "ocid1.internetgateway.oc1..igw1", displayName: "igw-1", vcnId: "ocid1.vcn.oc1..v1", lifecycleState: "AVAILABLE" }] }),
      listNatGateways: async () => ({ items: [{ id: "ocid1.natgateway.oc1..nat1", displayName: "nat-1", vcnId: "ocid1.vcn.oc1..v1", lifecycleState: "AVAILABLE" }] }),
      listDrgs: async () => ({ items: [{ id: "ocid1.drg.oc1..d1", displayName: "JumpToB", lifecycleState: "AVAILABLE" }] }),
      listDrgAttachments: async () => ({ items: [{ id: "ocid1.drgattachment.oc1..att1", displayName: "att-1", drgId: "ocid1.drg.oc1..d1", vcnId: "ocid1.vcn.oc1..v1", lifecycleState: "ATTACHED" }] }),
      listRemotePeeringConnections: async () => ({ items: [{ id: "ocid1.remotepeeringconnection.oc1..rpc1", displayName: "rpc-1", drgId: "ocid1.drg.oc1..d1", lifecycleState: "AVAILABLE", peeringStatus: "NEW" }] }),
      createDrg: async ({ createDrgDetails }) => ({ drg: { id: "ocid1.drg.oc1..new", displayName: createDrgDetails.displayName, lifecycleState: "PROVISIONING" } }),
      deleteDrg: async () => ({}),
      createDrgAttachment: async ({ createDrgAttachmentDetails }) => ({ drgAttachment: { id: "ocid1.drgattachment.oc1..new", displayName: createDrgAttachmentDetails.displayName, lifecycleState: "ATTACHING" } }),
      deleteDrgAttachment: async () => ({}),
      createRemotePeeringConnection: async ({ createRemotePeeringConnectionDetails }) => ({ remotePeeringConnection: { id: "ocid1.remotepeeringconnection.oc1..new", displayName: createRemotePeeringConnectionDetails.displayName, lifecycleState: "PROVISIONING", peeringStatus: "NEW" } }),
      deleteRemotePeeringConnection: async () => ({}),
      connectRemotePeeringConnections: async (req) => { connectedRpcPayload = req; return {}; },
    },
    identity: {
      listRegions: async () => ({
        items: [
          { key: "SJC", name: "us-sanjose-1" },
          { key: "KIX", name: "ap-osaka-1" },
          { key: "YNY", name: "ap-chuncheon-1" },
        ],
      }),
      listRegionSubscriptions: async () => ({
        items: [
          { regionKey: "SJC", regionName: "us-sanjose-1", status: "READY", isHomeRegion: true },
          { regionKey: "KIX", regionName: "ap-osaka-1", status: "IN_PROGRESS", isHomeRegion: false },
        ],
      }),
      createRegionSubscription: async (req) => {
        regionSubRegionCalled = regionId;
        regionSubDetails = req;
        return { regionSubscription: { regionKey: req.createRegionSubscriptionDetails.regionKey, regionName: "ap-chuncheon-1", status: "IN_PROGRESS", isHomeRegion: false } };
      },
    },
  });

  const app = createTestApp();
  let seq = 0;
  registerNetworkExt(app, {
    common: mockCommon,
    core: { models: { RouteRule: { DestinationType: { CidrBlock: "CIDR_BLOCK" } }, IngressSecurityRule: { SourceType: { CidrBlock: "CIDR_BLOCK" } }, EgressSecurityRule: { DestinationType: { CidrBlock: "CIDR_BLOCK" } } } },
    getCfg: async (_env, id) => db.cfgs.get(id) ?? null,
    clientsFor: async (_env, _row, region, comp) => makeMockClient(region || cfgRow.region, comp),
    resolveScope: (c, row, body) => ({
      region: (c.req.query("region") || body?.region || row.region || "").trim(),
      compartment: (c.req.query("compartment") || body?.compartment || "").trim() || undefined,
    }),
    badRequest: (msg) => new Response(JSON.stringify({ error: msg }), { status: 400 }),
    errorMessage: (e) => e?.message || String(e),
    traceFor: () => ({ publish() {}, async flush() {} }),
    runTraced: async (_t, fn) => fn(),
    listAll: async (fn) => (await fn(undefined)).items ?? [],
    firstSubnetIpv6Cidr: (b) => b ? `${b.split("::")[0]}::/64` : undefined,
    nowIso: () => "2026-11-29T13:45:00.000Z",
    randomId: (p) => `${p}_${++seq}`,
    sysGet: async (_env, k) => db.sysCfg.get(k) ?? null,
    resolveZoneId: async () => "zone-1",
    listDnsRecords: async () => ({ items: [] }),
    createDnsRecord: async (_t, _z, b) => ({ id: "rec-1", ...b }),
    updateDnsRecord: async (_t, _z, id, b) => ({ id, ...b }),
    deleteDnsRecord: async () => true,
  });

  const env = { DB: db };

  // 1) Route tables: targets exclude SGW, existing SGW rule displays & deletes cleanly, invalid CIDR/SGW blocked
  const rtRes = await app.request("/api/cfgs/cfg_test1/route-tables", {}, env);
  assert.equal(rtRes.status, 200);
  const rtData = await rtRes.json();
  assert.equal(rtData.routeTables.length, 1);
  assert.equal(rtData.routeTables[0].rules[0].destinationType, "SERVICE_CIDR_BLOCK");
  assert.equal(rtData.targets.some((t) => t.type === "SGW"), false);
  assert.ok(rtData.targets.some((t) => t.type === "IGW"));
  assert.ok(rtData.targets.some((t) => t.type === "DRG"));
  assert.ok(rtData.targets.some((t) => t.type === "NAT"));

  const badSgwPost = await app.request("/api/cfgs/cfg_test1/route-tables/ocid1.routetable.oc1..rt1/rules", {
    method: "POST",
    body: { destination: "10.2.0.0/16", networkEntityId: "ocid1.servicegateway.oc1..sgw1" },
  }, env);
  assert.equal(badSgwPost.status, 400);

  const okRtPost = await app.request("/api/cfgs/cfg_test1/route-tables/ocid1.routetable.oc1..rt1/rules", {
    method: "POST",
    body: { destination: "2603:c023:17:6900::/56", networkEntityId: "ocid1.drg.oc1..d1", description: "peer v6" },
  }, env);
  assert.equal(okRtPost.status, 200);
  assert.equal((await okRtPost.json()).added, true);
  assert.equal(routeRules.length, 2);

  const staleDelRtRule = await app.request("/api/cfgs/cfg_test1/route-tables/ocid1.routetable.oc1..rt1/rules?index=0&destination=0.0.0.0/0", {
    method: "DELETE",
  }, env);
  assert.equal(staleDelRtRule.status, 400);

  const delRtRule = await app.request(
    "/api/cfgs/cfg_test1/route-tables/ocid1.routetable.oc1..rt1/rules?index=0&destination=all-sjc-services-in-oracle-services-network&networkEntityId=ocid1.servicegateway.oc1..sgw1",
    { method: "DELETE" },
    env
  );
  assert.equal(delRtRule.status, 200);
  assert.equal(routeRules.length, 1);

  // 2) DRG / RPC: reject DRG OCID pasted as peerId
  const badConnect = await app.request("/api/cfgs/cfg_test1/rpcs/ocid1.remotepeeringconnection.oc1..rpc1/connect", {
    method: "POST",
    body: { peerId: "ocid1.drg.oc1..wrong", peerRegionName: "ap-chuncheon-1" },
  }, env);
  assert.equal(badConnect.status, 400);
  assert.match((await badConnect.json()).error, /RPC.*OCID|DRG/);

  const okConnect = await app.request("/api/cfgs/cfg_test1/rpcs/ocid1.remotepeeringconnection.oc1..rpc1/connect", {
    method: "POST",
    body: { peerId: "ocid1.remotepeeringconnection.oc1..peerA", peerRegionName: "ap-chuncheon-1" },
  }, env);
  assert.equal(okConnect.status, 200);
  assert.equal(connectedRpcPayload.connectRemotePeeringConnectionsDetails.peerId, "ocid1.remotepeeringconnection.oc1..peerA");

  // 3) Generic NLB: list uses strictly 1 subrequest, detail fetches health on demand, create validates healthPort
  const nlbListRes = await app.request("/api/cfgs/cfg_test1/nlbs?region=ap-chuncheon-1", {}, env);
  assert.equal(nlbListRes.status, 200);
  assert.equal(nlbListCalls, 1);
  assert.equal(nlbHealthCalls, 0);
  const nlbListData = await nlbListRes.json();
  assert.equal(nlbListData.items[0].publicIpv4, "129.1.2.3");
  assert.equal(nlbListData.items[0].publicIpv6, "2603:c023:1::9");

  const nlbDetailRes = await app.request("/api/cfgs/cfg_test1/nlbs/ocid1.networkloadbalancer.oc1..nlb1?region=ap-chuncheon-1", {}, env);
  assert.equal(nlbDetailRes.status, 200);
  assert.equal(nlbHealthCalls, 1);
  assert.equal((await nlbDetailRes.json()).item.health.status, "OK");

  const badNlbCreate = await app.request("/api/cfgs/cfg_test1/nlbs", {
    method: "POST",
    body: { displayName: "bad", subnetId: "ocid1.subnet.oc1..s1", backendIp: "10.0.0.114", listenPort: 0, healthPort: 0 },
  }, env);
  assert.equal(badNlbCreate.status, 400);

  const okNlbCreate = await app.request("/api/cfgs/cfg_test1/nlbs?region=ap-chuncheon-1", {
    method: "POST",
    body: {
      displayName: "relay-nlb",
      subnetId: "ocid1.subnet.oc1..s1",
      backendIp: "10.0.0.114",
      backendIpv6: "2603:c024::10",
      subnetIpv6Cidr: "2603:c023:1::/64",
      enableIpv6: true,
      listenPort: 0,
      healthPort: 443,
    },
  }, env);
  assert.equal(okNlbCreate.status, 200);
  assert.equal(lastCreatedNlbBody.nlbIpVersion, "IPV4_AND_IPV6");
  assert.equal(lastCreatedNlbBody.backendSets["bs-v4"].isPreserveSource, false);
  assert.equal(lastCreatedNlbBody.backendSets["bs-v4"].isFailOpen, true);
  assert.equal(lastCreatedNlbBody.backendSets["bs-v6"].backends[0].ipAddress, "2603:c024::10");
  assert.equal(lastCreatedNlbBody.listeners["ls-v4"].name, "ls-v4");
  assert.equal(lastCreatedNlbBody.listeners["ls-v6"].name, "ls-v6");

  // 4) Region catalog & Home Region subscription
  const catRes = await app.request("/api/cfgs/cfg_test1/region-catalog?region=ap-osaka-1", {}, env);
  assert.equal(catRes.status, 200);
  const catData = await catRes.json();
  assert.equal(catData.homeRegion, "us-sanjose-1");
  assert.equal(catData.subscribed.find((r) => r.regionName === "ap-osaka-1").status, "IN_PROGRESS");
  // GET /region-catalog must NOT overwrite oci_cfg.regions when nothing is missing
  assert.deepEqual(JSON.parse(cfgRow.regions), ["us-sanjose-1", "ap-osaka-1"]);

  // Self-heal: if D1 oci_cfg.regions lost an active subscribed region (e.g. overwritten during OCI lag), GET /region-catalog restores it additively
  cfgRow.regions = JSON.stringify(["us-sanjose-1"]);
  const healRes = await app.request("/api/cfgs/cfg_test1/region-catalog", {}, env);
  assert.equal(healRes.status, 200);
  assert.deepEqual(JSON.parse(cfgRow.regions), ["us-sanjose-1", "ap-osaka-1"]);

  const badSub = await app.request("/api/cfgs/cfg_test1/region-subscriptions?region=ap-osaka-1", {
    method: "POST",
    body: { regionName: "ap-chuncheon-1", confirmRegion: "wrong" },
  }, env);
  assert.equal(badSub.status, 400);

  const okSub = await app.request("/api/cfgs/cfg_test1/region-subscriptions?region=ap-osaka-1", {
    method: "POST",
    body: { regionName: "ap-chuncheon-1", confirmRegion: "ap-chuncheon-1" },
  }, env);
  assert.equal(okSub.status, 200);
  assert.equal(regionSubRegionCalled, "us-sanjose-1");
  assert.equal(regionSubDetails.createRegionSubscriptionDetails.regionKey, "YNY");
  assert.ok(JSON.parse(cfgRow.regions).includes("ap-chuncheon-1"));
  assert.ok(JSON.parse(cfgRow.regions).includes("ap-osaka-1"));
});

import worker from "../dist/index.js";

test("Real Worker dist/index.js creates nlb_relay in ensureSchema and protects all new network/relay routes with 401 auth", async () => {
  const ddl = [];
  const mockDb = {
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      return {
        sql: normalized,
        bind() { return this; },
        async first() { return null; },
        async all() { return { results: [] }; },
        async run() {
          if (normalized.startsWith("CREATE TABLE") || normalized.startsWith("CREATE INDEX")) {
            ddl.push(normalized);
          }
          return { meta: { changes: 0 } };
        },
      };
    },
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
  const env = { DB: mockDb, KEY_SECRET: "test-secret-0123456789abcdef0123456789abcdef", AUTH_PASSWORD: "pw" };

  for (const path of [
    "/api/cfgs/c1/route-tables",
    "/api/cfgs/c1/drgs",
    "/api/cfgs/c1/nlbs",
    "/api/cfgs/c1/region-catalog",
    "/api/cfgs/c1/relays",
  ]) {
    const res = await worker.fetch(new Request(`https://panel.local${path}`), env, { waitUntil() {} });
    assert.equal(res.status, 401, `${path} should reject unauthenticated request with 401`);
  }

  assert.ok(ddl.some((s) => s.includes("CREATE TABLE IF NOT EXISTS nlb_relay")));
  assert.ok(ddl.some((s) => s.includes("CREATE INDEX IF NOT EXISTS idx_nlb_relay_cfg")));
});

// ---------------------------------------------------------------------------
// Task 3: 跨区 NLB 组网 5+4 幂等状态机、多链路引用保护与 CF DNS 联动测试
// ---------------------------------------------------------------------------

function createStatefulMultiRegionMock(cfgRow) {
  let idSeq = 0;
  const nextId = (type) => `ocid1.${type}.oc1..m${++idSeq}`;

  // 区域 B（us-sanjose-1）：实例在子区间 sub，VCN/DRG 在根区间 root（验证跨区间修复 #5）
  const rootComp = cfgRow.tenancy_ocid;
  const subComp = cfgRow.compartment_id;

  const state = {
    failNextRouteUpdate: false,
    failNextCreateSubnet: false,
    asyncSubnetDelete: false,
    rpcStuckNewOnce: false,
    connectRpcCalls: 0,
    createVcnCalls: 0,
    drgListCompartmentLog: [],
    deletedResources: [],
    cfDeletedRecords: [],
    cfRecords: [],
    subscriptions: [
      { regionKey: "SJC", regionName: "us-sanjose-1", status: "READY", isHomeRegion: true },
      { regionKey: "YNY", regionName: "ap-chuncheon-1", status: "READY", isHomeRegion: false },
      { regionKey: "KIX", regionName: "ap-osaka-1", status: "IN_PROGRESS", isHomeRegion: false },
    ],
    regions: {
      "us-sanjose-1": {
        vcns: new Map([
          ["ocid1.vcn.oc1..b1", {
            id: "ocid1.vcn.oc1..b1",
            compartmentId: rootComp,
            displayName: "b-vcn",
            cidrBlock: "10.0.0.0/16",
            ipv6CidrBlocks: ["2603:c024:c218:2200::/56"],
            lifecycleState: "AVAILABLE",
          }],
        ]),
        subnets: new Map([
          ["ocid1.subnet.oc1..bs1", {
            id: "ocid1.subnet.oc1..bs1",
            compartmentId: rootComp,
            vcnId: "ocid1.vcn.oc1..b1",
            displayName: "b-pub",
            cidrBlock: "10.0.0.0/24",
            ipv6CidrBlock: "2603:c024:c218:2200::/64",
            routeTableId: "ocid1.routetable.oc1..brt1",
            securityListIds: ["ocid1.securitylist.oc1..bsl1"],
            lifecycleState: "AVAILABLE",
          }],
        ]),
        igws: new Map([
          ["ocid1.internetgateway.oc1..bigw1", {
            id: "ocid1.internetgateway.oc1..bigw1",
            compartmentId: rootComp,
            vcnId: "ocid1.vcn.oc1..b1",
            displayName: "b-igw",
            lifecycleState: "AVAILABLE",
          }],
        ]),
        routeTables: new Map([
          ["ocid1.routetable.oc1..brt1", {
            id: "ocid1.routetable.oc1..brt1",
            compartmentId: rootComp,
            vcnId: "ocid1.vcn.oc1..b1",
            displayName: "b-default-rt",
            lifecycleState: "AVAILABLE",
            routeRules: [
              { destination: "0.0.0.0/0", destinationType: "CIDR_BLOCK", networkEntityId: "ocid1.internetgateway.oc1..bigw1", description: "user default" },
            ],
          }],
        ]),
        securityLists: new Map([
          ["ocid1.securitylist.oc1..bsl1", {
            id: "ocid1.securitylist.oc1..bsl1",
            compartmentId: rootComp,
            vcnId: "ocid1.vcn.oc1..b1",
            displayName: "b-default-sl",
            ingressSecurityRules: [
              { protocol: "6", source: "0.0.0.0/0", sourceType: "CIDR_BLOCK", tcpOptions: { destinationPortRange: { min: 22, max: 22 } }, description: "user ssh" },
            ],
            egressSecurityRules: [
              { protocol: "all", destination: "0.0.0.0/0", destinationType: "CIDR_BLOCK", description: "default v4 egress" },
            ],
          }],
        ]),
        drgs: new Map([
          ["ocid1.drg.oc1..bexisting", {
            id: "ocid1.drg.oc1..bexisting",
            compartmentId: rootComp,
            displayName: "existing-b-drg",
            lifecycleState: "AVAILABLE",
          }],
        ]),
        drgAttachments: new Map([
          ["ocid1.drgattachment.oc1..bexistingatt", {
            id: "ocid1.drgattachment.oc1..bexistingatt",
            compartmentId: rootComp,
            drgId: "ocid1.drg.oc1..bexisting",
            vcnId: "ocid1.vcn.oc1..b1",
            displayName: "existing-b-att",
            lifecycleState: "ATTACHED",
          }],
        ]),
        rpcs: new Map(),
        nlbs: new Map(),
        instances: new Map([
          ["ocid1.instance.oc1..binst1", { id: "ocid1.instance.oc1..binst1", displayName: "sjc-node-1", compartmentId: subComp, vnicId: "ocid1.vnic.oc1..bv1" }],
          ["ocid1.instance.oc1..binst2", { id: "ocid1.instance.oc1..binst2", displayName: "sjc-node-2", compartmentId: subComp, vnicId: "ocid1.vnic.oc1..bv2" }],
        ]),
        vnics: new Map([
          ["ocid1.vnic.oc1..bv1", { id: "ocid1.vnic.oc1..bv1", isPrimary: true, subnetId: "ocid1.subnet.oc1..bs1", privateIp: "10.0.0.114", ipv6Addresses: ["2603:c024:c218:2200::114"] }],
          ["ocid1.vnic.oc1..bv2", { id: "ocid1.vnic.oc1..bv2", isPrimary: true, subnetId: "ocid1.subnet.oc1..bs1", privateIp: "10.0.0.115", ipv6Addresses: ["2603:c024:c218:2200::115"] }],
        ]),
      },
      "ap-chuncheon-1": {
        vcns: new Map(),
        subnets: new Map(),
        igws: new Map(),
        routeTables: new Map(),
        securityLists: new Map(),
        drgs: new Map(),
        drgAttachments: new Map(),
        rpcs: new Map(),
        nlbs: new Map(),
        instances: new Map(),
        vnics: new Map(),
      },
    },
  };

  const mockCommon = {
    EndpointBuilder: {
      createEndpointFromRegion(tpl, region) {
        return tpl.replace("{region}", region.regionId).replace("{secondLevelDomain}", region.realm.secondLevelDomain);
      },
    },
    DefaultRequestSigner: class {},
    FetchHttpClient: class {
      async send(req) {
        const mRegion = req.uri.match(/network-load-balancer-api\.([^.]+)\.oci\./);
        const regName = mRegion?.[1] || "ap-chuncheon-1";
        const reg = state.regions[regName];
        if (req.method === "POST" && req.uri.endsWith("/20200501/networkLoadBalancers")) {
          const body = JSON.parse(req.body);
          const lsErrors = Object.entries(body.listeners || {})
            .filter(([k, v]) => !v?.name || v.name !== k)
            .map(([k]) => `listeners[${k}].name must not be null`);
          if (lsErrors.length) {
            return new Response(JSON.stringify({ code: "InvalidParameter", message: lsErrors.join("; ") }), {
              status: 400, headers: { "content-type": "application/json" },
            });
          }
          const id = nextId("networkloadbalancer");
          const nlb = {
            id,
            ...body,
            lifecycleState: "CREATING",
            ipAddresses: [
              { ipAddress: `129.154.1.${idSeq}`, isPublic: true, ipVersion: "IPV4" },
              { ipAddress: `10.${idSeq}.0.10`, isPublic: false, ipVersion: "IPV4" },
              ...(body.nlbIpVersion === "IPV4_AND_IPV6"
                ? [{ ipAddress: `2603:c023:17:6900::${idSeq}`, isPublic: true, ipVersion: "IPV6" }]
                : []),
            ],
          };
          reg.nlbs.set(id, nlb);
          return new Response(JSON.stringify(nlb), { status: 200, headers: { "content-type": "application/json" } });
        }
        const mHealth = req.uri.match(/\/20200501\/networkLoadBalancers\/([^/?]+)\/health$/);
        if (req.method === "GET" && mHealth) {
          const nlb = reg.nlbs.get(decodeURIComponent(mHealth[1]));
          if (!nlb) return new Response(JSON.stringify({ code: "NotFound", message: "not found" }), { status: 404 });
          return new Response(JSON.stringify({ status: "OK", backendSetHealths: { "bs-v4": { status: "OK" } } }), { status: 200 });
        }
        const mHc = req.uri.match(/\/20200501\/networkLoadBalancers\/([^/?]+)\/backendSets\/([^/?]+)\/healthChecker$/);
        if (req.method === "PUT" && mHc) {
          const id = decodeURIComponent(mHc[1]);
          const bsName = decodeURIComponent(mHc[2]);
          const nlb = reg.nlbs.get(id);
          if (!nlb) return new Response(JSON.stringify({ code: "NotFound", message: "not found" }), { status: 404 });
          if (nlb.lifecycleState === "UPDATING") {
            return new Response(
              JSON.stringify({ code: "Conflict", message: "Cannot perform operation while Network Load Balancer is in UPDATING state" }),
              { status: 409, headers: { "content-type": "application/json" } }
            );
          }
          const patch = req.body ? JSON.parse(req.body) : {};
          if (!nlb.backendSets?.[bsName]) {
            return new Response(JSON.stringify({ code: "NotFound", message: "backendSet not found" }), { status: 404 });
          }
          nlb.backendSets[bsName].healthChecker = {
            ...(nlb.backendSets[bsName].healthChecker || {}),
            ...patch,
          };
          nlb.lifecycleState = "UPDATING";
          return new Response("", { status: 202, headers: { "opc-work-request-id": `wr-hc-${bsName}` } });
        }
        const mGet = req.uri.match(/\/20200501\/networkLoadBalancers\/([^/?]+)$/);
        if (req.method === "GET" && mGet) {
          const id = decodeURIComponent(mGet[1]);
          const nlb = reg.nlbs.get(id);
          if (!nlb) return new Response(JSON.stringify({ code: "NotFound", message: "not found" }), { status: 404 });
          if (nlb.lifecycleState === "CREATING" || nlb.lifecycleState === "UPDATING") nlb.lifecycleState = "ACTIVE";
          if (nlb.lifecycleState === "DELETING") {
            reg.nlbs.delete(id);
            return new Response(JSON.stringify({ code: "NotFound", message: "deleted" }), { status: 404 });
          }
          return new Response(JSON.stringify(nlb), { status: 200 });
        }
        if (req.method === "DELETE" && mGet) {
          const id = decodeURIComponent(mGet[1]);
          const nlb = reg.nlbs.get(id);
          if (!nlb) return new Response(JSON.stringify({ code: "NotFound", message: "not found" }), { status: 404 });
          nlb.lifecycleState = "DELETING";
          state.deletedResources.push(id);
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ items: [...reg.nlbs.values()] }), { status: 200 });
      }
    },
    async composeRequest(params) {
      let path = params.path;
      for (const [k, v] of Object.entries(params.pathParams || {})) path = path.replace(k, encodeURIComponent(String(v)));
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params.queryParams || {})) {
        if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
      }
      const query = qs.toString();
      return {
        method: params.method,
        headers: new Headers(params.headerParams || {}),
        uri: `${params.baseEndpoint}${path}${query ? `?${query}` : ""}`,
        ...(params.bodyContent !== undefined ? { body: params.bodyContent } : {}),
      };
    },
  };

  const clientsFor = async (_env, _row, regionId, compartmentId) => {
    const regName = regionId || cfgRow.region;
    const reg = state.regions[regName];
    const comp = compartmentId || cfgRow.compartment_id || cfgRow.tenancy_ocid;
    return {
      region: { regionId: regName, realm: { secondLevelDomain: "oraclecloud.com" } },
      authProvider: { key: "mock" },
      compartmentId: comp,
      tenancyId: cfgRow.tenancy_ocid,
      compute: {
        getInstance: async ({ instanceId }) => ({ instance: reg.instances.get(instanceId) }),
        listVnicAttachments: async ({ instanceId }) => {
          const inst = reg.instances.get(instanceId);
          return { items: inst ? [{ instanceId, vnicId: inst.vnicId, lifecycleState: "ATTACHED" }] : [] };
        },
      },
      identity: {
        listRegionSubscriptions: async () => ({ items: [...state.subscriptions] }),
        listRegions: async () => ({
          items: [
            { key: "SJC", name: "us-sanjose-1" },
            { key: "YNY", name: "ap-chuncheon-1" },
            { key: "KIX", name: "ap-osaka-1" },
          ],
        }),
      },
      vnet: {
        getVnic: async ({ vnicId }) => ({ vnic: reg.vnics.get(vnicId) }),
        getSubnet: async ({ subnetId }) => {
          const sub = reg.subnets.get(subnetId);
          if (!sub) { const e = new Error("not found"); e.statusCode = 404; throw e; }
          if (sub.lifecycleState === "TERMINATING") {
            if (sub._termPolls > 0) {
              reg.subnets.delete(subnetId);
              const e = new Error("not found"); e.statusCode = 404; throw e;
            }
            sub._termPolls = (sub._termPolls || 0) + 1;
          }
          return { subnet: sub };
        },
        getVcn: async ({ vcnId }) => ({ vcn: reg.vcns.get(vcnId) }),
        listVcns: async () => ({ items: [...reg.vcns.values()] }),
        createVcn: async ({ createVcnDetails }) => {
          state.createVcnCalls++;
          const id = nextId("vcn");
          const rtId = nextId("routetable");
          const slId = nextId("securitylist");
          const vcn = {
            id,
            compartmentId: createVcnDetails.compartmentId,
            displayName: createVcnDetails.displayName || "relay-vcn",
            cidrBlock: createVcnDetails.cidrBlock,
            ipv6CidrBlocks: createVcnDetails.isIpv6Enabled ? [`2603:c023:17:${(6900 + idSeq).toString(16)}::/56`] : [],
            defaultRouteTableId: rtId,
            defaultSecurityListId: slId,
            lifecycleState: "AVAILABLE",
          };
          reg.vcns.set(id, vcn);
          reg.routeTables.set(rtId, {
            id: rtId, compartmentId: createVcnDetails.compartmentId, vcnId: id, displayName: "Default RT", lifecycleState: "AVAILABLE", routeRules: [],
          });
          reg.securityLists.set(slId, {
            id: slId, compartmentId: createVcnDetails.compartmentId, vcnId: id, displayName: "Default SL",
            ingressSecurityRules: [],
            egressSecurityRules: [{ protocol: "all", destination: "0.0.0.0/0", destinationType: "CIDR_BLOCK", description: "default v4 egress" }],
          });
          return { vcn };
        },
        deleteVcn: async ({ vcnId }) => {
          const remainingSub = [...reg.subnets.values()].find((s) => s.vcnId === vcnId);
          if (remainingSub) {
            const e = new Error("Cannot delete VCN while it still has subnets");
            e.statusCode = 409;
            throw e;
          }
          state.deletedResources.push(vcnId);
          reg.vcns.delete(vcnId);
          return {};
        },
        createInternetGateway: async ({ createInternetGatewayDetails }) => {
          const id = nextId("internetgateway");
          const igw = { id, ...createInternetGatewayDetails, lifecycleState: "AVAILABLE" };
          reg.igws.set(id, igw);
          return { internetGateway: igw };
        },
        deleteInternetGateway: async ({ igId }) => {
          state.deletedResources.push(igId);
          reg.igws.delete(igId);
          return {};
        },
        createSubnet: async ({ createSubnetDetails }) => {
          if (state.failNextCreateSubnet) {
            state.failNextCreateSubnet = false;
            throw new Error("Transient subnet creation error");
          }
          const id = nextId("subnet");
          const subnet = { id, ...createSubnetDetails, lifecycleState: "AVAILABLE" };
          reg.subnets.set(id, subnet);
          return { subnet };
        },
        deleteSubnet: async ({ subnetId }) => {
          const sub = reg.subnets.get(subnetId);
          state.deletedResources.push(subnetId);
          if (state.asyncSubnetDelete && sub) {
            sub.lifecycleState = "TERMINATING";
            sub._termPolls = 0;
            return {};
          }
          reg.subnets.delete(subnetId);
          return {};
        },
        getRouteTable: async ({ rtId }) => ({ routeTable: reg.routeTables.get(rtId) }),
        updateRouteTable: async ({ rtId, updateRouteTableDetails }) => {
          if (state.failNextRouteUpdate) {
            state.failNextRouteUpdate = false;
            throw new Error("Transient route table failure");
          }
          const rt = reg.routeTables.get(rtId);
          rt.routeRules = [...updateRouteTableDetails.routeRules];
          return { routeTable: rt };
        },
        getSecurityList: async ({ securityListId }) => ({ securityList: reg.securityLists.get(securityListId) }),
        updateSecurityList: async ({ securityListId, updateSecurityListDetails }) => {
          const sl = reg.securityLists.get(securityListId);
          sl.ingressSecurityRules = [...updateSecurityListDetails.ingressSecurityRules];
          sl.egressSecurityRules = [...updateSecurityListDetails.egressSecurityRules];
          return { securityList: sl };
        },
        listDrgAttachments: async ({ compartmentId: cId, vcnId }) => {
          state.drgListCompartmentLog.push({ region: regName, compartmentId: cId, vcnId });
          const items = [...reg.drgAttachments.values()].filter(
            (a) => a.compartmentId === cId && (!vcnId || a.vcnId === vcnId) && a.lifecycleState !== "DETACHED"
          );
          return { items };
        },
        createDrg: async ({ createDrgDetails }) => {
          const id = nextId("drg");
          const drg = { id, ...createDrgDetails, lifecycleState: "PROVISIONING" };
          reg.drgs.set(id, drg);
          return { drg };
        },
        getDrg: async ({ drgId }) => {
          const drg = reg.drgs.get(drgId);
          if (drg && drg.lifecycleState === "PROVISIONING") drg.lifecycleState = "AVAILABLE";
          return { drg };
        },
        deleteDrg: async ({ drgId }) => {
          state.deletedResources.push(drgId);
          reg.drgs.delete(drgId);
          return {};
        },
        createDrgAttachment: async ({ createDrgAttachmentDetails }) => {
          const id = nextId("drgattachment");
          const att = { id, compartmentId: comp, ...createDrgAttachmentDetails, lifecycleState: "ATTACHED" };
          reg.drgAttachments.set(id, att);
          return { drgAttachment: att };
        },
        getDrgAttachment: async ({ drgAttachmentId }) => {
          const att = reg.drgAttachments.get(drgAttachmentId);
          if (!att) { const e = new Error("not found"); e.statusCode = 404; throw e; }
          return { drgAttachment: att };
        },
        deleteDrgAttachment: async ({ drgAttachmentId }) => {
          state.deletedResources.push(drgAttachmentId);
          reg.drgAttachments.delete(drgAttachmentId);
          return {};
        },
        listRemotePeeringConnections: async ({ drgId }) => ({
          items: [...reg.rpcs.values()].filter((r) => (!drgId || r.drgId === drgId) && r.lifecycleState !== "TERMINATED"),
        }),
        createRemotePeeringConnection: async ({ createRemotePeeringConnectionDetails }) => {
          const id = nextId("remotepeeringconnection");
          const rpc = { id, ...createRemotePeeringConnectionDetails, lifecycleState: "AVAILABLE", peeringStatus: "NEW", peerId: "", peerRegionName: "" };
          reg.rpcs.set(id, rpc);
          return { remotePeeringConnection: rpc };
        },
        getRemotePeeringConnection: async ({ remotePeeringConnectionId }) => {
          const rpc = reg.rpcs.get(remotePeeringConnectionId);
          if (!rpc) { const e = new Error("not found"); e.statusCode = 404; throw e; }
          if (rpc._stayNewOnce) {
            rpc._stayNewOnce = false;
            return { remotePeeringConnection: rpc };
          }
          if (rpc._flipPeeredAfterNew) {
            rpc._flipPeeredAfterNew = false;
            rpc.peeringStatus = "PEERED";
          } else if (rpc.peeringStatus === "PENDING") {
            rpc.peeringStatus = "PEERED";
          }
          return { remotePeeringConnection: rpc };
        },
        connectRemotePeeringConnections: async ({ remotePeeringConnectionId, connectRemotePeeringConnectionsDetails }) => {
          state.connectRpcCalls++;
          const rpc = reg.rpcs.get(remotePeeringConnectionId);
          if (state.rpcStuckNewOnce) {
            state.rpcStuckNewOnce = false;
            rpc.peeringStatus = "NEW";
            rpc._stayNewOnce = true;
            rpc._flipPeeredAfterNew = true;
          } else {
            rpc.peeringStatus = "PENDING";
          }
          rpc.peerId = connectRemotePeeringConnectionsDetails.peerId;
          rpc.peerRegionName = connectRemotePeeringConnectionsDetails.peerRegionName;
          const peerReg = state.regions[connectRemotePeeringConnectionsDetails.peerRegionName];
          const peerRpc = peerReg?.rpcs.get(connectRemotePeeringConnectionsDetails.peerId);
          if (peerRpc) {
            peerRpc.peeringStatus = "PEERED";
            peerRpc.peerId = rpc.id;
            peerRpc.peerRegionName = regName;
          }
          return {};
        },
        deleteRemotePeeringConnection: async ({ remotePeeringConnectionId }) => {
          state.deletedResources.push(remotePeeringConnectionId);
          reg.rpcs.delete(remotePeeringConnectionId);
          return {};
        },
      },
    };
  };

  return { state, mockCommon, clientsFor };
}

test("Cross-region NLB relay 5+4 state machine: cross-compartment DRG reuse, IPv6 egress, port convergence, lock/retry, multi-relay ref protection & CF DNS teardown", async () => {
  const db = createRelayD1();
  const cfgRow = {
    id: "cfg_relay1",
    name: "PAYG-Multi",
    tenancy_ocid: "ocid1.tenancy.oc1..root",
    region: "us-sanjose-1",
    compartment_id: "ocid1.compartment.oc1..sub",
    regions: JSON.stringify(["us-sanjose-1", "ap-chuncheon-1"]),
  };
  db.cfgs.set(cfgRow.id, cfgRow);
  db.sysCfg.set("dns.cf_token", "cf-token-xyz");

  const { state, mockCommon, clientsFor } = createStatefulMultiRegionMock(cfgRow);
  const app = createTestApp();
  let seq = 0;

  registerNetworkExt(app, {
    common: mockCommon,
    core: { models: { RouteRule: { DestinationType: { CidrBlock: "CIDR_BLOCK" } }, IngressSecurityRule: { SourceType: { CidrBlock: "CIDR_BLOCK" } }, EgressSecurityRule: { DestinationType: { CidrBlock: "CIDR_BLOCK" } } } },
    getCfg: async (_env, id) => db.cfgs.get(id) ?? null,
    clientsFor,
    resolveScope: (c, row, body) => ({
      region: (c.req.query("region") || body?.region || row.region || "").trim(),
      compartment: (c.req.query("compartment") || body?.compartment || "").trim() || undefined,
    }),
    badRequest: (msg) => new Response(JSON.stringify({ error: msg }), { status: 400 }),
    errorMessage: (e) => e?.message || String(e),
    traceFor: () => ({ publish() {}, async flush() {} }),
    runTraced: async (_t, fn) => fn(),
    listAll: async (fn) => (await fn(undefined)).items ?? [],
    firstSubnetIpv6Cidr: (b) => b ? `${b.split("::")[0]}::/64` : undefined,
    nowIso: () => `2026-11-29T14:00:${String(++seq).padStart(2, "0")}.000Z`,
    randomId: (p) => `${p}_${++seq}`,
    sysGet: async (_env, k) => db.sysCfg.get(k) ?? null,
    resolveZoneId: async () => "zone-abc",
    listDnsRecords: async (_t, _z, _p, _pp, type, name) => ({
      items: state.cfRecords.filter((r) => r.type === type && r.name === name),
    }),
    createDnsRecord: async (_t, _z, body) => {
      const rec = { id: `cfrec_${++seq}`, ...body };
      state.cfRecords.push(rec);
      return rec;
    },
    updateDnsRecord: async (_t, _z, id, body) => {
      const idx = state.cfRecords.findIndex((r) => r.id === id);
      const rec = { id, ...body };
      if (idx >= 0) state.cfRecords[idx] = rec;
      return rec;
    },
    deleteDnsRecord: async (_t, zoneId, recordId) => {
      state.cfDeletedRecords.push({ zoneId, recordId });
      state.cfRecords = state.cfRecords.filter((r) => r.id !== recordId);
      return true;
    },
  });

  const env = { DB: db };

  // Validation guards: same region, IN_PROGRESS region, healthPort = 0
  let res = await app.request("/api/cfgs/cfg_relay1/relays", {
    method: "POST",
    body: { name: "bad-same", regionA: "us-sanjose-1", regionB: "us-sanjose-1", instanceBId: "ocid1.instance.oc1..binst1", healthPort: 443 },
  }, env);
  assert.equal(res.status, 400);

  res = await app.request("/api/cfgs/cfg_relay1/relays", {
    method: "POST",
    body: { name: "bad-inprog", regionA: "ap-osaka-1", regionB: "us-sanjose-1", instanceBId: "ocid1.instance.oc1..binst1", healthPort: 443 },
  }, env);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /开通中|READY/);

  // Create Relay #1 (dual-stack IPv6, port 0)
  res = await app.request("/api/cfgs/cfg_relay1/relays", {
    method: "POST",
    body: {
      name: "kr-to-sjc-1",
      regionA: "ap-chuncheon-1",
      regionB: "us-sanjose-1",
      instanceBId: "ocid1.instance.oc1..binst1",
      enableIpv6: true,
      listenPort: 0,
      healthPort: 443,
      failOpen: true,
      protocol: "TCP_AND_UDP",
    },
  }, env);
  assert.equal(res.status, 200);
  const relay1 = (await res.json()).item;
  assert.equal(relay1.phase, "prep_net");

  // Concurrency lock test: simulate active lock -> returns locked: true
  db.relays.get(relay1.id).locked_until = Date.now() + 60000;
  const lockedRes = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}/step`, { method: "POST" }, env);
  assert.equal((await lockedRes.json()).locked, true);
  db.relays.get(relay1.id).locked_until = null;

  // Inject transient failure during routes_sec to test fail + /retry resume
  state.failNextRouteUpdate = true;
  let item1 = relay1;
  let hitFailure = false;
  for (let i = 0; i < 16; i++) {
    const stepRes = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}/step`, { method: "POST" }, env);
    const body = await stepRes.json();
    item1 = body.item;
    if (item1.status === "failed") {
      hitFailure = true;
      assert.equal(item1.failedPhase, "routes_sec");
      const retryRes = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}/retry`, { method: "POST" }, env);
      assert.equal(retryRes.status, 200);
      continue;
    }
    if (body.done) break;
  }
  assert.equal(hitFailure, true);
  assert.equal(item1.status, "active");
  assert.ok(item1.nlbPublicIpv4.startsWith("129.154.1."));
  assert.ok(item1.nlbPublicIpv6.startsWith("2603:c023:"));

  // Verify Fix #5: B-side DRG lookup used VCN root compartmentId and reused existing B DRG
  assert.ok(state.drgListCompartmentLog.some((x) => x.region === "us-sanjose-1" && x.compartmentId === cfgRow.tenancy_ocid));
  assert.equal(item1.state.b.drgId, "ocid1.drg.oc1..bexisting");
  assert.equal(item1.state.b.drgOwned, false);
  assert.equal(item1.state.a.vcnCidr, "10.1.0.0/16");
  assert.equal(item1.state.a.vcnOwned, true);

  // Verify Fix #2: both A and B security lists received tagged IPv6 egress rules
  const slA1 = state.regions["ap-chuncheon-1"].securityLists.get(item1.state.a.securityListId);
  const slB = state.regions["us-sanjose-1"].securityLists.get("ocid1.securitylist.oc1..bsl1");
  assert.ok(slA1.egressSecurityRules.some((r) => r.destination === "::/0" && r.description.includes(item1.state.ruleTag)));
  assert.ok(slB.egressSecurityRules.some((r) => r.destination === item1.state.a.vcnIpv6Cidr && r.description.includes(item1.state.ruleTag)));

  // Verify /refresh returns live status
  const refRes = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}/refresh`, { method: "POST" }, env);
  assert.equal(refRes.status, 200);
  const refData = await refRes.json();
  assert.equal(refData.live.rpcPeeringStatus, "PEERED");
  assert.equal(refData.live.health.status, "OK");

  // Update healthPort in-place on active dual-stack relay (must reject 0 and sequence bs-v4 + bs-v6 without 409 Conflict)
  const badHcRes = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}/health-port`, {
    method: "POST",
    body: { healthPort: 0 },
  }, env);
  assert.equal(badHcRes.status, 400);

  const okHcRes = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}/health-port`, {
    method: "POST",
    body: { healthPort: 22 },
  }, env);
  assert.equal(okHcRes.status, 200);
  const okHcBody = await okHcRes.json();
  assert.equal(okHcBody.item.config.healthPort, 22);
  const nlb1Cloud = state.regions["ap-chuncheon-1"].nlbs.get(item1.state.a.nlbId);
  assert.equal(nlb1Cloud.backendSets["bs-v4"].healthChecker.port, 22);
  assert.equal(nlb1Cloud.backendSets["bs-v6"].healthChecker.port, 22);

  // Rotate entry NLB IP in-place (replaces blocked NLB ephemeral IP without touching VCN/DRG/RPC)
  const oldNlbId = item1.state.a.nlbId;
  const oldPubIpv4 = item1.nlbPublicIpv4;
  const oldVcnId = item1.state.a.vcnId;
  const vcnCallsBeforeRotate = state.createVcnCalls;
  const rotRes = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}/rotate-ip`, { method: "POST" }, env);
  assert.equal(rotRes.status, 200);
  let rotItem = (await rotRes.json()).item;
  assert.equal(rotItem.status, "provisioning");
  assert.equal(rotItem.phase, "nlb_rotate");
  for (let i = 0; i < 10; i++) {
    const sRes = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}/step`, { method: "POST" }, env);
    const sBody = await sRes.json();
    rotItem = sBody.item;
    if (sBody.done) break;
  }
  assert.equal(rotItem.status, "active");
  assert.equal(rotItem.state.a.vcnId, oldVcnId, "VCN must be preserved during NLB IP rotation");
  assert.equal(state.createVcnCalls, vcnCallsBeforeRotate, "must NOT create a new VCN during IP rotation");
  assert.ok(state.deletedResources.includes(oldNlbId), "old NLB must be deleted during IP rotation");
  assert.notEqual(rotItem.state.a.nlbId, oldNlbId, "new NLB OCID must be created");
  assert.notEqual(rotItem.nlbPublicIpv4, oldPubIpv4, "new public IPv4 must be assigned");
  item1 = rotItem;

  // Bind Cloudflare DNS on Relay #1 (creates A + AAAA)
  const dnsRes = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}/dns`, {
    method: "POST",
    body: { record: "kr.example.com", proxied: false },
  }, env);
  assert.equal(dnsRes.status, 200);
  const dnsData = await dnsRes.json();
  assert.equal(dnsData.dns.recordIds.length, 2);
  assert.equal(dnsData.dns.createdByRelay, true);

  // Create Relay #2 in same region pair (IPv4 only, specific port 443 -> verify port convergence & 10.2.0.0/16)
  const res2 = await app.request("/api/cfgs/cfg_relay1/relays", {
    method: "POST",
    body: {
      name: "kr-to-sjc-2",
      regionA: "ap-chuncheon-1",
      regionB: "us-sanjose-1",
      instanceBId: "ocid1.instance.oc1..binst2",
      enableIpv6: false,
      listenPort: 443,
      healthPort: 443,
      failOpen: true,
      protocol: "TCP_AND_UDP",
    },
  }, env);
  assert.equal(res2.status, 200);
  let item2 = (await res2.json()).item;
  for (let i = 0; i < 14; i++) {
    const stepRes = await app.request(`/api/cfgs/cfg_relay1/relays/${item2.id}/step`, { method: "POST" }, env);
    const body = await stepRes.json();
    item2 = body.item;
    if (body.done) break;
  }
  assert.equal(item2.status, "active");
  assert.equal(item2.state.a.vcnCidr, "10.2.0.0/16");
  const slA2 = state.regions["ap-chuncheon-1"].securityLists.get(item2.state.a.securityListId);
  assert.equal(slA2.ingressSecurityRules.some((r) => r.protocol === "all"), false);
  assert.ok(slA2.ingressSecurityRules.some((r) => r.protocol === "6" && r.tcpOptions?.destinationPortRange?.min === 443));
  assert.ok(slA2.ingressSecurityRules.some((r) => r.protocol === "17" && r.udpOptions?.destinationPortRange?.min === 443));

  // Cannot DELETE an active relay directly
  const badDel = await app.request(`/api/cfgs/cfg_relay1/relays/${item2.id}`, { method: "DELETE" }, env);
  assert.equal(badDel.status, 400);

  // Teardown Relay #1 with deleteDns = true
  const tdRes = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}/teardown`, {
    method: "POST",
    body: { deleteDns: true },
  }, env);
  assert.equal(tdRes.status, 200);
  for (let i = 0; i < 12; i++) {
    const stepRes = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}/step`, { method: "POST" }, env);
    const body = await stepRes.json();
    item1 = body.item;
    if (body.done) break;
  }
  assert.equal(item1.status, "deleted", `teardown failed at ${item1.failedPhase}: ${item1.lastError}`);
  assert.equal(state.cfDeletedRecords.length, 2);
  // Relay #1's own NLB, RPCs, A DRG, A VCN are deleted
  assert.ok(state.deletedResources.includes(item1.state.a.nlbId));
  assert.ok(state.deletedResources.includes(item1.state.a.vcnId));
  // Shared B DRG, user rules, and Relay #2 rules/resources are untouched!
  assert.equal(state.deletedResources.includes("ocid1.drg.oc1..bexisting"), false);
  assert.equal(state.deletedResources.includes("ocid1.drgattachment.oc1..bexistingatt"), false);
  const rtBAfter = state.regions["us-sanjose-1"].routeTables.get("ocid1.routetable.oc1..brt1");
  assert.ok(rtBAfter.routeRules.some((r) => r.description === "user default"));
  assert.equal(rtBAfter.routeRules.some((r) => (r.description || "").includes(item1.state.ruleTag)), false);
  assert.ok(rtBAfter.routeRules.some((r) => (r.description || "").includes(item2.state.ruleTag)));
  const slBAfter = state.regions["us-sanjose-1"].securityLists.get("ocid1.securitylist.oc1..bsl1");
  assert.ok(slBAfter.ingressSecurityRules.some((r) => r.description === "user ssh"));
  assert.equal(slBAfter.egressSecurityRules.some((r) => (r.description || "").includes(item1.state.ruleTag)), false);

  // Now DELETE local record for Relay #1 succeeds
  const okDel = await app.request(`/api/cfgs/cfg_relay1/relays/${relay1.id}`, { method: "DELETE" }, env);
  assert.equal(okDel.status, 200);
});

test("Review regressions: prep_net partial failure, rpc NEW guard, lock 409, shared B-DRG ownership inheritance, async a_net_del wait & DNS createdByRelay/warning", async () => {
  const db = createRelayD1();
  const cfgRow = {
    id: "cfg_reg1",
    name: "PAYG-Reg",
    tenancy_ocid: "ocid1.tenancy.oc1..root",
    region: "us-sanjose-1",
    compartment_id: "ocid1.compartment.oc1..sub",
    regions: JSON.stringify(["us-sanjose-1", "ap-chuncheon-1"]),
  };
  db.cfgs.set(cfgRow.id, cfgRow);
  db.sysCfg.set("dns.cf_token", "cf-token-reg");

  const { state, mockCommon, clientsFor } = createStatefulMultiRegionMock(cfgRow);
  // Remove pre-existing B DRG so Relay #1 creates B DRG (drgOwned=true) and Relay #2 inherits it
  state.regions["us-sanjose-1"].drgs.clear();
  state.regions["us-sanjose-1"].drgAttachments.clear();
  state.failNextCreateSubnet = true;
  state.rpcStuckNewOnce = true;
  state.asyncSubnetDelete = true;
  let failDnsDeleteOnce = true;

  let transientAuthFlakeCount = 0;
  const wrappedClientsFor = async (envArg, rowArg, regArg, compArg) => {
    const base = await clientsFor(envArg, rowArg, regArg, compArg);
    if (regArg === "ap-chuncheon-1" && transientAuthFlakeCount > 0) {
      const origCreateDrgAtt = base.vnet.createDrgAttachment.bind(base.vnet);
      return {
        ...base,
        vnet: {
          ...base.vnet,
          async createDrgAttachment(req) {
            if (transientAuthFlakeCount > 0) {
              transientAuthFlakeCount--;
              const err = new Error("401 (401, NotAuthenticated, false) Error happened calling the auth service service (opc-request-id: TEST)");
              err.statusCode = 401;
              throw err;
            }
            return origCreateDrgAtt(req);
          },
        },
      };
    }
    return base;
  };

  const app = createTestApp();
  let seq = 0;
  registerNetworkExt(app, {
    common: mockCommon,
    core: { models: { RouteRule: { DestinationType: { CidrBlock: "CIDR_BLOCK" } }, IngressSecurityRule: { SourceType: { CidrBlock: "CIDR_BLOCK" } }, EgressSecurityRule: { DestinationType: { CidrBlock: "CIDR_BLOCK" } } } },
    getCfg: async (_env, id) => db.cfgs.get(id) ?? null,
    clientsFor: wrappedClientsFor,
    resolveScope: (c, row, body) => ({
      region: (c.req.query("region") || body?.region || row.region || "").trim(),
      compartment: (c.req.query("compartment") || body?.compartment || "").trim() || undefined,
    }),
    badRequest: (msg) => new Response(JSON.stringify({ error: msg }), { status: 400 }),
    errorMessage: (e) => e?.message || String(e),
    traceFor: () => ({ publish() {}, async flush() {} }),
    runTraced: async (_t, fn) => fn(),
    listAll: async (fn) => (await fn(undefined)).items ?? [],
    firstSubnetIpv6Cidr: (b) => b ? `${b.split("::")[0]}::/64` : undefined,
    nowIso: () => "2026-11-29T14:00:00.000Z",
    randomId: (p) => `${p}_reg_${++seq}`,
    sysGet: async (_env, k) => db.sysCfg.get(k) ?? null,
    resolveZoneId: async () => "zone-reg",
    listDnsRecords: async (_t, _z, _p, _pp, type, name) => ({
      items: state.cfRecords.filter((r) => r.type === type && r.name.toLowerCase() === name.toLowerCase()),
    }),
    createDnsRecord: async (_t, _z, body) => {
      const rec = { id: `cfreg_${++seq}`, ...body };
      state.cfRecords.push(rec);
      return rec;
    },
    updateDnsRecord: async (_t, _z, id, body) => {
      const idx = state.cfRecords.findIndex((r) => r.id === id);
      if (idx >= 0) state.cfRecords[idx] = { id, ...body };
      return { id, ...body };
    },
    deleteDnsRecord: async (_t, _z, id) => {
      if (failDnsDeleteOnce) {
        failDnsDeleteOnce = false;
        throw new Error("CF API Token expired");
      }
      state.cfDeletedRecords.push(id);
      return true;
    },
  });

  const env = { DB: db };
  const stepToEnd = async (id, max = 20) => {
    let item = null;
    for (let i = 0; i < max; i++) {
      const res = await app.request(`/api/cfgs/cfg_reg1/relays/${id}/step`, { method: "POST" }, env);
      const body = await res.json();
      item = body.item;
      if (body.done) return item;
    }
    return item;
  };

  // 1) Relay #1: prep_net fails on createSubnet -> vcnId & igwId MUST be persisted, DELETE blocked, retry reuses VCN without duplicating
  const r1Create = await app.request("/api/cfgs/cfg_reg1/relays", {
    method: "POST",
    body: { name: "r1", regionA: "ap-chuncheon-1", regionB: "us-sanjose-1", instanceBId: "ocid1.instance.oc1..binst1", healthPort: 443 },
  }, env);
  const r1Id = (await r1Create.json()).item.id;
  const r1Failed = await stepToEnd(r1Id, 3);
  assert.equal(r1Failed.status, "failed");
  assert.ok(r1Failed.state.a.vcnId, "VCN ID must be persisted even when createSubnet fails");
  assert.ok(r1Failed.state.a.igwId, "IGW ID must be persisted even when createSubnet fails");
  assert.equal(state.createVcnCalls, 1);

  const blockedDel = await app.request(`/api/cfgs/cfg_reg1/relays/${r1Id}`, { method: "DELETE" }, env);
  assert.equal(blockedDel.status, 400);

  // Lock contention guard: while locked_until > Date.now(), /retry and /teardown MUST return 409, and /dns rejects non-active
  const rawR1 = db.relays.get(r1Id);
  rawR1.locked_until = Date.now() + 30000;
  assert.equal((await app.request(`/api/cfgs/cfg_reg1/relays/${r1Id}/retry`, { method: "POST" }, env)).status, 409);
  assert.equal((await app.request(`/api/cfgs/cfg_reg1/relays/${r1Id}/teardown`, { method: "POST", body: {} }, env)).status, 409);
  rawR1.locked_until = null;
  assert.equal((await app.request(`/api/cfgs/cfg_reg1/relays/${r1Id}/dns`, { method: "POST", body: { record: "a.example.com" } }, env)).status, 400);

  // Resume Relay #1 (with 2 transient OCI 401 auth-service blips on A-region DRG attach) -> auto-retries without failing, reuses SAME VCN & connects RPC once
  transientAuthFlakeCount = 2;
  assert.equal((await app.request(`/api/cfgs/cfg_reg1/relays/${r1Id}/retry`, { method: "POST" }, env)).status, 200);
  const r1Active = await stepToEnd(r1Id, 25);
  assert.equal(r1Active.status, "active", `unexpected status after transient 401 blips: ${r1Active.lastError}`);
  assert.equal(transientAuthFlakeCount, 0, "transient 401 blips must have been encountered and auto-retried");
  assert.equal(r1Active.state.transientRetries, 0, "transientRetries counter must reset to 0 upon step success");
  assert.equal(state.createVcnCalls, 1, "retry must NOT create a duplicate A-region VCN");
  assert.equal(state.connectRpcCalls, 1, "rpc_peer must NOT call connectRemotePeeringConnections twice when NEW lags");
  assert.equal(r1Active.state.b.drgOwned, true);
  const sharedBDrgId = r1Active.state.b.drgId;

  // 2) DNS bind with trailing dot, then re-bind same host (toggle proxied) -> createdByRelay MUST stay true!
  const dns1 = await app.request(`/api/cfgs/cfg_reg1/relays/${r1Id}/dns`, {
    method: "POST",
    body: { record: "edge.example.com.", proxied: false },
  }, env);
  assert.equal(dns1.status, 200);
  const dns1Data = await dns1.json();
  assert.equal(dns1Data.dns.record, "edge.example.com");
  assert.equal(dns1Data.dns.createdByRelay, true);

  const dns2 = await app.request(`/api/cfgs/cfg_reg1/relays/${r1Id}/dns`, {
    method: "POST",
    body: { record: "edge.example.com", proxied: true },
  }, env);
  assert.equal(dns2.status, 200);
  assert.equal((await dns2.json()).dns.createdByRelay, true, "updating a relay-created DNS record must keep createdByRelay=true");

  // 3) Relay #2 reuses wizard-created B DRG and inherits drgOwned=true
  const r2Create = await app.request("/api/cfgs/cfg_reg1/relays", {
    method: "POST",
    body: { name: "r2", regionA: "ap-chuncheon-1", regionB: "us-sanjose-1", instanceBId: "ocid1.instance.oc1..binst2", healthPort: 443 },
  }, env);
  const r2Id = (await r2Create.json()).item.id;
  const r2Active = await stepToEnd(r2Id, 20);
  assert.equal(r2Active.status, "active");
  assert.equal(r2Active.state.b.drgId, sharedBDrgId);
  assert.equal(r2Active.state.b.drgOwned, true, "Relay #2 must inherit drgOwned from wizard-created Relay #1 B DRG");

  // 4) Tear down Relay #1 FIRST (with deleteDns=true where DNS delete fails once, and async subnet delete)
  assert.equal((await app.request(`/api/cfgs/cfg_reg1/relays/${r1Id}/teardown`, { method: "POST", body: { deleteDns: true } }, env)).status, 200);
  const r1Deleted = await stepToEnd(r1Id, 20);
  assert.equal(r1Deleted.status, "deleted", `teardown failed: ${r1Deleted.lastError}`);
  assert.ok(state.deletedResources.includes(r1Active.state.a.vcnId), "async a_net_del must wait for TERMINATING subnet and delete VCN cleanly");
  assert.match(r1Deleted.lastMessage, /DNS 清理失败.*CF API Token expired/, "DNS cleanup failure must surface in final lastMessage");
  assert.equal(state.deletedResources.includes(sharedBDrgId), false, "shared B DRG must stay alive while Relay #2 is active");

  // 5) Tear down Relay #2 SECOND (last remaining relay) -> shared wizard-created B DRG IS now deleted!
  assert.equal((await app.request(`/api/cfgs/cfg_reg1/relays/${r2Id}/teardown`, { method: "POST", body: {} }, env)).status, 200);
  const r2Deleted = await stepToEnd(r2Id, 20);
  assert.equal(r2Deleted.status, "deleted");
  assert.ok(state.deletedResources.includes(sharedBDrgId), "last relay tearing down must clean up inherited wizard-created B DRG");
  assert.ok(state.deletedResources.includes(r2Active.state.a.vcnId));
});

test("Frontend 4-tab network suite, 401 auth handling, a11y/CSS tokens, and README IAM docs satisfy contract", () => {
  const cfgDetail = fs.readFileSync("web-dist/assets/CfgDetailView-Dlm4x8bL.js", "utf8");
  assert.match(cfgDetail, /\{name:"cfgNetwork",label:"网络与组网"\}/);

  const netView = fs.readFileSync("web-dist/assets/NetworkView-B5MET1oN.js", "utf8");
  for (const token of [
    'id: "base"',
    'id: "drg"',
    'id: "nlb"',
    'id: "relay"',
    'role: "tablist"',
    '"aria-selected"',
    'role: "tabpanel"',
    "scrollIntoView",
    "RouteTablesCard",
    "DrgRpcPanel",
    "NlbPanel",
    "RelayPanel",
    "openSecList",
    "onDeleteSubnet",
    "onDeleteVcn",
  ]) {
    assert.ok(netView.includes(token), `NetworkView missing expected token: ${token}`);
  }

  const netApi = fs.readFileSync("web-dist/assets/network-api.js", "utf8");
  assert.match(netApi, /res\.status === 401/);
  assert.match(netApi, /clearToken\(\)/);
  assert.match(netApi, /location\.replace\("\/login\?expired=1"\)/);
  assert.ok(netApi.includes('autocorrect: "off"'));
  assert.ok(netApi.includes("export async function copyText"));
  assert.equal(netApi.includes("cfStatus"), false, "unused cfStatus should be removed");

  const netExt = fs.readFileSync("dist/network-ext.js", "utf8");
  assert.equal(netExt.includes("isValidIpAddress"), false, "unused isValidIpAddress should be removed");
  assert.equal(netExt.includes("addedRoutes"), false, "unused state.addedRoutes should be removed");

  const relayPanel = fs.readFileSync("web-dist/assets/network-relay-panel.js", "utf8");
  for (const token of [
    "ID_INPUT_ATTRS",
    "copyText",
    "pollGen",
    "resetScope()",
    "refreshCfgRegions",
    "confirmRegion",
    'r.status === "READY"',
    "aria-current",
    "deleteDns",
    "onUnmounted",
  ]) {
    assert.ok(relayPanel.includes(token), `network-relay-panel.js missing expected token: ${token}`);
  }

  const themeCss = fs.readFileSync("web-dist/assets/theme-system.css", "utf8");
  assert.match(themeCss, /\.net-subtabs\s*\{[\s\S]*overflow-x:\s*auto/);
  assert.match(themeCss, /\.net-subtab\[aria-selected="true"\]::after\s*\{[\s\S]*border-block-end:/);
  assert.doesNotMatch(themeCss, /!important/);

  const readme = fs.readFileSync("README.md", "utf8");
  assert.ok(readme.includes("Allow group <你的组名> to manage network-load-balancers in tenancy"));
  assert.ok(readme.includes("oci-nlb.js"));
  assert.ok(readme.includes("network-ext.js"));
});

test("NetworkView mounts inside real Vue 3 runtime and renders non-empty tabpanel across all 4 sub-tabs and scope switches", async () => {
  let docRef = null;
  class MiniNode {
    constructor(nodeType, name = "") {
      this.nodeType = nodeType;
      this.tagName = name.toUpperCase();
      this.ownerDocument = docRef;
      this.nodeValue = "";
      this.parentNode = null;
      this.childNodes = [];
      this.attrs = {};
      this.listeners = new Map();
      this.style = {};
      this.dataset = {};
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.multiple = false;
      this.selectedIndex = -1;
      const self = this;
      this.classList = {
        _set() {
          return new Set(String(self.className || "").split(/\s+/).filter(Boolean));
        },
        add(...cls) {
          const s = this._set();
          cls.forEach((c) => c && s.add(c));
          self.className = [...s].join(" ");
        },
        remove(...cls) {
          const s = this._set();
          cls.forEach((c) => s.delete(c));
          self.className = [...s].join(" ");
        },
        toggle(c, force) {
          const s = this._set();
          const add = force === undefined ? !s.has(c) : !!force;
          if (add) s.add(c);
          else s.delete(c);
          self.className = [...s].join(" ");
          return add;
        },
        contains(c) {
          return this._set().has(c);
        },
      };
    }
    get className() {
      return this.attrs.class || "";
    }
    set className(v) {
      this.attrs.class = String(v ?? "");
    }
    get id() {
      return this.attrs.id || "";
    }
    set id(v) {
      this.attrs.id = String(v ?? "");
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] || null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] || null : null;
    }
    get options() {
      return this.childNodes.filter((c) => c.nodeType === 1 && c.tagName === "OPTION");
    }
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue;
      if (this.nodeType === 8) return "";
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v !== "" && v !== null && v !== undefined) {
        const t = new MiniNode(3, "#text");
        t.nodeValue = String(v);
        this.appendChild(t);
      }
    }
    insertBefore(node, anchor = null) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      if (!anchor) {
        this.childNodes.push(node);
      } else {
        const idx = this.childNodes.indexOf(anchor);
        if (idx >= 0) this.childNodes.splice(idx, 0, node);
        else this.childNodes.push(node);
      }
      return node;
    }
    appendChild(node) {
      return this.insertBefore(node, null);
    }
    removeChild(node) {
      const idx = this.childNodes.indexOf(node);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        node.parentNode = null;
      }
      return node;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === "value") this.value = String(v);
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    hasAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k);
    }
    removeAttribute(k) {
      delete this.attrs[k];
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(evt) {
      const e = {
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
        ...evt,
      };
      for (const fn of [...(this.listeners.get(e.type) || [])]) fn(e);
      return true;
    }
    click() {
      this.dispatchEvent({ type: "click", button: 0 });
    }
    focus() {}
    scrollIntoView() {}
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
    }
    cloneNode() {
      return new MiniNode(this.nodeType, this.tagName);
    }
    matches(sel) {
      if (this.nodeType !== 1) return false;
      if (sel.startsWith("#")) return this.id === sel.slice(1);
      const tagAttrMatch = sel.match(/^([a-zA-Z0-9_-]+)?\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
      if (tagAttrMatch) {
        const [, tag, k, val] = tagAttrMatch;
        if (tag && this.tagName !== tag.toUpperCase()) return false;
        return val === undefined ? this.hasAttribute(k) : this.getAttribute(k) === val;
      }
      return this.tagName === sel.toUpperCase();
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 1) {
            if (c.matches(sel)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const savedGlobals = {};
  const globalKeys = ["window", "document", "localStorage", "location", "history", "navigator", "CustomEvent", "Element", "SVGElement", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "fetch"];
  for (const k of globalKeys) savedGlobals[k] = Object.getOwnPropertyDescriptor(globalThis, k);

  const storage = new Map([["oci_mini_token", "test-jwt-token"]]);
  const docEl = new MiniNode(1, "html");
  const headEl = new MiniNode(1, "head");
  const bodyEl = new MiniNode(1, "body");
  const appEl = new MiniNode(1, "div");
  appEl.id = "app";
  bodyEl.appendChild(appEl);
  docEl.appendChild(headEl);
  docEl.appendChild(bodyEl);
  const origHeadInsert = headEl.insertBefore.bind(headEl);
  headEl.insertBefore = (node, anchor = null) => {
    const res = origHeadInsert(node, anchor);
    if (node.tagName === "LINK") queueMicrotask(() => node.dispatchEvent({ type: "load" }));
    return res;
  };

  const loc = {
    href: "https://oci.wwxw.de/cfgs/cfg_test/network",
    origin: "https://oci.wwxw.de",
    protocol: "https:",
    host: "oci.wwxw.de",
    hostname: "oci.wwxw.de",
    port: "",
    pathname: "/cfgs/cfg_test/network",
    search: "",
    hash: "",
    assign() {},
    replace() {},
  };

  const updateLoc = (url) => {
    const u = new URL(url, loc.origin);
    loc.href = u.href;
    loc.pathname = u.pathname;
    loc.search = u.search;
    loc.hash = u.hash;
  };

  const doc = {
    nodeType: 9,
    documentElement: docEl,
    head: headEl,
    body: bodyEl,
    activeElement: bodyEl,
    createElement: (tag) => new MiniNode(1, tag),
    createElementNS: (_ns, tag) => new MiniNode(1, tag),
    createTextNode: (txt) => {
      const n = new MiniNode(3, "#text");
      n.nodeValue = String(txt ?? "");
      return n;
    },
    createComment: (txt) => {
      const n = new MiniNode(8, "#comment");
      n.nodeValue = String(txt ?? "");
      return n;
    },
    getElementsByTagName: (tag) => docEl.querySelectorAll(tag),
    querySelector: (sel) => docEl.querySelector(sel),
    querySelectorAll: (sel) => docEl.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };
  docRef = doc;
  for (const n of [docEl, headEl, bodyEl, appEl]) n.ownerDocument = doc;

  const win = {
    document: doc,
    location: loc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    history: {
      state: {},
      length: 1,
      pushState(_st, _t, url) {
        if (url) updateLoc(url);
      },
      replaceState(_st, _t, url) {
        if (url) updateLoc(url);
      },
      go() {},
    },
    navigator: { userAgent: "node-test", clipboard: { writeText: async () => {} } },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    getComputedStyle: () => ({ transitionDuration: "0s", animationDuration: "0s" }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    CustomEvent: class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    MutationObserver: class { observe() {} disconnect() {} },
  };

  const apiCalls = [];
  const mockFetch = async (input) => {
    const u = new URL(String(input), "https://oci.wwxw.de");
    const p = u.pathname + u.search;
    apiCalls.push(p);
    const jsonRes = (obj) => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => obj,
      text: async () => JSON.stringify(obj),
    });
    if (u.pathname === "/api/meta") return jsonRes({ version: "1.0.0" });
    if (u.pathname === "/api/cfgs/cfg_test") {
      return jsonRes({
        item: {
          id: "cfg_test",
          name: "伦敦测试号",
          region: "uk-london-1",
          regions: ["uk-london-1", "ap-chuncheon-1"],
          tenancyOcid: "ocid1.tenancy.oc1..root",
          compartmentId: "ocid1.tenancy.oc1..root",
          status: "active",
        },
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/regions") {
      return jsonRes({ items: ["uk-london-1", "ap-chuncheon-1"], cached: true });
    }
    if (u.pathname === "/api/cfgs/cfg_test/compartments") {
      return jsonRes({
        defaultId: "ocid1.tenancy.oc1..root",
        items: [{ id: "ocid1.tenancy.oc1..root", name: "根区间", path: "根区间", isRoot: true }],
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/network") {
      const reg = u.searchParams.get("region") || "uk-london-1";
      return jsonRes({
        vcns: [{ id: "ocid1.vcn.1", name: `vcn-${reg}`, state: "AVAILABLE", cidr: "10.0.0.0/16", ipv6: "", subnetCount: 1 }],
        subnets: [{ id: "ocid1.subnet.1", name: `subnet-${reg}`, state: "AVAILABLE", cidr: "10.0.0.0/24", vcnName: `vcn-${reg}`, prohibitInternetIngress: false }],
        securityLists: [{ id: "ocid1.seclist.1", name: "sl-default", vcnName: `vcn-${reg}`, ingressCount: 2, egressCount: 1 }],
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/route-tables") {
      return jsonRes({
        routeTables: [{ id: "ocid1.routetable.1", name: "rt-default", vcnId: "ocid1.vcn.1", vcnName: "vcn-uk-london-1", rules: [] }],
        targets: [],
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/drgs") {
      return jsonRes({
        drgs: [{ id: "ocid1.drg.1", name: "drg-demo", state: "AVAILABLE" }],
        attachments: [],
        rpcs: [{ id: "ocid1.remotepeeringconnection.1", name: "rpc-demo", drgId: "ocid1.drg.1", drgName: "drg-demo", peeringStatus: "PEERED", peerRegionName: "ap-chuncheon-1" }],
        vcns: [{ id: "ocid1.vcn.1", name: "vcn-uk-london-1", cidr: "10.0.0.0/16" }],
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/nlbs") {
      return jsonRes({
        items: [{ id: "ocid1.networkloadbalancer.1", name: "nlb-demo", state: "ACTIVE", isPrivate: false, listenerCount: 1, backendSetCount: 1, publicIpv4: "152.67.10.20", privateIpv4: "10.99.0.5" }],
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/relays") {
      return jsonRes({
        items: [
          {
            id: "rel_1",
            name: "kr-to-lon",
            status: "active",
            phase: "done",
            regionA: "ap-chuncheon-1",
            regionB: "uk-london-1",
            instanceBId: "ocid1.instance.1",
            instanceBName: "lon-vm",
            nlbPublicIpv4: "158.180.1.2",
            nlbPublicIpv6: "",
            config: { protocol: "TCP_AND_UDP", listenPort: 0, healthPort: 4543, enableIpv6: false },
            live: { rpcPeeringStatus: "PEERED", nlbState: "ACTIVE", health: { status: "CRITICAL" } },
            state: { a: { vcnCidr: "10.200.0.0/16" }, b: { privateIpv4: "10.0.0.8" } },
            lastMessage: "就绪",
          },
          {
            id: "rel_del",
            name: "old-relay",
            status: "deleted",
            phase: "deleted",
            regionA: "ap-chuncheon-1",
            regionB: "uk-london-1",
            instanceBId: "ocid1.instance.1",
            instanceBName: "lon-vm",
            nlbPublicIpv4: "",
            nlbPublicIpv6: "",
            config: { protocol: "TCP_AND_UDP", listenPort: 0, enableIpv6: false },
            state: { a: {}, b: { privateIpv4: "10.0.0.8" } },
            lastMessage: "跨区中转链路与向导新建资源已安全拆除完毕",
          },
        ],
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/relays/rel_1/rotate-ip") {
      return jsonRes({
        item: {
          id: "rel_1",
          name: "kr-to-lon",
          status: "provisioning",
          phase: "nlb_rotate",
          regionA: "ap-chuncheon-1",
          regionB: "uk-london-1",
          instanceBId: "ocid1.instance.1",
          instanceBName: "lon-vm",
          nlbPublicIpv4: "",
          nlbPublicIpv6: "",
          config: { protocol: "TCP_AND_UDP", listenPort: 0, healthPort: 22, enableIpv6: false },
          live: null,
          state: { a: { vcnCidr: "10.200.0.0/16" }, b: { privateIpv4: "10.0.0.8" } },
          lastMessage: "正在释放当前入口 NLB…",
        },
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/relays/rel_1/step") {
      return jsonRes({
        done: false,
        waitMs: 7500,
        item: {
          id: "rel_1",
          name: "kr-to-lon",
          status: "provisioning",
          phase: "nlb_rotate",
          regionA: "ap-chuncheon-1",
          regionB: "uk-london-1",
          instanceBId: "ocid1.instance.1",
          instanceBName: "lon-vm",
          nlbPublicIpv4: "",
          nlbPublicIpv6: "",
          config: { protocol: "TCP_AND_UDP", listenPort: 0, healthPort: 22, enableIpv6: false },
          live: null,
          state: { a: { vcnCidr: "10.200.0.0/16" }, b: { privateIpv4: "10.0.0.8" } },
          lastMessage: "等待新区域 IAM 同步退避重试…",
        },
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/relays/rel_1/health-port") {
      return jsonRes({
        item: {
          id: "rel_1",
          name: "kr-to-lon",
          status: "active",
          phase: "active",
          regionA: "ap-chuncheon-1",
          regionB: "uk-london-1",
          instanceBId: "ocid1.instance.1",
          instanceBName: "lon-vm",
          nlbPublicIpv4: "158.180.1.2",
          nlbPublicIpv6: "",
          config: { protocol: "TCP_AND_UDP", listenPort: 0, healthPort: 22, enableIpv6: false },
          live: { rpcPeeringStatus: "PEERED", nlbState: "ACTIVE", health: { status: "UNKNOWN" } },
          state: { a: { vcnCidr: "10.200.0.0/16" }, b: { privateIpv4: "10.0.0.8" } },
          lastMessage: "已将入口 NLB 健康检查更新为 TCP 22",
        },
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/region-subscriptions") {
      return jsonRes({
        item: { regionName: "ap-osaka-1", regionKey: "KIX", status: "IN_PROGRESS", isHomeRegion: false },
        homeRegion: "uk-london-1",
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/region-catalog") {
      return jsonRes({
        homeRegion: "uk-london-1",
        totalSubscribed: 2,
        readyCount: 2,
        subscribed: [
          { regionName: "uk-london-1", status: "READY", isHomeRegion: true },
          { regionName: "ap-chuncheon-1", status: "READY", isHomeRegion: false },
        ],
        available: [
          { regionName: "af-casablanca-1", regionKey: "LEJ" },
          { regionName: "ap-osaka-1", regionKey: "KIX" },
          { regionName: "us-sanjose-1", regionKey: "SJC" },
        ],
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/security-lists/ocid1.seclist.1") {
      return jsonRes({
        item: {
          id: "ocid1.seclist.1",
          name: "sl-default",
          ingress: [{ protocolLabel: "TCP", portRange: "22", target: "0.0.0.0/0", description: "ssh" }],
          egress: [],
        },
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/nlbs/ocid1.networkloadbalancer.1") {
      return jsonRes({
        item: {
          id: "ocid1.networkloadbalancer.1",
          name: "nlb-demo",
          state: "ACTIVE",
          health: { status: "OK" },
          listeners: { ls1: { protocol: "TCP_AND_UDP", port: 0, ipVersion: "IPV4", defaultBackendSetName: "bs1" } },
          backendSets: { bs1: { isPreserveSource: false, isFailOpen: true, backends: [{ name: "bk1", ipAddress: "10.0.0.8", port: 0 }] } },
        },
      });
    }
    if (u.pathname === "/api/cfgs/cfg_test/instances") {
      return jsonRes({
        items: [{ id: "ocid1.instance.1", displayName: "lon-vm", state: "RUNNING", privateIps: ["10.0.0.8"], ipv6Addresses: ["2603:c020::2"] }],
      });
    }
    return jsonRes({});
  };

  Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, "localStorage", { value: win.localStorage, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: loc, configurable: true, writable: true });
  Object.defineProperty(globalThis, "history", { value: win.history, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: win.navigator, configurable: true, writable: true });
  Object.defineProperty(globalThis, "CustomEvent", { value: win.CustomEvent, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Element", { value: MiniNode, configurable: true, writable: true });
  Object.defineProperty(globalThis, "SVGElement", { value: MiniNode, configurable: true, writable: true });
  Object.defineProperty(globalThis, "MutationObserver", { value: win.MutationObserver, configurable: true, writable: true });
  Object.defineProperty(globalThis, "requestAnimationFrame", { value: win.requestAnimationFrame, configurable: true, writable: true });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { value: win.cancelAnimationFrame, configurable: true, writable: true });
  Object.defineProperty(globalThis, "getComputedStyle", { value: win.getComputedStyle, configurable: true, writable: true });
  Object.defineProperty(globalThis, "fetch", { value: mockFetch, configurable: true, writable: true });

  const flush = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  const origSetTimeout = globalThis.setTimeout;
  const scheduledDelays = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    const n = Number(ms);
    if (Number.isFinite(n)) scheduledDelays.push(n);
    const handle = origSetTimeout(fn, ms, ...args);
    if (n >= 3000) handle?.unref?.();
    return handle;
  };

  try {
    await import("../web-dist/assets/index-DwZEqr4A.js");
    await flush(12);

    // 1) Base tab must render VCN, Subnet, RouteTablesCard, and SecurityList inside role="tabpanel"
    const panelBase = docEl.querySelector('[role="tabpanel"]');
    assert.ok(panelBase, "role=tabpanel must exist");
    assert.ok(panelBase.childNodes.length > 0, "base tabpanel must NOT have 0 childNodes");
    assert.match(panelBase.textContent, /虚拟云网络（VCN）/);
    assert.match(panelBase.textContent, /vcn-uk-london-1/);
    assert.match(panelBase.textContent, /路由表（Route Tables）/);
    assert.match(panelBase.textContent, /rt-default/);
    assert.match(panelBase.textContent, /sl-default/);

    // Open RouteTable dialog and SecurityList dialog on Base tab
    docEl.querySelector('[aria-label="管理规则 rt-default"]').click();
    await flush(4);
    assert.match(bodyEl.textContent, /添加 CIDR 路由规则/);
    docEl.querySelector('[aria-label="管理规则 sl-default"]').click();
    await flush(6);
    assert.match(bodyEl.textContent, /添加入站规则/);

    // 2) Switch to DRG tab -> triggers /drgs API and renders DRG & RPC items
    docEl.querySelector("#net-tab-drg").click();
    await flush(8);
    assert.ok(apiCalls.some((u) => u.startsWith("/api/cfgs/cfg_test/drgs")), "clicking DRG tab must fetch /drgs");
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /drg-demo/);
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /rpc-demo/);

    // 3) Switch to NLB tab -> triggers /nlbs API, renders NLB item, and opens Detail + Create dialogs
    docEl.querySelector("#net-tab-nlb").click();
    await flush(8);
    assert.ok(apiCalls.some((u) => u.startsWith("/api/cfgs/cfg_test/nlbs")), "clicking NLB tab must fetch /nlbs");
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /nlb-demo/);
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /152\.67\.10\.20/);
    docEl.querySelector('[aria-label="查看详情与健康 nlb-demo"]').click();
    await flush(6);
    assert.match(bodyEl.textContent, /总体健康：OK/);

    // 4) Switch to Relay tab -> triggers /relays + /region-catalog, renders relay topology & opens DNS/Teardown dialogs
    docEl.querySelector("#net-tab-relay").click();
    await flush(8);
    assert.ok(apiCalls.some((u) => u.startsWith("/api/cfgs/cfg_test/relays")), "clicking Relay tab must fetch /relays");
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /费用与延迟提示/);
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /kr-to-lon/);
    // Deleted relay must render TEARDOWN_STEPS (清理A区专网), NOT PROVISION_STEPS (创建入口NLB)
    const delSteps = docEl.querySelector('ol[aria-label="old-relay 执行进度"]');
    assert.ok(delSteps, "deleted relay step bar must exist");
    assert.match(delSteps.textContent, /清理A区专网/);
    assert.doesNotMatch(delSteps.textContent, /创建入口NLB/);

    // Wizard: default regionA must pick non-home subscribed region (ap-chuncheon-1) and regionB must pick home region (uk-london-1);
    // switching regionA to uk-london-1 must auto-swap regionB and update untouched relay name to london-to-chuncheon
    const newRelayBtn = docEl.querySelectorAll("button").find((b) => b.textContent.includes("新建跨区中转"));
    newRelayBtn.click();
    await flush(6);
    const wizardDialog = bodyEl.querySelector('div[aria-label="新建同账号跨区 NLB 中转"]');
    assert.ok(wizardDialog, "wizard dialog must open");
    const wizSelects = wizardDialog.querySelectorAll("select");
    const nameField = wizardDialog.querySelector('input[placeholder="chuncheon-to-sanjose"]');
    assert.equal(wizSelects[0].value, "ap-chuncheon-1", "wizard must default regionA to non-home region");
    assert.equal(wizSelects[1].value, "uk-london-1", "wizard must default regionB to home region");
    assert.equal(nameField.value, "chuncheon-to-london");
    wizSelects[0].value = "uk-london-1";
    wizSelects[0].dispatchEvent({ type: "change" });
    await flush(4);
    assert.equal(wizSelects[1].value, "ap-chuncheon-1", "regionB must auto-swap when regionA picks previous regionB");
    assert.equal(nameField.value, "london-to-chuncheon", "untouched relay name must auto-update when regionA/regionB change");
    const wizardNumberInputs = wizardDialog.querySelectorAll('input[type="number"]');
    assert.equal(String(wizardNumberInputs[1]?.value), "22", "wizard TCP healthPort must default to 22 (SSH)");
    assert.match(wizardDialog.textContent, /fail2ban/, "wizard must warn about fail2ban banning NLB private IP when using port 22");
    wizardDialog.querySelector('button[aria-label="关闭"]').click();
    await flush(2);

    // Active relay card must clarify OCI Public NLB does not answer ICMP ping & require tcping on firewall-allowed TCP port
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /不响应 ICMP/);
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /tcping/);
    // CRITICAL health relay card must display actionable warning & allow updating healthPort in-place
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /首次健康检查通过前不会转发/);
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /fail2ban/);
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /同时监听 IPv6/);
    const editHcBtn = docEl.querySelector('[aria-label="修改健康检查端口 kr-to-lon"]');
    assert.ok(editHcBtn, "edit healthPort button must exist on active relay");
    editHcBtn.click();
    await flush(4);
    const hcDialog = bodyEl.querySelector('div[aria-label="修改健康检查端口 · kr-to-lon"]');
    assert.ok(hcDialog, "update healthPort dialog must open");
    assert.match(hcDialog.textContent, /fail2ban/, "healthPort update dialog must warn about fail2ban on SSH 22");
    const hcInput = hcDialog.querySelector('input[type="number"]');
    assert.ok(hcInput, "healthPort number input must exist");
    hcInput.value = "22";
    hcInput.dispatchEvent({ type: "input" });
    await flush(2);
    const hcForm = hcDialog.querySelector("form");
    hcForm.dispatchEvent({ type: "submit" });
    await flush(6);
    assert.ok(apiCalls.includes("/api/cfgs/cfg_test/relays/rel_1/health-port"), "submitting healthPort dialog must POST /health-port");

    docEl.querySelector('[aria-label="绑定 CF DNS kr-to-lon"]').click();
    await flush(4);
    assert.match(bodyEl.textContent, /完整域名记录/);
    docEl.querySelector('[aria-label="一键拆除 kr-to-lon"]').click();
    await flush(4);
    assert.match(bodyEl.textContent, /将被逆序清理的本链路独享资源/);
    for (const closeBtn of bodyEl.querySelectorAll('button[aria-label="关闭"]')) closeBtn.click();
    await flush(2);

    // Rotate IP button must exist on active relay, POST /rotate-ip upon confirmation, and honor server waitMs > 3000 without clamping to 3000ms
    const rotateBtn = docEl.querySelector('[aria-label="更换入口 IP kr-to-lon"]');
    assert.ok(rotateBtn, "rotate entry IP button must exist on active relay");
    const stepCallsBeforeRotate = apiCalls.filter((u) => u.endsWith("/step")).length;
    rotateBtn.click();
    await flush(4);
    const confirmRotateBtn = bodyEl.querySelectorAll("button").find((b) => b.textContent.includes("确认更换 IP"));
    assert.ok(confirmRotateBtn, "confirm rotate IP modal button must appear");
    confirmRotateBtn.click();
    await flush(6);
    assert.ok(apiCalls.includes("/api/cfgs/cfg_test/relays/rel_1/rotate-ip"), "confirming rotate IP must POST /rotate-ip");
    // Wait for the initial 300ms scheduleNextStep to call /step and schedule the 7500ms server backoff
    await new Promise((r) => origSetTimeout(r, 380));
    await flush(4);
    assert.ok(apiCalls.filter((u) => u.endsWith("/step")).length > stepCallsBeforeRotate, "provisioning relay must trigger /step polling");
    assert.ok(scheduledDelays.includes(7500), `scheduleNextStep must respect server waitMs (7500ms) instead of clamping to 3000ms; got ${JSON.stringify(scheduledDelays.slice(-8))}`);

    // Open Region Subscription dialog -> shows Chinese region annotations, semantic <search>, and supports Chinese filtering
    const regMgrBtn = docEl.querySelectorAll("button").find((b) => b.textContent.includes("管理/订阅区域"));
    assert.ok(regMgrBtn, "region manager button must exist");
    regMgrBtn.click();
    await flush(6);
    assert.match(bodyEl.textContent, /英国 · 伦敦/);
    assert.match(bodyEl.textContent, /主区域/);
    assert.match(bodyEl.textContent, /已就绪/);
    assert.match(bodyEl.textContent, /摩洛哥 · 卡萨布兰卡/);
    assert.match(bodyEl.textContent, /日本 · 大阪/);
    assert.match(bodyEl.textContent, /美国西部 · 圣何塞/);
    const searchWrap = bodyEl.querySelector("search");
    assert.ok(searchWrap, "region filter must be wrapped in semantic <search> element");
    const regInput = searchWrap.querySelector('input[type="search"]') || searchWrap.querySelector("input");
    assert.ok(regInput, "region search input must exist");
    regInput.value = "大阪";
    regInput.dispatchEvent({ type: "input" });
    await flush(4);
    assert.match(bodyEl.textContent, /ap-osaka-1/);
    assert.doesNotMatch(bodyEl.textContent, /af-casablanca-1/);

    // Subscribe ap-osaka-1 while GET /region-catalog lags behind OCI eventual consistency:
    // UI must optimistically show ap-osaka-1 as 开通中 and MUST NOT immediately call ?refresh=1 to clobber D1
    const subOsakaBtn = bodyEl.querySelector('[aria-label="订阅区域 日本 · 大阪 ap-osaka-1"]');
    assert.ok(subOsakaBtn, "subscribe button for ap-osaka-1 must exist");
    subOsakaBtn.click();
    await flush(4);
    const confirmInput = bodyEl.querySelector('input[name="confirmRegion"]');
    assert.ok(confirmInput, "confirmRegion input must appear after clicking subscribe");
    confirmInput.value = "ap-osaka-1";
    confirmInput.dispatchEvent({ type: "input" });
    await flush(2);
    const confirmForm = bodyEl.querySelector("form.danger-confirm-box") || bodyEl.querySelectorAll("form").find((f) => f.textContent.includes("永久订阅"));
    assert.ok(confirmForm, "danger confirm form must exist");
    confirmForm.dispatchEvent({ type: "submit" });
    await flush(8);
    assert.ok(apiCalls.includes("/api/cfgs/cfg_test/region-subscriptions"), "must POST /region-subscriptions");
    assert.equal(apiCalls.includes("/api/cfgs/cfg_test/regions?refresh=1"), false, "must NOT immediately call ?refresh=1 while OCI subscription list lags");
    assert.match(bodyEl.textContent, /开通中 \(IN_PROGRESS\)/, "must optimistically display IN_PROGRESS subscription even when region-catalog lags");
    regInput.value = "";
    regInput.dispatchEvent({ type: "input" });
    await flush(2);
    assert.equal(bodyEl.querySelector('[aria-label="订阅区域 日本 · 大阪 ap-osaka-1"]'), null, "subscribed region must be removed from available list");

    // Close open dialogs cleanly before tearing down DOM globals so catalog poll timer is cancelled
    for (const closeBtn of bodyEl.querySelectorAll('button[aria-label="关闭"]')) closeBtn.click();
    await flush(2);

    // 5) Change region while on Relay tab, then return to Base tab -> Base tab must reload new region's VCN
    const regionSelect = docEl.querySelector('[title="区域（Region）"]');
    assert.ok(regionSelect, "region select in CfgDetailView must exist");
    regionSelect.value = "ap-chuncheon-1";
    regionSelect.dispatchEvent({ type: "change" });
    await flush(6);
    docEl.querySelector("#net-tab-base").click();
    await flush(8);
    assert.match(docEl.querySelector('[role="tabpanel"]').textContent, /vcn-ap-chuncheon-1/);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    for (const k of ["fetch", "localStorage", "location", "history"]) {
      if (savedGlobals[k]) Object.defineProperty(globalThis, k, savedGlobals[k]);
      else delete globalThis[k];
    }
  }
});
