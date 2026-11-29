import { U as getToken, B as clearToken, t as toast } from "./index-DwZEqr4A.js";

export const ID_INPUT_ATTRS = { autocorrect: "off", autocapitalize: "none", spellcheck: false };

export const OCI_REGION_ZH = {
  "af-casablanca-1": "摩洛哥 · 卡萨布兰卡",
  "af-johannesburg-1": "南非 · 约翰内斯堡",
  "ap-batam-1": "印尼 · 巴淡岛",
  "ap-chuncheon-1": "韩国 · 春川",
  "ap-delhi-1": "印度 · 德里",
  "ap-hyderabad-1": "印度 · 海得拉巴",
  "ap-kulai-1": "马来西亚 · 古来",
  "ap-kulai-2": "马来西亚 · 古来",
  "ap-melbourne-1": "澳大利亚 · 墨尔本",
  "ap-mumbai-1": "印度 · 孟买",
  "ap-osaka-1": "日本 · 大阪",
  "ap-seoul-1": "韩国 · 首尔",
  "ap-singapore-1": "新加坡",
  "ap-singapore-2": "新加坡 · 二区",
  "ap-suwon-1": "韩国 · 水原",
  "ap-sydney-1": "澳大利亚 · 悉尼",
  "ap-tokyo-1": "日本 · 东京",
  "ca-montreal-1": "加拿大 · 蒙特利尔",
  "ca-toronto-1": "加拿大 · 多伦多",
  "eu-amsterdam-1": "荷兰 · 阿姆斯特丹",
  "eu-frankfurt-1": "德国 · 法兰克福",
  "eu-jovanovac-1": "塞尔维亚 · 约瓦诺瓦茨",
  "eu-madrid-1": "西班牙 · 马德里",
  "eu-madrid-3": "西班牙 · 马德里三区",
  "eu-marseille-1": "法国 · 马赛",
  "eu-milan-1": "意大利 · 米兰",
  "eu-paris-1": "法国 · 巴黎",
  "eu-stockholm-1": "瑞典 · 斯德哥尔摩",
  "eu-turin-1": "意大利 · 都灵",
  "eu-zurich-1": "瑞士 · 苏黎世",
  "il-jerusalem-1": "以色列 · 耶路撒冷",
  "me-abudhabi-1": "阿联酋 · 阿布扎比",
  "me-dubai-1": "阿联酋 · 迪拜",
  "me-jeddah-1": "沙特 · 吉达",
  "me-riyadh-1": "沙特 · 利雅得",
  "mx-monterrey-1": "墨西哥 · 蒙特雷",
  "mx-queretaro-1": "墨西哥 · 克雷塔罗",
  "sa-bogota-1": "哥伦比亚 · 波哥大",
  "sa-santiago-1": "智利 · 圣地亚哥",
  "sa-saopaulo-1": "巴西 · 圣保罗",
  "sa-valparaiso-1": "智利 · 瓦尔帕莱索",
  "sa-vinhedo-1": "巴西 · 维涅杜",
  "uk-cardiff-1": "英国 · 卡迪夫",
  "uk-london-1": "英国 · 伦敦",
  "us-abilene-1": "美国南部 · 阿比林",
  "us-ashburn-1": "美国东部 · 阿什本",
  "us-boardman-1": "美国西北部 · 博德曼",
  "us-chicago-1": "美国中西部 · 芝加哥",
  "us-dallas-1": "美国南部 · 达拉斯",
  "us-desmoines-1": "美国中部 · 得梅因",
  "us-phoenix-1": "美国西部 · 凤凰城",
  "us-saltlake-2": "美国西部 · 盐湖城",
  "us-sanjose-1": "美国西部 · 圣何塞",
  "us-shawnee-1": "美国中部 · 肖尼",
};

const REGION_AREA_PREFIX_ZH = {
  af: "非洲",
  ap: "亚太",
  ca: "加拿大",
  eu: "欧洲",
  il: "以色列",
  me: "中东",
  mx: "墨西哥",
  sa: "南美",
  uk: "英国",
  us: "美国",
};

export function regionZhName(regionId) {
  const id = String(regionId || "").trim();
  if (!id) return "";
  if (OCI_REGION_ZH[id]) return OCI_REGION_ZH[id];
  const prefix = id.split("-")[0]?.toLowerCase() || "";
  return REGION_AREA_PREFIX_ZH[prefix] ? `${REGION_AREA_PREFIX_ZH[prefix]}区域` : "";
}

export function formatRegionText(regionId, regionKey = "") {
  const id = String(regionId || "").trim();
  if (!id) return "-";
  const zh = regionZhName(id);
  const code = regionKey ? `${id} (${regionKey})` : id;
  return zh ? `${zh} · ${code}` : code;
}

export async function copyText(val, label) {
  if (!val) return;
  try {
    await navigator.clipboard.writeText(val);
    toast(`已复制 ${label}`, "success");
  } catch {
    toast("复制失败，请手动复制", "error");
  }
}

function buildScopeQuery(region, compartment, extra = {}) {
  const qs = new URLSearchParams();
  if (region) qs.set("region", region);
  if (compartment) qs.set("compartment", compartment);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? `?${s}` : "";
}

async function extFetch(path, { method = "GET", body } = {}) {
  let token = "";
  try {
    token = getToken() || "";
  } catch {
    token = "";
  }
  const headers = {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };
  const res = await fetch(`/api${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (res.status === 401) {
    try {
      clearToken();
    } catch {}
    if (typeof location !== "undefined" && !location.pathname.startsWith("/login")) {
      location.replace("/login?expired=1");
    }
  }
  if (!res.ok) {
    throw new Error(data?.error || `请求失败（HTTP ${res.status}）`);
  }
  return data;
}

export const networkApi = {
  // 路由表
  routeTables: (cfgId, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/route-tables${buildScopeQuery(region, compartment)}`),
  addRouteRule: (cfgId, rtId, body, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/route-tables/${rtId}/rules${buildScopeQuery(region, compartment)}`, { method: "POST", body }),
  removeRouteRule: (cfgId, rtId, index, region, compartment, extra = {}) =>
    extFetch(`/cfgs/${cfgId}/route-tables/${rtId}/rules${buildScopeQuery(region, compartment, { index, ...extra })}`, { method: "DELETE" }),

  // DRG & RPC
  drgs: (cfgId, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/drgs${buildScopeQuery(region, compartment)}`),
  createDrg: (cfgId, body, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/drgs${buildScopeQuery(region, compartment)}`, { method: "POST", body }),
  deleteDrg: (cfgId, drgId, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/drgs/${drgId}${buildScopeQuery(region, compartment)}`, { method: "DELETE" }),
  createDrgAttachment: (cfgId, body, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/drg-attachments${buildScopeQuery(region, compartment)}`, { method: "POST", body }),
  deleteDrgAttachment: (cfgId, attId, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/drg-attachments/${attId}${buildScopeQuery(region, compartment)}`, { method: "DELETE" }),
  createRpc: (cfgId, body, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/rpcs${buildScopeQuery(region, compartment)}`, { method: "POST", body }),
  deleteRpc: (cfgId, rpcId, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/rpcs/${rpcId}${buildScopeQuery(region, compartment)}`, { method: "DELETE" }),
  connectRpc: (cfgId, rpcId, body, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/rpcs/${rpcId}/connect${buildScopeQuery(region, compartment)}`, { method: "POST", body }),

  // 通用 NLB（4 接口）
  nlbs: (cfgId, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/nlbs${buildScopeQuery(region, compartment)}`),
  nlbDetail: (cfgId, nlbId, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/nlbs/${nlbId}${buildScopeQuery(region, compartment)}`),
  createNlb: (cfgId, body, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/nlbs${buildScopeQuery(region, compartment)}`, { method: "POST", body }),
  deleteNlb: (cfgId, nlbId, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/nlbs/${nlbId}${buildScopeQuery(region, compartment)}`, { method: "DELETE" }),

  // 区域目录与订阅
  regionCatalog: (cfgId) => extFetch(`/cfgs/${cfgId}/region-catalog`),
  refreshCfgRegions: (cfgId) => extFetch(`/cfgs/${cfgId}/regions?refresh=1`),
  subscribeRegion: (cfgId, body) => extFetch(`/cfgs/${cfgId}/region-subscriptions`, { method: "POST", body }),

  // 跨区中转状态机
  relays: (cfgId) => extFetch(`/cfgs/${cfgId}/relays`),
  createRelay: (cfgId, body) => extFetch(`/cfgs/${cfgId}/relays`, { method: "POST", body }),
  stepRelay: (cfgId, relayId) => extFetch(`/cfgs/${cfgId}/relays/${relayId}/step`, { method: "POST" }),
  retryRelay: (cfgId, relayId) => extFetch(`/cfgs/${cfgId}/relays/${relayId}/retry`, { method: "POST" }),
  refreshRelay: (cfgId, relayId) => extFetch(`/cfgs/${cfgId}/relays/${relayId}/refresh`, { method: "POST" }),
  rotateRelayIp: (cfgId, relayId) => extFetch(`/cfgs/${cfgId}/relays/${relayId}/rotate-ip`, { method: "POST" }),
  updateRelayHealthPort: (cfgId, relayId, body) => extFetch(`/cfgs/${cfgId}/relays/${relayId}/health-port`, { method: "POST", body }),
  bindRelayDns: (cfgId, relayId, body) => extFetch(`/cfgs/${cfgId}/relays/${relayId}/dns`, { method: "POST", body }),
  teardownRelay: (cfgId, relayId, body) => extFetch(`/cfgs/${cfgId}/relays/${relayId}/teardown`, { method: "POST", body }),
  deleteRelay: (cfgId, relayId) => extFetch(`/cfgs/${cfgId}/relays/${relayId}`, { method: "DELETE" }),

  // 复用既有接口拉取目标区实例与子网
  instancesInRegion: (cfgId, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/instances${buildScopeQuery(region, compartment)}`),
  networkInRegion: (cfgId, region, compartment) =>
    extFetch(`/cfgs/${cfgId}/network${buildScopeQuery(region, compartment)}`),
};
