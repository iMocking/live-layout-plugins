/**
 * DEC-91 P3 / DEC-94 · 「直播数据源」页（卡 A 四字段热改 + 链路只读读数）—— 纯模型 + markup，不碰 DOM
 *
 * 这一页能诚实承诺的比样机少，少的那几项全部写在页面上，理由都是网关现读而不是推测：
 *
 *  - **热改不落盘**：`config.apply` 只动运行态，重启网关就回 `config.yaml` 的种子值。样机那枚
 *    「写盘」按钮属于 P4 的 YAML 帧面（DEC-92 同一件事），本批没有，所以也不许画出可点的写盘控件。
 *  - **没有回执帧**：`internal/hub/inbound.go:166-203` 处理完 config.apply 只动计数——
 *    `OutcomeConfig` 在网关里没有下游消费者。于是「改了有没有生效」只能靠旁证，见 `heldPaths()`
 *    与 `outcomes()`；把「发出去了」写成「生效了」是这一页最容易犯的谎。
 *  - **切通道会重启数据源**：`internal/transport/server.go:593` 仅当改动含 `source.active` /
 *    `source.seed` 才 `restartSource`，重启后源发一条状态 → `hub.PublishStatus` 广播 `link.status`。
 *    这条广播是本机层唯一看得见的生效证据，也是 `collect.ts` 留最近一份 `link.status` 的原因。
 *  - **enhancer 两枚开关没有任何可见回执**：既不过跨字段校验（`crossFieldIssues` 的唯一调用点在
 *    `internal/contract/config.go:541`，热改路径不经过它），也不触发重启，只能等下一次
 *    `session.snapshot` 对齐。两枚只开一枚时网关**照收不报错**，所以这一页必须自己点名（DEC-11
 *    的双开关摩擦设计在热改面上是缺位的）。
 *  - **卡 B（房间号 / SESSDATA / codeRef / 落点文件）本批留位**：`runtimecfg.EffectiveView`
 *    （`internal/runtimecfg/runtimecfg.go:122-137`）只投影 source / thresholds / audio / feed 四段，
 *    凭据与配置文件路径根本不在 ops 这条 WS 上；而本机层的分区纪律是不 fetch /status、
 *    不建第二条连接（REQ-8 / AC-A-09）。所以那一格只说「为什么没有」，不画假读数。
 *  - **样机链路读数里的 `available` 没有字段源**：占位源与桩源发的状态对象只有
 *    `kind/state/degraded/reasonCode/sinceTs`（`internal/source/sources.go:40-49`、
 *    `internal/source/stub_source.go:508`），`Available()` 是 Go 侧方法、不进帧。按
 *    T-2.7 诊断面的同一条规矩处理：没有字段源就不外显，点名原因，不冒充实测读数。
 *
 * 外部数据一律现校（与另外三块面板同规）：快照的 `config` / `link` 是网关侧扩展段，契约里
 * 没有这些键（DEC-35 / AC-A-52），形制变了要退化成空占位，而不是让一页面板炸掉。
 */
import { EMPTY_VALUE_PLACEHOLDER, SOURCE_KINDS, isSourceKind } from "@soforge/live-layout-shared";
import type { OpsCollector } from "./collect.ts";
import { clockSecondsText, escapeOpsText, readBlock } from "./dom.ts";

/** 热改帧型（DEC-21 的写通道之一）：载荷只有一个键的 patch，见 `buildSourcePatch` 的「一控件一帧」 */
export const CONFIG_APPLY_TYPE = "config.apply";

/** 卡 A 的四个控件位（键名即 `data-lh-ops-src` 的取值，壳与接线共用这一份） */
export const SOURCE_FIELDS = Object.freeze({
  active: "active",
  seed: "seed",
  enhancerEnabled: "enhancerEnabled",
  enhancerAckRisk: "enhancerAckRisk",
} as const);
export type SourceField = keyof typeof SOURCE_FIELDS;

export const SOURCE_FIELD_LIST = Object.freeze(Object.values(SOURCE_FIELDS));

/** `data-lh-ops-src` 的取值来自 DOM，先过这道门再进模型（第四枚控件之外的名字一律不认） */
export function isSourceField(value: unknown): value is SourceField {
  return (SOURCE_FIELD_LIST as readonly string[]).includes(String(value));
}

/** 控件 → 运行态键路径（外显用；与网关 `leafTargets` 的 `path` 一侧逐字相同） */
export const SOURCE_PATHS: Readonly<Record<SourceField, string>> = Object.freeze({
  active: "source.active",
  seed: "source.seed",
  enhancerEnabled: "source.enhancer.enabled",
  enhancerAckRisk: "source.enhancer.ackRisk",
});

/** 桩源种子的契约取值区间（`internal/contract/config.go:116-122`：整数、min 0、max 1e9） */
export const SOURCE_SEED_MIN = 0;
export const SOURCE_SEED_MAX = 1e9;

/** 通道中文标签与「切过去会怎样」——后一句是这一页最该在按下之前说清的话 */
export const SOURCE_KIND_LABELS: Readonly<Record<string, string>> = Object.freeze({
  stub: "桩数据",
  open: "官方通道",
  enhancer: "非官方增强",
});

export const SOURCE_KIND_NOTICES: Readonly<Record<string, string>> = Object.freeze({
  stub: "本机演示流，离线可跑；当前唯一真出事件的通道",
  open: "本仓未接入（T-3.1～T-3.6 未落）：切过去会立刻变 unconfigured，普通弹幕停流",
  enhancer: "本仓未接入且需 enhancer 双开关同真：切过去同样停流",
});

const STATE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  connected: "已连接",
  disconnected: "已断开",
  degraded: "降级",
  unconfigured: "未就绪",
});

const REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "source-not-ready": "该通道尚未实现，占位源不发事件",
  "source-disabled": "非官方增强未启用（enhancer 双开关不同真）",
  "stub-link-down": "桩源按计划停流",
  "stub-link-up": "桩源已连上",
});

export function sourceStateLabel(state: string): string {
  return STATE_LABELS[state] ?? "";
}

export function sourceReasonLabel(code: string): string {
  return REASON_LABELS[code] ?? "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function boolOf(value: unknown): boolean {
  return value === true;
}

/** 快照 `config.source` 段的现校投影；没收到快照时 `ready=false`（不知道现值就不该改） */
export interface SourceConfigView {
  ready: boolean;
  /** 契约值 `stub` / `open` / `enhancer`；形制外原样留着，不夹回三档之一 */
  active: string;
  /** 契约形制的整数读数；缺字段 / 非整数 → null（控件留空，绝不画成 0） */
  seed: number | null;
  /** 快照里的**原样**读数文本：非整数时它才是「网关此刻真正写着的值」 */
  seedText: string;
  enhancerEnabled: boolean;
  enhancerAckRisk: boolean;
}

const EMPTY_CONFIG: SourceConfigView = Object.freeze({
  ready: false,
  active: "",
  seed: null,
  seedText: "",
  enhancerEnabled: false,
  enhancerAckRisk: false,
});

export function sourceConfigOf(collector: OpsCollector): SourceConfigView {
  const ext = collector.extensions();
  if (ext === null) return EMPTY_CONFIG;
  const source = asRecord(asRecord(ext.config)["source"]);
  if (Object.keys(source).length === 0) return EMPTY_CONFIG;
  const active = source["active"];
  const seed = source["seed"];
  const enhancer = asRecord(source["enhancer"]);
  return {
    ready: true,
    active: typeof active === "string" ? active : "",
    // 契约要整数（internal/contract/config.go:116-122），所以非整数只进 seedText、不进 seed：
    // 控件的 value 必须是能原样写回去的值，悄悄 floor 一份等于把快照改了。
    seed: typeof seed === "number" && Number.isInteger(seed) ? seed : null,
    seedText: seed === undefined ? "" : String(seed),
    enhancerEnabled: boolOf(enhancer["enabled"]),
    enhancerAckRisk: boolOf(enhancer["ackRisk"]),
  };
}

/** 链路读数：优先本机刚收到的 `link.status` 广播，其次握手快照里的 `link` 段 */
export interface LinkRead {
  kind: string;
  state: string;
  degraded: boolean;
  reasonCode: string | null;
  sinceTs: number | null;
  /** 读数出处：广播 / 快照 / 两者都没有——同一格必须说得出是谁给的数 */
  from: "link.status" | "snapshot" | "none";
  receivedTs: number | null;
}

const EMPTY_LINK: LinkRead = Object.freeze({
  kind: "",
  state: "",
  degraded: false,
  reasonCode: null,
  sinceTs: null,
  from: "none",
  receivedTs: null,
});

function statusRows(rec: Record<string, unknown>): {
  kind: string;
  state: string;
  degraded: boolean;
  reasonCode: string | null;
  sinceTs: number | null;
} {
  const inner = asRecord(rec["status"]);
  const holder = Object.keys(inner).length > 0 ? inner : rec;
  const reason = rec["reasonCode"] ?? holder["reasonCode"];
  const since = holder["sinceTs"];
  return {
    kind: typeof holder["kind"] === "string" ? holder["kind"] : "",
    state: typeof holder["state"] === "string" ? holder["state"] : "",
    degraded: rec["degraded"] === true || holder["degraded"] === true,
    reasonCode: typeof reason === "string" ? reason : null,
    sinceTs: typeof since === "number" && Number.isFinite(since) ? since : null,
  };
}

export function linkReadOf(collector: OpsCollector): LinkRead {
  const live = collector.linkStatus();
  if (live !== null) {
    return {
      kind: live.kind,
      state: live.state,
      degraded: live.degraded,
      reasonCode: live.reasonCode,
      sinceTs: live.sinceTs,
      from: "link.status",
      receivedTs: live.receivedTs,
    };
  }
  const ext = collector.extensions();
  if (ext === null) return EMPTY_LINK;
  const rows = statusRows(asRecord(ext.link));
  if (rows.kind === "" && rows.state === "") return EMPTY_LINK;
  return { ...rows, from: "snapshot", receivedTs: null };
}

/**
 * 一条已发出的热改帧的追踪。三枚基线数（值 / 时刻 / 当时的计数）是判据的一部分：
 * 「改动后新到的一条 link.status」才算旁证，握手时那条旧广播不算。
 */
interface Outstanding {
  value: string;
  /** 发出时刻（本机钟，与 `LinkStatusView.receivedTs` 同侧可比） */
  at: number;
  snapshots: number;
  linkStatuses: number;
  /** 已由 link.status 旁证（active 的 kind 对上，或 seed 触发的重启可见） */
  corroborated: boolean;
}

export interface SourceOutcome {
  path: string;
  /** 结论文本（已佐证 / 已对齐 / 与快照分歧）；不含键路径 */
  text: string;
  tone: "ok" | "warn" | "bad";
}

/** 一控件一帧的提交意图：ok 才允许发帧，reason 是要外显的原话 */
export type SourcePlan =
  { ok: true; payload: Record<string, unknown>; value: string } | { ok: false; reason: string };

export interface SourceModel {
  config(): SourceConfigView;
  link(): LinkRead;
  /** 已发帧、还等下一次 `session.snapshot` 对齐的键路径；这些控件的值由本机撑着不回滚 */
  heldPaths(): string[];
  /** 在途字段（控件值回写跳过它们）；与 heldPaths 同一批，只是键名形制 */
  heldFields(): SourceField[];
  /** 最近几条改动结论（新→旧，最多 `OUTCOME_KEEP` 条） */
  outcomes(): SourceOutcome[];
  /** 本通道读数说明：切到未接入通道后的停流预告 */
  kindNotice(): string;
  /** enhancer 两枚只开了一枚时的点名；两枚一致时为空串 */
  dualSwitchNotice(): string;
  /** 每帧到达后调一次：吸收 link.status 旁证与快照对齐（无定时器，REQ-8） */
  sync(): void;
  /** 控件提交：现校 + 组一控件一帧的载荷；不合法或不知道现值 → 带原因，绝不盲发 */
  plan(field: SourceField, raw: string | boolean): SourcePlan;
  /** 帧写不出去（链路未就绪）时登记，别让在途里躺着一帧没发的改动 */
  noteSendFailed(field: SourceField): void;
  /** 记录一帧已写出（`send` 回 true 后调） */
  markSent(field: SourceField, value: string): void;
}

/** 结论区只留最近几条：长跑不涨，也够看清「刚按的那几下」 */
const OUTCOME_KEEP = 4;

export function createSourceModel(
  collector: OpsCollector,
  opts: { now?: () => number } = {},
): SourceModel {
  const now = opts.now ?? (() => Date.now());
  const outstanding = new Map<SourceField, Outstanding>();
  const outcomes: SourceOutcome[] = [];
  /** 上一次 sync 看到的读数，用来判断「这一帧之后有没有新证据」 */
  let seenSnapshots = 0;
  let seenLinkStatuses = 0;

  function pushOutcome(path: string, text: string, tone: SourceOutcome["tone"]): void {
    outcomes.unshift({ path, text, tone });
    if (outcomes.length > OUTCOME_KEEP) outcomes.length = OUTCOME_KEEP;
  }

  /** 在途字段：控件值回写要跳过它们，`heldPaths()` 只是同一件事的文本形制 */
  function heldFields(): SourceField[] {
    return SOURCE_FIELD_LIST.filter((field) => outstanding.has(field));
  }

  function align(field: SourceField, cfg: SourceConfigView, link: LinkRead): void {
    const rec = outstanding.get(field);
    if (rec === undefined) return;
    const path = SOURCE_PATHS[field];
    const current = configValueOf(field, cfg);
    outstanding.delete(field);
    if (current === rec.value) {
      pushOutcome(path, `快照已对齐为 ${rec.value}`, "ok");
      return;
    }
    if (field === SOURCE_FIELDS.active && link.from === "link.status" && link.kind === rec.value) {
      // 链路已按新值重启，快照却还是旧值：改动生效了，只是投影来自更早的那一帧
      pushOutcome(path, `链路已按 ${rec.value} 重启（快照仍是 ${current || "空"}）`, "ok");
      return;
    }
    pushOutcome(path, `快照显示 ${current || "空"}，与发出的 ${rec.value} 不一致`, "bad");
  }

  return {
    config() {
      return sourceConfigOf(collector);
    },
    link() {
      return linkReadOf(collector);
    },
    heldPaths() {
      return heldFields().map((field) => SOURCE_PATHS[field]);
    },
    heldFields,
    outcomes() {
      return outcomes.map((row) => ({ ...row }));
    },
    kindNotice() {
      const cfg = sourceConfigOf(collector);
      const shown = outstanding.get(SOURCE_FIELDS.active)?.value ?? cfg.active;
      return SOURCE_KIND_NOTICES[shown] ?? "";
    },
    dualSwitchNotice() {
      const cfg = sourceConfigOf(collector);
      const shownEnabled =
        outstanding.get(SOURCE_FIELDS.enhancerEnabled)?.value ?? String(cfg.enhancerEnabled);
      const shownRisk =
        outstanding.get(SOURCE_FIELDS.enhancerAckRisk)?.value ?? String(cfg.enhancerAckRisk);
      if (shownEnabled === shownRisk) return "";
      return "enhancer 两枚开关只开了一个：网关仍接受这次热改（热改不过跨字段校验），切到 enhancer 通道也不会建立连接";
    },
    sync() {
      const counters = collector.counters();
      if (outstanding.size === 0) {
        seenSnapshots = counters.snapshots;
        seenLinkStatuses = counters.linkStatuses;
        return;
      }
      const cfg = sourceConfigOf(collector);
      const link = linkReadOf(collector);
      // 旁证一：active / seed 的改动会让网关重启数据源 → 新一条 link.status
      if (counters.linkStatuses > seenLinkStatuses && link.from === "link.status") {
        const active = outstanding.get(SOURCE_FIELDS.active);
        if (active !== undefined && !active.corroborated && link.kind === active.value) {
          active.corroborated = true;
          pushOutcome(SOURCE_PATHS.active, `link.status 已回显 kind=${link.kind}`, "ok");
        }
        const seed = outstanding.get(SOURCE_FIELDS.seed);
        if (seed !== undefined && !seed.corroborated) {
          seed.corroborated = true;
          pushOutcome(SOURCE_PATHS.seed, "链路已重启（同种子重放同一序列，REQ-25）", "ok");
        }
      }
      // 旁证二：新快照带来的 config 段是权威对齐点
      if (counters.snapshots > seenSnapshots && cfg.ready) {
        for (const field of [...outstanding.keys()]) align(field, cfg, link);
      }
      seenSnapshots = counters.snapshots;
      seenLinkStatuses = counters.linkStatuses;
    },
    plan(field, raw) {
      const cfg = sourceConfigOf(collector);
      if (!cfg.ready) {
        return { ok: false, reason: "尚未收到 session.snapshot：不知道现值就不发（盲改看不见）" };
      }
      if (field === SOURCE_FIELDS.active) {
        const value = String(raw).trim();
        if (!isSourceKind(value)) {
          return {
            ok: false,
            reason: `未发送：${value || EMPTY_VALUE_PLACEHOLDER} 不在三档通道里（契约 enum 只有 stub / open / enhancer）`,
          };
        }
        return { ok: true, payload: { patch: { source: { active: value } } }, value };
      }
      if (field === SOURCE_FIELDS.seed) {
        const text = String(raw).trim();
        const value = Number(text);
        if (text === "" || !Number.isInteger(value)) {
          return {
            ok: false,
            reason: `未发送：种子要整数（刚填的是 ${text || EMPTY_VALUE_PLACEHOLDER}）`,
          };
        }
        if (value < SOURCE_SEED_MIN || value > SOURCE_SEED_MAX) {
          return {
            ok: false,
            reason: `未发送：种子要落在 ${String(SOURCE_SEED_MIN)}～1e9（刚填的是 ${String(value)}）`,
          };
        }
        return { ok: true, payload: { patch: { source: { seed: value } } }, value: String(value) };
      }
      const on = raw === true;
      const leaf = field === SOURCE_FIELDS.enhancerEnabled ? "enabled" : "ackRisk";
      return {
        ok: true,
        payload: { patch: { source: { enhancer: { [leaf]: on } } } },
        value: String(on),
      };
    },
    noteSendFailed(field) {
      pushOutcome(SOURCE_PATHS[field], "帧未写出：链路未就绪（运行态未改动）", "bad");
    },
    markSent(field, value) {
      outstanding.set(field, {
        value,
        at: now(),
        snapshots: collector.counters().snapshots,
        linkStatuses: collector.counters().linkStatuses,
        corroborated: false,
      });
      seenSnapshots = collector.counters().snapshots;
      seenLinkStatuses = collector.counters().linkStatuses;
      const path = SOURCE_PATHS[field];
      if (field === SOURCE_FIELDS.enhancerEnabled || field === SOURCE_FIELDS.enhancerAckRisk) {
        pushOutcome(path, `已发出 ${value}，无回执帧：等下一次快照才看得见`, "warn");
      } else {
        pushOutcome(path, `已发出 ${value}，等 link.status 或下一次快照佐证`, "warn");
      }
    },
  };
}

/** 某字段在当前配置投影里的值（字符串形制，与 pending 记录的 `value` 同型别，好比较） */
export function configValueOf(field: SourceField, cfg: SourceConfigView): string {
  if (!cfg.ready) return "";
  if (field === SOURCE_FIELDS.active) return cfg.active;
  if (field === SOURCE_FIELDS.seed) return cfg.seed === null ? "" : String(cfg.seed);
  if (field === SOURCE_FIELDS.enhancerEnabled) return String(cfg.enhancerEnabled);
  return String(cfg.enhancerAckRisk);
}

/**
 * 控件值回写意图。`held` 里的字段跳过：`config.apply` 没有回执，快照在改动后不会立刻再来，
 * 若每次都按旧快照重刷控件，刚选的那一档会被静默退回上一档——那是把「已经发出去的改动」
 * 显示成「没生效」，比不回写更糟。对齐点由 `sync()` 的快照分支负责。
 */
export interface SourceControlPatch {
  field: SourceField;
  kind: "value" | "checked";
  text: string;
}

export function sourceControlPatches(
  cfg: SourceConfigView,
  held: ReadonlySet<SourceField>,
): SourceControlPatch[] {
  if (!cfg.ready) return [];
  const out: SourceControlPatch[] = [];
  if (!held.has(SOURCE_FIELDS.active)) {
    out.push({ field: SOURCE_FIELDS.active, kind: "value", text: cfg.active });
  }
  if (!held.has(SOURCE_FIELDS.seed)) {
    out.push({
      field: SOURCE_FIELDS.seed,
      kind: "value",
      text: cfg.seedText,
    });
  }
  if (!held.has(SOURCE_FIELDS.enhancerEnabled)) {
    out.push({
      field: SOURCE_FIELDS.enhancerEnabled,
      kind: "checked",
      text: String(cfg.enhancerEnabled),
    });
  }
  if (!held.has(SOURCE_FIELDS.enhancerAckRisk)) {
    out.push({
      field: SOURCE_FIELDS.enhancerAckRisk,
      kind: "checked",
      text: String(cfg.enhancerAckRisk),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 渲染
 * ------------------------------------------------------------------ */

/** 面板主体（四控件 + 三块读数容器）：挂载时写一次，之后只回写控件值与读数 */
export function renderSourceShell(): string {
  const options = SOURCE_KINDS.map(
    (kind) =>
      `      <option value="${kind}">${escapeOpsText(`${SOURCE_KIND_LABELS[kind]} ${kind}`)}</option>`,
  ).join("\n");
  return [
    '<div class="lh-ops-toolbar">',
    '  <label class="lh-ops-lbl" for="lh-ops-src-active">当前通道</label>',
    '  <select class="lh-ops-inp lh-ops-inp--select" id="lh-ops-src-active" data-lh-ops-src="active">',
    options,
    "  </select>",
    '  <label class="lh-ops-lbl" for="lh-ops-src-seed">桩源种子</label>',
    `  <input class="lh-ops-inp lh-ops-inp--num" id="lh-ops-src-seed" type="number" min="${String(SOURCE_SEED_MIN)}" max="${String(SOURCE_SEED_MAX)}" step="1" data-lh-ops-src="seed" />`,
    '  <span class="lh-ops-spacer"></span>',
    '  <span class="lh-ops-lbl" data-lh-ops-value="src-dirty">待对齐 0</span>',
    "</div>",
    '<div class="lh-ops-toolbar">',
    '  <label class="lh-ops-lbl lh-ops-lbl--inline">',
    '    <input class="lh-ops-inp" type="checkbox" data-lh-ops-src="enhancerEnabled" /> 允许非官方连接',
    '    <span class="lh-ops-lbl">source.enhancer.enabled</span>',
    "  </label>",
    '  <label class="lh-ops-lbl lh-ops-lbl--inline">',
    '    <input class="lh-ops-inp" type="checkbox" data-lh-ops-src="enhancerAckRisk" /> 已确认存续与合规风险',
    '    <span class="lh-ops-lbl">source.enhancer.ackRisk</span>',
    "  </label>",
    "</div>",
    '  <p class="lh-ops-note">',
    "    这四项是<b>热改</b>：走 <b>config.apply</b> 只动运行态、<b>不写盘</b>，重启网关就回",
    "    config.yaml 的种子值。写盘与逐键还原归 DEC-92 的参数配置页。",
    "  </p>",
    '  <div class="lh-ops-read" data-lh-ops="src-effect"></div>',
    '  <div class="lh-ops-read" data-lh-ops="src-link"></div>',
    '  <div class="lh-ops-read" data-lh-ops="src-scope"></div>',
  ].join("\n");
}

function linkRow(label: string, value: string): readonly [string, string] {
  return [label, value] as const;
}

/** 链路读数（只读）：出处说清楚是广播还是握手快照 */
export function renderSourceLinkRead(link: LinkRead): string {
  if (link.from === "none") {
    return readBlock([
      linkRow(
        "链路读数",
        `${EMPTY_VALUE_PLACEHOLDER}（还没收到 link.status，也没有带 link 段的握手快照）`,
      ),
    ]);
  }
  const originText =
    link.from === "link.status"
      ? `link.status 广播 · 本机收到于 ${link.receivedTs === null ? EMPTY_VALUE_PLACEHOLDER : clockSecondsText(link.receivedTs)}`
      : "session.snapshot 的 link 段（网关侧扩展，只本机层消费）";
  const stateLabel = sourceStateLabel(link.state);
  const reasonLabel = link.reasonCode === null ? "" : sourceReasonLabel(link.reasonCode);
  return readBlock([
    linkRow("读数出处", `<b>${escapeOpsText(originText)}</b>`),
    linkRow(
      "kind",
      link.kind === ""
        ? EMPTY_VALUE_PLACEHOLDER
        : `<b>${escapeOpsText(link.kind)}</b>（${escapeOpsText(SOURCE_KIND_LABELS[link.kind] ?? "未知通道")}）`,
    ),
    linkRow(
      "state",
      link.state === ""
        ? EMPTY_VALUE_PLACEHOLDER
        : `<b>${escapeOpsText(link.state)}</b>${stateLabel === "" ? "" : `（${escapeOpsText(stateLabel)}）`}`,
    ),
    linkRow("degraded", link.degraded ? "<b>true</b>" : "false"),
    linkRow(
      "reasonCode",
      link.reasonCode === null
        ? EMPTY_VALUE_PLACEHOLDER
        : `<b>${escapeOpsText(link.reasonCode)}</b>${reasonLabel === "" ? "" : `（${escapeOpsText(reasonLabel)}）`}`,
    ),
    linkRow("sinceTs", link.sinceTs === null ? "帧里没有该字段" : clockSecondsText(link.sinceTs)),
  ]);
}

/** 刚发出的改动：pending / 旁证 / 分歧，逐条外显（config.apply 无回执，所以这块必须存在） */
export function renderSourceEffectRead(model: SourceModel, sendNotice: string): string {
  const rows: (readonly [string, string])[] = [];
  const held = model.heldPaths();
  rows.push(
    linkRow(
      "待对齐",
      held.length === 0
        ? "0 项（无在途热改）"
        : `<b>${String(held.length)}</b> 项：${escapeOpsText(held.join(" / "))}`,
    ),
  );
  const outcomes = model.outcomes();
  if (outcomes.length > 0) {
    const text = outcomes.map((row) => `${row.path}：${escapeOpsText(row.text)}`).join(" ／ ");
    rows.push(linkRow("改动结论", text));
  }
  const kindNotice = model.kindNotice();
  if (kindNotice !== "") rows.push(linkRow("通道说明", escapeOpsText(kindNotice)));
  const dual = model.dualSwitchNotice();
  if (dual !== "") rows.push(linkRow("双开关", escapeOpsText(dual)));
  if (sendNotice !== "") rows.push(linkRow("操作结果", escapeOpsText(sendNotice)));
  return readBlock(rows);
}

/** 本批留位说明（卡 B + 写盘）：说清「为什么这一页没有」，而不是画一格假读数 */
export function renderSourceScopeRead(): string {
  return readBlock([
    linkRow(
      "凭据（房间号 / SESSDATA / codeRef）",
      "本页留位：EffectiveView 只投影 source / thresholds / audio / feed 四段，凭据不在 ops 这条 WS 上；写帧归 DEC-92 的 secrets.set（P4）",
    ),
    linkRow(
      "落点文件 / 备份 / secrets 段数",
      "本页留位：这三项来自网关 /status，本机层不 fetch /status（REQ-8 / AC-A-09），只读外显归 T-2.7 的链路与诊断页",
    ),
    linkRow("写盘", "本页无写盘控件：热改不落盘，避免画出按了没用的按钮"),
  ]);
}
