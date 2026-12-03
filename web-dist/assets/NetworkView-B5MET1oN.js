import {
  p as createIcon,
  d as defineComponent,
  r as ref,
  L as reactive,
  J as computed,
  q as watch,
  o as onMounted,
  b as h,
  u as unref,
  j as useRoute,
  i as useRouter,
  l as api,
  t as toast,
  N as confirm,
} from "./index-DwZEqr4A.js";
import { _ as UiBadge } from "./UiBadge.vue_vue_type_script_setup_true_lang-BnzI1Z_L.js";
import { _ as UiButton } from "./UiButton.vue_vue_type_script_setup_true_lang-B6_iRLwp.js";
import { _ as UiDialog } from "./UiDialog.vue_vue_type_script_setup_true_lang-BGya80so.js";
import { _ as UiField } from "./UiField.vue_vue_type_script_setup_true_lang-CUb7rIgi.js";
import { u as useCfgScope } from "./useCfgScope-B5eFeo1q.js";
import { N as NetworkIcon } from "./network-4yMLitIJ.js";
import { R as RefreshIcon } from "./refresh-cw-1ggkkG3g.js";
import { T as TrashIcon } from "./trash-BLQVX5s-.js";
import { P as PlusIcon } from "./plus-D1N7ivcz.js";
import { RouteTablesCard, DrgRpcPanel, NlbPanel } from "./network-ext-panels.js";
import { RelayPanel } from "./network-relay-panel.js";

const ShieldIcon = createIcon({
  name: "shield",
  size: 24,
  node: [
    ["path", { d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z", key: "oel41y" }],
  ],
});

const SUBTABS = [
  { id: "base", label: "基础网络与路由" },
  { id: "drg", label: "DRG 与对等" },
  { id: "nlb", label: "负载均衡 NLB" },
  { id: "relay", label: "跨区中转", badge: "一键组网" },
];

const VALID_TABS = new Set(SUBTABS.map((t) => t.id));
const PAGE_SIZE = 10;

const NetworkView = defineComponent({
  __name: "NetworkView",
  setup() {
    const route = useRoute();
    const router = useRouter();
    const cfgId = computed(() => String(route.params.cfgId ?? ""));
    const cfg = ref(null);
    const { region, compartment, regions, ensureScope } = useCfgScope(cfgId);

    const activeTab = ref(VALID_TABS.has(String(route.query.tab || "")) ? String(route.query.tab) : "base");
    const tabRefs = {};
    const reloadTick = ref(0);

    // 基础网络（保留既有 VCN / 子网 / 安全列表全部能力）
    const net = ref(null);
    const loading = ref(false);
    const deletingId = ref("");
    const secDlgOpen = ref(false);
    const secId = ref("");
    const secDetail = ref(null);
    const secLoading = ref(false);
    const secDir = ref("ingress");
    const secPage = ref(1);
    const secForm = reactive({
      protocol: "6",
      portMin: 22,
      portMax: 22,
      icmpType: 3,
      icmpCode: 4,
      source: "0.0.0.0/0",
      destination: "0.0.0.0/0",
      description: "",
    });

    const secRules = computed(() =>
      secDir.value === "ingress" ? (secDetail.value?.ingress ?? []) : (secDetail.value?.egress ?? [])
    );
    const secTotalPages = computed(() => Math.max(1, Math.ceil(secRules.value.length / PAGE_SIZE)));
    const secPagedRules = computed(() => {
      const start = (secPage.value - 1) * PAGE_SIZE;
      return secRules.value.slice(start, start + PAGE_SIZE).map((r, idx) => ({ ...r, index: start + idx }));
    });

    watch(secDir, () => { secPage.value = 1; });
    watch(secTotalPages, (tp) => { if (secPage.value > tp) secPage.value = tp; });
    watch(
      () => route.query.tab,
      (q) => {
        const t = String(q || "");
        if (VALID_TABS.has(t) && t !== activeTab.value) activeTab.value = t;
      }
    );

    function selectTab(tabId) {
      if (!VALID_TABS.has(tabId)) return;
      activeTab.value = tabId;
      const el = tabRefs[tabId];
      try {
        el?.scrollIntoView?.({ block: "nearest", inline: "nearest", container: "nearest" });
      } catch {
        el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
      if (String(route.query.tab || "") !== tabId) {
        router.replace({ query: { ...route.query, tab: tabId } }).catch(() => {});
      }
    }

    function onTabKeydown(e, idx) {
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % SUBTABS.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + SUBTABS.length) % SUBTABS.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = SUBTABS.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        const nextTab = SUBTABS[nextIdx];
        tabRefs[nextTab.id]?.focus?.();
      }
    }

    async function loadCfg() {
      if (!cfgId.value) return;
      const { item } = await api.cfg(cfgId.value);
      cfg.value = item;
    }

    let loadedBaseScope = "";

    async function loadBaseNetwork() {
      if (!cfgId.value) return;
      const targetScope = `${cfgId.value}|${region.value}|${compartment.value}`;
      loading.value = true;
      try {
        net.value = await api.network(cfgId.value, region.value || undefined, compartment.value || undefined);
        loadedBaseScope = targetScope;
        reloadTick.value++;
      } catch (e) {
        toast(e.message, "error");
      } finally {
        loading.value = false;
      }
    }

    onMounted(async () => {
      await loadCfg().catch((e) => toast(e.message, "error"));
      await ensureScope(cfg.value?.region ?? "", cfg.value?.compartmentId || "");
      await loadBaseNetwork();
    });

    watch(cfgId, async () => {
      loadedBaseScope = "";
      await loadCfg().catch(() => {});
      await ensureScope(cfg.value?.region ?? "", cfg.value?.compartmentId || "");
      await loadBaseNetwork();
    });
    watch([region, compartment], () => {
      if (activeTab.value === "base") loadBaseNetwork();
    });
    watch(activeTab, (tab) => {
      if (tab === "base" && loadedBaseScope !== `${cfgId.value}|${region.value}|${compartment.value}`) {
        loadBaseNetwork();
      }
    });

    async function openSecList(id) {
      secId.value = id;
      secDetail.value = null;
      secDir.value = "ingress";
      secPage.value = 1;
      secDlgOpen.value = true;
      await loadSecList();
    }

    async function loadSecList() {
      secLoading.value = true;
      try {
        const { item } = await api.securityList(cfgId.value, secId.value, region.value || undefined, compartment.value || undefined);
        secDetail.value = item;
      } catch (e) {
        toast(e.message, "error");
      } finally {
        secLoading.value = false;
      }
    }

    async function onAddSecRule() {
      const isPort = secForm.protocol === "6" || secForm.protocol === "17";
      if (isPort) {
        const pMin = Number(secForm.portMin);
        const pMax = Number(secForm.portMax) || pMin;
        if (!pMin || pMin < 1 || pMin > 65535 || pMax < pMin || pMax > 65535) {
          toast("端口范围不合法（1-65535，结束端口需 ≥ 起始端口）", "error");
          return;
        }
      }
      try {
        const res = await api.addSecurityRule(
          cfgId.value,
          secId.value,
          {
            direction: secDir.value,
            protocol: secForm.protocol,
            portMin: isPort ? Number(secForm.portMin) : undefined,
            portMax: isPort ? Number(secForm.portMax) || Number(secForm.portMin) : undefined,
            icmpType: secForm.protocol === "1" ? Number(secForm.icmpType) : undefined,
            icmpCode: secForm.protocol === "1" ? Number(secForm.icmpCode) : undefined,
            source: secDir.value === "ingress" ? secForm.source : undefined,
            destination: secDir.value === "egress" ? secForm.destination : undefined,
            description: secForm.description || undefined,
          },
          region.value || undefined,
          compartment.value || undefined
        );
        toast(res.added ? "规则已添加" : "相同规则已存在", res.added ? "success" : "info");
        await loadSecList();
      } catch (e) {
        toast(e.message, "error");
      }
    }

    async function onRemoveSecRule(rule) {
      const ok = await confirm({
        title: "删除安全规则",
        message: `确定删除该${secDir.value === "ingress" ? "入站" : "出站"}规则？`,
        tone: "danger",
        confirmText: "删除规则",
      });
      if (!ok) return;
      try {
        await api.removeSecurityRule(cfgId.value, secId.value, secDir.value, rule.index, region.value || undefined, compartment.value || undefined, rule.key);
        toast("已删除", "success");
        await loadSecList();
      } catch (e) {
        toast(e.message, "error");
      }
    }

    async function onDeleteSubnet(id, name) {
      const ok = await confirm({
        title: "删除子网",
        message: `确定删除子网「${name}」？`,
        hint: "该子网内的资源会全部失效。",
        tone: "danger",
        confirmText: "删除子网",
      });
      if (!ok) return;
      deletingId.value = id;
      try {
        await api.deleteSubnet(cfgId.value, id, region.value || undefined, compartment.value || undefined);
        toast("已发起删除", "success");
        setTimeout(loadBaseNetwork, 2500);
      } catch (e) {
        toast(e.message, "error");
      } finally {
        deletingId.value = "";
      }
    }

    async function onDeleteVcn(id, name, subnetCount) {
      if (subnetCount > 0) {
        toast("该 VCN 下还有子网，请先删除子网", "error");
        return;
      }
      const ok = await confirm({
        title: "删除 VCN",
        message: `确定删除 VCN「${name}」？`,
        hint: "该 VCN 下的所有子网和安全规则都会被删除。",
        tone: "danger",
        confirmText: "删除 VCN",
      });
      if (!ok) return;
      deletingId.value = id;
      try {
        await api.deleteVcn(cfgId.value, id, region.value || undefined, compartment.value || undefined);
        toast("已发起删除", "success");
        setTimeout(loadBaseNetwork, 2500);
      } catch (e) {
        toast(e.message, "error");
      } finally {
        deletingId.value = "";
      }
    }

    function renderBaseTab() {
      const cur = net.value;
      return h("div", { class: "space-y-4" }, [
        h("div", { class: "flex flex-wrap items-center gap-2" }, [
          h(
            UiButton,
            { variant: "secondary", loading: loading.value, onClick: loadBaseNetwork },
            { default: () => [h(unref(RefreshIcon), { class: "size-3.5", "aria-hidden": "true" }), " 刷新"] }
          ),
          h("div", { class: "flex-1" }),
          h(
            "span",
            { class: "text-xs text-slate-500" },
            cur ? `${cur.vcns.length} VCN · ${cur.subnets.length} 子网 · ${cur.securityLists.length} 安全列表` : ""
          ),
        ]),

        // VCN
        h("section", { class: "panel p-4" }, [
          h("h3", { class: "mb-3 flex items-center gap-2 text-sm font-medium text-white" }, [
            h(unref(NetworkIcon), { class: "size-4 text-sky-300", "aria-hidden": "true" }),
            " 虚拟云网络（VCN）",
          ]),
          cur?.vcns?.length
            ? h(
                "div",
                { class: "divide-y divide-white/[0.06]" },
                cur.vcns.map((v) =>
                  h("div", { key: v.id, class: "flex flex-wrap items-center gap-3 py-2.5" }, [
                    h("div", { class: "min-w-0 flex-1" }, [
                      h("div", { class: "flex items-center gap-2" }, [
                        h("span", { class: "truncate text-sm text-slate-200" }, v.name),
                        h(UiBadge, { tone: v.state === "AVAILABLE" ? "green" : "slate" }, { default: () => v.state }),
                        h(UiBadge, { tone: "slate" }, { default: () => `${v.subnetCount} 子网` }),
                      ]),
                      h("div", { class: "mt-0.5 flex flex-wrap gap-x-4 text-[11px] text-slate-500" }, [
                        h("span", { class: "font-mono" }, v.cidr),
                        v.ipv6 ? h("span", { class: "font-mono text-violet-300/80" }, v.ipv6) : null,
                      ]),
                    ]),
                    h(
                      UiButton,
                      {
                        size: "sm",
                        variant: "danger",
                        loading: deletingId.value === v.id,
                        "aria-label": `删除 VCN ${v.name}`,
                        onClick: () => onDeleteVcn(v.id, v.name, v.subnetCount),
                      },
                      { default: () => [h(unref(TrashIcon), { class: "size-3.5", "aria-hidden": "true" }), " 删除"] }
                    ),
                  ])
                )
              )
            : h("div", { class: "py-6 text-center text-xs text-slate-500" }, "没有 VCN"),
        ]),

        // 子网
        h("section", { class: "panel p-4" }, [
          h("h3", { class: "mb-3 flex items-center gap-2 text-sm font-medium text-white" }, [
            h(unref(NetworkIcon), { class: "size-4 text-emerald-300", "aria-hidden": "true" }),
            " 子网",
          ]),
          cur?.subnets?.length
            ? h(
                "div",
                { class: "divide-y divide-white/[0.06]" },
                cur.subnets.map((s) =>
                  h("div", { key: s.id, class: "flex flex-wrap items-center gap-3 py-2.5" }, [
                    h("div", { class: "min-w-0 flex-1" }, [
                      h("div", { class: "flex flex-wrap items-center gap-2" }, [
                        h("span", { class: "truncate text-sm text-slate-200" }, s.name),
                        h(UiBadge, { tone: s.state === "AVAILABLE" ? "green" : "slate" }, { default: () => s.state }),
                        h(UiBadge, { tone: s.prohibitInternetIngress ? "amber" : "sky" }, { default: () => (s.prohibitInternetIngress ? "私有" : "公网") }),
                      ]),
                      h("div", { class: "mt-0.5 flex flex-wrap gap-x-4 text-[11px] text-slate-500" }, [
                        h("span", null, s.vcnName),
                        h("span", { class: "font-mono" }, s.cidr),
                        s.ipv6CidrBlock ? h("span", { class: "font-mono text-violet-300/80" }, s.ipv6CidrBlock) : null,
                      ]),
                    ]),
                    h(
                      UiButton,
                      {
                        size: "sm",
                        variant: "danger",
                        loading: deletingId.value === s.id,
                        "aria-label": `删除子网 ${s.name}`,
                        onClick: () => onDeleteSubnet(s.id, s.name),
                      },
                      { default: () => [h(unref(TrashIcon), { class: "size-3.5", "aria-hidden": "true" }), " 删除"] }
                    ),
                  ])
                )
              )
            : h("div", { class: "py-6 text-center text-xs text-slate-500" }, "没有子网"),
        ]),

        // 新增：通用路由表卡片
        h(RouteTablesCard, {
          cfgId: cfgId.value,
          region: region.value,
          compartment: compartment.value,
          reloadTick: reloadTick.value,
        }),

        // 安全列表
        h("section", { class: "panel p-4" }, [
          h("h3", { class: "mb-3 flex items-center gap-2 text-sm font-medium text-white" }, [
            h(unref(ShieldIcon), { class: "size-4 text-amber-300", "aria-hidden": "true" }),
            " 安全列表",
          ]),
          cur?.securityLists?.length
            ? h(
                "div",
                { class: "divide-y divide-white/[0.06]" },
                cur.securityLists.map((sl) =>
                  h("div", { key: sl.id, class: "flex flex-wrap items-center gap-3 py-2.5" }, [
                    h("div", { class: "min-w-0 flex-1" }, [
                      h("div", { class: "flex flex-wrap items-center gap-2" }, [
                        h("span", { class: "truncate text-sm text-slate-200" }, sl.name),
                        h(UiBadge, { tone: "slate" }, { default: () => `入站 ${sl.ingressCount}` }),
                        h(UiBadge, { tone: "slate" }, { default: () => `出站 ${sl.egressCount}` }),
                      ]),
                      h("div", { class: "mt-0.5 text-[11px] text-slate-500" }, sl.vcnName),
                    ]),
                    h(
                      UiButton,
                      {
                        size: "sm",
                        variant: "secondary",
                        "aria-label": `管理规则 ${sl.name}`,
                        onClick: () => openSecList(sl.id),
                      },
                      { default: () => [h(unref(ShieldIcon), { class: "size-3.5", "aria-hidden": "true" }), " 管理规则"] }
                    ),
                  ])
                )
              )
            : h("div", { class: "py-6 text-center text-xs text-slate-500" }, "没有安全列表"),
        ]),

        // 安全列表规则管理弹窗
        h(
          UiDialog,
          {
            modelValue: secDlgOpen.value,
            "onUpdate:modelValue": (v) => (secDlgOpen.value = v),
            title: `安全规则 · ${secDetail.value?.name ?? ""}`,
            width: "max-w-3xl",
          },
          {
            default: () =>
              secLoading.value
                ? h("div", { class: "py-8 text-center text-xs text-slate-500" }, "加载中…")
                : secDetail.value
                  ? h("div", { class: "space-y-3" }, [
                      h("div", { class: "flex items-center gap-1 border-b border-white/[0.06]" }, [
                        ...[
                          { value: "ingress", label: "入站规则", count: secDetail.value.ingress.length },
                          { value: "egress", label: "出站规则", count: secDetail.value.egress.length },
                        ].map((it) =>
                          h(
                            "button",
                            {
                              key: it.value,
                              type: "button",
                              class: [
                                "border-b-2 px-3 py-1.5 text-xs",
                                secDir.value === it.value ? "border-sky-400 text-white" : "border-transparent text-slate-400 hover:text-slate-200",
                              ],
                              onClick: () => (secDir.value = it.value),
                            },
                            `${it.label}（${it.count}）`
                          )
                        ),
                        h("div", { class: "flex-1" }),
                        h("span", { class: "text-[11px] text-slate-500" }, `共 ${secRules.value.length} 条`),
                      ]),
                      secRules.value.length
                        ? h(
                            "div",
                            { class: "divide-y divide-white/[0.06] rounded-lg bg-white/[0.03]" },
                            secPagedRules.value.map((r) =>
                              h("div", { key: r.index, class: "flex items-center gap-3 px-3 py-2 text-[11px]" }, [
                                h("span", { class: "w-12 shrink-0 text-slate-300" }, r.protocolLabel),
                                h("span", { class: "w-24 shrink-0 font-mono text-slate-300" }, r.portRange || r.icmp || "all"),
                                h("span", { class: "min-w-0 flex-1 truncate font-mono text-slate-400" }, r.target),
                                h("span", { class: "hidden w-40 truncate text-slate-500 sm:block" }, r.description),
                                h(
                                  "button",
                                  {
                                    type: "button",
                                    class: "net-icon-btn text-slate-500 hover:text-rose-300",
                                    "aria-label": `删除安全规则 ${r.protocolLabel} ${r.target}`,
                                    onClick: () => onRemoveSecRule(r),
                                  },
                                  [h(unref(TrashIcon), { class: "size-3", "aria-hidden": "true" })]
                                ),
                              ])
                            )
                          )
                        : h("div", { class: "rounded-lg bg-white/[0.03] px-3 py-6 text-center text-xs text-slate-500" }, "没有规则"),
                      secRules.value.length > PAGE_SIZE
                        ? h("div", { class: "flex items-center gap-2 text-[11px] text-slate-500" }, [
                            h("span", null, `第 ${secPage.value} / ${secTotalPages.value} 页`),
                            h("div", { class: "flex-1" }),
                            h(UiButton, { size: "sm", variant: "ghost", disabled: secPage.value <= 1, onClick: () => secPage.value-- }, { default: () => "上一页" }),
                            h(UiButton, { size: "sm", variant: "ghost", disabled: secPage.value >= secTotalPages.value, onClick: () => secPage.value++ }, { default: () => "下一页" }),
                          ])
                        : null,
                      h("div", { class: "rounded-lg bg-sky-500/[0.06] p-3 ring-1 ring-sky-400/20" }, [
                        h("div", { class: "mb-2 text-[11px] font-medium text-sky-200" }, `添加${secDir.value === "ingress" ? "入站" : "出站"}规则`),
                        h("div", { class: "flex flex-wrap items-end gap-2" }, [
                          h(UiField, { label: "协议" }, {
                            default: () =>
                              h("select", { class: "field w-24", value: secForm.protocol, onChange: (e) => (secForm.protocol = e.target.value) }, [
                                h("option", { value: "6" }, "TCP"),
                                h("option", { value: "17" }, "UDP"),
                                h("option", { value: "1" }, "ICMP"),
                                h("option", { value: "all" }, "ALL"),
                              ]),
                          }),
                          secForm.protocol === "6" || secForm.protocol === "17"
                            ? [
                                h(UiField, { label: "起始端口" }, {
                                  default: () =>
                                    h("input", {
                                      type: "number",
                                      min: "1",
                                      max: "65535",
                                      class: "field w-24",
                                      value: secForm.portMin,
                                      onInput: (e) => (secForm.portMin = Number(e.target.value)),
                                    }),
                                }),
                                h(UiField, { label: "结束端口" }, {
                                  default: () =>
                                    h("input", {
                                      type: "number",
                                      min: "1",
                                      max: "65535",
                                      class: "field w-24",
                                      value: secForm.portMax,
                                      onInput: (e) => (secForm.portMax = Number(e.target.value)),
                                    }),
                                }),
                              ]
                            : secForm.protocol === "1"
                              ? [
                                  h(UiField, { label: "ICMP 类型" }, {
                                    default: () =>
                                      h("input", { type: "number", class: "field w-24", value: secForm.icmpType, onInput: (e) => (secForm.icmpType = Number(e.target.value)) }),
                                  }),
                                  h(UiField, { label: "ICMP 代码" }, {
                                    default: () =>
                                      h("input", { type: "number", class: "field w-24", value: secForm.icmpCode, onInput: (e) => (secForm.icmpCode = Number(e.target.value)) }),
                                  }),
                                ]
                              : null,
                          h(UiField, { label: secDir.value === "ingress" ? "来源 CIDR" : "目标 CIDR" }, {
                            default: () =>
                              h("input", {
                                class: "field w-40 font-mono text-xs",
                                placeholder: "0.0.0.0/0 或 ::/0",
                                autocorrect: "off",
                                autocapitalize: "none",
                                spellcheck: false,
                                value: secDir.value === "ingress" ? secForm.source : secForm.destination,
                                onInput: (e) => {
                                  if (secDir.value === "ingress") secForm.source = e.target.value;
                                  else secForm.destination = e.target.value;
                                },
                              }),
                          }),
                          h(UiField, { label: "备注" }, {
                            default: () =>
                              h("input", { class: "field w-40", placeholder: "可选", value: secForm.description, onInput: (e) => (secForm.description = e.target.value) }),
                          }),
                          h(UiButton, { variant: "primary", onClick: onAddSecRule }, { default: () => [h(unref(PlusIcon), { class: "size-4", "aria-hidden": "true" }), " 添加"] }),
                        ]),
                      ]),
                    ])
                  : null,
          }
        ),
      ]);
    }

    return () =>
      h("div", { class: "space-y-4" }, [
        // 4 分区无障碍单行 Tab 栏（遵循 modern-web-guidance tabs 规范）
        h(
          "div",
          { role: "tablist", "aria-label": "网络与组网分区", class: "net-subtabs" },
          SUBTABS.map((tab, idx) => {
            const selected = activeTab.value === tab.id;
            return h(
              "button",
              {
                key: tab.id,
                id: `net-tab-${tab.id}`,
                type: "button",
                role: "tab",
                class: "net-subtab",
                "aria-selected": selected ? "true" : "false",
                tabindex: selected ? 0 : -1,
                ref: (el) => { if (el) tabRefs[tab.id] = el; },
                onKeydown: (e) => onTabKeydown(e, idx),
                onClick: () => selectTab(tab.id),
              },
              [
                tab.label,
                tab.badge ? h("span", { class: "net-subtab-badge" }, tab.badge) : null,
              ]
            );
          })
        ),

        // 当前分区内容（role="tabpanel" 关联激活 tab 的 id；_createVNode 元素子节点须传数组）
        h(
          "div",
          { role: "tabpanel", "aria-labelledby": `net-tab-${activeTab.value}` },
          [
            activeTab.value === "base"
              ? renderBaseTab()
              : activeTab.value === "drg"
                ? h(DrgRpcPanel, { cfgId: cfgId.value, region: region.value, compartment: compartment.value, regions: regions.value })
                : activeTab.value === "nlb"
                  ? h(NlbPanel, { cfgId: cfgId.value, region: region.value, compartment: compartment.value })
                  : h(RelayPanel, { cfgId: cfgId.value, defaultRegion: cfg.value?.region || "", compartment: compartment.value }),
          ]
        ),
      ]);
  },
});

export { NetworkView as default };
