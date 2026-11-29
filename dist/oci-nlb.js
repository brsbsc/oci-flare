// OCI Flare —— 轻量零依赖 OCI Network Load Balancer (20200501) REST 客户端与 CIDR 纯函数

export const NLB_ENDPOINT_TEMPLATE = "https://network-load-balancer-api.{region}.oci.{secondLevelDomain}";
const NLB_SERVICE_NAME = "network-load-balancer-api";

export function parseIpv4(addr) {
  if (typeof addr !== "string") return null;
  const parts = addr.trim().split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    if (p.length > 1 && p.startsWith("0")) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    num = ((num << 8) | n) >>> 0;
  }
  return num >>> 0;
}

export function parseIpv4Cidr(cidr) {
  if (typeof cidr !== "string") return null;
  const trimmed = cidr.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || trimmed.indexOf("/", slash + 1) !== -1) return null;
  const ipStr = trimmed.slice(0, slash);
  const prefixStr = trimmed.slice(slash + 1);
  if (!/^\d{1,2}$/.test(prefixStr)) return null;
  const prefix = Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
  const ipInt = parseIpv4(ipStr);
  if (ipInt === null) return null;
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  const start = (ipInt & mask) >>> 0;
  const hostMask = (~mask) >>> 0;
  const end = (start | hostMask) >>> 0;
  return { ipInt, mask, start, end, prefix };
}

export function cidrsOverlap(a, b) {
  const pa = typeof a === "string" ? parseIpv4Cidr(a) : a;
  const pb = typeof b === "string" ? parseIpv4Cidr(b) : b;
  if (!pa || !pb) return false;
  return pa.start <= pb.end && pb.start <= pa.end;
}

export function isValidIpv4Cidr(cidr) {
  return parseIpv4Cidr(cidr) !== null;
}

export function isValidIpv6Address(addr) {
  if (typeof addr !== "string") return false;
  const s = addr.trim();
  if (!s || !s.includes(":")) return false;
  const dbl = s.split("::");
  if (dbl.length > 2) return false;
  const left = dbl[0] ? dbl[0].split(":") : [];
  const right = dbl.length === 2 && dbl[1] ? dbl[1].split(":") : [];
  const isHexGroup = (g) => /^[0-9a-fA-F]{1,4}$/.test(g);
  if (!left.every(isHexGroup) || !right.every(isHexGroup)) return false;
  if (dbl.length === 1) return left.length === 8;
  return left.length + right.length < 8;
}

export function isValidIpv6Cidr(cidr) {
  if (typeof cidr !== "string") return false;
  const trimmed = cidr.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || trimmed.indexOf("/", slash + 1) !== -1) return false;
  const ipStr = trimmed.slice(0, slash);
  const prefixStr = trimmed.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return false;
  return isValidIpv6Address(ipStr);
}

export function isValidAnyCidr(cidr) {
  return isValidIpv4Cidr(cidr) || isValidIpv6Cidr(cidr);
}

export function pickAvailableRelayCidrs(existingCidrs = []) {
  const parsedExisting = (Array.isArray(existingCidrs) ? existingCidrs : [])
    .map((c) => parseIpv4Cidr(c))
    .filter(Boolean);
  for (let i = 1; i <= 250; i++) {
    const vcnCidr = `10.${i}.0.0/16`;
    const candidate = parseIpv4Cidr(vcnCidr);
    if (!parsedExisting.some((ex) => cidrsOverlap(candidate, ex))) {
      return { vcnCidr, subnetCidr: `10.${i}.0.0/24` };
    }
  }
  throw new Error("无法为入口区域分配不冲突的可用网段（10.1.0.0/16 - 10.250.0.0/16 均存在冲突）");
}

export function extractNlbIps(nlb) {
  const list = Array.isArray(nlb?.ipAddresses) ? nlb.ipAddresses : [];
  let publicIpv4 = "";
  let privateIpv4 = "";
  let publicIpv6 = "";
  const allIps = list
    .filter((x) => x && typeof x.ipAddress === "string" && x.ipAddress)
    .map((x) => {
      const ipVersion = (x.ipVersion || (x.ipAddress.includes(":") ? "IPV6" : "IPV4")).toUpperCase();
      const isPublic = !!x.isPublic;
      if (ipVersion === "IPV6") {
        if (isPublic && !publicIpv6) publicIpv6 = x.ipAddress;
      } else {
        if (isPublic && !publicIpv4) publicIpv4 = x.ipAddress;
        if (!isPublic && !privateIpv4) privateIpv4 = x.ipAddress;
      }
      return { ipAddress: x.ipAddress, isPublic, ipVersion };
    });
  return { publicIpv4, privateIpv4, publicIpv6, allIps };
}

function resolveNlbEndpoint(clients, common) {
  const region = clients?.region;
  const regionId = typeof region === "string" ? region : (region?.regionId || "");
  if (common?.EndpointBuilder?.createEndpointFromRegion && region && typeof region === "object") {
    try {
      const ep = common.EndpointBuilder.createEndpointFromRegion(
        NLB_ENDPOINT_TEMPLATE,
        region,
        NLB_SERVICE_NAME
      );
      if (ep) return ep.replace(/\/+$/, "");
    } catch {
      // fallback below
    }
  }
  if (!regionId) throw new Error("缺少 NLB 目标区域信息");
  return `https://${NLB_SERVICE_NAME}.${regionId}.oci.oraclecloud.com`;
}

async function parseErrorResponse(res) {
  const text = await res.text().catch(() => "");
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const code = String(json?.code || res.status || "Error");
  const message = String(json?.message || text || `NLB API HTTP ${res.status}`);
  const err = new Error(message);
  err.statusCode = res.status;
  err.serviceError = { code, message };
  return err;
}

export function createNlbClient(clients, common) {
  if (!clients?.authProvider) throw new Error("缺少 OCI 认证提供器（authProvider）");
  if (!common?.composeRequest || !common?.FetchHttpClient || !common?.DefaultRequestSigner) {
    throw new Error("缺少 oci-common 签名组件");
  }
  const baseEndpoint = resolveNlbEndpoint(clients, common);
  const signer = new common.DefaultRequestSigner(clients.authProvider);
  const httpClient = new common.FetchHttpClient(signer);

  async function sendJson({ method, path, pathParams = {}, queryParams = {}, body, opcRetryToken }) {
    const headerParams = { Accept: "application/json" };
    let bodyContent;
    if (body !== undefined) {
      headerParams["Content-Type"] = "application/json";
      bodyContent = JSON.stringify(body);
    }
    if (opcRetryToken) {
      headerParams["opc-retry-token"] = opcRetryToken;
    }
    const req = await common.composeRequest({
      baseEndpoint,
      defaultHeaders: {},
      path,
      method,
      pathParams,
      queryParams,
      headerParams,
      bodyContent,
    });
    const res = await httpClient.send(req);
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const opcRequestId = res.headers?.get?.("opc-request-id") || undefined;
    const opcWorkRequestId = res.headers?.get?.("opc-work-request-id") || undefined;
    const opcNextPage = res.headers?.get?.("opc-next-page") || undefined;
    const text = res.status === 204 ? "" : await res.text().catch(() => "");
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = {};
      }
    }
    return { data, opcRequestId, opcWorkRequestId, opcNextPage };
  }

  return {
    endpoint: baseEndpoint,
    async listNetworkLoadBalancers({ compartmentId, lifecycleState, page, limit } = {}) {
      const { data, opcNextPage, opcRequestId } = await sendJson({
        method: "GET",
        path: "/20200501/networkLoadBalancers",
        queryParams: { compartmentId, lifecycleState, page, limit },
      });
      const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
      return { items, opcNextPage, opcRequestId };
    },
    async getNetworkLoadBalancer({ networkLoadBalancerId } = {}) {
      const { data, opcRequestId } = await sendJson({
        method: "GET",
        path: "/20200501/networkLoadBalancers/{networkLoadBalancerId}",
        pathParams: { "{networkLoadBalancerId}": networkLoadBalancerId },
      });
      return { networkLoadBalancer: data, opcRequestId };
    },
    async createNetworkLoadBalancer({ createNetworkLoadBalancerDetails, opcRetryToken } = {}) {
      const { data, opcWorkRequestId, opcRequestId } = await sendJson({
        method: "POST",
        path: "/20200501/networkLoadBalancers",
        body: createNetworkLoadBalancerDetails,
        opcRetryToken,
      });
      return { networkLoadBalancer: data, opcWorkRequestId, opcRequestId };
    },
    async deleteNetworkLoadBalancer({ networkLoadBalancerId } = {}) {
      const { opcWorkRequestId, opcRequestId } = await sendJson({
        method: "DELETE",
        path: "/20200501/networkLoadBalancers/{networkLoadBalancerId}",
        pathParams: { "{networkLoadBalancerId}": networkLoadBalancerId },
      });
      return { opcWorkRequestId, opcRequestId };
    },
    async getNetworkLoadBalancerHealth({ networkLoadBalancerId } = {}) {
      const { data, opcRequestId } = await sendJson({
        method: "GET",
        path: "/20200501/networkLoadBalancers/{networkLoadBalancerId}/health",
        pathParams: { "{networkLoadBalancerId}": networkLoadBalancerId },
      });
      return { networkLoadBalancerHealth: data, opcRequestId };
    },
    async updateHealthChecker({ networkLoadBalancerId, backendSetName, updateHealthCheckerDetails } = {}) {
      const { data, opcWorkRequestId, opcRequestId } = await sendJson({
        method: "PUT",
        path: "/20200501/networkLoadBalancers/{networkLoadBalancerId}/backendSets/{backendSetName}/healthChecker",
        pathParams: {
          "{networkLoadBalancerId}": networkLoadBalancerId,
          "{backendSetName}": backendSetName,
        },
        body: updateHealthCheckerDetails,
      });
      return { healthChecker: data, opcWorkRequestId, opcRequestId };
    },
  };
}
