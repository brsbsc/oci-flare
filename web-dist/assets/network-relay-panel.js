import {
  p as createIcon,
  d as defineComponent,
  r as ref,
  L as reactive,
  J as computed,
  q as watch,
  o as onMounted,
  S as onUnmounted,
  b as h,
  u as unref,
  D as resolveComponent,
  t as toast,
  N as confirm,
  V as AlertTriangleIcon,
} from "./index-DwZEqr4A.js";
import { _ as UiBadge } from "./UiBadge.vue_vue_type_script_setup_true_lang-BnzI1Z_L.js";
import { _ as UiButton } from "./UiButton.vue_vue_type_script_setup_true_lang-B6_iRLwp.js";
import { _ as UiDialog } from "./UiDialog.vue_vue_type_script_setup_true_lang-BGya80so.js";
import { _ as UiField } from "./UiField.vue_vue_type_script_setup_true_lang-CUb7rIgi.js";
import { u as useCfgScope } from "./useCfgScope-B5eFeo1q.js";
import { R as RefreshIcon } from "./refresh-cw-1ggkkG3g.js";
import { P as PlusIcon } from "./plus-D1N7ivcz.js";
import { T as TrashIcon } from "./trash-BLQVX5s-.js";
import { C as CopyIcon } from "./copy-Bv3ljlPt.js";
import { G as GlobeIcon } from "./globe-B50gmVkX.js";
import { networkApi, ID_INPUT_ATTRS, copyText, regionZhName, formatRegionText } from "./network-api.js";

const GaugeIcon = createIcon({
  name: "gauge",
  size: 24,
  node: [
    ["path", { d: "m12 14 4-4", key: "g1" }],
    ["path", { d: "M3.34 19a10 10 0 1 1 17.32 0", key: "g2" }],
  ],
});

const ZapIcon = createIcon({
  name: "zap",
  size: 24,
  node: [
    ["path", { d: "M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z", key: "z1" }],
  ],
});

const PROVISION_STEPS = [
  { key: "prep_net", label: "1. 采集B区 & 建A专网" },
  { key: "drg_attach", label: "2. 双端DRG附加" },
  { key: "rpc_peer", label: "3. 跨区RPC对等" },
  { key: "routes_sec", label: "4. 路由与安全规则" },
  { key: "nlb_provision", label: "5. 创建入口NLB" },
];

const TEARDOWN_STEPS = [
  { key: "nlb_del", label: "1. 清理DNS & NLB" },
  { key: "routes_sec_clean", label: "2. 回滚路由/安列" },
  { key: "rpc_drg_del", label: "3. 清理RPC/DRG" },
  { key: "a_net_del", label: "4. 清理A区专网" },
];

const PRESET_LATENCY_REGION_IDS = [
  "ap-chuncheon-1",
  "ap-seoul-1",
  "ap-osaka-1",
  "ap-tokyo-1",
  "ap-singapore-1",
  "us-sanjose-1",
  "us-phoenix-1",
  "us-ashburn-1",
  "eu-frankfurt-1",
  "uk-london-1",
];

function relayStatusTone(st) {
  if (st === "active") return "green";
  if (st === "provisioning" || st === "tearing_down") return "sky";
  if (st === "failed") return "red";
  return "slate";
}

function relayStatusLabel(st) {
  return {
    provisioning: "建网推进中",
    active: "运行中",
    failed: "执行失败",
    tearing_down: "安全拆除中",
    deleted: "已拆除",
  }[st] || st;
}

async function probeRegionLatency(regionId) {
  const url = `https://objectstorage.${regionId}.oraclecloud.com/`;
  const sampleOnce = async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4500);
    const t0 = performance.now();
    try {
      await fetch(`${url}?_t=${Date.now()}_${Math.random().toString(36).slice(2)}`, {
        mode: "no-cors",
        cache: "no-store",
        signal: ctrl.signal,
      });
      return Math.round(performance.now() - t0);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    // 预热 1 次消除首次 DNS/TLS 抖动，随后采样 3 次取中位值与最小值
    await sampleOnce();
    const samples = [];
    for (let i = 0; i < 3; i++) {
      samples.push(await sampleOnce());
    }
    samples.sort((a, b) => a - b);
    return { regionId, ok: true, minMs: samples[0], medianMs: samples[1] };
  } catch {
    return { regionId, ok: false, minMs: 99999, medianMs: 99999 };
  }
}

export const RelayPanel = defineComponent({
  name: "RelayPanel",
  props: {
    cfgId: { type: String, required: true },
    defaultRegion: { type: String, default: "" },
    compartment: { type: String, default: "" },
  },
  setup(props) {
    const cfgIdRef = computed(() => props.cfgId);
    const { ensureScope, resetScope } = useCfgScope(cfgIdRef);

    const loading = ref(false);
    const relays = ref([]);
    const catalog = ref({ subscribed: [], available: [], homeRegion: "", readyCount: 0, totalSubscribed: 0 });
    const catalogLoaded = ref(false);
    const pollingTimer = ref(null);
    const stepping = new Set();

    // 向导弹窗
    const wizardOpen = ref(false);
    const wizardSubmitting = ref(false);
    const instancesB = ref([]);
    const loadingInstB = ref(false);
    let wizardNameTouched = false;
    const wizard = reactive({
      name: "",
      regionA: "",
      regionB: "",
      instanceBId: "",
      enableIpv6: false,
      protocol: "TCP_AND_UDP",
      listenPort: 0,
      healthPort: 22,
      failOpen: true,
    });

    // 测速弹窗
    const latencyOpen = ref(false);
    const latencyRunning = ref(false);
    const latencyResults = ref([]);
    const latencyMap = computed(() => new Map(latencyResults.value.filter((x) => x.ok).map((x) => [x.regionId, x.medianMs])));

    // 区域订阅弹窗
    const regionDlgOpen = ref(false);
    const regionSearch = ref("");
    const subTarget = ref("");
    const subConfirmText = ref("");
    const subSubmitting = ref(false);
    const pendingSubscribed = new Map();
    let catalogPollTimer = null;
    let confirmBoxEl = null;
    let confirmInputEl = null;

    // DNS 绑定弹窗
    const dnsDlgOpen = ref(false);
    const dnsTarget = ref(null);
    const dnsSubmitting = ref(false);
    const dnsForm = reactive({ record: "", proxied: false, ipVersion: "both" });

    // 在线修改健康检查端口弹窗
    const hcDlgOpen = ref(false);
    const hcTarget = ref(null);
    const hcPort = ref(22);
    const hcSubmitting = ref(false);

    // 安全拆除确认弹窗
    const tdDlgOpen = ref(false);
    const tdTarget = ref(null);
    const tdDeleteDns = ref(false);
    const tdSubmitting = ref(false);

    const subscribedRegions = computed(() => catalog.value.subscribed || []);
    const readyRegions = computed(() => subscribedRegions.value.filter((r) => r.status === "READY"));
    const selectedInstB = computed(() => instancesB.value.find((i) => i.id === wizard.instanceBId) || null);
    const instBHasIpv6 = computed(() => (selectedInstB.value?.ipv6Addresses?.length || 0) > 0);
    const filteredAvailableRegions = computed(() => {
      const q = regionSearch.value.trim().toLowerCase();
      return (catalog.value.available || []).filter((r) => {
        if (!q) return true;
        const zh = regionZhName(r.regionName).toLowerCase();
        return (
          r.regionName.toLowerCase().includes(q) ||
          r.regionKey.toLowerCase().includes(q) ||
          zh.includes(q)
        );
      });
    });

    let pollGen = 0;

    function clearCatalogPolling() {
      if (catalogPollTimer) {
        clearTimeout(catalogPollTimer);
        catalogPollTimer = null;
      }
    }

    function clearPolling() {
      pollGen++;
      if (pollingTimer.value) {
        clearTimeout(pollingTimer.value);
        pollingTimer.value = null;
      }
      clearCatalogPolling();
    }

    function scheduleCatalogPoll() {
      clearCatalogPolling();
      if (!regionDlgOpen.value && !wizardOpen.value) return;
      const hasPending = (catalog.value.subscribed || []).some((r) => r.status !== "READY");
      if (!hasPending) return;
      const gen = pollGen;
      catalogPollTimer = setTimeout(() => {
        if (gen !== pollGen) return;
        loadCatalog(true);
      }, 5000);
    }

    async function loadCatalog(silent = false) {
      if (!props.cfgId) return;
      const prevNonReady = new Set(
        (catalog.value.subscribed || []).filter((r) => r.status !== "READY").map((r) => r.regionName)
      );
      const prevSubCount = (catalog.value.subscribed || []).length;
      try {
        const raw = await networkApi.regionCatalog(props.cfgId);
        const subList = [...(raw.subscribed || [])];
        const subNames = new Set(subList.map((r) => r.regionName));
        let availList = [...(raw.available || [])];

        for (const [regName, pendingItem] of pendingSubscribed.entries()) {
          if (subNames.has(regName)) {
            pendingSubscribed.delete(regName);
          } else {
            subList.push(pendingItem);
            subNames.add(regName);
            availList = availList.filter((a) => a.regionName !== regName);
          }
        }

        const readyCount = subList.filter((r) => r.status === "READY").length;
        catalog.value = {
          ...raw,
          subscribed: subList,
          available: availList,
          readyCount,
          totalSubscribed: subList.length,
        };
        catalogLoaded.value = true;

        // 若有开通中的区域刚变为 READY，或服务端返回了比全局作用域更多的已订阅区域，同步刷新全局区域列表
        const newlyReady = subList.filter((r) => r.status === "READY" && prevNonReady.has(r.regionName));
        if (newlyReady.length > 0) {
          for (const r of newlyReady) {
            toast(`区域「${formatRegionText(r.regionName)}」已开通就绪`, "success");
          }
          await networkApi.refreshCfgRegions(props.cfgId).catch(() => {});
          resetScope();
          await ensureScope(props.defaultRegion || "");
        } else if (prevSubCount > 0 && subList.length > prevSubCount) {
          resetScope();
          await ensureScope(props.defaultRegion || "");
        }

        scheduleCatalogPoll();
      } catch (e) {
        if (!silent) toast(e.message, "error");
      }
    }

    async function loadRelays() {
      if (!props.cfgId) return;
      loading.value = true;
      try {
        const res = await networkApi.relays(props.cfgId);
        relays.value = res.items || [];
        scheduleNextStep();
      } catch (e) {
        toast(e.message, "error");
      } finally {
        loading.value = false;
      }
    }

    function scheduleNextStep(delayMs = 1500) {
      clearPolling();
      const pending = relays.value.filter((r) => r.status === "provisioning" || r.status === "tearing_down");
      if (!pending.length) return;
      const gen = pollGen;
      const targetCfgId = props.cfgId;
      pollingTimer.value = setTimeout(async () => {
        if (gen !== pollGen) return;
        let nextDelay = null;
        for (const r of pending) {
          if (gen !== pollGen) return;
          if (stepping.has(r.id)) continue;
          stepping.add(r.id);
          try {
            const res = await networkApi.stepRelay(targetCfgId, r.id);
            if (gen !== pollGen) return;
            if (res.item) {
              const idx = relays.value.findIndex((x) => x.id === res.item.id);
              if (idx >= 0) relays.value[idx] = res.item;
              if (res.item.status === "active") toast(`跨区组网「${res.item.name}」已就绪`, "success");
              if (res.item.status === "deleted") toast(`链路「${res.item.name}」已安全拆除`, "success");
              if (res.item.status === "failed") toast(`链路「${res.item.name}」执行失败：${res.item.lastError}`, "error");
            }
            if (!res.done && res.waitMs) {
              const stepWait = Math.min(15000, Math.max(1000, Number(res.waitMs) || 3000));
              nextDelay = nextDelay === null ? stepWait : Math.min(nextDelay, stepWait);
            }
          } catch (e) {
            if (gen === pollGen) toast(e.message, "error");
          } finally {
            stepping.delete(r.id);
          }
        }
        if (gen === pollGen) scheduleNextStep(nextDelay ?? 3000);
      }, delayMs);
    }

    async function loadInstancesForRegionB() {
      instancesB.value = [];
      wizard.instanceBId = "";
      if (!props.cfgId || !wizard.regionB) return;
      loadingInstB.value = true;
      try {
        const res = await networkApi.instancesInRegion(props.cfgId, wizard.regionB, props.compartment || undefined);
        instancesB.value = (res.items || []).filter((i) => i.state === "RUNNING" || i.state === "STOPPED");
        if (instancesB.value[0]?.id) wizard.instanceBId = instancesB.value[0].id;
      } catch (e) {
        toast(e.message, "error");
      } finally {
        loadingInstB.value = false;
      }
    }

    function defaultRelayName(regionA, regionB) {
      return regionA && regionB
        ? `${regionA.split("-")[1] || regionA}-to-${regionB.split("-")[1] || regionB}`
        : "";
    }

    async function openWizard(presetRegionA = "") {
      if (!catalogLoaded.value) await loadCatalog();
      const ready = readyRegions.value;
      const homeRegion = catalog.value.homeRegion || ready.find((r) => r.isHomeRegion)?.regionName || "";
      const nonHomeReady = ready.find((r) => !r.isHomeRegion && r.regionName !== homeRegion);
      const preferredA = presetRegionA && ready.some((r) => r.regionName === presetRegionA)
        ? presetRegionA
        : (nonHomeReady?.regionName || ready[0]?.regionName || "");
      wizard.regionA = preferredA;
      const homeAsB = homeRegion && homeRegion !== preferredA && ready.some((r) => r.regionName === homeRegion)
        ? homeRegion
        : "";
      wizard.regionB = homeAsB || ready.find((r) => r.regionName !== wizard.regionA)?.regionName || "";
      wizardNameTouched = false;
      wizard.name = defaultRelayName(wizard.regionA, wizard.regionB);
      wizard.enableIpv6 = false;
      wizard.protocol = "TCP_AND_UDP";
      wizard.listenPort = 0;
      wizard.healthPort = 22;
      wizard.failOpen = true;
      wizardOpen.value = true;
      if (wizard.regionB) await loadInstancesForRegionB();
    }

    watch(() => wizard.regionA, (newA, oldA) => {
      if (!wizardOpen.value) return;
      if (newA && wizard.regionB === newA) {
        const ready = readyRegions.value;
        wizard.regionB =
          (oldA && oldA !== newA && ready.some((r) => r.regionName === oldA) ? oldA : "") ||
          ready.find((r) => r.regionName !== newA)?.regionName ||
          "";
      }
      if (!wizardNameTouched) {
        wizard.name = defaultRelayName(wizard.regionA, wizard.regionB);
      }
    });

    watch(() => wizard.regionB, () => {
      if (!wizardOpen.value) return;
      if (!wizardNameTouched) {
        wizard.name = defaultRelayName(wizard.regionA, wizard.regionB);
      }
      loadInstancesForRegionB();
    });

    watch(instBHasIpv6, (has) => {
      if (!has) wizard.enableIpv6 = false;
    });

    async function submitWizard(e) {
      if (e) e.preventDefault();
      if (!wizard.regionA || !wizard.regionB || wizard.regionA === wizard.regionB) {
        toast("请选择两个不同的已就绪（READY）区域", "error");
        return;
      }
      if (!wizard.instanceBId) {
        toast("请选择区域 B 的落地实例", "error");
        return;
      }
      wizardSubmitting.value = true;
      try {
        const res = await networkApi.createRelay(props.cfgId, {
          name: wizard.name.trim() || undefined,
          regionA: wizard.regionA,
          regionB: wizard.regionB,
          instanceBId: wizard.instanceBId,
          instanceBName: selectedInstB.value?.displayName || "",
          compartmentId: props.compartment || undefined,
          enableIpv6: wizard.enableIpv6,
          protocol: wizard.protocol,
          listenPort: Number(wizard.listenPort),
          healthPort: Number(wizard.healthPort),
          failOpen: wizard.failOpen,
        });
        wizardOpen.value = false;
        if (res.item) relays.value.unshift(res.item);
        toast("跨区组网任务已启动，正在自动分步推进…", "success");
        scheduleNextStep(300);
      } catch (err) {
        toast(err.message, "error");
      } finally {
        wizardSubmitting.value = false;
      }
    }

    // 浏览器本地 4 路并发测速
    async function runLocalLatencyTest() {
      if (latencyRunning.value) {
        latencyOpen.value = true;
        return;
      }
      if (!catalogLoaded.value) await loadCatalog(true);
      latencyOpen.value = true;
      latencyRunning.value = true;
      const seen = new Map();
      for (const id of PRESET_LATENCY_REGION_IDS) seen.set(id, regionZhName(id) || id);
      for (const s of subscribedRegions.value) {
        if (!seen.has(s.regionName)) seen.set(s.regionName, regionZhName(s.regionName) || s.regionName);
      }
      const targets = [...seen.entries()].map(([id, label]) => ({
        id,
        label,
        subscribed: subscribedRegions.value.some((s) => s.regionName === id && s.status === "READY"),
      }));
      latencyResults.value = [];

      const queue = [...targets];
      const out = [];
      const workerCount = 4;
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (queue.length) {
            const next = queue.shift();
            if (!next) break;
            const r = await probeRegionLatency(next.id);
            out.push({ ...r, label: next.label, subscribed: next.subscribed });
            latencyResults.value = [...out].sort((a, b) => a.medianMs - b.medianMs);
          }
        })
      );
      latencyRunning.value = false;
    }

    // 强警示区域订阅
    function pickSubscribeTarget(regionName) {
      subTarget.value = regionName;
      subConfirmText.value = "";
      queueMicrotask(() => {
        try {
          confirmBoxEl?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
        } catch {
          confirmBoxEl?.scrollIntoView?.();
        }
        confirmInputEl?.focus?.();
      });
    }

    async function openRegionManager() {
      regionDlgOpen.value = true;
      subTarget.value = "";
      subConfirmText.value = "";
      await loadCatalog();
    }

    watch(regionDlgOpen, (open) => {
      if (open) scheduleCatalogPoll();
      else if (!wizardOpen.value) clearCatalogPolling();
    });

    async function confirmSubscribeRegion(e) {
      if (e) e.preventDefault();
      const target = subTarget.value;
      if (!target || subConfirmText.value.trim() !== target) {
        toast(`请准确输入目标区域代码「${target}」完成二次确认`, "error");
        return;
      }
      subSubmitting.value = true;
      try {
        const res = await networkApi.subscribeRegion(props.cfgId, {
          regionName: target,
          confirmRegion: subConfirmText.value.trim(),
        });
        const availHit = (catalog.value.available || []).find((a) => a.regionName === target);
        pendingSubscribed.set(target, {
          regionName: target,
          regionKey: res?.item?.regionKey || availHit?.regionKey || "",
          status: (res?.item?.status || "IN_PROGRESS").toUpperCase(),
          isHomeRegion: false,
        });
        toast(`已提交订阅「${formatRegionText(target)}」（通常需数分钟变为已就绪）`, "success");
        subTarget.value = "";
        subConfirmText.value = "";
        // POST /region-subscriptions 已将新区域写入 D1；直接重载缓存作用域即可，切勿在 OCI 列表延迟窗口立即调 ?refresh=1 覆盖 D1
        resetScope();
        await ensureScope(props.defaultRegion || "");
        await loadCatalog(true);
      } catch (err) {
        toast(err.message, "error");
      } finally {
        subSubmitting.value = false;
      }
    }

    async function onRefreshRelay(r) {
      try {
        const res = await networkApi.refreshRelay(props.cfgId, r.id);
        const idx = relays.value.findIndex((x) => x.id === r.id);
        if (idx >= 0 && res.item) relays.value[idx] = res.item;
        toast(`状态已刷新（RPC: ${res.live?.rpcPeeringStatus} · 健康: ${res.live?.health?.status || "未知"}）`, "success");
      } catch (e) {
        toast(e.message, "error");
      }
    }

    async function onRetryRelay(r) {
      try {
        const res = await networkApi.retryRelay(props.cfgId, r.id);
        const idx = relays.value.findIndex((x) => x.id === r.id);
        if (idx >= 0 && res.item) relays.value[idx] = res.item;
        toast("已从失败阶段断点续跑", "success");
        scheduleNextStep(300);
      } catch (e) {
        toast(e.message, "error");
      }
    }

    async function onRotateRelayIp(r) {
      const ok = await confirm({
        title: "更换入口 NLB 公网 IP",
        message: `确定为「${r.name}」重建入口 NLB 以更换全新公网 IP？`,
        hint: "仅删除并重建入口区域 NLB（约需 45–60 秒），底层独立 VCN、DRG、跨区 RPC 与路由规则完全保留。若已绑定 DNS，获取新 IP 后请重新同步一次解析。",
        confirmText: "确认更换 IP",
      });
      if (!ok) return;
      try {
        const res = await networkApi.rotateRelayIp(props.cfgId, r.id);
        const idx = relays.value.findIndex((x) => x.id === r.id);
        if (idx >= 0 && res.item) relays.value[idx] = res.item;
        toast("已启动更换入口公网 IP，正在自动重建 NLB…", "success");
        scheduleNextStep(300);
      } catch (e) {
        toast(e.message, "error");
      }
    }

    function openHealthPortDialog(r) {
      hcTarget.value = r;
      hcPort.value = Number(r.config?.healthPort) || 22;
      hcDlgOpen.value = true;
    }

    async function submitHealthPort(e) {
      if (e) e.preventDefault();
      const port = Number(hcPort.value);
      if (!hcTarget.value || !Number.isInteger(port) || port < 1 || port > 65535) {
        toast("请输入 1-65535 之间的 TCP 健康检查端口", "error");
        return;
      }
      hcSubmitting.value = true;
      try {
        const res = await networkApi.updateRelayHealthPort(props.cfgId, hcTarget.value.id, { healthPort: port });
        const idx = relays.value.findIndex((x) => x.id === hcTarget.value.id);
        if (idx >= 0 && res.item) relays.value[idx] = res.item;
        hcDlgOpen.value = false;
        toast(`已将健康检查端口更新为 TCP ${port}，约 20 秒后可刷新健康确认`, "success");
      } catch (err) {
        toast(err.message, "error");
      } finally {
        hcSubmitting.value = false;
      }
    }

    function openDnsDialog(r) {
      dnsTarget.value = r;
      dnsForm.record = r.dns?.record || "";
      dnsForm.proxied = !!r.dns?.proxied;
      dnsForm.ipVersion = r.nlbPublicIpv4 && r.nlbPublicIpv6 ? "both" : (r.nlbPublicIpv6 ? "ipv6" : "ipv4");
      dnsDlgOpen.value = true;
    }

    async function submitDns(e) {
      if (e) e.preventDefault();
      if (!dnsTarget.value || !dnsForm.record.trim()) {
        toast("请填写域名记录", "error");
        return;
      }
      dnsSubmitting.value = true;
      try {
        const res = await networkApi.bindRelayDns(props.cfgId, dnsTarget.value.id, {
          record: dnsForm.record.trim(),
          proxied: dnsForm.proxied,
          ipVersion: dnsForm.ipVersion,
        });
        const idx = relays.value.findIndex((x) => x.id === dnsTarget.value.id);
        if (idx >= 0 && res.item) relays.value[idx] = res.item;
        dnsDlgOpen.value = false;
        toast(`已同步 DNS 记录 ${dnsForm.record.trim()}`, "success");
      } catch (err) {
        toast(err.message, "error");
      } finally {
        dnsSubmitting.value = false;
      }
    }

    function openTeardownDialog(r) {
      tdTarget.value = r;
      tdDeleteDns.value = !!(r.dns?.recordIds?.length && r.dns?.createdByRelay);
      tdDlgOpen.value = true;
    }

    async function confirmTeardown() {
      if (!tdTarget.value) return;
      tdSubmitting.value = true;
      try {
        const res = await networkApi.teardownRelay(props.cfgId, tdTarget.value.id, { deleteDns: tdDeleteDns.value });
        const idx = relays.value.findIndex((x) => x.id === tdTarget.value.id);
        if (idx >= 0 && res.item) relays.value[idx] = res.item;
        tdDlgOpen.value = false;
        toast("已启动安全逆序拆除，正在自动推进…", "success");
        scheduleNextStep(300);
      } catch (err) {
        toast(err.message, "error");
      } finally {
        tdSubmitting.value = false;
      }
    }

    async function onDeleteLocalRecord(r) {
      const ok = await confirm({
        title: "移除历史记录",
        message: `确定从列表中移除「${r.name}」的本地记录？`,
        tone: "danger",
        confirmText: "移除记录",
      });
      if (!ok) return;
      try {
        await networkApi.deleteRelay(props.cfgId, r.id);
        relays.value = relays.value.filter((x) => x.id !== r.id);
        toast("已移除记录", "success");
      } catch (e) {
        toast(e.message, "error");
      }
    }

    function renderStepBar(r) {
      const steps =
        r.status === "tearing_down" ||
        r.status === "deleted" ||
        TEARDOWN_STEPS.some((s) => s.key === r.phase || s.key === r.failedPhase)
          ? TEARDOWN_STEPS
          : PROVISION_STEPS;
      const rawKey = r.status === "failed" ? (r.failedPhase || r.phase) : r.phase;
      const currentKey = rawKey === "nlb_rotate" ? "nlb_provision" : rawKey;
      const activeIdx = steps.findIndex((s) => s.key === currentKey);
      return h(
        "ol",
        { class: "relay-steps", "aria-label": `${r.name} 执行进度` },
        steps.map((s, idx) => {
          const isFailed = r.status === "failed" && idx === activeIdx;
          const isCurrent = (r.status === "provisioning" || r.status === "tearing_down") && idx === activeIdx;
          const isDone = r.status === "active" || r.status === "deleted" || (activeIdx >= 0 && idx < activeIdx);
          return h(
            "li",
            {
              key: s.key,
              class: ["relay-step", isDone ? "is-done" : "", isCurrent ? "is-current" : "", isFailed ? "is-failed" : ""],
              ...(isCurrent ? { "aria-current": "step" } : {}),
            },
            s.label
          );
        })
      );
    }

    onMounted(async () => {
      await Promise.all([loadRelays(), loadCatalog(true)]);
    });
    watch(() => props.cfgId, async () => {
      clearPolling();
      pendingSubscribed.clear();
      catalogLoaded.value = false;
      await Promise.all([loadRelays(), loadCatalog(true)]);
    });
    onUnmounted(clearPolling);

    return () => {
      const RouterLink = resolveComponent("RouterLink");
      return h("div", { class: "space-y-4" }, [
        // 跨区流量计费提示横幅 + 成本分析 / 区域间延迟快捷入口
        h("div", { class: "relay-banner", role: "note" }, [
          h("div", { class: "flex items-start gap-2 min-w-0 flex-1" }, [
            h(unref(AlertTriangleIcon), { class: "mt-0.5 size-4 shrink-0", "aria-hidden": "true" }),
            h("div", null, [
              h("strong", null, "费用与延迟提示："),
              "Flexible NLB 本体免费，但跨区 RPC 流量与双区出站可能计入 10TB 免费额度（实测约减半）或按地区产生跨区流量费用；建议开启后 1-2 天核对账单。",
            ]),
          ]),
          h("div", { class: "relay-banner-actions" }, [
            h(
              RouterLink,
              { to: { name: "cfgCost", params: { cfgId: props.cfgId } }, class: "relay-banner-link" },
              { default: () => "前往成本分析" }
            ),
            h(
              "a",
              {
                href: "https://cloud.oracle.com/networking/inter-region-latency",
                target: "_blank",
                rel: "noopener noreferrer",
                class: "relay-banner-link",
              },
              "OCI 区域间延迟台 ↗"
            ),
          ]),
        ]),

        // 工具栏
        h("div", { class: "flex flex-wrap items-center gap-2" }, [
          h(
            UiButton,
            { variant: "primary", onClick: () => openWizard("") },
            { default: () => [h(unref(PlusIcon), { class: "size-3.5", "aria-hidden": "true" }), " 新建跨区中转"] }
          ),
          h(
            UiButton,
            { variant: "secondary", loading: latencyRunning.value, onClick: runLocalLatencyTest },
            { default: () => [h(unref(GaugeIcon), { class: "size-3.5", "aria-hidden": "true" }), " 本地延迟测速"] }
          ),
          h(
            UiButton,
            { variant: "secondary", onClick: openRegionManager },
            { default: () => [h(unref(GlobeIcon), { class: "size-3.5", "aria-hidden": "true" }), ` 管理/订阅区域 (${catalog.value.totalSubscribed || 0})`] }
          ),
          h(
            UiButton,
            { variant: "ghost", loading: loading.value, onClick: loadRelays },
            { default: () => [h(unref(RefreshIcon), { class: "size-3.5", "aria-hidden": "true" }), " 刷新"] }
          ),
        ]),

        // 链路卡片列表
        relays.value.length
          ? h(
              "div",
              { class: "space-y-3" },
              relays.value.map((r) =>
                h("section", { key: r.id, class: "panel relay-card" }, [
                  h("div", { class: "flex flex-wrap items-center justify-between gap-2" }, [
                    h("div", { class: "flex flex-wrap items-center gap-2" }, [
                      h(unref(ZapIcon), { class: "size-4 text-sky-300", "aria-hidden": "true" }),
                      h("span", { class: "text-sm font-semibold text-white" }, r.name),
                      h(UiBadge, { tone: relayStatusTone(r.status) }, { default: () => relayStatusLabel(r.status) }),
                      h(UiBadge, { tone: "slate" }, { default: () => `${r.config.protocol || "TCP_AND_UDP"} : ${r.config.listenPort === 0 ? "全端口" : r.config.listenPort}` }),
                      r.config.healthPort
                        ? h(UiBadge, { tone: "slate" }, { default: () => `检测 TCP:${r.config.healthPort}` })
                        : null,
                      r.config.enableIpv6 ? h(UiBadge, { tone: "violet" }, { default: () => "IPv4 + IPv6 双栈" }) : null,
                      r.live?.health?.status
                        ? h(UiBadge, { tone: r.live.health.status === "OK" ? "green" : r.live.health.status === "CRITICAL" ? "red" : "amber" }, { default: () => `健康：${r.live.health.status}` })
                        : null,
                    ]),
                    h("div", { class: "flex flex-wrap items-center gap-1.5" }, [
                      r.status === "active"
                        ? h(
                            UiButton,
                            { size: "sm", variant: "secondary", "aria-label": `刷新健康 ${r.name}`, onClick: () => onRefreshRelay(r) },
                            { default: () => "刷新健康" }
                          )
                        : null,
                      r.status === "active"
                        ? h(
                            UiButton,
                            { size: "sm", variant: "secondary", "aria-label": `更换入口 IP ${r.name}`, onClick: () => onRotateRelayIp(r) },
                            { default: () => "换入口 IP" }
                          )
                        : null,
                      r.status === "active"
                        ? h(
                            UiButton,
                            { size: "sm", variant: "secondary", "aria-label": `修改健康检查端口 ${r.name}`, onClick: () => openHealthPortDialog(r) },
                            { default: () => "改检测端口" }
                          )
                        : null,
                      r.status === "active"
                        ? h(
                            UiButton,
                            { size: "sm", variant: "secondary", "aria-label": `绑定 CF DNS ${r.name}`, onClick: () => openDnsDialog(r) },
                            { default: () => (r.dns?.record ? `DNS: ${r.dns.record}` : "绑定 CF DNS") }
                          )
                        : null,
                      r.status === "failed"
                        ? h(
                            UiButton,
                            { size: "sm", variant: "primary", "aria-label": `断点重试 ${r.name}`, onClick: () => onRetryRelay(r) },
                            { default: () => "断点重试" }
                          )
                        : null,
                      r.status !== "deleted" && r.status !== "tearing_down"
                        ? h(
                            UiButton,
                            { size: "sm", variant: "danger", "aria-label": `一键拆除 ${r.name}`, onClick: () => openTeardownDialog(r) },
                            { default: () => [h(unref(TrashIcon), { class: "size-3.5", "aria-hidden": "true" }), " 一键拆除"] }
                          )
                        : null,
                      r.status === "deleted" || r.status === "failed"
                        ? h(
                            UiButton,
                            { size: "sm", variant: "ghost", "aria-label": `移除记录 ${r.name}`, onClick: () => onDeleteLocalRecord(r) },
                            { default: () => "移除记录" }
                          )
                        : null,
                    ]),
                  ]),

                  // 拓扑展示：入口 A (NLB 公网 IP) ⇄ 落地 B (实例内网 IP)
                  h("div", { class: "relay-topo" }, [
                    h("div", { class: "relay-node" }, [
                      h("span", { class: "text-[11px] text-slate-500" }, `入口区域 A · ${formatRegionText(r.regionA)}（独立 VCN ${r.state?.a?.vcnCidr || "-"}）`),
                      h("div", { class: "flex flex-wrap items-center gap-1.5" }, [
                        r.nlbPublicIpv4
                          ? h("span", { class: "net-code-pill" }, [
                              `v4: ${r.nlbPublicIpv4}`,
                              h(
                                "button",
                                {
                                  type: "button",
                                  class: "net-icon-btn",
                                  "aria-label": `复制入口公网 IPv4 ${r.name}`,
                                  onClick: () => copyText(r.nlbPublicIpv4, "入口公网 IPv4"),
                                },
                                [h(unref(CopyIcon), { class: "size-3", "aria-hidden": "true" })]
                              ),
                            ])
                          : h("span", { class: "text-slate-400" }, "等待分配 NLB 公网 IP…"),
                        r.nlbPublicIpv6
                          ? h("span", { class: "net-code-pill" }, [
                              `v6: ${r.nlbPublicIpv6}`,
                              h(
                                "button",
                                {
                                  type: "button",
                                  class: "net-icon-btn",
                                  "aria-label": `复制入口公网 IPv6 ${r.name}`,
                                  onClick: () => copyText(r.nlbPublicIpv6, "入口公网 IPv6"),
                                },
                                [h(unref(CopyIcon), { class: "size-3", "aria-hidden": "true" })]
                              ),
                            ])
                          : null,
                      ]),
                    ]),
                    h("span", { class: "relay-arrow", "aria-hidden": "true" }, "⇄ DRG/RPC ⇄"),
                    h("div", { class: "relay-node" }, [
                      h("span", { class: "text-[11px] text-slate-500" }, `落地区域 B · ${formatRegionText(r.regionB)}`),
                      h(
                        "span",
                        { class: "font-mono text-slate-200" },
                        `${r.instanceBName || r.instanceBId.slice(-10)} (${r.state?.b?.privateIpv4 || "-"})`
                      ),
                    ]),
                  ]),

                  // 进度条与消息
                  r.status !== "active" ? renderStepBar(r) : null,
                  r.status === "active" && (r.nlbPublicIpv4 || r.nlbPublicIpv6)
                    ? h(
                        "div",
                        { class: "text-[11px] text-slate-400" },
                        "测试提示：OCI 公网 NLB 不响应 ICMP（ping 必然超时），连通性测试请使用 tcping 指向 B 机已监听且系统防火墙（ufw/iptables）已放行的 TCP 端口。"
                      )
                    : null,
                  r.status === "active" && r.live?.health?.status === "CRITICAL"
                    ? h("div", { class: "danger-confirm-box text-xs", role: "alert" }, [
                        h(
                          "div",
                          null,
                          (() => {
                            const critSets = r.live?.health?.criticalStateBackendSetNames || [];
                            const onlyV6Failed = critSets.length === 1 && critSets[0] === "bs-v6";
                            if (onlyV6Failed) {
                              return `仅 IPv6 后端集（bs-v6）未响应 B 机 TCP ${r.config.healthPort || "-"}，IPv4（bs-v4）正常：请确认 B 机该服务同时监听了 IPv6（[::] / 双栈，而非仅 0.0.0.0）且 IPv6 防火墙已放行，或点右上角「改检测端口」换用双栈监听端口。`;
                            }
                            if (Number(r.config?.healthPort) === 22) {
                              return "健康检查未通过（B 机 TCP 22 未响应）：OCI NLB 在首次健康检查通过前不会转发任何流量（即便勾选 Fail Open）。若 B 机装有 fail2ban，NLB 每 10 秒空连探测或公网 SSH 扫描经 SNAT 后极易封禁 NLB 内网 IP——建议点击右上角「改检测端口」换用业务 TCP 端口，并在 B 机解封该内网 IP。";
                            }
                            return `健康检查未通过（B 机 TCP ${r.config.healthPort || "-"} 未响应）：OCI NLB 在首次健康检查通过前不会转发任何流量（即便勾选 Fail Open）。请确认 B 机服务已监听且本机防火墙（ufw/iptables）已放行该端口，或点击右上角「改检测端口」换用其他常驻业务 TCP 端口（装有 fail2ban 建议避开 22；双栈链路需服务同时监听 IPv6）。`;
                          })()
                        ),
                      ])
                    : null,
                  r.lastMessage ? h("div", { class: "text-xs text-slate-400" }, r.lastMessage) : null,
                  r.lastError ? h("div", { class: "text-xs text-rose-300", role: "alert" }, `错误：${r.lastError}`) : null,
                ])
              )
            )
          : h(
              "section",
              { class: "panel py-10 text-center text-xs text-slate-500" },
              loading.value ? "加载中…" : "暂无跨区中转链路，点击上方「新建跨区中转」按向导一键创建。"
            ),

        // 1. 新建跨区中转向导弹窗
        h(
          UiDialog,
          {
            modelValue: wizardOpen.value,
            "onUpdate:modelValue": (v) => (wizardOpen.value = v),
            title: "新建同账号跨区 NLB 中转",
            description: "入口区域 A 自动新建独立专用 VCN（隔离已有机器），并自动配置 DRG/RPC/双栈规则与免费公网 NLB。",
            width: "max-w-xl",
          },
          {
            default: () =>
              h("form", { class: "space-y-3", onSubmit: submitWizard }, [
                h("div", { class: "grid gap-3 sm:grid-cols-2" }, [
                  h(UiField, { label: "入口区域 A（只放免费 NLB）", required: "" }, {
                    default: () =>
                      h(
                        "select",
                        { class: "field text-xs", value: wizard.regionA, onChange: (e) => (wizard.regionA = e.target.value) },
                        subscribedRegions.value.map((r) => {
                          const ms = latencyMap.value.get(r.regionName);
                          const ready = r.status === "READY";
                          return h(
                            "option",
                            { key: r.regionName, value: r.regionName, disabled: !ready },
                            `${formatRegionText(r.regionName)}${ms ? ` (${ms}ms)` : ""}${ready ? "" : " · 开通中（不可用）"}`
                          );
                        })
                      ),
                  }),
                  h(UiField, { label: "落地区域 B（现有实例所在区）", required: "" }, {
                    default: () =>
                      h(
                        "select",
                        { class: "field text-xs", value: wizard.regionB, onChange: (e) => (wizard.regionB = e.target.value) },
                        subscribedRegions.value
                          .filter((r) => r.regionName !== wizard.regionA)
                          .map((r) => {
                            const ready = r.status === "READY";
                            return h(
                              "option",
                              { key: r.regionName, value: r.regionName, disabled: !ready },
                              `${formatRegionText(r.regionName)}${ready ? "" : " · 开通中（不可用）"}`
                            );
                          })
                      ),
                  }),
                ]),
                h(UiField, { label: "区域 B 落地实例", required: "" }, {
                  default: () =>
                    h(
                      "select",
                      {
                        class: "field text-xs",
                        value: wizard.instanceBId,
                        disabled: loadingInstB.value,
                        onChange: (e) => (wizard.instanceBId = e.target.value),
                      },
                      loadingInstB.value
                        ? [h("option", { value: "" }, "正在加载区域 B 实例…")]
                        : instancesB.value.length
                          ? instancesB.value.map((inst) =>
                              h(
                                "option",
                                { key: inst.id, value: inst.id },
                                `${inst.displayName} · 内网 ${inst.privateIps?.[0] || "-"} ${inst.ipv6Addresses?.[0] ? "· 含 IPv6" : ""}`
                              )
                            )
                          : [h("option", { value: "" }, "该区域暂无可用实例")]
                    ),
                }),
                h("div", { class: "grid gap-3 sm:grid-cols-2" }, [
                  h(UiField, { label: "链路名称" }, {
                    default: () =>
                      h("input", {
                        class: "field text-xs",
                        placeholder: "chuncheon-to-sanjose",
                        value: wizard.name,
                        ...ID_INPUT_ATTRS,
                        onInput: (e) => {
                          wizard.name = e.target.value;
                          wizardNameTouched = Boolean(wizard.name.trim());
                        },
                      }),
                  }),
                  h(UiField, { label: "监听协议" }, {
                    default: () =>
                      h(
                        "select",
                        { class: "field text-xs", value: wizard.protocol, onChange: (e) => (wizard.protocol = e.target.value) },
                        [
                          h("option", { value: "TCP_AND_UDP" }, "TCP + UDP（推荐）"),
                          h("option", { value: "TCP" }, "仅 TCP"),
                          h("option", { value: "UDP" }, "仅 UDP"),
                        ]
                      ),
                  }),
                ]),
                h("div", { class: "grid gap-3 sm:grid-cols-2" }, [
                  h(UiField, { label: "监听端口", hint: "0=全端口；指定端口会自动按端口收敛 A 区防火墙" }, {
                    default: () =>
                      h("input", {
                        type: "number",
                        min: "0",
                        max: "65535",
                        class: "field text-xs",
                        value: wizard.listenPort,
                        onInput: (e) => (wizard.listenPort = Number(e.target.value)),
                      }),
                  }),
                  h(UiField, { label: "TCP 健康检查端口", required: "", hint: "必填 B 机已放行的 TCP 端口（默认 22；若装有 fail2ban 建议改填业务 TCP 端口，防止空探测触发封禁 NLB 内网 IP）" }, {
                    default: () =>
                      h("input", {
                        type: "number",
                        min: "1",
                        max: "65535",
                        class: "field text-xs",
                        value: wizard.healthPort,
                        onInput: (e) => (wizard.healthPort = Number(e.target.value)),
                      }),
                  }),
                ]),
                h("div", { class: "flex flex-wrap gap-4 text-xs text-slate-300" }, [
                  h("label", { class: "inline-flex items-center gap-1.5" }, [
                    h("input", {
                      type: "checkbox",
                      checked: wizard.failOpen,
                      onChange: (e) => (wizard.failOpen = e.target.checked),
                    }),
                    "勾选「失败时打开（Fail Open）」（强烈推荐，防误判断流）",
                  ]),
                  h("label", { class: ["inline-flex items-center gap-1.5", !instBHasIpv6.value ? "opacity-50" : ""] }, [
                    h("input", {
                      type: "checkbox",
                      checked: wizard.enableIpv6,
                      disabled: !instBHasIpv6.value,
                      onChange: (e) => (wizard.enableIpv6 = e.target.checked),
                    }),
                    instBHasIpv6.value ? "启用 IPv4 + IPv6 双栈（自动补齐双向 IPv6 出站）" : "双栈 IPv6（所选 B 实例无 IPv6 地址）",
                  ]),
                ]),
                h("div", { class: "flex justify-end gap-2 pt-2" }, [
                  h(UiButton, { type: "button", variant: "ghost", onClick: () => (wizardOpen.value = false) }, { default: () => "取消" }),
                  h(UiButton, { type: "submit", variant: "primary", loading: wizardSubmitting.value }, { default: () => "开始一键组网" }),
                ]),
              ]),
          }
        ),

        // 2. 浏览器本地延迟测速弹窗
        h(
          UiDialog,
          {
            modelValue: latencyOpen.value,
            "onUpdate:modelValue": (v) => (latencyOpen.value = v),
            title: "本地到 OCI 各区域延迟测速",
            description: "由当前浏览器直接探测各区域对象存储 HTTPS 端点（预热 1 次 + 采样 3 次取中位数），真实反映你本地网络质量。",
            width: "max-w-2xl",
          },
          {
            default: () =>
              h("div", { class: "space-y-3" }, [
                h("div", { class: "flex items-center justify-between" }, [
                  h("span", { class: "text-xs text-slate-400" }, latencyRunning.value ? "正在 4 路并发测速中…" : `已完成 ${latencyResults.value.length} 个区域探测`),
                  h(
                    UiButton,
                    { size: "sm", variant: "secondary", loading: latencyRunning.value, onClick: runLocalLatencyTest },
                    { default: () => "重新测速" }
                  ),
                ]),
                h(
                  "div",
                  { class: "latency-grid" },
                  latencyResults.value.map((x) =>
                    h("div", { key: x.regionId, class: "latency-card" }, [
                      h("div", { class: "flex items-center justify-between gap-2" }, [
                        h("span", { class: "text-xs font-medium text-white" }, x.label),
                        h(
                          UiBadge,
                          { tone: !x.ok ? "red" : x.medianMs < 150 ? "green" : x.medianMs < 260 ? "amber" : "slate" },
                          { default: () => (x.ok ? `${x.medianMs} ms` : "超时") }
                        ),
                      ]),
                      h("div", { class: "font-mono text-[11px] text-slate-500" }, `${x.regionId}${x.ok ? ` · 最低 ${x.minMs}ms` : ""}`),
                      x.subscribed
                        ? h(
                            UiButton,
                            {
                              size: "sm",
                              variant: "ghost",
                              onClick: () => {
                                latencyOpen.value = false;
                                openWizard(x.regionId);
                              },
                            },
                            { default: () => "设为入口区域 A" }
                          )
                        : h("span", { class: "text-[11px] text-slate-500" }, "未订阅（或开通中）"),
                    ])
                  )
                ),
              ]),
          }
        ),

        // 3. 区域订阅管理弹窗（强二次确认 + 中文注释 + 自动刷新 useCfgScope）
        h(
          UiDialog,
          {
            modelValue: regionDlgOpen.value,
            "onUpdate:modelValue": (v) => (regionDlgOpen.value = v),
            title: "区域订阅管理",
            description: `当前已订阅 ${catalog.value.totalSubscribed} 个区域（PAYG 默认上限通常为 3 个 · 主区域：${formatRegionText(catalog.value.homeRegion)}）`,
            width: "max-w-2xl",
          },
          {
            default: () =>
              h("div", { class: "space-y-4 text-xs" }, [
                h("div", { class: "space-y-1.5" }, [
                  h("div", { class: "font-medium text-slate-200" }, "已订阅区域"),
                  h(
                    "div",
                    { class: "flex flex-wrap gap-2" },
                    subscribedRegions.value.map((r) => {
                      const zh = regionZhName(r.regionName);
                      const ready = r.status === "READY";
                      return h("span", { key: r.regionName, class: "net-code-pill" }, [
                        zh ? h("span", { class: "font-sans text-slate-100" }, zh) : null,
                        h("span", { class: "text-slate-400" }, r.regionName),
                        r.isHomeRegion ? h(UiBadge, { tone: "sky" }, { default: () => "主区域" }) : null,
                        h(UiBadge, { tone: ready ? "green" : "amber" }, { default: () => (ready ? "已就绪" : `开通中 (${r.status})`) }),
                      ]);
                    })
                  ),
                ]),
                subTarget.value
                  ? h("form", {
                      class: "danger-confirm-box",
                      ref: (el) => { confirmBoxEl = el; },
                      onSubmit: confirmSubscribeRegion,
                    }, [
                      h("div", { class: "font-semibold" }, `高危不可逆操作：确认订阅新区域「${formatRegionText(subTarget.value)}」？`),
                      h(
                        "div",
                        null,
                        "PAYG 账号默认最多仅能订阅 3 个区域，且区域一旦订阅永久不可退订。请手动输入目标区域代码确认："
                      ),
                      h("input", {
                        class: "field font-mono text-xs",
                        name: "confirmRegion",
                        ref: (el) => { confirmInputEl = el; },
                        placeholder: `请输入 ${subTarget.value}`,
                        value: subConfirmText.value,
                        ...ID_INPUT_ATTRS,
                        onInput: (e) => (subConfirmText.value = e.target.value),
                      }),
                      h("div", { class: "flex justify-end gap-2" }, [
                        h(
                          UiButton,
                          { type: "button", size: "sm", variant: "ghost", onClick: () => { subTarget.value = ""; subConfirmText.value = ""; } },
                          { default: () => "取消" }
                        ),
                        h(
                          UiButton,
                          {
                            type: "submit",
                            size: "sm",
                            variant: "danger",
                            loading: subSubmitting.value,
                            disabled: subConfirmText.value.trim() !== subTarget.value,
                          },
                          { default: () => `永久订阅 ${subTarget.value}` }
                        ),
                      ]),
                    ])
                  : null,
                h("search", { class: "space-y-2" }, [
                  h(UiField, { label: "搜索未订阅区域" }, {
                    default: () =>
                      h("input", {
                        type: "search",
                        name: "regionQuery",
                        enterkeyhint: "search",
                        class: "field text-xs",
                        placeholder: "支持中文、区域代码或三字码（如 春川 / 大阪 / 新加坡 / chuncheon / YNY）",
                        value: regionSearch.value,
                        ...ID_INPUT_ATTRS,
                        onInput: (e) => (regionSearch.value = e.target.value),
                      }),
                  }),
                  filteredAvailableRegions.value.length
                    ? h(
                        "div",
                        { class: "max-h-64 divide-y divide-white/[0.06] overflow-y-auto rounded-lg bg-white/[0.03]" },
                        filteredAvailableRegions.value.map((r) => {
                          const zh = regionZhName(r.regionName);
                          const code = `${r.regionName}${r.regionKey ? ` (${r.regionKey})` : ""}`;
                          return h("div", { key: r.regionName, class: "flex items-center justify-between gap-3 px-3 py-2" }, [
                            h("div", { class: "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5" }, [
                              zh ? h("span", { class: "font-medium text-slate-100" }, zh) : null,
                              h("span", { class: "font-mono text-[11px] text-slate-400" }, code),
                            ]),
                            h(
                              UiButton,
                              {
                                size: "sm",
                                variant: "secondary",
                                "aria-label": `订阅区域 ${zh ? `${zh} ${r.regionName}` : r.regionName}`,
                                onClick: () => pickSubscribeTarget(r.regionName),
                              },
                              { default: () => "订阅" }
                            ),
                          ]);
                        })
                      )
                    : h("div", { class: "rounded-lg bg-white/[0.03] px-3 py-6 text-center text-xs text-slate-500" }, "没有匹配的未订阅区域"),
                ]),
              ]),
          }
        ),

        // 4. Cloudflare DNS 绑定弹窗
        h(
          UiDialog,
          {
            modelValue: dnsDlgOpen.value,
            "onUpdate:modelValue": (v) => (dnsDlgOpen.value = v),
            title: `绑定 Cloudflare DNS · ${dnsTarget.value?.name || ""}`,
            width: "max-w-md",
          },
          {
            default: () =>
              h("form", { class: "space-y-3", onSubmit: submitDns }, [
                h(UiField, { label: "完整域名记录", required: "", hint: "复用「系统设置」中的 Cloudflare API Token" }, {
                  default: () =>
                    h("input", {
                      class: "field font-mono text-xs",
                      placeholder: "kr.example.com",
                      value: dnsForm.record,
                      ...ID_INPUT_ATTRS,
                      onInput: (e) => (dnsForm.record = e.target.value),
                    }),
                }),
                h(UiField, { label: "同步记录类型" }, {
                  default: () =>
                    h(
                      "select",
                      { class: "field text-xs", value: dnsForm.ipVersion, onChange: (e) => (dnsForm.ipVersion = e.target.value) },
                      [
                        h("option", { value: "both" }, "同时同步 A（IPv4）与 AAAA（IPv6）"),
                        h("option", { value: "ipv4" }, "仅同步 A（IPv4）"),
                        h("option", { value: "ipv6" }, "仅同步 AAAA（IPv6）"),
                      ]
                    ),
                }),
                h("label", { class: "inline-flex items-center gap-1.5 text-xs text-slate-300" }, [
                  h("input", {
                    type: "checkbox",
                    checked: dnsForm.proxied,
                    onChange: (e) => (dnsForm.proxied = e.target.checked),
                  }),
                  "开启 Cloudflare 代理（橙色云朵，中转非 HTTP 流量请关闭）",
                ]),
                h("div", { class: "flex justify-end gap-2 pt-2" }, [
                  h(UiButton, { type: "button", variant: "ghost", onClick: () => (dnsDlgOpen.value = false) }, { default: () => "取消" }),
                  h(UiButton, { type: "submit", variant: "primary", loading: dnsSubmitting.value }, { default: () => "立即同步 DNS" }),
                ]),
              ]),
          }
        ),

        // 5. 安全拆除确认弹窗（含资源账本与 CF DNS 可选联动删除）
        h(
          UiDialog,
          {
            modelValue: tdDlgOpen.value,
            "onUpdate:modelValue": (v) => (tdDlgOpen.value = v),
            title: `安全逆序拆除 · ${tdTarget.value?.name || ""}`,
            width: "max-w-lg",
          },
          {
            default: () =>
              tdTarget.value
                ? h("div", { class: "space-y-3 text-xs" }, [
                    h("div", { class: "rounded-lg bg-white/[0.03] p-3 space-y-1.5 text-slate-300" }, [
                      h("div", { class: "font-medium text-white" }, "将被逆序清理的本链路独享资源："),
                      h("div", null, `• 入口 NLB（${tdTarget.value.regionA}）`),
                      h("div", null, `• 仅带标记 ${tdTarget.value.state?.ruleTag || ""} 的路由与安全列表规则`),
                      h("div", null, `• 本链路新建且未被其他在线链路引用的 RPC / DRG / A 区独立 VCN（${tdTarget.value.state?.a?.vcnCidr || "-"}）`),
                      h("div", { class: "pt-1 text-emerald-300" }, "将被完整保留：区域 B 落地实例、原有 VCN/子网/DRG、用户手动规则及其他存活中转链路。"),
                    ]),
                    tdTarget.value.dns?.recordIds?.length
                      ? h("div", { class: "danger-confirm-box" }, [
                          h("label", { class: "inline-flex items-start gap-2" }, [
                            h("input", {
                              type: "checkbox",
                              checked: tdDeleteDns.value,
                              onChange: (e) => (tdDeleteDns.value = e.target.checked),
                            }),
                            h("span", null, [
                              `同步删除已绑定的 Cloudflare DNS 记录（${tdTarget.value.dns.record}）。`,
                              tdTarget.value.dns.createdByRelay
                                ? "该记录由本向导新建，建议勾选删除以防 NLB 临时 IP 回收后产生悬空解析。"
                                : "注意：该记录为原地覆盖更新的既有域名，默认不勾选；如不删除请在拆网后尽快修改解析。",
                            ]),
                          ]),
                        ])
                      : null,
                    h("div", { class: "flex justify-end gap-2 pt-2" }, [
                      h(UiButton, { type: "button", variant: "ghost", onClick: () => (tdDlgOpen.value = false) }, { default: () => "取消" }),
                      h(UiButton, { type: "button", variant: "danger", loading: tdSubmitting.value, onClick: confirmTeardown }, { default: () => "确认开始安全拆除" }),
                    ]),
                  ])
                : null,
          }
        ),

        // 6. 在线修改入口 NLB 健康检查端口弹窗（保留当前公网 IP 原地修复）
        h(
          UiDialog,
          {
            modelValue: hcDlgOpen.value,
            "onUpdate:modelValue": (v) => (hcDlgOpen.value = v),
            title: `修改健康检查端口 · ${hcTarget.value?.name || ""}`,
            description: "原地更新入口 NLB 后端组（IPv4/IPv6）的 TCP 健康检查端口，不会改变当前已分配的入口公网 IP。",
            width: "max-w-md",
          },
          {
            default: () =>
              h("form", { class: "space-y-3", onSubmit: submitHealthPort }, [
                h(
                  UiField,
                  {
                    label: "B 区域实例已监听的 TCP 端口",
                    required: "",
                    hint: "OCI NLB 需首次健康检查通过才激活转发；建议填落地机常驻且防火墙已放行的业务 TCP 端口（装有 fail2ban 请避开 SSH 22，防止触发封禁 NLB 内网 IP）",
                  },
                  {
                    default: () =>
                      h("input", {
                        type: "number",
                        min: "1",
                        max: "65535",
                        class: "field font-mono text-xs",
                        value: hcPort.value,
                        onInput: (e) => (hcPort.value = Number(e.target.value)),
                      }),
                  }
                ),
                h("div", { class: "flex justify-end gap-2 pt-2" }, [
                  h(UiButton, { type: "button", variant: "ghost", onClick: () => (hcDlgOpen.value = false) }, { default: () => "取消" }),
                  h(UiButton, { type: "submit", variant: "primary", loading: hcSubmitting.value }, { default: () => "保存并更新 NLB" }),
                ]),
              ]),
          }
        ),
      ]);
    };
  },
});
