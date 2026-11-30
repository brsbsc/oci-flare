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
  t as toast,
  N as confirm,
} from "./index-DwZEqr4A.js";
import { _ as UiBadge } from "./UiBadge.vue_vue_type_script_setup_true_lang-BnzI1Z_L.js";
import { _ as UiButton } from "./UiButton.vue_vue_type_script_setup_true_lang-B6_iRLwp.js";
import { _ as UiDialog } from "./UiDialog.vue_vue_type_script_setup_true_lang-BGya80so.js";
import { _ as UiField } from "./UiField.vue_vue_type_script_setup_true_lang-CUb7rIgi.js";
import { R as RefreshIcon } from "./refresh-cw-1ggkkG3g.js";
import { T as TrashIcon } from "./trash-BLQVX5s-.js";
import { P as PlusIcon } from "./plus-D1N7ivcz.js";
import { C as CopyIcon } from "./copy-Bv3ljlPt.js";
import { N as NetworkIcon } from "./network-4yMLitIJ.js";
import { networkApi, ID_INPUT_ATTRS, copyText, formatRegionText } from "./network-api.js";

const RouteIcon = createIcon({
  name: "route",
  size: 24,
  node: [
    ["circle", { cx: "6", cy: "19", r: "3", key: "r1" }],
    ["path", { d: "M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15", key: "r2" }],
    ["circle", { cx: "18", cy: "5", r: "3", key: "r3" }],
  ],
});

const LinkIcon = createIcon({
  name: "link",
  size: 24,
  node: [
    ["path", { d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71", key: "l1" }],
    ["path", { d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71", key: "l2" }],
  ],
});

const ScaleIcon = createIcon({
  name: "scale",
  size: 24,
  node: [
    ["path", { d: "M12 3v18", key: "s1" }],
    ["path", { d: "m19 8 3 8a5 5 0 0 1-6 0zV7", key: "s2" }],
    ["path", { d: "M3 7h1a17 17 0 0 0 8-2 17 17 0 0 0 8 2h1", key: "s3" }],
    ["path", { d: "m5 8 3 8a5 5 0 0 1-6 0zV7", key: "s4" }],
    ["path", { d: "M7 21h10", key: "s5" }],
  ],
});

function stateTone(st) {
  const s = String(st || "").toUpperCase();
  if (["AVAILABLE", "ACTIVE", "ATTACHED", "PEERED", "OK"].includes(s)) return "green";
  if (["PROVISIONING", "CREATING", "ATTACHING", "PENDING", "WARNING"].includes(s)) return "amber";
  if (["FAILED", "CRITICAL", "REVOKED", "TERMINATED", "DELETED"].includes(s)) return "red";
  return "slate";
}

// ---------------------------------------------------------------------------
// 1) 路由表管理卡片（嵌入「基础网络与路由」分区）
// ---------------------------------------------------------------------------
export const RouteTablesCard = defineComponent({
  name: "RouteTablesCard",
  props: {
    cfgId: { type: String, required: true },
    region: { type: String, default: "" },
    compartment: { type: String, default: "" },
    reloadTick: { type: Number, default: 0 },
  },
  setup(props) {
    const loading = ref(false);
    const routeTables = ref([]);
    const targets = ref([]);
    const dlgOpen = ref(false);
    const activeRtId = ref("");
    const saving = ref(false);
    const form = reactive({ destination: "", networkEntityId: "", description: "" });

    const activeRt = computed(() => routeTables.value.find((r) => r.id === activeRtId.value) || null);
    const selectableTargets = computed(() => {
      const rt = activeRt.value;
      if (!rt) return [];
      return targets.value.filter((t) => t.type === "DRG" || !t.vcnId || t.vcnId === rt.vcnId);
    });

    async function load() {
      if (!props.cfgId) return;
      loading.value = true;
      try {
        const res = await networkApi.routeTables(props.cfgId, props.region || undefined, props.compartment || undefined);
        routeTables.value = res.routeTables || [];
        targets.value = res.targets || [];
      } catch (e) {
        toast(e.message, "error");
      } finally {
        loading.value = false;
      }
    }

    function openRt(rt) {
      activeRtId.value = rt.id;
      const list = targets.value.filter((t) => t.type === "DRG" || !t.vcnId || t.vcnId === rt.vcnId);
      form.destination = "";
      form.networkEntityId = list[0]?.id || "";
      form.description = "";
      dlgOpen.value = true;
    }

    async function addRule(e) {
      if (e) e.preventDefault();
      if (!activeRt.value) return;
      if (!form.destination.trim() || !form.networkEntityId) {
        toast("请填写合法的 IPv4/IPv6 CIDR 并选择目标网关", "error");
        return;
      }
      saving.value = true;
      try {
        const res = await networkApi.addRouteRule(
          props.cfgId,
          activeRt.value.id,
          {
            destination: form.destination.trim(),
            networkEntityId: form.networkEntityId,
            description: form.description.trim() || undefined,
          },
          props.region || undefined,
          props.compartment || undefined
        );
        toast(res.added ? "路由规则已添加" : "相同路由规则已存在", res.added ? "success" : "info");
        form.destination = "";
        form.description = "";
        await load();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        saving.value = false;
      }
    }

    async function removeRule(rule) {
      if (!activeRt.value) return;
      const ok = await confirm({
        title: "删除路由规则",
        message: `确定删除目的地为「${rule.destination}」的路由规则？`,
        tone: "danger",
        confirmText: "删除规则",
      });
      if (!ok) return;
      try {
        await networkApi.removeRouteRule(
          props.cfgId,
          activeRt.value.id,
          rule.index,
          props.region || undefined,
          props.compartment || undefined,
          { destination: rule.destination, networkEntityId: rule.networkEntityId }
        );
        toast("路由规则已删除", "success");
        await load();
      } catch (err) {
        toast(err.message, "error");
      }
    }

    onMounted(load);
    watch(() => [props.cfgId, props.region, props.compartment, props.reloadTick], load);

    return () =>
      h("section", { class: "panel p-4" }, [
        h("div", { class: "mb-3 flex flex-wrap items-center gap-2" }, [
          h("h3", { class: "flex items-center gap-2 text-sm font-medium text-white" }, [
            h(unref(RouteIcon), { class: "size-4 text-violet-300", "aria-hidden": "true" }),
            " 路由表（Route Tables）",
          ]),
          h("div", { class: "flex-1" }),
          h(
            UiButton,
            { size: "sm", variant: "ghost", loading: loading.value, onClick: load },
            { default: () => [h(unref(RefreshIcon), { class: "size-3.5", "aria-hidden": "true" }), " 刷新路由表"] }
          ),
        ]),
        routeTables.value.length
          ? h(
              "div",
              { class: "divide-y divide-white/[0.06]" },
              routeTables.value.map((rt) =>
                h("div", { key: rt.id, class: "flex flex-wrap items-center gap-3 py-2.5" }, [
                  h("div", { class: "min-w-0 flex-1" }, [
                    h("div", { class: "flex flex-wrap items-center gap-2" }, [
                      h("span", { class: "truncate text-sm text-slate-200" }, rt.name || rt.id),
                      h(UiBadge, { tone: "slate" }, { default: () => `${rt.rules.length} 条规则` }),
                    ]),
                    h("div", { class: "mt-0.5 text-[11px] text-slate-500" }, rt.vcnName || rt.vcnId),
                  ]),
                  h(
                    UiButton,
                    {
                      size: "sm",
                      variant: "secondary",
                      "aria-label": `管理规则 ${rt.name}`,
                      onClick: () => openRt(rt),
                    },
                    { default: () => [h(unref(RouteIcon), { class: "size-3.5", "aria-hidden": "true" }), " 管理规则"] }
                  ),
                ])
              )
            )
          : h("div", { class: "py-6 text-center text-xs text-slate-500" }, loading.value ? "加载中…" : "没有路由表"),

        h(
          UiDialog,
          {
            modelValue: dlgOpen.value,
            "onUpdate:modelValue": (v) => (dlgOpen.value = v),
            title: `路由规则 · ${activeRt.value?.name || ""}`,
            width: "max-w-3xl",
          },
          {
            default: () =>
              activeRt.value
                ? h("div", { class: "space-y-3" }, [
                    activeRt.value.rules.length
                      ? h(
                          "div",
                          { class: "divide-y divide-white/[0.06] rounded-lg bg-white/[0.03]" },
                          activeRt.value.rules.map((r) =>
                            h("div", { key: r.index, class: "flex flex-wrap items-center gap-2.5 px-3 py-2 text-xs" }, [
                              h(UiBadge, { tone: r.targetType === "DRG" ? "violet" : r.targetType === "IGW" ? "sky" : "slate" }, { default: () => r.targetType }),
                              h("span", { class: "font-mono text-slate-200" }, r.destination),
                              h("span", { class: "text-slate-500" }, "→"),
                              h("span", { class: "min-w-0 flex-1 truncate text-slate-300", title: r.networkEntityId }, r.targetName),
                              r.description
                                ? h("span", { class: "max-w-44 truncate text-[11px] text-slate-500", title: r.description }, r.description)
                                : null,
                              h(
                                "button",
                                {
                                  type: "button",
                                  class: "net-icon-btn text-slate-500 hover:text-rose-300",
                                  "aria-label": `删除路由规则 ${r.destination}`,
                                  onClick: () => removeRule(r),
                                },
                                [h(unref(TrashIcon), { class: "size-3.5", "aria-hidden": "true" })]
                              ),
                            ])
                          )
                        )
                      : h("div", { class: "rounded-lg bg-white/[0.03] px-3 py-6 text-center text-xs text-slate-500" }, "暂无路由规则"),

                    h("form", { class: "rounded-lg bg-sky-500/[0.06] p-3 ring-1 ring-sky-400/20", onSubmit: addRule }, [
                      h("div", { class: "mb-2 text-xs font-medium text-sky-200" }, "添加 CIDR 路由规则（支持 IPv4 与 IPv6 /56）"),
                      h("div", { class: "flex flex-wrap items-end gap-2" }, [
                        h(UiField, { label: "目的地 CIDR", required: "" }, {
                          default: () =>
                            h("input", {
                              class: "field w-52 font-mono text-xs",
                              placeholder: "10.0.0.0/16 或 2603:...::/56",
                              value: form.destination,
                              ...ID_INPUT_ATTRS,
                              onInput: (e) => (form.destination = e.target.value),
                            }),
                        }),
                        h(UiField, { label: "目标网关（IGW / DRG / NAT）", required: "" }, {
                          default: () =>
                            h(
                              "select",
                              {
                                class: "field w-56 text-xs",
                                value: form.networkEntityId,
                                onChange: (e) => (form.networkEntityId = e.target.value),
                              },
                              selectableTargets.value.length
                                ? selectableTargets.value.map((t) =>
                                    h("option", { key: t.id, value: t.id }, `[${t.type}] ${t.name}`)
                                  )
                                : [h("option", { value: "" }, "当前 VCN 暂无可用网关")]
                            ),
                        }),
                        h(UiField, { label: "备注" }, {
                          default: () =>
                            h("input", {
                              class: "field w-40 text-xs",
                              placeholder: "可选",
                              value: form.description,
                              onInput: (e) => (form.description = e.target.value),
                            }),
                        }),
                        h(
                          UiButton,
                          { type: "submit", variant: "primary", loading: saving.value },
                          { default: () => [h(unref(PlusIcon), { class: "size-3.5", "aria-hidden": "true" }), " 添加"] }
                        ),
                      ]),
                    ]),
                  ])
                : null,
          }
        ),
      ]);
  },
});

// ---------------------------------------------------------------------------
// 2) DRG 与跨区对等（RPC）管理分区
// ---------------------------------------------------------------------------
export const DrgRpcPanel = defineComponent({
  name: "DrgRpcPanel",
  props: {
    cfgId: { type: String, required: true },
    region: { type: String, default: "" },
    compartment: { type: String, default: "" },
    regions: { type: Array, default: () => [] },
  },
  setup(props) {
    const loading = ref(false);
    const data = ref({ drgs: [], attachments: [], rpcs: [], vcns: [] });
    const busyId = ref("");
    const newDrgName = ref("");
    const attachForm = reactive({ drgId: "", vcnId: "", displayName: "" });
    const rpcForm = reactive({ drgId: "", displayName: "" });
    const connectOpen = ref(false);
    const connectTarget = ref(null);
    const connectForm = reactive({ peerId: "", peerRegionName: "" });
    const submitting = ref(false);

    async function load() {
      if (!props.cfgId) return;
      loading.value = true;
      try {
        const res = await networkApi.drgs(props.cfgId, props.region || undefined, props.compartment || undefined);
        data.value = res;
        if (!attachForm.drgId && res.drgs?.[0]?.id) attachForm.drgId = res.drgs[0].id;
        if (!attachForm.vcnId && res.vcns?.[0]?.id) attachForm.vcnId = res.vcns[0].id;
        if (!rpcForm.drgId && res.drgs?.[0]?.id) rpcForm.drgId = res.drgs[0].id;
      } catch (e) {
        toast(e.message, "error");
      } finally {
        loading.value = false;
      }
    }

    async function onCreateDrg(e) {
      if (e) e.preventDefault();
      submitting.value = true;
      try {
        await networkApi.createDrg(
          props.cfgId,
          { displayName: newDrgName.value.trim() || undefined },
          props.region || undefined,
          props.compartment || undefined
        );
        newDrgName.value = "";
        toast("已发起创建 DRG", "success");
        await load();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        submitting.value = false;
      }
    }

    async function onDeleteDrg(d) {
      const ok = await confirm({
        title: "删除 DRG",
        message: `确定删除 DRG「${d.name || d.id}」？`,
        hint: "请先清理其下所有 RPC 连接和 VCN 附加。",
        tone: "danger",
        confirmText: "删除 DRG",
      });
      if (!ok) return;
      busyId.value = d.id;
      try {
        await networkApi.deleteDrg(props.cfgId, d.id, props.region || undefined, props.compartment || undefined);
        toast("已发起删除 DRG", "success");
        await load();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        busyId.value = "";
      }
    }

    async function onCreateAttachment(e) {
      if (e) e.preventDefault();
      if (!attachForm.drgId || !attachForm.vcnId) {
        toast("请选择 DRG 和 VCN", "error");
        return;
      }
      submitting.value = true;
      try {
        await networkApi.createDrgAttachment(
          props.cfgId,
          { drgId: attachForm.drgId, vcnId: attachForm.vcnId, displayName: attachForm.displayName.trim() || undefined },
          props.region || undefined,
          props.compartment || undefined
        );
        attachForm.displayName = "";
        toast("已发起 VCN 附加", "success");
        await load();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        submitting.value = false;
      }
    }

    async function onDeleteAttachment(att) {
      const ok = await confirm({
        title: "分离 VCN 附加",
        message: `确定从 DRG「${att.drgName}」分离 VCN「${att.vcnName}」？`,
        tone: "danger",
        confirmText: "分离附加",
      });
      if (!ok) return;
      busyId.value = att.id;
      try {
        await networkApi.deleteDrgAttachment(props.cfgId, att.id, props.region || undefined, props.compartment || undefined);
        toast("已发起分离", "success");
        await load();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        busyId.value = "";
      }
    }

    async function onCreateRpc(e) {
      if (e) e.preventDefault();
      if (!rpcForm.drgId) {
        toast("请先选择所属 DRG", "error");
        return;
      }
      submitting.value = true;
      try {
        await networkApi.createRpc(
          props.cfgId,
          { drgId: rpcForm.drgId, displayName: rpcForm.displayName.trim() || undefined },
          props.region || undefined,
          props.compartment || undefined
        );
        rpcForm.displayName = "";
        toast("已发起创建 RPC", "success");
        await load();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        submitting.value = false;
      }
    }

    async function onDeleteRpc(rpc) {
      const ok = await confirm({
        title: "删除远程对等连接（RPC）",
        message: `确定删除 RPC「${rpc.name || rpc.id}」？`,
        tone: "danger",
        confirmText: "删除 RPC",
      });
      if (!ok) return;
      busyId.value = rpc.id;
      try {
        await networkApi.deleteRpc(props.cfgId, rpc.id, props.region || undefined, props.compartment || undefined);
        toast("已发起删除 RPC", "success");
        await load();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        busyId.value = "";
      }
    }

    function openConnect(rpc) {
      connectTarget.value = rpc;
      connectForm.peerId = "";
      connectForm.peerRegionName = (props.regions || []).find((r) => r !== props.region) || "";
      connectOpen.value = true;
    }

    async function onConnectRpc(e) {
      if (e) e.preventDefault();
      if (!connectTarget.value) return;
      submitting.value = true;
      try {
        await networkApi.connectRpc(
          props.cfgId,
          connectTarget.value.id,
          { peerId: connectForm.peerId.trim(), peerRegionName: connectForm.peerRegionName.trim() },
          props.region || undefined,
          props.compartment || undefined
        );
        connectOpen.value = false;
        toast("已发起跨区对等连接，约 1-2 分钟生效", "success");
        await load();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        submitting.value = false;
      }
    }

    onMounted(load);
    watch(() => [props.cfgId, props.region, props.compartment], load);

    return () =>
      h("div", { class: "space-y-4" }, [
        h("div", { class: "flex flex-wrap items-center gap-2" }, [
          h(
            UiButton,
            { variant: "secondary", loading: loading.value, onClick: load },
            { default: () => [h(unref(RefreshIcon), { class: "size-3.5", "aria-hidden": "true" }), " 刷新"] }
          ),
          h("div", { class: "flex-1" }),
          h(
            "span",
            { class: "text-xs text-slate-500" },
            `${data.value.drgs.length} DRG · ${data.value.attachments.length} 附加 · ${data.value.rpcs.length} RPC`
          ),
        ]),

        // DRG 列表 + 新建
        h("section", { class: "panel p-4 space-y-3" }, [
          h("h3", { class: "flex items-center gap-2 text-sm font-medium text-white" }, [
            h(unref(NetworkIcon), { class: "size-4 text-sky-300", "aria-hidden": "true" }),
            " 动态路由网关（DRG）",
          ]),
          h("form", { class: "flex flex-wrap items-end gap-2", onSubmit: onCreateDrg }, [
            h(UiField, { label: "新建 DRG 名称" }, {
              default: () =>
                h("input", {
                  class: "field w-56 text-xs",
                  placeholder: "如 JumpToB",
                  value: newDrgName.value,
                  ...ID_INPUT_ATTRS,
                  onInput: (e) => (newDrgName.value = e.target.value),
                }),
            }),
            h(
              UiButton,
              { type: "submit", size: "sm", variant: "primary", loading: submitting.value },
              { default: () => [h(unref(PlusIcon), { class: "size-3.5", "aria-hidden": "true" }), " 创建 DRG"] }
            ),
          ]),
          data.value.drgs.length
            ? h(
                "div",
                { class: "divide-y divide-white/[0.06]" },
                data.value.drgs.map((d) =>
                  h("div", { key: d.id, class: "flex flex-wrap items-center gap-3 py-2.5" }, [
                    h("div", { class: "min-w-0 flex-1" }, [
                      h("div", { class: "flex items-center gap-2" }, [
                        h("span", { class: "truncate text-sm text-slate-200" }, d.name || d.id),
                        h(UiBadge, { tone: stateTone(d.state) }, { default: () => d.state }),
                      ]),
                      h("div", { class: "mt-0.5 truncate font-mono text-[11px] text-slate-500", title: d.id }, d.id),
                    ]),
                    h(
                      UiButton,
                      {
                        size: "sm",
                        variant: "danger",
                        loading: busyId.value === d.id,
                        "aria-label": `删除 DRG ${d.name || d.id}`,
                        onClick: () => onDeleteDrg(d),
                      },
                      { default: () => [h(unref(TrashIcon), { class: "size-3.5", "aria-hidden": "true" }), " 删除"] }
                    ),
                  ])
                )
              )
            : h("div", { class: "py-4 text-center text-xs text-slate-500" }, "当前区域暂无 DRG"),
        ]),

        // VCN 附加
        h("section", { class: "panel p-4 space-y-3" }, [
          h("h3", { class: "flex items-center gap-2 text-sm font-medium text-white" }, [
            h(unref(LinkIcon), { class: "size-4 text-emerald-300", "aria-hidden": "true" }),
            " VCN 附加（DRG Attachments）",
          ]),
          h("form", { class: "flex flex-wrap items-end gap-2", onSubmit: onCreateAttachment }, [
            h(UiField, { label: "选择 DRG" }, {
              default: () =>
                h(
                  "select",
                  { class: "field w-48 text-xs", value: attachForm.drgId, onChange: (e) => (attachForm.drgId = e.target.value) },
                  data.value.drgs.length
                    ? data.value.drgs.map((d) => h("option", { key: d.id, value: d.id }, d.name || d.id))
                    : [h("option", { value: "" }, "暂无 DRG")]
                ),
            }),
            h(UiField, { label: "选择 VCN" }, {
              default: () =>
                h(
                  "select",
                  { class: "field w-52 text-xs", value: attachForm.vcnId, onChange: (e) => (attachForm.vcnId = e.target.value) },
                  data.value.vcns.length
                    ? data.value.vcns.map((v) => h("option", { key: v.id, value: v.id }, `${v.name} (${v.cidr})`))
                    : [h("option", { value: "" }, "暂无 VCN")]
                ),
            }),
            h(
              UiButton,
              { type: "submit", size: "sm", variant: "secondary", loading: submitting.value },
              { default: () => [h(unref(PlusIcon), { class: "size-3.5", "aria-hidden": "true" }), " 附加 VCN"] }
            ),
          ]),
          data.value.attachments.length
            ? h(
                "div",
                { class: "divide-y divide-white/[0.06]" },
                data.value.attachments.map((a) =>
                  h("div", { key: a.id, class: "flex flex-wrap items-center gap-3 py-2.5" }, [
                    h("div", { class: "min-w-0 flex-1" }, [
                      h("div", { class: "flex flex-wrap items-center gap-2" }, [
                        h("span", { class: "text-sm text-slate-200" }, `${a.drgName || "DRG"} ⇄ ${a.vcnName || a.vcnId}`),
                        h(UiBadge, { tone: stateTone(a.state) }, { default: () => a.state }),
                      ]),
                      h("div", { class: "mt-0.5 text-[11px] text-slate-500" }, a.name || a.id),
                    ]),
                    h(
                      UiButton,
                      {
                        size: "sm",
                        variant: "danger",
                        loading: busyId.value === a.id,
                        "aria-label": `分离附加 ${a.vcnName || a.id}`,
                        onClick: () => onDeleteAttachment(a),
                      },
                      { default: () => [h(unref(TrashIcon), { class: "size-3.5", "aria-hidden": "true" }), " 分离"] }
                    ),
                  ])
                )
              )
            : h("div", { class: "py-4 text-center text-xs text-slate-500" }, "暂无 VCN 附加"),
        ]),

        // RPC 列表 + 跨区连接
        h("section", { class: "panel p-4 space-y-3" }, [
          h("h3", { class: "flex items-center gap-2 text-sm font-medium text-white" }, [
            h(unref(LinkIcon), { class: "size-4 text-violet-300", "aria-hidden": "true" }),
            " 远程对等连接（RPC）",
          ]),
          h("form", { class: "flex flex-wrap items-end gap-2", onSubmit: onCreateRpc }, [
            h(UiField, { label: "所属 DRG" }, {
              default: () =>
                h(
                  "select",
                  { class: "field w-48 text-xs", value: rpcForm.drgId, onChange: (e) => (rpcForm.drgId = e.target.value) },
                  data.value.drgs.length
                    ? data.value.drgs.map((d) => h("option", { key: d.id, value: d.id }, d.name || d.id))
                    : [h("option", { value: "" }, "暂无 DRG")]
                ),
            }),
            h(UiField, { label: "RPC 名称" }, {
              default: () =>
                h("input", {
                  class: "field w-48 text-xs",
                  placeholder: "如 rpc-to-sjc",
                  value: rpcForm.displayName,
                  ...ID_INPUT_ATTRS,
                  onInput: (e) => (rpcForm.displayName = e.target.value),
                }),
            }),
            h(
              UiButton,
              { type: "submit", size: "sm", variant: "primary", loading: submitting.value },
              { default: () => [h(unref(PlusIcon), { class: "size-3.5", "aria-hidden": "true" }), " 创建 RPC"] }
            ),
          ]),
          data.value.rpcs.length
            ? h(
                "div",
                { class: "divide-y divide-white/[0.06]" },
                data.value.rpcs.map((r) =>
                  h("div", { key: r.id, class: "flex flex-wrap items-center gap-3 py-2.5" }, [
                    h("div", { class: "min-w-0 flex-1" }, [
                      h("div", { class: "flex flex-wrap items-center gap-2" }, [
                        h("span", { class: "text-sm text-slate-200" }, r.name || r.id),
                        h(UiBadge, { tone: stateTone(r.peeringStatus) }, { default: () => r.peeringStatus }),
                        r.peerRegionName
                          ? h(UiBadge, { tone: "sky" }, { default: () => `对端：${formatRegionText(r.peerRegionName)}` })
                          : null,
                      ]),
                      h("div", { class: "mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-500" }, [
                        h("span", null, `DRG: ${r.drgName || r.drgId}`),
                        h("span", { class: "net-code-pill max-w-full truncate", title: r.id }, [
                          h("span", { class: "truncate max-w-[240px]" }, r.id),
                          h(
                            "button",
                            {
                              type: "button",
                              class: "net-icon-btn",
                              "aria-label": `复制 RPC OCID ${r.name || r.id}`,
                              onClick: () => copyText(r.id, "RPC OCID"),
                            },
                            [h(unref(CopyIcon), { class: "size-3", "aria-hidden": "true" })]
                          ),
                        ]),
                      ]),
                    ]),
                    h("div", { class: "flex items-center gap-2" }, [
                      r.peeringStatus === "NEW"
                        ? h(
                            UiButton,
                            {
                              size: "sm",
                              variant: "secondary",
                              "aria-label": `建立连接 ${r.name || r.id}`,
                              onClick: () => openConnect(r),
                            },
                            { default: () => [h(unref(LinkIcon), { class: "size-3.5", "aria-hidden": "true" }), " 建立连接"] }
                          )
                        : null,
                      h(
                        UiButton,
                        {
                          size: "sm",
                          variant: "danger",
                          loading: busyId.value === r.id,
                          "aria-label": `删除 RPC ${r.name || r.id}`,
                          onClick: () => onDeleteRpc(r),
                        },
                        { default: () => [h(unref(TrashIcon), { class: "size-3.5", "aria-hidden": "true" }), " 删除"] }
                      ),
                    ]),
                  ])
                )
              )
            : h("div", { class: "py-4 text-center text-xs text-slate-500" }, "暂无远程对等连接（RPC）"),
        ]),

        // 建立跨区连接弹窗
        h(
          UiDialog,
          {
            modelValue: connectOpen.value,
            "onUpdate:modelValue": (v) => (connectOpen.value = v),
            title: `发起跨区 RPC 对等 · ${connectTarget.value?.name || ""}`,
            width: "max-w-lg",
          },
          {
            default: () =>
              h("form", { class: "space-y-3", onSubmit: onConnectRpc }, [
                h(UiField, { label: "对端区域", required: "" }, {
                  default: () =>
                    h(
                      "select",
                      {
                        class: "field text-xs",
                        value: connectForm.peerRegionName,
                        onChange: (e) => (connectForm.peerRegionName = e.target.value),
                      },
                      (props.regions || [])
                        .filter((r) => r !== props.region)
                        .map((r) => h("option", { key: r, value: r }, formatRegionText(r)))
                    ),
                }),
                h(UiField, { label: "对端 RPC OCID", required: "", hint: "必须是 ocid1.remotepeeringconnection...（切勿粘贴 DRG OCID）" }, {
                  default: () =>
                    h("input", {
                      class: "field font-mono text-xs",
                      placeholder: "ocid1.remotepeeringconnection.oc1...",
                      value: connectForm.peerId,
                      ...ID_INPUT_ATTRS,
                      onInput: (e) => (connectForm.peerId = e.target.value),
                    }),
                }),
                h("div", { class: "flex justify-end gap-2 pt-2" }, [
                  h(UiButton, { type: "button", variant: "ghost", onClick: () => (connectOpen.value = false) }, { default: () => "取消" }),
                  h(UiButton, { type: "submit", variant: "primary", loading: submitting.value }, { default: () => "建立对等连接" }),
                ]),
              ]),
          }
        ),
      ]);
  },
});

// ---------------------------------------------------------------------------
// 3) 负载均衡 NLB 通用管理分区（列表 1 次请求秒开，详情按需查健康）
// ---------------------------------------------------------------------------
export const NlbPanel = defineComponent({
  name: "NlbPanel",
  props: {
    cfgId: { type: String, required: true },
    region: { type: String, default: "" },
    compartment: { type: String, default: "" },
  },
  setup(props) {
    const loading = ref(false);
    const items = ref([]);
    const busyId = ref("");
    const detailOpen = ref(false);
    const detailLoading = ref(false);
    const detailItem = ref(null);
    const createOpen = ref(false);
    const creating = ref(false);
    const subnets = ref([]);
    const form = reactive({
      displayName: "",
      subnetId: "",
      isPrivate: false,
      protocol: "TCP_AND_UDP",
      listenPort: 0,
      healthPort: 22,
      backendIp: "",
      enableIpv6: false,
      backendIpv6: "",
      isPreserveSource: false,
      isFailOpen: true,
    });

    async function load() {
      if (!props.cfgId) return;
      loading.value = true;
      try {
        const res = await networkApi.nlbs(props.cfgId, props.region || undefined, props.compartment || undefined);
        items.value = res.items || [];
      } catch (e) {
        toast(e.message, "error");
      } finally {
        loading.value = false;
      }
    }

    async function openDetail(item) {
      detailItem.value = null;
      detailOpen.value = true;
      detailLoading.value = true;
      try {
        const res = await networkApi.nlbDetail(props.cfgId, item.id, props.region || undefined, props.compartment || undefined);
        detailItem.value = res.item;
      } catch (e) {
        toast(e.message, "error");
      } finally {
        detailLoading.value = false;
      }
    }

    async function openCreate() {
      createOpen.value = true;
      try {
        const net = await networkApi.networkInRegion(props.cfgId, props.region || undefined, props.compartment || undefined);
        subnets.value = (net.subnets || []).filter((s) => s.state === "AVAILABLE");
        if (!form.subnetId && subnets.value[0]?.id) form.subnetId = subnets.value[0].id;
      } catch (e) {
        toast(e.message, "error");
      }
    }

    async function submitCreate(e) {
      if (e) e.preventDefault();
      creating.value = true;
      try {
        const sub = subnets.value.find((s) => s.id === form.subnetId);
        await networkApi.createNlb(
          props.cfgId,
          {
            displayName: form.displayName.trim(),
            subnetId: form.subnetId,
            isPrivate: form.isPrivate,
            protocol: form.protocol,
            listenPort: Number(form.listenPort),
            healthPort: Number(form.healthPort),
            backendIp: form.backendIp.trim(),
            enableIpv6: form.enableIpv6,
            backendIpv6: form.enableIpv6 ? form.backendIpv6.trim() : "",
            subnetIpv6Cidr: form.enableIpv6 ? (sub?.ipv6CidrBlock || "") : "",
            isPreserveSource: form.isPreserveSource,
            isFailOpen: form.isFailOpen,
          },
          props.region || undefined,
          props.compartment || undefined
        );
        createOpen.value = false;
        toast("已提交创建 NLB，约 1-2 分钟生效", "success");
        await load();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        creating.value = false;
      }
    }

    async function onDelete(item) {
      const ok = await confirm({
        title: "删除网络负载均衡器（NLB）",
        message: `确定删除 NLB「${item.name || item.id}」？`,
        hint: "删除后分配的临时公网 IP 将被回收。",
        tone: "danger",
        confirmText: "删除 NLB",
      });
      if (!ok) return;
      busyId.value = item.id;
      try {
        await networkApi.deleteNlb(props.cfgId, item.id, props.region || undefined, props.compartment || undefined);
        toast("已发起删除 NLB", "success");
        await load();
      } catch (err) {
        toast(err.message, "error");
      } finally {
        busyId.value = "";
      }
    }

    onMounted(load);
    watch(() => [props.cfgId, props.region, props.compartment], load);

    return () =>
      h("div", { class: "space-y-4" }, [
        h("div", { class: "flex flex-wrap items-center gap-2" }, [
          h(
            UiButton,
            { variant: "primary", onClick: openCreate },
            { default: () => [h(unref(PlusIcon), { class: "size-3.5", "aria-hidden": "true" }), " 创建 NLB"] }
          ),
          h(
            UiButton,
            { variant: "secondary", loading: loading.value, onClick: load },
            { default: () => [h(unref(RefreshIcon), { class: "size-3.5", "aria-hidden": "true" }), " 刷新"] }
          ),
          h("div", { class: "flex-1" }),
          h("span", { class: "text-xs text-slate-500" }, `共 ${items.value.length} 个 NLB（Flexible NLB 本体免费）`),
        ]),

        h("section", { class: "panel p-4" }, [
          h("h3", { class: "mb-3 flex items-center gap-2 text-sm font-medium text-white" }, [
            h(unref(ScaleIcon), { class: "size-4 text-sky-300", "aria-hidden": "true" }),
            " 网络负载均衡器（NLB）",
          ]),
          items.value.length
            ? h(
                "div",
                { class: "divide-y divide-white/[0.06]" },
                items.value.map((x) =>
                  h("div", { key: x.id, class: "flex flex-wrap items-center gap-3 py-3" }, [
                    h("div", { class: "min-w-0 flex-1 space-y-1" }, [
                      h("div", { class: "flex flex-wrap items-center gap-2" }, [
                        h("span", { class: "truncate text-sm font-medium text-white" }, x.name || x.id),
                        h(UiBadge, { tone: stateTone(x.state) }, { default: () => x.state }),
                        h(UiBadge, { tone: x.isPrivate ? "amber" : "sky" }, { default: () => (x.isPrivate ? "私网" : "公网") }),
                        h(UiBadge, { tone: "slate" }, { default: () => `${x.listenerCount} 监听 · ${x.backendSetCount} 后端集` }),
                      ]),
                      h("div", { class: "flex flex-wrap items-center gap-2 text-xs" }, [
                        x.publicIpv4
                          ? h("span", { class: "net-code-pill" }, [
                              `v4: ${x.publicIpv4}`,
                              h(
                                "button",
                                {
                                  type: "button",
                                  class: "net-icon-btn",
                                  "aria-label": `复制公网 IPv4 ${x.name}`,
                                  onClick: () => copyText(x.publicIpv4, "NLB 公网 IPv4"),
                                },
                                [h(unref(CopyIcon), { class: "size-3", "aria-hidden": "true" })]
                              ),
                            ])
                          : null,
                        x.publicIpv6
                          ? h("span", { class: "net-code-pill" }, [
                              `v6: ${x.publicIpv6}`,
                              h(
                                "button",
                                {
                                  type: "button",
                                  class: "net-icon-btn",
                                  "aria-label": `复制公网 IPv6 ${x.name}`,
                                  onClick: () => copyText(x.publicIpv6, "NLB 公网 IPv6"),
                                },
                                [h(unref(CopyIcon), { class: "size-3", "aria-hidden": "true" })]
                              ),
                            ])
                          : null,
                        x.privateIpv4 ? h("span", { class: "font-mono text-[11px] text-slate-500" }, `内网 ${x.privateIpv4}`) : null,
                      ]),
                    ]),
                    h("div", { class: "flex items-center gap-2" }, [
                      h(
                        UiButton,
                        {
                          size: "sm",
                          variant: "secondary",
                          "aria-label": `查看详情与健康 ${x.name || x.id}`,
                          onClick: () => openDetail(x),
                        },
                        { default: () => "详情 / 健康" }
                      ),
                      h(
                        UiButton,
                        {
                          size: "sm",
                          variant: "danger",
                          loading: busyId.value === x.id,
                          "aria-label": `删除 NLB ${x.name || x.id}`,
                          onClick: () => onDelete(x),
                        },
                        { default: () => [h(unref(TrashIcon), { class: "size-3.5", "aria-hidden": "true" }), " 删除"] }
                      ),
                    ]),
                  ])
                )
              )
            : h("div", { class: "py-6 text-center text-xs text-slate-500" }, loading.value ? "加载中…" : "当前区域暂无 NLB"),
        ]),

        // NLB 详情与健康弹窗
        h(
          UiDialog,
          {
            modelValue: detailOpen.value,
            "onUpdate:modelValue": (v) => (detailOpen.value = v),
            title: `NLB 详情与健康 · ${detailItem.value?.name || ""}`,
            width: "max-w-2xl",
          },
          {
            default: () =>
              detailLoading.value
                ? h("div", { class: "py-8 text-center text-xs text-slate-500" }, "正在查询 NLB 详情与健康状况…")
                : detailItem.value
                  ? h("div", { class: "space-y-3 text-xs" }, [
                      h("div", { class: "flex flex-wrap items-center gap-2" }, [
                        h(UiBadge, { tone: stateTone(detailItem.value.state) }, { default: () => `生命周期：${detailItem.value.state}` }),
                        h(
                          UiBadge,
                          { tone: stateTone(detailItem.value.health?.status) },
                          { default: () => `总体健康：${detailItem.value.health?.status || "未知"}` }
                        ),
                      ]),
                      h("div", { class: "rounded-lg bg-white/[0.03] p-3 space-y-1.5" }, [
                        h("div", { class: "font-medium text-slate-200" }, "监听器（Listeners）"),
                        ...Object.entries(detailItem.value.listeners || {}).map(([name, ls]) =>
                          h("div", { key: name, class: "flex flex-wrap gap-2 font-mono text-[11px] text-slate-400" }, [
                            h("span", { class: "text-slate-200" }, name),
                            h("span", null, `${ls.protocol} : ${ls.port === 0 ? "任意(0)" : ls.port}`),
                            h("span", null, ls.ipVersion || "IPV4"),
                            h("span", null, `→ ${ls.defaultBackendSetName}`),
                          ])
                        ),
                      ]),
                      h("div", { class: "rounded-lg bg-white/[0.03] p-3 space-y-2" }, [
                        h("div", { class: "font-medium text-slate-200" }, "后端集与后端（Backend Sets）"),
                        ...Object.entries(detailItem.value.backendSets || {}).map(([name, bs]) =>
                          h("div", { key: name, class: "space-y-1 border-t border-white/[0.05] pt-2 first:border-0 first:pt-0" }, [
                            h("div", { class: "flex flex-wrap items-center gap-2" }, [
                              h("span", { class: "font-mono text-slate-200" }, name),
                              h(UiBadge, { tone: bs.isPreserveSource ? "amber" : "green" }, { default: () => (bs.isPreserveSource ? "保留源IP: 开" : "保留源IP: 关") }),
                              h(UiBadge, { tone: bs.isFailOpen ? "sky" : "slate" }, { default: () => (bs.isFailOpen ? "Fail Open: 开" : "Fail Open: 关") }),
                              bs.healthChecker?.port
                                ? h(UiBadge, { tone: "slate" }, { default: () => `健康检测 ${bs.healthChecker.protocol || "TCP"}:${bs.healthChecker.port}` })
                                : null,
                            ]),
                            ...(bs.backends || []).map((bk) =>
                              h("div", { key: bk.name || bk.ipAddress, class: "font-mono text-[11px] text-slate-400" }, `${bk.ipAddress}:${bk.port}`)
                            ),
                          ])
                        ),
                      ]),
                    ])
                  : null,
          }
        ),

        // 通用创建 NLB 弹窗（内联监听 + 后端集）
        h(
          UiDialog,
          {
            modelValue: createOpen.value,
            "onUpdate:modelValue": (v) => (createOpen.value = v),
            title: "创建网络负载均衡器（NLB）",
            width: "max-w-xl",
          },
          {
            default: () =>
              h("form", { class: "space-y-3", onSubmit: submitCreate }, [
                h("div", { class: "grid gap-3 sm:grid-cols-2" }, [
                  h(UiField, { label: "NLB 名称", required: "" }, {
                    default: () =>
                      h("input", {
                        class: "field text-xs",
                        placeholder: "如 ToSanjose",
                        value: form.displayName,
                        ...ID_INPUT_ATTRS,
                        onInput: (e) => (form.displayName = e.target.value),
                      }),
                  }),
                  h(UiField, { label: "部署子网（建议公网子网）", required: "" }, {
                    default: () =>
                      h(
                        "select",
                        { class: "field text-xs", value: form.subnetId, onChange: (e) => (form.subnetId = e.target.value) },
                        subnets.value.length
                          ? subnets.value.map((s) => h("option", { key: s.id, value: s.id }, `${s.name} (${s.cidr})`))
                          : [h("option", { value: "" }, "当前区域暂无可用子网")]
                      ),
                  }),
                ]),
                h("div", { class: "grid gap-3 sm:grid-cols-3" }, [
                  h(UiField, { label: "协议" }, {
                    default: () =>
                      h(
                        "select",
                        { class: "field text-xs", value: form.protocol, onChange: (e) => (form.protocol = e.target.value) },
                        [
                          h("option", { value: "TCP_AND_UDP" }, "TCP + UDP"),
                          h("option", { value: "TCP" }, "仅 TCP"),
                          h("option", { value: "UDP" }, "仅 UDP"),
                        ]
                      ),
                  }),
                  h(UiField, { label: "监听端口", hint: "0 表示任意端口" }, {
                    default: () =>
                      h("input", {
                        type: "number",
                        min: "0",
                        max: "65535",
                        class: "field text-xs",
                        value: form.listenPort,
                        onInput: (e) => (form.listenPort = Number(e.target.value)),
                      }),
                  }),
                  h(UiField, { label: "TCP 健康检查端口", required: "", hint: "默认 22，须为已放行且正在监听的端口（装有 fail2ban 建议避开 22）" }, {
                    default: () =>
                      h("input", {
                        type: "number",
                        min: "1",
                        max: "65535",
                        class: "field text-xs",
                        value: form.healthPort,
                        onInput: (e) => (form.healthPort = Number(e.target.value)),
                      }),
                  }),
                ]),
                h(UiField, { label: "后端专用 IPv4", required: "", hint: "跨区转发请填写对端机器专用内网 IP（不能填公网 IP）" }, {
                  default: () =>
                    h("input", {
                      class: "field font-mono text-xs",
                      placeholder: "10.0.0.114",
                      value: form.backendIp,
                      ...ID_INPUT_ATTRS,
                      onInput: (e) => (form.backendIp = e.target.value),
                    }),
                }),
                h("div", { class: "flex flex-wrap gap-4 text-xs text-slate-300" }, [
                  h("label", { class: "inline-flex items-center gap-1.5" }, [
                    h("input", {
                      type: "checkbox",
                      checked: form.isFailOpen,
                      onChange: (e) => (form.isFailOpen = e.target.checked),
                    }),
                    "失败时打开（Fail Open，推荐）",
                  ]),
                  h("label", { class: "inline-flex items-center gap-1.5" }, [
                    h("input", {
                      type: "checkbox",
                      checked: form.isPreserveSource,
                      onChange: (e) => (form.isPreserveSource = e.target.checked),
                    }),
                    "保留源 IP（跨区 IP 后端必须关闭）",
                  ]),
                  h("label", { class: "inline-flex items-center gap-1.5" }, [
                    h("input", {
                      type: "checkbox",
                      checked: form.enableIpv6,
                      onChange: (e) => (form.enableIpv6 = e.target.checked),
                    }),
                    "同时启用 IPv6 双栈",
                  ]),
                ]),
                form.enableIpv6
                  ? h(UiField, { label: "后端 IPv6 地址", required: "" }, {
                      default: () =>
                        h("input", {
                          class: "field font-mono text-xs",
                          placeholder: "2603:c024:...",
                          value: form.backendIpv6,
                          ...ID_INPUT_ATTRS,
                          onInput: (e) => (form.backendIpv6 = e.target.value),
                        }),
                    })
                  : null,
                h("div", { class: "flex justify-end gap-2 pt-2" }, [
                  h(UiButton, { type: "button", variant: "ghost", onClick: () => (createOpen.value = false) }, { default: () => "取消" }),
                  h(UiButton, { type: "submit", variant: "primary", loading: creating.value }, { default: () => "创建 NLB" }),
                ]),
              ]),
          }
        ),
      ]);
  },
});
