/**
 * 补全七页的渲染器（ops/extras.ts）：翻牌 / 提示音与阈值 / 不上屏名单 / 链路控制。
 * 纯字符串断言，不碰 DOM。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  renderAudioPanel,
  renderControlPanel,
  renderFilterListPanel,
  renderPinPanel,
} from "../src/legacy/ops/extras.ts";

test("翻牌：候选列成行，已上屏项按钮禁用并标「已上屏」；无候选时给空态", () => {
  const empty = renderPinPanel({ candidates: [], notice: "", pinned: "" });
  assert.match(empty, /暂无翻牌候选/);
  assert.equal(empty.includes('data-lh-ops-act="pin-apply"'), false);

  const html = renderPinPanel({
    candidates: [
      { refId: "r-1", text: "点歌：晴天", who: "夜航西飞", ts: 1766700000000 },
      { refId: "r-2", text: "<b>别转义坏</b>", who: "阿柚", ts: 1766700001000 },
    ],
    notice: "已发送 action.pin",
    pinned: "r-1",
  });
  assert.ok(html.includes('data-lh-ops-act="pin-apply" data-lh-ops-key="r-1" disabled'));
  assert.ok(html.includes("已上屏"));
  assert.ok(html.includes('data-lh-ops-key="r-2"'));
  assert.ok(html.includes("&lt;b&gt;别转义坏&lt;/b&gt;"), "正文未转义");
  assert.match(html, /已发送 action\.pin/);
  assert.equal(html.includes("撤销上屏"), false, "网关没有撤销通道，界面不该出现撤销按钮");
});

test("提示音与阈值：无快照时控件禁用；有快照时回显 enabled / volume / giftCoin", () => {
  const off = renderAudioPanel({ cfg: null, notice: "" });
  assert.match(off, /尚未收到配置快照/);
  assert.match(off, /data-lh-ops-audio="enabled" disabled/);
  assert.match(off, /data-lh-ops-audio="volume"[^>]*disabled/);
  assert.match(off, /data-lh-ops-act="audio-preview" disabled/);

  const on = renderAudioPanel({
    cfg: { enabled: true, volume: 0.75, giftCoin: 8001 },
    notice: "已发送 config.apply 热改",
  });
  assert.match(on, /data-lh-ops-audio="enabled" checked/);
  assert.match(on, /value="0.75"/);
  assert.match(on, /value="8001"/);
  assert.match(on, /0\.75/);
  assert.match(on, /已发送 config\.apply/);
});

test("不上屏名单：三态（未读 / 读失败 / 读到）各说各话，状态字段逐项外显", () => {
  const idle = renderFilterListPanel({ status: null, error: "", notice: "" });
  assert.match(idle, /尚未读取名单状态/);

  const bad = renderFilterListPanel({
    status: null,
    error: "连不上网关",
    notice: "",
  });
  assert.match(bad, /读取失败/);
  assert.match(bad, /连不上网关/);

  const ok = renderFilterListPanel({
    status: { exists: true, rules: 7, skipped: 2, loadedTs: 1766700000000, detail: "已加载" },
    error: "",
    notice: "已发送 filter.append",
  });
  assert.match(ok, /<b>7<\/b> 条/);
  assert.match(ok, /2 行/);
  assert.match(ok, /已加载/);
  assert.match(ok, /已发送 filter\.append/);
  assert.match(ok, /data-lh-ops-act="filter-append"/);
  assert.match(ok, /data-lh-ops-act="filter-reload"/);
});

test("链路控制：重连可用，其余三枚动作禁用并说明 G2 闸门", () => {
  const html = renderControlPanel({ phase: "connected", linkState: "connected", notice: "" });
  assert.match(html, /data-lh-ops-act="control-reconnect"/);
  assert.equal(html.includes('data-lh-ops-act="control-reconnect" disabled'), false);
  assert.match(html, /启动源[^>]*disabled|disabled[^>]*>启动源/);
  assert.match(html, /结束场次/);
  assert.match(html, /G2 闸门/);
  assert.match(html, /connected/);
});
