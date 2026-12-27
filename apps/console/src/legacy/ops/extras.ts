/**
 * 运营台其余七页的界面层（v2 补全 + 真实接入）。
 *
 * 数据来源与边界（与全仓同一条纪律：有字段源才读数，没有就如实说没有）：
 *  - 翻牌与上屏：候选来自本机收帧缓冲里的 `pin.ask` 事件（带 refId），「上屏」发 `action.pin {refId}`；
 *    网关没有撤销通道，所以不画撤销按钮。
 *  - 提示音与阈值：读快照 `config` 的 `audio{enabled,volume}` 与 `thresholds{giftCoin}`，
 *    改动经 `config.apply` 热改；「试听」由 WebAudio 现算，不引入音频资源。
 *  - 不上屏名单：`/status.filter` 给条数/加载时刻/解析错误（名单原文不进状态端点），
 *    追加发 `filter.append {line}`，重读发 `config.apply {filter:{reload:true}}`。
 *  - 链路控制：「重连链路」在本机重连 WS；启动/停止源与结束场次仍受 G2 闸门约束，只读禁用。
 *  - 链路与诊断 / 持久化与恢复 / 操作与状态日志：读 `collector` 只读读数。
 * 本模块只产出 markup 字符串，DOM 读写与发帧仍在 `panels.ts`。
 */
import type { OpsCollector } from "./collect.ts";
import { clockSecondsText, escapeOpsText, opsText } from "./dom.ts";

function disabledBtn(label: string, title: string): string {
  return `<button type="button" class="lh-ops-btn" disabled title="${escapeOpsText(title)}">${escapeOpsText(label)}</button>`;
}

function noticeHtml(notice: string, tone: "ok" | "warn" | "" = ""): string {
  if (notice === "") return "";
  return `<p class="lh-ops-notice${tone === "" ? "" : ` lh-ops-notice--${tone}`}" data-lh-ops="notice">${escapeOpsText(notice)}</p>`;
}

function emptyState(title: string, note: string, bullets: readonly string[] = []): string {
  return (
    '<div class="lh-ops-empty">' +
    `<b>${escapeOpsText(title)}</b><p>${escapeOpsText(note)}</p>` +
    (bullets.length === 0
      ? ""
      : '<ul class="lh-ops-empty-list">' +
        bullets.map((b) => `<li>${escapeOpsText(b)}</li>`).join("") +
        "</ul>") +
    "</div>"
  );
}

/* ------------------------------ 翻牌与上屏 ------------------------------ */

export interface PinCandidate {
  readonly refId: string;
  readonly text: string;
  readonly who: string;
  readonly ts: number;
}

export interface PinState {
  readonly candidates: readonly PinCandidate[];
  readonly notice: string;
  readonly pinned: string;
}

export function renderPinPanel(state: PinState): string {
  const list =
    state.candidates.length === 0
      ? emptyState("暂无翻牌候选", "候选来自本机收到的 pin.ask 事件；当前缓冲里没有这类事件。", [
          "收到 pin.ask 后会在本页列出，点「上屏」发送 action.pin {refId}",
          "网关没有撤销通道，本页不提供撤销",
        ])
      : '<ul class="lh-ops-pin-list">' +
        state.candidates
          .map((c) => {
            const on = c.refId === state.pinned;
            return (
              '<li class="lh-ops-pin-row' +
              (on ? " is-on" : "") +
              '">' +
              `<span class="lh-ops-pin-t">${escapeOpsText(clockSecondsText(c.ts))}</span>` +
              `<span class="lh-ops-pin-who">${opsText(c.who)}</span>` +
              `<span class="lh-ops-pin-txt" title="${escapeOpsText(c.text)}">${opsText(c.text)}</span>` +
              `<code class="lh-ops-pin-ref">${escapeOpsText(c.refId)}</code>` +
              `<button type="button" class="lh-ops-btn lh-ops-btn--sm" data-lh-ops-act="pin-apply" data-lh-ops-key="${escapeOpsText(c.refId)}"${on ? " disabled" : ""}>${on ? "已上屏" : "上屏"}</button>` +
              "</li>"
            );
          })
          .join("") +
        "</ul>";
  return (
    '<div class="lh-ops-toolbar">' +
    `<span class="lh-ops-lbl">候选 <b>${String(state.candidates.length)}</b> 条</span>` +
    '<span class="lh-ops-spacer"></span>' +
    '<span class="lh-ops-lbl">上屏动作发 action.pin · 无撤销通道</span>' +
    "</div>" +
    list +
    noticeHtml(state.notice, "ok")
  );
}

/* ------------------------------ 提示音与阈值 ------------------------------ */

export interface AudioConfig {
  readonly enabled: boolean;
  readonly volume: number;
  readonly giftCoin: number;
}

export interface AudioState {
  readonly cfg: AudioConfig | null;
  readonly notice: string;
}

export function renderAudioPanel(state: AudioState): string {
  const cfg = state.cfg;
  const off = cfg === null ? " disabled" : "";
  const enabled = cfg?.enabled === true;
  const volume = cfg?.volume ?? 0.4;
  const giftCoin = cfg?.giftCoin ?? 5000;
  return (
    '<div class="lh-ops-twocol">' +
    '<section class="lh-ops-card"><h3 class="lh-ops-sec">提示音</h3>' +
    (cfg === null
      ? emptyState(
          "尚未收到配置快照",
          "连接建立并收到 session.snapshot 后，这里会显示当前音频配置。",
        )
      : "") +
    '<div class="lh-ops-ctlrow">' +
    `<label class="lh-ops-lbl lh-ops-lbl--inline"><input type="checkbox" data-lh-ops-audio="enabled"${enabled ? " checked" : ""}${off} />提示音总开关</label>` +
    '<span class="lh-ops-spacer"></span>' +
    `<button type="button" class="lh-ops-btn lh-ops-btn--sm" data-lh-ops-act="audio-preview"${off}>试听</button>` +
    "</div>" +
    '<div class="lh-ops-ctlrow">' +
    `<label class="lh-ops-lbl">音量 <b data-lh-ops-value="audio-volume">${volume.toFixed(2)}</b></label>` +
    `<input class="lh-ops-range" type="range" min="0" max="1" step="0.05" value="${String(volume)}" data-lh-ops-audio="volume"${off} />` +
    "</div>" +
    '<p class="lh-ops-note">提示音由 WebAudio 现算，不引入音频资源，也不做 TTS；只在本机层播放，不进推流音轨。</p>' +
    "</section>" +
    '<section class="lh-ops-card"><h3 class="lh-ops-sec">礼物阈值</h3>' +
    '<div class="lh-ops-ctlrow">' +
    '<label class="lh-ops-lbl">礼物金瓜子阈值</label>' +
    `<input class="lh-ops-inp lh-ops-inp--num" type="number" min="1" max="${String(1000 * 10000)}" step="1" value="${String(giftCoin)}" data-lh-ops-audio="giftCoin"${off} />` +
    '<span class="lh-ops-lbl">价值 ≥ 该值才进入观众可见层</span>' +
    "</div>" +
    '<p class="lh-ops-note">改动经 config.apply 热改，即时生效、不写盘；重启网关后回到配置文件里的种子值。</p>' +
    "</section>" +
    "</div>" +
    noticeHtml(state.notice, "ok")
  );
}

/* ------------------------------ 不上屏名单 ------------------------------ */

export interface FilterStatus {
  readonly exists: boolean;
  readonly rules: number;
  readonly skipped: number;
  readonly loadedTs: number | null;
  readonly detail: string;
}

export interface FilterState {
  readonly status: FilterStatus | null;
  readonly error: string;
  readonly notice: string;
}

export function renderFilterListPanel(state: FilterState): string {
  const st = state.status;
  const statusHtml =
    state.error !== ""
      ? `<div class="lh-ops-empty"><b>读取失败</b><p>${escapeOpsText(state.error)}</p></div>`
      : st === null
        ? emptyState(
            "尚未读取名单状态",
            "点「刷新状态」读取 /status.filter（只给条数与加载时刻，名单原文不进状态端点）。",
          )
        : '<dl class="lh-ops-kv">' +
          `<dt>文件存在</dt><dd>${st.exists ? "<b>是</b>" : "<b>否</b>（未配置名单文件）"}</dd>` +
          `<dt>生效规则</dt><dd><b>${String(st.rules)}</b> 条</dd>` +
          `<dt>跳过行</dt><dd>${String(st.skipped)} 行${st.skipped > 0 ? "（格式不合法，未生效）" : ""}</dd>` +
          `<dt>加载时刻</dt><dd>${st.loadedTs === null ? "—" : escapeOpsText(clockSecondsText(st.loadedTs))}</dd>` +
          `<dt>说明</dt><dd>${opsText(st.detail)}</dd>` +
          "</dl>";
  return (
    '<div class="lh-ops-toolbar">' +
    '<label class="lh-ops-lbl">追加一行<input class="lh-ops-inp" data-lh-ops-filter="line" placeholder="关键词 / 昵称 / openId" /></label>' +
    '<button type="button" class="lh-ops-btn" data-lh-ops-act="filter-append">追加到名单</button>' +
    '<span class="lh-ops-spacer"></span>' +
    '<button type="button" class="lh-ops-btn" data-lh-ops-act="filter-reload">重读文件</button>' +
    '<button type="button" class="lh-ops-btn" data-lh-ops-act="filter-refresh">刷新状态</button>' +
    "</div>" +
    '<section class="lh-ops-card">' +
    '<h3 class="lh-ops-sec">名单状态</h3>' +
    statusHtml +
    '<p class="lh-ops-note">名单原文不进状态端点（可能含观众昵称）；追加成功即生效并重读，无需回执帧。</p>' +
    "</section>" +
    noticeHtml(state.notice, "ok")
  );
}

/* ------------------------------ 链路控制 ------------------------------ */

export interface ControlState {
  readonly phase: string;
  readonly linkState: string;
  readonly notice: string;
}

export function renderControlPanel(state: ControlState): string {
  return (
    '<div class="lh-ops-toolbar">' +
    '<button type="button" class="lh-ops-btn" data-lh-ops-act="control-reconnect">重连链路</button>' +
    disabledBtn("启动源", "受 G2 闸门约束：未达门槛前只读") +
    disabledBtn("停止源", "受 G2 闸门约束：未达门槛前只读") +
    disabledBtn("结束场次", "受 G2 闸门约束：未达门槛前只读") +
    '<span class="lh-ops-spacer"></span>' +
    `<span class="lh-ops-lbl">连接相位 <b>${escapeOpsText(state.phase)}</b></span>` +
    `<span class="lh-ops-lbl">源状态 <b>${escapeOpsText(state.linkState)}</b></span>` +
    "</div>" +
    '<section class="lh-ops-card">' +
    '<h3 class="lh-ops-sec">当前能力</h3>' +
    '<dl class="lh-ops-kv">' +
    "<dt>重连链路</dt><dd>可用：在本机重连运营台的 WebSocket，不改网关配置</dd>" +
    "<dt>启动 / 停止源</dt><dd>受 G2 闸门约束，未达门槛前只读；通道切换请到「直播数据源」</dd>" +
    "<dt>结束场次</dt><dd>受 G2 闸门约束，未达门槛前只读</dd>" +
    "</dl></section>" +
    noticeHtml(state.notice, "ok")
  );
}

/* ------------------------------ 链路与诊断 ------------------------------ */

export function renderDiagPanel(collector: OpsCollector, phase: string): string {
  const link = collector.linkStatus();
  const counters = collector.counters();
  const win = collector.windowState();
  const linkRows: [string, string][] = link
    ? [
        ["类型 / 状态", `${opsText(link.kind)} · <b>${opsText(link.state)}</b>`],
        [
          "是否降级",
          `${link.degraded ? "是" : "否"} · reasonCode <b>${opsText(link.reasonCode)}</b>`,
        ],
        ["起始时刻", link.sinceTs === null ? "—" : clockSecondsText(link.sinceTs)],
        ["收到时刻", clockSecondsText(link.receivedTs)],
      ]
    : [["链路状态", "尚未收到 link.status 广播"]];
  return (
    '<div class="lh-ops-twocol">' +
    '<section class="lh-ops-card"><h3 class="lh-ops-sec">链路读数</h3>' +
    '<dl class="lh-ops-kv">' +
    linkRows.map(([k, v]) => `<dt>${escapeOpsText(k)}</dt><dd>${v}</dd>`).join("") +
    `<dt>连接相位</dt><dd><b>${escapeOpsText(phase)}</b></dd>` +
    "</dl></section>" +
    '<section class="lh-ops-card"><h3 class="lh-ops-sec">收帧计数</h3>' +
    '<dl class="lh-ops-kv">' +
    `<dt>入站帧</dt><dd>${String(counters.frames)}</dd>` +
    `<dt>快照</dt><dd>${String(counters.snapshots)}</dd>` +
    `<dt>事件</dt><dd>${String(counters.events)}</dd>` +
    `<dt>链路状态</dt><dd>${String(counters.linkStatuses)}</dd>` +
    `<dt>计划状态</dt><dd>${String(counters.rundownStates)}</dd>` +
    `<dt>落库状态</dt><dd>${String(counters.storageStates)}</dd>` +
    "</dl></section>" +
    '<section class="lh-ops-card"><h3 class="lh-ops-sec">事件窗口</h3>' +
    '<dl class="lh-ops-kv">' +
    `<dt>生效上界</dt><dd><b>${String(win.limit)}</b> 条</dd>` +
    `<dt>口径来源</dt><dd>${escapeOpsText(win.source)}</dd>` +
    `<dt>配置读数</dt><dd>${win.configured === null ? "—" : String(win.configured)}${win.clamped ? "（被夹钳）" : ""}</dd>` +
    `<dt>本机丢弃</dt><dd>${String(counters.dropped)}</dd>` +
    "</dl></section>" +
    '<section class="lh-ops-card"><h3 class="lh-ops-sec">字段源说明</h3>' +
    '<p class="lh-ops-note">帧率与渲染耗时在 /status 没有字段源，只能标令牌声明值（--lh-fps），不得冒充实测读数。</p>' +
    "</section>" +
    "</div>"
  );
}

/* ------------------------------ 持久化与恢复 ------------------------------ */

export function renderRecoveryPanel(collector: OpsCollector, phase: string): string {
  const rundown = collector.rundown();
  const storage = collector.storage();
  const secrets = collector.secrets();
  const rows: [string, string][] = [
    [
      "当日计划",
      rundown === null
        ? "尚未收到 rundown.state（无在盘基线）"
        : `rev <b>${String(rundown.rev)}</b> · ${String(rundown.items.length)} 条` +
          (rundown.savedTs === null ? "" : ` · 保存于 ${clockSecondsText(rundown.savedTs)}`),
    ],
    [
      "数据落库",
      storage === null
        ? "尚未收到 storage.state"
        : `enabled <b>${String(storage.enabled)}</b> · ${storage.restartRequired ? "需要重启网关" : "无需重启"}`,
    ],
    [
      "凭据",
      secrets === null
        ? "尚未收到 secrets.state"
        : secrets.reloadRequired
          ? "已写入本机文件 · 需要重启网关"
          : "无需重启",
    ],
    ["链路", escapeOpsText(phase)],
    ["说明", "恢复 N/N 的外显与页头脏计数同源；重启恢复由网关启动时读取本机文件。"],
  ];
  return (
    '<section class="lh-ops-card"><h3 class="lh-ops-sec">重启恢复</h3>' +
    '<dl class="lh-ops-kv">' +
    rows.map(([k, v]) => `<dt>${escapeOpsText(k)}</dt><dd>${v}</dd>`).join("") +
    "</dl></section>"
  );
}

/* ------------------------------ 操作与状态日志 ------------------------------ */

export function renderLogPanel(collector: OpsCollector, phase: string): string {
  const events = collector.events();
  const recent = [...events].slice(-24).reverse();
  const rows =
    recent.length === 0
      ? '<div class="lh-ops-blank">暂无入站记录（本机缓冲为空）</div>'
      : recent
          .map((rec) => {
            const text = rec.event
              ? `${rec.event.t}${"text" in rec.event && typeof rec.event.text === "string" ? " · " + rec.event.text : ""}`
              : rec.type;
            return (
              '<li class="lh-ops-log-row">' +
              `<span class="lh-ops-log-t">${escapeOpsText(clockSecondsText(rec.ts))}</span>` +
              `<span class="lh-ops-log-type">${escapeOpsText(rec.type)}</span>` +
              `<span class="lh-ops-log-txt">${opsText(text)}</span>` +
              "</li>"
            );
          })
          .join("");
  return (
    '<div class="lh-ops-toolbar">' +
    '<span class="lh-ops-lbl">本机收帧记录 · 最近 <b>' +
    String(recent.length) +
    "</b> 条</span>" +
    '<span class="lh-ops-spacer"></span>' +
    `<span class="lh-ops-lbl">相位 <b>${escapeOpsText(phase)}</b></span>` +
    "</div>" +
    (recent.length === 0 ? rows : `<ol class="lh-ops-log">${rows}</ol>`)
  );
}
