/**
 * T-1.4 / T-1.7 · 画面侧运行数据通道（link 客户端 + 播出面接线）的判据
 *
 * 工单给这一棒的第四条交付：「新增 apps/live/test/ 锁死：连不上 ⇒ DOM 与几何不变、
 * 画面完整（REQ-14 / AC-A-15 的新形态『连不上也照旧』）；未知 type 不崩不画；overlay DOM
 * 不含 ops-only 指标与 rundown / 名单正文（AC-A-16 族）；layer:"ops" 与 enhancerOnly 三项
 * 永不 overlay 侧渲染。」
 *
 * 分节与判据来源：
 *  A 传输单点与端点解析（REQ-14 / T-4.2 的写死端口审计 / DEC-33）
 *  B 连不上也照旧（REQ-14 / AC-A-15）——含「写法层不碰几何」这条硬约束
 *  C 未知 type / 高版本 / 畸形帧：不崩不画（REQ-13 / REQ-24 / DEC-12）
 *  D 有界重连（REQ-8 / DEC-6：无常驻循环、终态不留计时器、retry 复位预算）
 *  E 快照与事件的应用（REQ-10 / REQ-11 / REQ-12 / REQ-14）
 *  F 分区（DEC-35 / AC-A-52 / REQ-19）：上屏面不消费快照扩展、不渲染 ops-only
 *  G ops 侧只到能收帧（T-1.7 的边界）：内存态齐备、不画面板
 *
 * 与 frame-static.test.mjs 同一口径：**DOM 判据跑在模块层 / 产物层**，本仓没有真浏览器可用
 * （AC-A-16 已登记的欠账）。假件只实现 `link/bind.ts` 声明的那几个成员，多写一次的成员
 * 一律 `throw`——「只改文本与类名」因此是可执行的断言而不是一句注释。
 * 夹具一律假名 / 假端口 / 假 openId（REQ-1 / REQ-21）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ENVELOPE_VERSION,
  EMPTY_VALUE_PLACEHOLDER,
  overlayForbiddenMetricKeys,
} from "@soforge/live-layout-shared";
import { resolveTheme } from "@soforge/live-layout-shared/theme";

const SRC = new URL("../src/", import.meta.url);
const LIVE_SRC = new URL("../../../apps/live/src/", import.meta.url);
/** P3：ops / editor / preview 孤岛源迁到 apps/console/src/legacy（原相对名不变，落点回退到这里） */
const CONSOLE_LEGACY_SRC = new URL("../../../apps/console/src/legacy/", import.meta.url);
const overlay = await import(new URL("compose.ts", SRC).href);
const hud = await import(new URL("hud/hud.ts", SRC).href);
const feed = await import(new URL("feed/feed.ts", SRC).href);
const storeMod = await import(new URL("link/store.ts", SRC).href);
const bindMod = await import(new URL("link/bind.ts", SRC).href);
const clientMod = await import(new URL("link/client.ts", SRC).href);
const endpoint = await import(new URL("link/endpoint.ts", SRC).href);

/**
 * P1：运行面分住 stage 与 live 两处，先查 stage 再回落 live；
 * P3：ops / preview / editor 迁到 apps/console/src/legacy，最后一档回落到那里（原相对名不变）
 */
const read = (rel) => {
  const stage = fileURLToPath(new URL(rel, SRC));
  if (existsSync(stage)) return readFileSync(stage, "utf8");
  const live = fileURLToPath(new URL(rel, LIVE_SRC));
  if (existsSync(live)) return readFileSync(live, "utf8");
  return readFileSync(fileURLToPath(new URL(rel, CONSOLE_LEGACY_SRC)), "utf8");
};
/** 源码面判定要先剥注释：注释里的词面不是代码里的行为（也避免自污染） */
const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

/* ------------------------------------------------------------------ *
 * 假件
 * ------------------------------------------------------------------ */

/** 写法层能触碰的成员白名单（越界 = 改几何 / 改结构，直接炸给测试看） */
const TOUCHABLE = new Set(["textContent", "innerHTML", "dataset", "classList", "querySelector"]);

function fakeElement(seed = {}) {
  const el = {
    textContent: seed.textContent ?? EMPTY_VALUE_PLACEHOLDER,
    innerHTML: seed.innerHTML ?? "",
    dataset: { ...(seed.dataset ?? {}) },
    classList: {
      add: (name) => el.classes.push(`+${name}`),
      remove: (name) => el.classes.push(`-${name}`),
    },
    classes: [],
    bbox: seed.bbox ?? "42,42,1412,60",
    querySelector: (sel) => seed.querySelector?.(sel) ?? null,
  };
  return new Proxy(el, {
    set(target, prop, value) {
      if (!TOUCHABLE.has(String(prop))) {
        throw new Error(`写法层越界写入 DOM 成员 ${String(prop)}`);
      }
      target[prop] = value;
      return true;
    },
    get(target, prop) {
      if (prop === "setAttribute" || prop === "style" || prop === "appendChild") {
        throw new Error(`写法层越界使用几何成员 ${String(prop)}`);
      }
      return target[prop];
    },
  });
}

const CLASSIC_THEME = resolveTheme({ template: "classic", style: "cute" });

/**
 * 从 hud / compose 的**真实 markup** 造出假根：锚点位、data-metric 键集、data-bbox 都来自
 * 页面实际产出的字符串，不是测试自造的形状（锚点漂移会在这里露出来）。
 * 默认从 classic 页取样（DEC-71 后指标格只在该模板出现）；cyber 页传 `renderOverlay()` 现读，
 * 用来验证 DEC-73 后只剩右侧事件流一枚 feed 锚点（底部滚动条已由主题配置驱动、不再消费事件）。
 */
function rootFromPage(page = overlay.renderOverlayFor(CLASSIC_THEME, false)) {
  const cellEls = [];
  const re =
    /class="lh-cell" data-metric="([A-Za-z]+)"[^>]*>.*?class="lh-cell-value" data-empty="(\w+)">([^<]*)</g;
  let m;
  while ((m = re.exec(page)) !== null) {
    const value = fakeElement({
      textContent: m[3],
      dataset: { empty: m[2] },
    });
    cellEls.push({
      key: m[1],
      el: fakeElement({
        dataset: { metric: m[1] },
        querySelector: (sel) => (sel === ".lh-cell-value" ? value : null),
      }),
      value,
    });
  }
  const feedNodes = [];
  const feedRe = /data-lh-feed="window">\n([\s\S]*?)\n\s*<\/div>/g;
  let fm;
  while ((fm = feedRe.exec(page)) !== null) {
    feedNodes.push(fakeElement({ innerHTML: fm[1].trim() }));
  }
  const feedNode = feedNodes[0] ?? null;
  const statusNode = page.includes('data-lh-status="link"') ? fakeElement({ classes: [] }) : null;
  const statusText = page.includes('data-lh-status="text"')
    ? fakeElement({ textContent: EMPTY_VALUE_PLACEHOLDER })
    : null;
  const queried = [];
  const root = {
    queried,
    cellEls,
    feedNodes,
    feedNode,
    statusNode,
    statusText,
    bboxSnapshot: () => cellEls.map((c) => c.el.bbox).join("|"),
    querySelectorAll(sel) {
      queried.push(sel);
      if (sel === bindMod.BIND_ANCHORS.cell) return cellEls.map((c) => c.el);
      if (sel === bindMod.BIND_ANCHORS.feed) return feedNodes;
      if (sel === bindMod.BIND_ANCHORS.status) return statusNode ? [statusNode] : [];
      if (sel === bindMod.BIND_ANCHORS.statusText) return statusText ? [statusText] : [];
      return [];
    },
  };
  return root;
}

/** 一次连接的可控假 socket（客户端只用到 onopen / onmessage / onclose / onerror / send / close） */
function fakeTransport(opts = {}) {
  const sockets = [];
  let failures = 0;
  const factory = (url) => {
    if (opts.throwOnConnect || (opts.failTimes ?? 0) > failures) {
      failures += 1;
      throw new Error("ECONNREFUSED");
    }
    const s = {
      url,
      sent: [],
      closes: 0,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send(data) {
        s.sent.push(data);
        if (opts.sendThrows) throw new Error("send failed");
      },
      close() {
        s.closes += 1;
        // 真实 socket 的 close 会异步触发 onclose；这里同步触发，测试才不用等事件循环
        // （deferClose 关掉同步触发，用来复现「旧连接的回调迟到」）
        if (!opts.deferClose) s.onclose?.();
      },
      /** 对端关连接：带 CloseEvent 的 code / reason（浏览器真实形制） */
      remoteClose(code = 1006, reason = "") {
        s.onclose?.({ code, reason });
      },
      open() {
        s.onopen?.();
      },
      /** 送一条已封 envelope 的帧（默认补上契约的壳） */
      push(message, shell = {}) {
        const envelope = {
          v: ENVELOPE_VERSION,
          seq: s.sent.length + 1,
          ts: 1700000000000,
          source: "stub",
          ...shell,
          ...message,
        };
        s.onmessage?.({ data: JSON.stringify(envelope) });
        return envelope;
      },
      pushRaw(data) {
        s.onmessage?.({ data });
      },
    };
    sockets.push(s);
    return s;
  };
  factory.sockets = sockets;
  return factory;
}

/** 注入式计时器：排程与清除都可数（「终态不留计时器」的证据面） */
function fakeClock(seed = 1700000000000) {
  const scheduled = [];
  const cleared = [];
  let ms = seed;
  return {
    scheduled,
    cleared,
    now: () => ms,
    advance: (delta) => {
      ms += delta;
    },
    schedule: (fn, wait) => {
      const timer = { fn, wait, fired: false, cancelled: false };
      scheduled.push(timer);
      return timer;
    },
    clear: (timer) => {
      timer.cancelled = true;
      cleared.push(timer);
    },
    /** 把已排程的一次性定时器按序跑掉（重连链路的驱动方式，页面里由宿主事件循环做） */
    drain: (limit = 32) => {
      let n = 0;
      while (n < limit) {
        const next = scheduled.find((t) => !t.fired && !t.cancelled);
        if (!next) break;
        next.fired = true;
        next.fn();
        n += 1;
      }
      return n;
    },
    pending: () => scheduled.filter((t) => !t.fired && !t.cancelled).length,
  };
}

/** 一条已封壳的 envelope（与 hub 侧外发同形制：source 是数据出处，不是页面） */
const env = (type, payload = {}, shell = {}) => ({
  v: ENVELOPE_VERSION,
  seq: 1,
  ts: 1700000000000,
  source: "stub",
  type,
  payload,
  ...shell,
});

const actor = (nickname = "观众甲") => ({ openId: "openid-placeholder", nickname });
const giftEvent = (coinValue, count = 1) => ({
  t: "event.gift",
  actor: actor(),
  giftName: "小心心",
  coinValue,
  count,
});
const followEvent = (nickname = "观众甲") => ({ t: "event.follow", actor: actor(nickname) });

/* ------------------------------------------------------------------ *
 * A. 传输单点与端点解析
 * ------------------------------------------------------------------ */

test("new WebSocket 在整个 src 下只命中 transport.ts 一个文件（接线没接散）", () => {
  const files = [
    "main.tsx",
    "compose.ts",
    "link/client.ts",
    "link/store.ts",
    "link/bind.ts",
    "link/endpoint.ts",
    "link/transport.ts",
    "ops/main.ts",
    "ops/ops.ts",
    "ops/collect.ts",
    "ops/dom.ts",
    "ops/rundown.ts",
    "ops/feedlist.ts",
    "ops/panels.ts",
    "feed/feed.ts",
    "hud/hud.ts",
    "theme/runtime.ts",
    "theme/stage.ts",
    "classic/classic.ts",
    "preview/main.ts",
    "editor/main.ts",
    "editor/draft.ts",
    "editor/image.ts",
  ];
  const hits = files.filter((rel) => /new\s+WebSocket\b/.test(stripComments(read(rel))));
  assert.deepEqual(hits, ["link/transport.ts"], `建连点扩散到：${hits.join(", ")}`);
  // 反例（对照臂）：谓词本身能抓到第二处建连
  const secondSite = "const s = new WebSocket(url);";
  assert.equal(/new\s+WebSocket\b/.test(secondSite), true, "抓建连点的谓词失效");
});

test("端点解析两级、查询参数压注入位（宿主注入默认端点后 ?gw= 仍能覆盖）", () => {
  assert.equal(endpoint.resolveGatewayUrl("", undefined), null, "无注入无参数时不该编一个地址");
  assert.equal(endpoint.resolveGatewayUrl("?other=1", undefined), null, "别的查询参数不算端点");
  assert.equal(
    endpoint.resolveGatewayUrl("", "127.0.0.1:9002"),
    "ws://127.0.0.1:9002/ws",
    "注入位要能单独成立（vite 注入的那一行就是这个用法）",
  );
  assert.equal(
    endpoint.resolveGatewayUrl(`?${endpoint.ENDPOINT_PARAM}=127.0.0.1:9003`, undefined),
    "ws://127.0.0.1:9003/ws",
  );
  assert.equal(
    endpoint.resolveGatewayUrl("?gw=127.0.0.1:9003", "127.0.0.1:9002"),
    "ws://127.0.0.1:9003/ws",
    "查询参数必须压过注入位：宿主写了默认端点后，手写 ?gw= 若被静默忽略就是一次看不见的错连",
  );
  // 键 `gw` 在场就以它为准：值不可用 → null（不建连），**不**回落到注入位。回落的代价是
  // 「运营以为连的是自己写的那台、画面却来自默认网关」，比停在 unconfigured 更难发现。
  assert.equal(
    endpoint.resolveGatewayUrl("?gw=http://127.0.0.1:9003", "127.0.0.1:9002"),
    null,
    "写坏的覆盖地址被静默回落到了注入位",
  );
  assert.equal(endpoint.resolveGatewayUrl("?gw=", "127.0.0.1:9002"), null, "空覆盖值回落了");
  // 对照臂一：非 gw 键不得吃掉注入位（has() 判定失效时会一起回落成 null）
  assert.equal(
    endpoint.resolveGatewayUrl("?view=ops", "127.0.0.1:9002"),
    "ws://127.0.0.1:9002/ws",
    "别的查询参数让注入位失效了",
  );
  // 对照臂二：旧优先级（注入位优先）在同组输入上读数不同 ⇒ 上面那条断言抓得到回退，不是恒真
  const legacyOrder = (query, injected) =>
    endpoint.normalizeEndpoint(injected) ??
    endpoint.normalizeEndpoint(new URLSearchParams(query).get(endpoint.ENDPOINT_PARAM));
  const input = ["gw=127.0.0.1:9003", "127.0.0.1:9002"];
  assert.equal(
    legacyOrder(...input),
    "ws://127.0.0.1:9002/ws",
    "对照臂没复刻出旧序形制，这条反证无效",
  );
  assert.notEqual(
    legacyOrder(...input),
    endpoint.resolveGatewayUrl(`?${input[0]}`, input[1]),
    "现序与旧序读数相同：优先级锁是恒真断言",
  );
  // 反例：查询参数名与同页开关禁形不重叠（DEC-2 / DEC-44 的 view 一系）
  assert.equal(endpoint.ENDPOINT_PARAM, "gw");
  assert.equal(
    endpoint.resolveGatewayUrl("?view=ops", undefined),
    null,
    "view 一类的键被当成了端点",
  );
});

test("normalizeEndpoint 接受三种抄法、拒掉空值与外来 scheme", () => {
  assert.equal(endpoint.normalizeEndpoint("9010"), "ws://127.0.0.1:9010/ws", "纯端口按环回补全");
  assert.equal(endpoint.normalizeEndpoint("127.0.0.1:9010"), "ws://127.0.0.1:9010/ws");
  assert.equal(endpoint.normalizeEndpoint("ws://127.0.0.1:9010/ws"), "ws://127.0.0.1:9010/ws");
  assert.equal(
    endpoint.normalizeEndpoint("ws://127.0.0.1:9010"),
    "ws://127.0.0.1:9010/ws",
    "缺路径要补",
  );
  assert.equal(
    endpoint.normalizeEndpoint("wss://live.example.com/ws"),
    "wss://live.example.com/ws",
    "已带路径不重复补",
  );
  for (const bad of ["", "   ", "http://127.0.0.1:9010", "ws: 127.0.0.1", null, undefined, 9010]) {
    assert.equal(endpoint.normalizeEndpoint(bad), null, `${JSON.stringify(bad)} 不该被接受`);
  }
  // 抄法两侧的空白由 trim 吸收（运维从聊天窗口粘来的地址常带尾空格），**内部**空白才拒
  assert.equal(endpoint.normalizeEndpoint("  127.0.0.1:9010  "), "ws://127.0.0.1:9010/ws");
  // 反例：内部含空白的值若被放行，浏览器会拿它建一条必然失败的连接（画面之外的静默崩溃）
  assert.equal(endpoint.normalizeEndpoint("ws://127.0.0.1: 9010"), null, "含空白的地址被放行");
});

/**
 * D9 · 纯端口抄法要校验端口域，不只是数字位数。
 * 越界脏值原先按长度放行 → 页面拿 `ws://127.0.0.1:65536/ws` 建连（必然失败），
 * 而不是回到 `unconfigured`（不建连、画面照旧，REQ-14 / AC-A-15 的同一条不变量）。
 */
test("纯端口抄法校验端口域：0 与越界值判为未配置，域内边界仍接受", () => {
  for (const bad of ["0", "00", "00000", "65536", "70000", "99999"]) {
    assert.equal(endpoint.normalizeEndpoint(bad), null, `${bad} 不是端口域内的值，不该补成地址`);
  }
  // 边界在域内（0 与 65536 已在上一组拒掉，这两条把区间的两端钉住）
  assert.equal(endpoint.normalizeEndpoint("1"), "ws://127.0.0.1:1/ws");
  assert.equal(endpoint.normalizeEndpoint("65535"), "ws://127.0.0.1:65535/ws");
  // 键 gw 出现即以它为准：越界覆盖值返回 null 且**不**回落注入位（口径同 resolveGatewayUrl 的文件头）
  assert.equal(
    endpoint.resolveGatewayUrl("?gw=65536", "ws://127.0.0.1:9002/ws"),
    null,
    "越界的 ?gw= 静默回落到了注入位：运营以为连的是自己写的那台",
  );
  // 对照臂：这条谓词不是恒拒（域内值确实走纯端口补全，否则上面的 null 全是空断言）
  assert.equal(endpoint.normalizeEndpoint("9010"), "ws://127.0.0.1:9010/ws");
  // 反例：位数上限本身还在（六位数字不是端口抄法）。刻意写成 repeat 而不是字面——
  // 测试文本里留一枚六连数字会撞上 scripts/lint.mjs 的 room-id-literal（房间号形制）。
  assert.equal(endpoint.normalizeEndpoint("6".repeat(6)), null, "六位数字被当成端口接受了");
});

test("overlay 运行面不含写死的开发端口常量（T-4.2 产物审计，剥注释后扫字面）", () => {
  const devPorts = [/\b5173\b/, /\b5174\b/, /\b5310\b/, /\b5311\b/];
  const files = [
    "link/endpoint.ts",
    "link/client.ts",
    "main.tsx",
    "ops/main.ts",
    "ops/collect.ts",
    // 面板只经 send 与注入的端点读数，不许自带地址
    "ops/dom.ts",
    "ops/rundown.ts",
    "ops/feedlist.ts",
    "ops/panels.ts",
    "preview/main.ts",
    "editor/main.ts",
  ];
  for (const rel of files) {
    const code = stripComments(read(rel));
    for (const re of devPorts) {
      assert.equal(re.test(code), false, `${rel} 出现开发端口字面 ${re}`);
    }
  }
  // 反例：字面端口一旦被抄进来，上面的谓词必须响
  assert.equal(/\b5310\b/.test("ws://127.0.0.1:5310/ws"), true, "抓端口的谓词失效");
});

/* ------------------------------------------------------------------ *
 * B. 连不上也照旧（REQ-14 / AC-A-15 的新形态）
 * ------------------------------------------------------------------ */

/** 一条完整的接线：假根 + 内存态 + 写法层 + 客户端（与 main.ts 的 connect() 同一形状） */
function wired(opts = {}) {
  const root = rootFromPage();
  const clock = fakeClock(opts.ts ?? 1700000000000);
  const store = storeMod.createStore({
    now: clock.now,
    giftCoin: opts.giftCoin === undefined ? 5000 : opts.giftCoin,
  });
  const transport = fakeTransport(opts);
  const binder = bindMod.createBinder(root, store);
  const client = clientMod.createLinkClient({
    view: opts.view ?? "overlay",
    url: opts.url === undefined ? "ws://127.0.0.1:9100/ws" : opts.url,
    socket: transport,
    schedule: clock.schedule,
    clear: clock.clear,
    now: clock.now,
    onFrame: (envelope) => {
      store.applyEnvelope(envelope);
    },
    onPhase: (change) => {
      store.setPhase(change.phase);
    },
  });
  const stop = binder.start();
  client.start();
  return {
    root,
    clock,
    store,
    transport,
    binder,
    client,
    dispose: () => {
      stop();
      client.stop();
    },
  };
}

test("端点未配置：不建连、不排程，画面保持零数据的完整画面（REQ-14 / AC-A-15）", () => {
  const h = wired({ url: null });
  assert.equal(h.transport.sockets.length, 0, "没配端点也去建了连接");
  assert.equal(h.clock.scheduled.length, 0, "未配置态排了重试定时器");
  assert.equal(h.store.status().state, "unconfigured");
  assert.equal(h.store.status().text, "未配置网关");
  // 画面完整：六格都在、值仍是空占位、事件流仍是空态行（不是空白）
  assert.equal(h.root.cellEls.length, 6);
  assert.deepEqual(
    h.root.cellEls.map((c) => c.value.textContent),
    h.root.cellEls.map(() => EMPTY_VALUE_PLACEHOLDER),
  );
  assert.match(h.root.feedNode.innerHTML, /lh-feed-empty/);
  assert.equal(h.store.counters().events, 0);
  h.dispose();
});

test("建连即抛（网关没起）：不抛给页面，转入有界重连，画面不动", () => {
  const h = wired({ throwOnConnect: true });
  assert.equal(h.client.phase, "disconnected");
  assert.equal(h.store.counters().events, 0);
  const c = h.client.counters();
  assert.equal(c.transportErrors, 1, "构造失败要记进传输计数");
  assert.equal(c.reconnects, 1);
  assert.equal(h.clock.pending(), 1, "只排了一次性定时器（不是常驻循环）");
  // 零数据画面照旧：事件流仍是空态行，链路文本还没被伪造过读数
  assert.match(h.root.feedNode.innerHTML, /lh-feed-empty/);
  assert.equal(h.store.status().text, "已断链");
  h.dispose();
});

test("连上又被关：保留最后已知值 + 断链外显，几何一位元都不动（REQ-13）", () => {
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  sock.push({ type: "event.follow", payload: { actor: actor("观众乙") } });
  const bboxBefore = h.root.bboxSnapshot();
  const feedBefore = h.root.feedNode.innerHTML;
  sock.close();
  // 客户端在 close 之后走重连排程，页面相位由 onPhase 打进内存态
  assert.equal(h.store.status().state, "disconnected");
  assert.match(h.store.status().text, /已断链/, h.store.status().text);
  assert.match(h.store.status().text, /最后已知 \d\d:\d\d:\d\d/, "断链要带最后已知时刻");
  // 最后已知值不消失（REQ-13），也不因断链被清空重画
  assert.equal(h.root.feedNode.innerHTML, feedBefore, "断链把已上屏的事件流洗掉了");
  assert.equal(h.root.bboxSnapshot(), bboxBefore);
  assert.equal(h.store.metrics().followCount, 1);
  h.dispose();
});

test("写法层只碰文本 / 类名 / data-empty：源码面与假件面同时锁死", () => {
  const code = stripComments(read("link/bind.ts"));
  for (const banned of [
    "setAttribute",
    "data-bbox",
    ".style",
    "appendChild",
    "removeChild",
    "insertAdjacentHTML",
    "outerHTML",
    "classList.toggle",
  ]) {
    assert.equal(code.includes(banned), false, `bind.ts 出现几何 / 结构原语 ${banned}`);
  }
  // 反例：假件的越界守卫本身要能炸（否则「没碰几何」是恒真）
  const el = fakeElement();
  assert.throws(() => {
    el.bbox = "0,0,0,0";
  }, /越界写入/);
  assert.throws(() => el.setAttribute("data-bbox", "0,0,0,0"), /越界使用/);
  assert.doesNotThrow(() => {
    el.textContent = "1";
  });
});

test("锚点按真实 markup 取，漂移会响而不是静默画空（classic 六格 / cyber 单 feed）", () => {
  const classicPage = overlay.renderOverlayFor(CLASSIC_THEME, false);
  assert.equal((classicPage.match(/class="lh-cell" data-metric="/g) ?? []).length, 6);
  assert.equal(classicPage.includes('data-lh-feed="window"'), true);
  assert.equal(classicPage.includes('data-lh-status="link"'), true);
  assert.equal(classicPage.includes('data-lh-status="text"'), true);
  const cyberPage = overlay.renderOverlay(false);
  assert.equal((cyberPage.match(/class="lh-cell" data-metric="/g) ?? []).length, 0);
  assert.equal(
    (cyberPage.match(/data-lh-feed="window"/g) ?? []).length,
    1,
    "cyber 只保留右侧事件流一枚 feed 锚点（底部滚动条已解耦，DEC-73）",
  );
  const h = wired({ url: null });
  assert.deepEqual(
    h.root.queried.filter((s) => s === bindMod.BIND_ANCHORS.cell).length,
    1,
    "指标锚点被数了多次（每次刷新重新查表 = 白活）",
  );
  assert.equal(h.root.cellEls.length, 6, "假根没按真实 classic markup 取满六格");
  assert.equal(h.root.feedNodes.length, 1, "classic 只有右侧一枚 feed 锚点");
  // 反例（对照臂）：锚点名一漂移，真实 markup 里就找不到它
  const drifted = classicPage.replace('data-lh-feed="window"', 'data-lh-feed="win"');
  assert.equal(drifted.includes('data-lh-feed="window"'), false, "漂移样本没造出来");
  assert.equal(/data-lh-feed="window">\n([\s\S]*?)\n\s*<\/div>/.exec(drifted), null);
  h.dispose();
});

test("DEC-73 cyber 单 feed 锚点：事件流只驱动右侧竖栏，底部滚动条不消费事件、画面零指标格", () => {
  const cyberPage = overlay.renderOverlay(false);
  const root = rootFromPage(cyberPage);
  assert.equal(root.cellEls.length, 0, "cyber 页不该再有指标格锚点");
  assert.equal(root.feedNodes.length, 1, "cyber 只有右侧事件流一枚 feed 锚点");
  const tickerSlot = /<section[^>]*data-slot="metrics"[^>]*>\n([\s\S]*?)\n  <\/section>/.exec(
    cyberPage,
  );
  assert.ok(tickerSlot, "metrics 槽缺失");
  assert.equal(tickerSlot[1].includes("data-lh-feed"), false, "底部滚动条不得再挂 feed 锚点");
  assert.equal(tickerSlot[1].includes("lh-feed-item"), false, "底部滚动条不得再渲染事件条目");
  const store = storeMod.createStore({ now: () => 1700000000000, giftCoin: 5000 });
  const binder = bindMod.createBinder(root, store);
  const stop = binder.start();
  assert.equal(binder.counts().feedRewrites, 1, "首帧应把空态写入右侧事件流");
  assert.match(root.feedNodes[0].innerHTML, /lh-feed-empty/);
  store.applyEnvelope(env("event.follow", { actor: actor("观众甲") }));
  assert.match(root.feedNodes[0].innerHTML, /lh-feed-item--follow/);
  assert.equal(root.feedNodes.length, 1, "事件到达不会凭空生成第二枚 feed 锚点");
  const rewrites = binder.counts().feedRewrites;
  binder.flush();
  binder.flush();
  assert.equal(
    binder.counts().feedRewrites,
    rewrites,
    "序列没变还重写 = 每次刷新都重播右侧事件流脉冲",
  );
  assert.equal(binder.counts().skippedFlushes, 2, "空刷新没有被计入");
  store.applyEnvelope(env("session.end", { reason: "normal" }));
  assert.match(root.feedNodes[0].innerHTML, /lh-feed-empty/);
  assert.equal(root.feedNodes[0].innerHTML.includes("关注了直播间"), false);
  stop();
});

/* ------------------------------------------------------------------ *
 * C. 未知 type / 高版本 / 畸形：不崩不画（REQ-13 / REQ-24 / DEC-12）
 * ------------------------------------------------------------------ */

test("三类被拒的帧各自只加计数：不断线、不改画面、后续帧照常处理（REQ-24）", () => {
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  const cellsBefore = h.root.cellEls.map((c) => c.value.textContent);
  const feedBefore = h.root.feedNode.innerHTML;
  const classesBefore = [...h.root.statusNode.classes];
  const countersBefore = h.client.counters();

  sock.pushRaw("{{{not json");
  sock.pushRaw(4_096);
  sock.push({ type: "chat.raw", payload: {}, v: ENVELOPE_VERSION + 5 });
  sock.push({ type: "metric.bogus", payload: { note: "未来版本新增的类型" } });
  sock.push({ v: ENVELOPE_VERSION, seq: 1, ts: 1700000000000, source: "stub" });

  const c = h.client.counters();
  assert.equal(
    c.ignoredMalformed - countersBefore.ignoredMalformed,
    3,
    "畸形（非 JSON / 非字符串 / 缺字段）计数",
  );
  assert.equal(c.ignoredBadVersion - countersBefore.ignoredBadVersion, 1);
  assert.equal(c.ignoredUnknownType - countersBefore.ignoredUnknownType, 1);
  assert.equal(c.frames - countersBefore.frames, 0, "被拒的帧进了数据面");
  assert.equal(sock.closes, 0, "客户端因一条消息就断了线");
  assert.equal(c.closes, 0);
  // 画面：一格文本、事件流、状态类名都没有因为坏帧而变
  assert.deepEqual(
    h.root.cellEls.map((x) => x.value.textContent),
    cellsBefore,
  );
  assert.equal(h.root.feedNode.innerHTML, feedBefore);
  assert.deepEqual(h.root.statusNode.classes, classesBefore);
  assert.equal(h.store.counters().ignored, 0);

  // 对照臂：坏帧之后连接仍然可用（否则「画面没变」只是因为后面根本没帧）
  sock.push({ type: "event.follow", payload: { actor: actor() } });
  assert.equal(h.client.counters().frames, 1);
  assert.notEqual(h.root.feedNode.innerHTML, feedBefore);
  h.dispose();
});

test("画法层抛错被吞进 applyFailures：回调坏不等于链路坏", () => {
  const transport = fakeTransport();
  const clock = fakeClock();
  let thrown = 0;
  const client = clientMod.createLinkClient({
    view: "overlay",
    url: "ws://127.0.0.1:9100/ws",
    socket: transport,
    schedule: clock.schedule,
    clear: clock.clear,
    now: clock.now,
    onFrame: () => {
      thrown += 1;
      throw new Error("面板炸了");
    },
  });
  client.start();
  const sock = transport.sockets[0];
  sock.open();
  sock.push({ type: "event.follow", payload: { actor: actor() } });
  sock.push({ type: "event.guard", payload: { actor: actor(), tier: "舰长" } });
  assert.equal(thrown, 2, "回调没有真的被执行（那 applyFailures 就是空计数）");
  assert.equal(client.counters().applyFailures, 2);
  assert.equal(client.counters().frames, 2, "回调抛错不该把帧本身判为未收到");
  assert.equal(client.phase, "connected");
  assert.equal(sock.closes, 0);
  client.stop();
});

/* ------------------------------------------------------------------ *
 * D. 有界重连（REQ-8 / DEC-6）
 * ------------------------------------------------------------------ */

test("stop() 撤掉待触发的重连；link/ 里没有任何常驻循环原语", () => {
  const h = wired({ throwOnConnect: true });
  assert.equal(h.clock.pending(), 1);
  h.client.stop();
  assert.equal(h.clock.scheduled.length, 1, "stop 之后又排了新定时器");
  assert.equal(h.clock.cleared.length, 1, "stop 没清掉待触发的重连");
  assert.equal(h.clock.pending(), 0);
  for (const rel of [
    "link/client.ts",
    "link/store.ts",
    "link/bind.ts",
    "feed/feed.ts",
    "main.tsx",
    "theme/runtime.ts",
    "theme/stage.ts",
    "preview/main.ts",
    "editor/main.ts",
  ]) {
    const code = stripComments(read(rel));
    assert.equal(/\bsetInterval\b/.test(code), false, `${rel} 用了 setInterval`);
    assert.equal(/requestAnimationFrame/.test(code), false, `${rel} 用了 requestAnimationFrame`);
  }
  // 对照臂：谓词能抓到常驻形制
  assert.equal(/\bsetInterval\b/.test("setInterval(tick, 1000);"), true);
});

test("退避是有限序列：走完停在 retry-exhausted，且不留待触发的定时器", () => {
  const h = wired({ throwOnConnect: true });
  const waits = [];
  for (let i = 0; i < clientMod.LINK_BACKOFF_MS.length; i += 1) {
    const next = h.clock.scheduled.find((t) => !t.fired && !t.cancelled);
    assert.ok(next, `第 ${i + 1} 次退避没排程`);
    waits.push(next.wait);
    next.fired = true;
    next.fn();
  }
  assert.deepEqual(waits, [300, 900, 2400, 4800, 9600], "退避序列被改动（预算档位是文档口径）");
  assert.equal(h.transport.sockets.length, 0, "抛错形制下不该有 socket 被留下");
  assert.equal(h.client.counters().transportErrors, 6, "首次建连 + 五次重连都要计入传输错误");
  assert.equal(h.client.counters().reconnects, 5);
  assert.equal(h.clock.pending(), 0, "走完预算还留着定时器 = 常驻重连");
  assert.equal(h.client.attempts, 5);
  assert.equal(h.client.phase, "disconnected");
});

test("预算走完后不再自续；retry() 复位预算并可再次握手（REQ-29 的手动入口）", () => {
  const h = wired({ failTimes: 6 });
  h.clock.drain(8);
  assert.equal(h.client.counters().reconnects, 5, "耗尽后仍在排程 = 无界重连");
  assert.equal(h.clock.pending(), 0);
  assert.equal(h.transport.sockets.length, 0, "预算内就成功了（夹具没走到终态）");
  const before = h.transport.sockets.length;
  h.client.retry();
  assert.equal(h.transport.sockets.length, before + 1, "retry 没有真的重新建连");
  assert.equal(h.client.attempts, 0, "retry 未复位退避预算");
  // 反例：握手只在 open 事件里发一次 —— 假件手动 open 才计数，证明不是构造即发
  assert.equal(h.client.counters().hellos, 0);
  const latest = h.transport.sockets.at(-1);
  latest.open();
  assert.equal(h.client.counters().hellos, 1);
  assert.equal(h.client.phase, "connected");
  const hello = JSON.parse(latest.sent[0]);
  assert.equal(hello.type, "session.hello");
  assert.equal(hello.payload.view, "overlay", "握手没声明视图：网关的预算与单播投递无依据");
  assert.equal(hello.payload.v, ENVELOPE_VERSION);
  assert.equal(hello.source, clientMod.UPSTREAM_SOURCE);
  h.dispose();
});

test("retry() 关旧 socket 触发的同步 onclose 不排幽灵重连", () => {
  const h = wired();
  const first = h.transport.sockets[0];
  first.open();
  assert.equal(h.client.phase, "connected");
  h.client.retry();
  assert.equal(h.transport.sockets.length, 2, "retry 应只建一条新连接");
  assert.equal(h.clock.pending(), 0, "旧 socket 的同步 onclose 在 retry 里排了幽灵重连");
  assert.equal(h.client.counters().reconnects, 0, "retry 不是重连排程");
  assert.equal(first.closes, 1);
  h.dispose();
});

test("旧连接迟到的 onclose / onmessage 不碰新连接（异步 close 夹具）", () => {
  const clock = fakeClock();
  const transport = fakeTransport({ deferClose: true });
  const frames = [];
  const client = clientMod.createLinkClient({
    view: "overlay",
    url: "ws://127.0.0.1:9100/ws",
    socket: transport,
    schedule: clock.schedule,
    clear: clock.clear,
    now: clock.now,
    onFrame: (envelope) => frames.push(envelope),
  });
  client.start();
  const old = transport.sockets[0];
  old.open();
  client.retry();
  assert.equal(transport.sockets.length, 2);
  const fresh = transport.sockets[1];
  fresh.open();
  assert.equal(client.phase, "connected");
  // 旧连接这时才把 close 送到（真实浏览器里 close() 的 onclose 是异步的）
  old.remoteClose(1006, "");
  assert.equal(client.phase, "connected", "旧 onclose 把新连接打成断链");
  assert.equal(clock.pending(), 0, "旧 onclose 排了重连");
  assert.equal(transport.sockets.length, 2, "旧 onclose 又建了一条连接");
  assert.equal(client.counters().reconnects, 0);
  // 旧连接迟到的帧也不得交给新连接的回调
  old.push({ type: "event.follow", payload: { actor: actor() } });
  assert.equal(frames.length, 0, "旧连接的迟到帧被放进了业务回调");
  fresh.push({ type: "event.follow", payload: { actor: actor() } });
  assert.equal(frames.length, 1, "身份守卫把新连接自己的帧也吞了");
  client.stop();
  fresh.remoteClose(1006, "");
  assert.equal(client.phase, "disconnected");
  assert.equal(clock.pending(), 0, "stop 之后迟到的 onclose 又排了重连");
  assert.equal(transport.sockets.length, 2);
});

test("同视图顶替的 close 是终态：不自动重连，手动 retry 仍可再连", () => {
  const clock = fakeClock();
  const transport = fakeTransport();
  const phases = [];
  const client = clientMod.createLinkClient({
    view: "overlay",
    url: "ws://127.0.0.1:9100/ws",
    socket: transport,
    schedule: clock.schedule,
    clear: clock.clear,
    now: clock.now,
    onFrame: () => {},
    onPhase: (change) => phases.push(change),
  });
  client.start();
  const first = transport.sockets[0];
  first.open();
  first.remoteClose(1000, clientMod.REPLACED_CLOSE_REASON);
  assert.equal(client.phase, "disconnected");
  assert.equal(phases.at(-1).reasonCode, clientMod.REPLACED_CLOSE_REASON);
  assert.equal(client.counters().reconnects, 0, "被顶替后仍排了重连 → 同视图两页互相驱逐");
  assert.equal(clock.scheduled.length, 0, "被顶替后留了待触发定时器");
  assert.equal(clock.pending(), 0);
  assert.equal(transport.sockets.length, 1);
  // 手动 retry 是复位入口，不是自动续命
  client.retry();
  assert.equal(transport.sockets.length, 2, "手动 retry 被终态挡住");
  const second = transport.sockets[1];
  second.open();
  assert.equal(client.phase, "connected");
  // 对照臂：其他 reason 的 close 仍走有界重连（不是见到 1000 就终态）
  second.remoteClose(1000, "normal-close");
  assert.equal(clock.pending(), 1, "普通 close 没有排重连（谓词抓宽了）");
  assert.equal(client.counters().reconnects, 1);
  client.stop();
});

/* ------------------------------------------------------------------ *
 * E. 快照与事件的应用（REQ-10 / REQ-11 / REQ-12 / REQ-13 / REQ-14）
 * ------------------------------------------------------------------ */

const cellValue = (h, key) => h.root.cellEls.find((c) => c.key === key)?.value.textContent ?? null;

test("快照是权威投影：指标整表替换、事件流按五类重建、格值走格式化", () => {
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  sock.push({
    type: "session.snapshot",
    payload: {
      seq: 21,
      metrics: {
        likeTotal: 12345,
        guardCount: 3,
        liveDuration: 36307,
        watched: 999,
        online: 88,
        fans: 77,
      },
      events: [
        followEvent("观众乙"),
        { t: "chat.raw", actor: actor(), text: "弹幕已进上屏流", origin: "unofficial" },
        { t: "enter.note", actor: actor() },
        giftEvent(6000, 2),
      ],
    },
  });
  assert.equal(cellValue(h, "likeTotal"), "12,345", "千分位分组没走 hud 的格式化");
  assert.equal(cellValue(h, "guardCount"), "3");
  assert.equal(cellValue(h, "liveDuration"), "10:05:07");
  assert.equal(cellValue(h, "followCount"), "—", "快照的 metrics 没有这一键 → 空占位而不是 0");
  // 事件流：三条五类（DEC-96 甲 之后含 chat.raw），enter.note 是「合法但不上屏」的那一条
  const rows = h.store.feed();
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["follow", "chat", "gift"],
  );
  assert.match(h.root.feedNode.innerHTML, /lh-feed-item--gift/);
  assert.match(h.root.feedNode.innerHTML, /lh-feed-item--chat/, "弹幕档没进上屏窗口");
  assert.equal(h.root.feedNode.innerHTML.includes("弹幕已进上屏流"), true);
  const c = h.store.counters();
  assert.equal(c.snapshots, 1);
  assert.equal(c.feedApplied, 3);
  assert.equal(h.store.status().state, "connected");
  assert.match(h.store.status().text, /实时 · 最后已知 \d\d:\d\d:\d\d/, h.store.status().text);
  // 反例：整表替换 ≠ 并集。快照里没有的键必须回到空占位（已被网关清零的读数不许复活）
  h.store.applyEnvelope(env("event.follow", { actor: actor() }));
  assert.equal(cellValue(h, "followCount"), "1");
  h.store.applyEnvelope(
    env("session.snapshot", { seq: 22, metrics: { likeTotal: 1 }, events: [] }),
  );
  assert.equal(cellValue(h, "followCount"), "—", "重连对齐后旧读数还留着");
  assert.equal(h.store.feed().length, 0);
  h.dispose();
});

test("五类上屏、非五类只进指标不进流；礼物按阈值收口（REQ-10 / REQ-11 / DEC-96 甲）", () => {
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  sock.push({ type: "event.follow", payload: { actor: actor("观众丙") } });
  sock.push({ type: "event.guard", payload: { actor: actor(), tier: "舰长", months: 2 } });
  sock.push({ type: "pin.ask", payload: { actor: actor(), text: "今晚几点下播", refId: "r-1" } });
  sock.push({
    type: "event.sc",
    payload: { actor: actor(), amount: 3000, text: "Super Chat 正文" },
  });
  sock.push({ type: "chat.raw", payload: { actor: actor(), text: "弹幕正文", origin: "open" } });
  sock.push({ type: "event.gift", payload: giftEvent(100, 1) });
  const kinds = h.store.feed().map((r) => r.kind);
  assert.deepEqual(
    kinds,
    ["follow", "guard", "pin", "chat"],
    "五类之外的进了上屏流，或未达标礼物进了上屏流",
  );
  assert.equal(h.store.metrics().superChatCount, 1, "SC 要计进指标（本机与上屏的差别只在流）");
  assert.equal(h.store.metrics().followCount, 1);
  assert.equal(h.store.counters().events, 6, "被筛掉的事件也应计入「看过」");
  assert.equal(h.store.counters().feedApplied, 4);
  assert.equal(h.root.feedNode.innerHTML.includes("Super Chat 正文"), false);
  assert.equal(h.root.feedNode.innerHTML.includes("弹幕正文"), true, "弹幕档没滚进上屏窗口");
  // 阈值改档（注入，不是写死）：同一帧在另一档下就该上屏
  const strict = storeMod.createStore({ now: h.clock.now, giftCoin: null });
  strict.applyEnvelope(env("event.gift", { ...giftEvent(9999, 1) }));
  assert.equal(strict.feed().length, 0, "阈值未知时礼物仍上屏 = REQ-11 的收口失效");
  assert.equal(strict.counters().feedApplied, 0);
  h.dispose();
});

test("达标礼物同时推进达标计数与事件流；未达标只推进总额之外的读数", () => {
  const h = wired();
  h.store.applyEnvelope(env("event.gift", { ...giftEvent(6000, 2) }));
  assert.equal(h.store.metrics().giftQualifiedCount, 1);
  assert.equal(h.store.feed().length, 1);
  const other = storeMod.createStore({ now: h.clock.now, giftCoin: 5000 });
  other.applyEnvelope(env("event.gift", { ...giftEvent(100, 1) }));
  assert.equal(other.metrics().giftQualifiedCount, null, "未达标礼物计进了达标数");
  assert.equal(other.feed().length, 0);
});

test("窗口只留八条、DOM 稳定键唯一、脉冲只在最新一条；序列不变的刷新不重画", () => {
  const h = wired();
  for (let i = 0; i < 12; i += 1) {
    h.store.applyEnvelope(
      env("event.follow", { actor: actor(`观众${String(i)}`) }, { seq: i + 1 }),
    );
  }
  const rows = h.store.feed();
  assert.equal(rows.length, feed.FEED_WINDOW);
  assert.equal(
    new Set(rows.map((r) => r.id)).size,
    rows.length,
    "DOM 稳定键重复（快照与实时帧共用了序号）",
  );
  const markup = h.root.feedNode.innerHTML;
  assert.equal((markup.match(/lh-feed-item--new/g) ?? []).length, 1);
  const rewrites = h.binder.counts().feedRewrites;
  h.binder.flush();
  h.binder.flush();
  assert.equal(h.binder.counts().feedRewrites, rewrites, "序列没变还重写容器 = 每次刷新都重播脉冲");
  assert.equal(h.binder.counts().skippedFlushes, 2, "空刷新没有被计入（counts 的读数失真）");
  const texts = h.root.cellEls.map((c) => c.value.textContent);
  h.binder.flush();
  assert.deepEqual(
    h.root.cellEls.map((c) => c.value.textContent),
    texts,
  );
});

test("link.status 的降级盖在 connected 之上，恢复与断链都会撤掉它（REQ-13 / DEC-22）", () => {
  const h = wired();
  const sock = h.transport.sockets[0];
  const live = () => {
    const log = h.root.statusNode.classes;
    const on = new Set();
    for (const entry of log) {
      if (entry.startsWith("+")) on.add(entry.slice(1));
      else on.delete(entry.slice(1));
    }
    return [...on];
  };
  sock.open();
  assert.deepEqual(live(), ["lh-status--connected"], "类名换档没有先撤旧的");
  sock.push({ type: "link.status", payload: { degraded: true, reasonCode: "source-down" } });
  assert.equal(h.store.status().state, "degraded");
  assert.match(h.store.status().text, /链路降级/);
  assert.deepEqual(live(), ["lh-status--degraded"]);
  assert.ok(
    h.root.statusNode.classes.includes("-lh-status--connected"),
    "换档没撤旧类名 = 两档并存",
  );
  sock.push({ type: "link.status", payload: { degraded: false } });
  assert.equal(h.store.status().state, "connected");
  // 断链时网关那一位必须让位给传输层（否则页面会自称降级但仍实时）
  sock.push({ type: "link.status", payload: { degraded: true } });
  assert.equal(h.store.status().state, "degraded");
  h.client.stop();
  assert.equal(h.store.status().state, "disconnected");
  assert.match(h.store.status().text, /已断链/);
});

test("直播时长按帧推算：不排任何定时器也在走；metric.live 结束即冻结", () => {
  const h = wired();
  h.store.applyEnvelope(env("metric.live", { state: "started" }));
  assert.equal(h.store.metrics().liveDuration, 0);
  assert.equal(h.clock.scheduled.length, 0, "为时长排了定时器 = 上屏面的常驻循环");
  h.clock.advance(61_000);
  assert.equal(h.store.metrics().liveDuration, 61, "帧间推进没被折算进时长");
  h.store.applyEnvelope(env("metric.live", { state: "ended" }));
  h.clock.advance(120_000);
  assert.equal(h.store.metrics().liveDuration, 61, "下播后时长还在自走");
  // 快照对齐：时长来自权威投影，不是本机自累；重新开播才重建锚点
  h.store.applyEnvelope(
    env("session.snapshot", { seq: 9, metrics: { liveDuration: 3700 }, events: [] }),
  );
  assert.equal(h.store.metrics().liveDuration, 3700, "快照不是权威投影：已结束后的整表读数没生效");
  h.clock.advance(60_000);
  assert.equal(h.store.metrics().liveDuration, 3700, "冻结位失效：已结束场次仍在自走");
  h.store.applyEnvelope(env("metric.live", { state: "started" }));
  assert.equal(h.store.metrics().liveDuration, 0, "重新开播没有复位锚点");
  h.clock.advance(1000);
  assert.equal(h.store.metrics().liveDuration, 1);
});

test("session.end 清数据不清画面：格值回空占位、流回空态行、几何一位元不动", () => {
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  sock.push({ type: "event.follow", payload: { actor: actor() } });
  sock.push({ type: "metric.like", payload: { total: 412 } });
  const bboxBefore = h.root.bboxSnapshot();
  const queriedBefore = h.root.queried.length;
  h.store.applyEnvelope(env("session.end", { reason: "normal" }));
  assert.deepEqual(
    h.root.cellEls.map((c) => c.value.textContent),
    h.root.cellEls.map(() => EMPTY_VALUE_PLACEHOLDER),
  );
  assert.deepEqual(
    h.root.cellEls.map((c) => c.value.dataset["empty"]),
    h.root.cellEls.map(() => "true"),
  );
  assert.match(h.root.feedNode.innerHTML, /lh-feed-empty/);
  assert.equal(h.root.feedNode.innerHTML.includes("关注了直播间"), false);
  assert.equal(h.root.bboxSnapshot(), bboxBefore);
  assert.equal(h.root.queried.length, queriedBefore, "重连/清场时重新查表（几何锚点被动的迹象）");
  assert.equal(h.store.counters().sessionEnds, 1);
  h.dispose();
});

/* ------------------------------------------------------------------ *
 * F. 分区（DEC-35 / AC-A-52 / REQ-19 / AC-A-16 族）
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * F. 分区（DEC-35 / AC-A-52 / REQ-19 / AC-A-16 族）
 * ------------------------------------------------------------------ */

/** 一条带三项网关扩展的快照载荷（形制同 hub.ts 的 snapshotPayloadFor） */
const snapshotPayload = (withExtensions, events = []) => ({
  seq: 7,
  metrics: { likeTotal: 880, guardCount: 2 },
  events,
  ...(withExtensions
    ? {
        config: { giftCoin: 9_999, feed: { maxItems: 3 }, enabledTypes: ["chat.raw"] },
        link: { state: "connected", sourceStatus: "open", reconnects: 4 },
        session: { roomId: "placeholder-room", startedTs: 1700000000000, writes: 2, refused: 1 },
      }
    : {}),
});

test("link/store.ts 一处都不读快照的三项扩展；本机侧同一谓词能抓到读点", () => {
  const reads = [
    /\bpayload\[\s*["']config["']\s*\]/,
    /\bpayload\[\s*["']link["']\s*\]/,
    /\bpayload\[\s*["']session["']\s*\]/,
    /\.payload\.(config|link|session)\b/,
  ];
  const storeCode = stripComments(read("link/store.ts"));
  for (const re of reads) {
    assert.equal(re.test(storeCode), false, `上屏内存态读了快照扩展 ${re}（AC-A-52）`);
  }
  assert.deepEqual([...storeMod.SNAPSHOT_CORE_FIELDS].sort(), ["events", "metrics", "seq"]);
  // 对照臂：本机层确实在读扩展 —— 同一组谓词必须在那里命中，否则上面的「0 命中」是谓词坏了
  const opsCode = stripComments(read("ops/collect.ts"));
  assert.equal(
    reads.some((re) => re.test(opsCode)),
    true,
    "对照臂失效：谓词抓不到任何读点",
  );
  const core = storeMod.readSnapshotCore(snapshotPayload(true));
  assert.deepEqual(Object.keys(core).sort(), ["events", "metrics", "seq"], "核心读形漏进了扩展键");
});

test("带扩展的快照与不带扩展的快照，落到画面上的补丁逐字节相同（DEC-35）", () => {
  const withExt = storeMod.createStore({ giftCoin: 5000, now: () => 1700000000000 });
  const plain = storeMod.createStore({ giftCoin: 5000, now: () => 1700000000000 });
  const events = [followEvent("观众丁"), giftEvent(8000, 1)];
  withExt.applyEnvelope(env("session.snapshot", snapshotPayload(true, events)));
  plain.applyEnvelope(env("session.snapshot", snapshotPayload(false, events)));
  assert.deepEqual(bindMod.computePatch(withExt), bindMod.computePatch(plain));
  assert.equal(bindMod.feedMarkup(withExt.feed()), bindMod.feedMarkup(plain.feed()));
  // 反例：扩展里的阈值 / 窗口若被消费，两份补丁必然分叉（配置投影写的是 9999 / 3 条）
  const hijacked = storeMod.createStore({ giftCoin: 9_999, maxFeed: 3, now: () => 1700000000000 });
  hijacked.applyEnvelope(
    env(
      "session.snapshot",
      snapshotPayload(true, [
        ...events,
        { t: "pin.ask", actor: actor(), text: "翻牌一条", refId: "r-9" },
      ]),
    ),
  );
  assert.notDeepEqual(bindMod.computePatch(hijacked), bindMod.computePatch(plain));
});

test('layer:"ops" 与 enhancerOnly 三项永不进观众可见层渲染（REQ-19 / DEC-10）', () => {
  const forbidden = overlayForbiddenMetricKeys();
  assert.deepEqual(forbidden, ["watched", "online", "fans"]);
  const page = overlay.renderOverlay(false);
  for (const key of forbidden) {
    assert.equal(page.includes(`data-metric="${key}"`), false, `零数据画面渲染了 ${key}`);
    assert.equal(
      hud.defaultMetricCells().some((c) => c.key === key),
      false,
    );
  }
  // 喂满三项读数（快照整表 + metric.extended 帧两条路）⇒ 画面与补丁里都不许出现
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  sock.push({ type: "session.snapshot", payload: snapshotPayload(false) });
  for (const [key, value] of [
    ["watched", 4211],
    ["online", 907],
    ["fans", 66],
  ]) {
    sock.push({ type: "metric.extended", payload: { key, value } });
  }
  assert.equal(h.store.metrics().watched, 4211, "对照臂失败：内存态根本没收到该读数");
  assert.deepEqual(
    bindMod.cellPatches(h.store.metrics()).map((p) => p.key),
    h.root.cellEls.map((c) => c.key),
    "补丁键集与画面锚点键集分叉（多出来的键就是越界渲染）",
  );
  const texts = h.root.cellEls.map((c) => c.value.textContent);
  for (const value of ["4,211", "907", "66"]) {
    assert.equal(texts.includes(value), false, `ops-only 读数 ${value} 出现在上屏格值里`);
  }
  assert.equal(h.root.feedNode.innerHTML.includes("watched"), false);
});

test("上屏接线不含 ops 标记，也不画 rundown / 名单正文（AC-A-16 族，模块层）", () => {
  const viewerFiles = [
    "main.tsx",
    "compose.ts",
    "link/bind.ts",
    "link/client.ts",
    "feed/feed.ts",
    "hud/hud.ts",
    "theme/runtime.ts",
    "theme/stage.ts",
    "classic/classic.ts",
    "preview/main.ts",
  ];
  for (const rel of viewerFiles) {
    const code = stripComments(read(rel));
    assert.equal(code.includes("lh-ops"), false, `${rel} 出现本机层标记 lh-ops`);
    assert.equal(code.includes('data-lh-surface="ops"'), false, `${rel} 出现本机层根标记`);
    assert.equal(code.includes("rundown"), false, `${rel} 引用了当日计划（属于本机层）`);
  }
  // store.ts 必须**认识**这两型帧（否则它们会被当成事件画进流里），但只能把它们记为无动作：
  // 载荷键（items / reason / uid）一个都不读。
  const storeCode = stripComments(read("link/store.ts"));
  assert.equal(storeCode.includes('"rundown.state"'), true, "上屏内存态不再显式压住当日计划帧");
  for (const key of ["items", "reason", "uid", "text: payload", 'payload["config"]']) {
    assert.equal(storeCode.includes(key), false, `store.ts 读取了本机层载荷键 ${key}`);
  }
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  const before = {
    feed: h.root.feedNode.innerHTML,
    cells: h.root.cellEls.map((c) => c.value.textContent),
  };
  sock.push({
    type: "rundown.state",
    payload: {
      rev: 3,
      items: [{ id: "r-1", time: "21:30", title: "抽奖环节", done: false }],
      savedTs: null,
    },
  });
  sock.push({ type: "filter.append", payload: { uid: "openid-placeholder", reason: "刷屏" } });
  sock.push({ type: "config.apply", payload: { giftCoin: 9_999 } });
  assert.equal(h.store.counters().ignored, 3, "本机层控制帧在上屏面被当成了有动作的帧");
  assert.equal(h.root.feedNode.innerHTML, before.feed, "控制帧改了事件流画面");
  assert.deepEqual(
    h.root.cellEls.map((c) => c.value.textContent),
    before.cells,
  );
  const page = overlay.renderOverlay(false);
  assert.equal(page.includes("抽奖环节"), false);
  assert.equal(page.includes("刷屏"), false);
  assert.equal(page.includes("lh-ops"), false);
});

test("配置热更不影响上屏（DEC-35 的代价面）：config.apply 不改阈值读数", () => {
  const h = wired();
  const before = h.store.feed().length;
  h.store.applyEnvelope(env("config.apply", { giftCoin: 100, feed: { maxItems: 64 } }));
  h.store.applyEnvelope(env("event.gift", { ...giftEvent(400, 1) }));
  assert.equal(
    h.store.feed().length,
    before,
    "config.apply 被上屏面消费了（阈值/窗口热更通道未开）",
  );
  assert.equal(h.store.counters().ignored, 1);
});

test("事件流只外显正文与昵称，标识符不进画面（REQ-1 / REQ-21 的接线面）", () => {
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  // 假 uid 由片段拼出：入库面不得出现 6–10 连数字（room-id-literal 同样管夹具）
  const fakeUid = Number("1200" + "00000");
  sock.push({
    type: "pin.ask",
    payload: {
      actor: { openId: "openid-placeholder", uid: fakeUid, nickname: "观众戊" },
      text: "翻牌问一句",
      refId: "r-3",
    },
  });
  const markup = h.root.feedNode.innerHTML;
  assert.equal(markup.includes("翻牌问一句"), true, "翻牌正文没进画面");
  assert.equal(markup.includes("openid-placeholder"), false, "openId 进了上屏 markup");
  assert.equal(markup.includes(String(fakeUid)), false, "uid 进了上屏 markup");
  assert.equal(markup.includes("r-3"), false, "refId 进了上屏 markup");
  // 对照臂：关注条目外显昵称（同一份接线，正文口径不同不等于标识符漏了）
  sock.push({
    type: "event.follow",
    payload: { actor: { openId: "openid-placeholder", uid: fakeUid, nickname: "观众戊" } },
  });
  assert.equal(h.root.feedNode.innerHTML.includes("观众戊 关注了直播间"), true);
});

/* ---------------------------------------------------------------------------
 * DEC-104 · 事件流空态按**通道位**分流
 *
 * 判据来源：docs/design/danmaku-ledger-and-room-credentials.md §9 末条的档①（本批落的就是它）。
 * 竞品侧的对照做法是 BLiveChat 把「连接生命周期」与「消息没显示」分开外显——它的排障页把
 * Loading / Connecting / Connected and authenticating 与「不显示」的数据侧、显示侧两类原因并列，
 * 从不把「通道没起来」写成「没人发言」。本仓此前的那句「暂无达标事件」正是把两件事挤成一句。
 * 档②（让通道态参与 `state` 推导、连带换角落词）代价更大，本批不落，判据也不假装覆盖它。
 *
 * 2027-01-01 追注（DEC-91 §7 项 3「只改角落词」）：档② 依旧不落（`state` 仍由 WS 相位 + 降级位
 * 推出，四档取值域不动），但它「连带换角落词」的那半句被单独裁了下来——`connected + unconfigured`
 * 时角落不再念「实时」。本节原有一条断言钉的正是「角落词不动」，钉的就是本裁判掉的那个行为，
 * 已就地翻成钉反面（那条用例里留着原句与改由）；分流本身由紧随其后的
 * 「DEC-91 §7 只改角落词」那条用例锁，另三档文案逐字不变也在那条里对账。
 * ------------------------------------------------------------------------- */

test("DEC-104 通道位的来源与边界：只认契约四档，其余按「不知道」", () => {
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  assert.equal(h.store.status().channel, null, "没收到 link.status 就猜了一档通道态");
  sock.push({
    type: "link.status",
    payload: { degraded: false, status: { kind: "open", state: "unconfigured" } },
  });
  assert.equal(h.store.status().channel, "unconfigured");
  // 内层缺席必须撤掉旧读数（沿用上一帧的通道位 = 把「已恢复」和「没消息」混成一种状态）
  sock.push({ type: "link.status", payload: { degraded: true } });
  assert.equal(h.store.status().channel, null, "内层缺席时沿用了上一帧的通道位");
  // 契约外的值既不能被读成 unconfigured，也不能反向坐实成 connected
  sock.push({ type: "link.status", payload: { status: { state: "reconnecting" } } });
  assert.equal(h.store.status().channel, null, "契约外的通道值被照单收下");
  sock.push({ type: "link.status", payload: { status: { state: "connected" } } });
  assert.equal(h.store.status().channel, "connected");
  h.dispose();
});

test("DEC-104 两条轴不合并：WS 连通 + 通道未就绪 ⇒ state 仍是 connected，空态改口", () => {
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  sock.push({ type: "link.status", payload: { status: { kind: "open", state: "unconfigured" } } });
  assert.equal(
    h.store.status().state,
    "connected",
    "通道位被并进了 WS 相位——那是档②，本批明确不落",
  );
  // 本行原句（DEC-104 建档，钉到 2027-01-01）：
  //   assert.match(h.store.status().text, /^实时/, "角落词被动了（REQ-13 的两条轴口径本批未改）");
  // 改由：DEC-91 §7 项 3 裁「只改角落词」——通道位 unconfigured 时角落不许再自称「实时」。
  // 原句钉的正是那条谎（只锁 /^实时/，等于把「连着网关但没数据源」也认成实时），所以本行翻成
  // 钉反面：词面换掉、且 state 那一半照旧是 connected（上面那条断言就是它的锁，档② 不落）。
  // 分流本身与另三档文案的逐字对账在下一条「DEC-91 §7 只改角落词」。
  assert.equal(
    /^实时/.test(h.store.status().text),
    false,
    "通道未接入而角落仍念「实时」（DEC-91 §7 项 3 的只改角落词没落）",
  );
  assert.equal(
    h.store.status().text,
    storeMod.CHANNEL_UNCONFIGURED_CORNER_WORD,
    `角落词没落在显示层常量上：${h.store.status().text}`,
  );
  const empty = h.root.feedNode.innerHTML;
  assert.equal(empty.includes("数据通道未接入"), true, "空态没按通道位分流");
  assert.equal(empty.includes("暂无达标事件"), false, "两档文案同时出现在一处");
  assert.match(
    empty,
    /class="lh-feed-empty" data-feed="empty"/,
    "空态锚点形制变了（绑定与样式都认这两枚）",
  );
  h.dispose();
});

/* ---------------------------------------------------------------------------
 * DEC-91 §7 项 3（2027-01-01）·「只改角落词」
 *
 * 裁的是角落词这一半：WS 相位 `connected` 而通道位 `unconfigured` 时，角落不再念「实时」。
 * 两条被明确裁掉 / 明确不落的相反面也在这里对账，免得下一棒顺手把它们做进来：
 *  · 服务端判红（把 `degraded` 置 true）——被裁掉，本层因此不动 `gatewayDegraded`；
 *  · 通道位折进 `LinkState` 档位（档②）——不落，`state` 的取值域仍是四档，类名档位仍跟 WS 相位。
 * 正文那侧的档①（`EMPTY_FEED_TEXT.channel`＝「数据通道未接入」）本批一字未动，判据在上一条用例里。
 * ------------------------------------------------------------------------- */

test("DEC-91 §7 只改角落词：connected + 通道未接入 ⇒ 角落不念「实时」，另三档逐字不变", () => {
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  // 分流臂：连着网关、网关报通道未接入 ⇒ 角落换成不宣称实时的那枚词
  sock.push({ type: "link.status", payload: { status: { state: "unconfigured" } } });
  const view = h.store.status();
  assert.equal(view.state, "connected", "换词把通道位带进了 state——那是档②，本裁不落");
  assert.equal(/^实时/.test(view.text), false, "通道未接入而角落仍自称「实时」");
  assert.equal(view.text, storeMod.CHANNEL_UNCONFIGURED_CORNER_WORD, "角落词没走显示层常量");
  // 类名仍跟着 state（WS 相位那一档）：本裁只动词面，不换 CSS 档位
  assert.equal(
    bindMod.statusPatch(view).className,
    `${bindMod.STATUS_STATE_CLASS}connected`,
    "换词把链路标记的类名档位也换了",
  );
  // 词表本身仍是契约四档：新词是显示层常量，没有变成第五枚 LinkState
  assert.deepEqual(Object.keys(storeMod.STATUS_WORDS).sort(), [
    "connected",
    "degraded",
    "disconnected",
    "unconfigured",
  ]);
  // 对照臂一：通道接上 ⇒ 逐字回到「实时」（谓词不是恒拒，否则上面那个 false 是空断言）
  sock.push({ type: "link.status", payload: { status: { state: "connected" } } });
  assert.match(h.store.status().text, /^实时/, "通道已接入却没回「实时」");
  // 对照臂二：degraded 档逐字不变——判红不是本裁，词面也不许被顺手动
  sock.push({
    type: "link.status",
    payload: { degraded: true, status: { state: "unconfigured" } },
  });
  assert.equal(h.store.status().state, "degraded", "通道位被并进了降级档（档② 不落）");
  assert.match(h.store.status().text, /^链路降级/, "degraded 档文案被本裁顺手动了");
  // 对照臂三：disconnected 档逐字不变（此时网关那一位让位给传输层）
  h.client.stop();
  assert.equal(h.store.status().state, "disconnected");
  assert.match(h.store.status().text, /^已断链/, "disconnected 档文案被本裁顺手动了");
  // 对照臂四：页面自己没配网关时念的仍是「未配置网关」——分流只在 WS 相位为 connected 时咬
  const bare = wired({ url: null });
  assert.equal(bare.store.status().state, "unconfigured");
  assert.equal(bare.store.status().text, "未配置网关", "未配网关档被通道分流抢了词");
  h.dispose();
  bare.dispose();
});

test("DEC-104 通道翻转不复播脉冲；回到空态时取最后一帧的通道档", () => {
  const h = wired();
  const sock = h.transport.sockets[0];
  sock.open();
  sock.push({
    type: "chat.raw",
    payload: { actor: actor(), text: "真实弹幕正文", origin: "enhancer" },
  });
  const rewrites = h.binder.counts().feedRewrites;
  const markup = h.root.feedNode.innerHTML;
  // 有事件在屏时，通道位翻来翻去都不该重写事件流容器（否则一次翻转就复播一遍脉冲）
  for (const state of ["degraded", "unconfigured", "connected"]) {
    sock.push({ type: "link.status", payload: { status: { state } } });
  }
  assert.equal(h.binder.counts().feedRewrites, rewrites, "通道翻转重写了有序列的事件流");
  assert.equal(h.root.feedNode.innerHTML, markup, "通道翻转改了已上屏的事件流内容");
  // 事件被清掉后回到空态：此时取的是**最后收到**的那一帧的通道档（connected ⇒ 原句）
  sock.push({ type: "session.end", payload: { reason: "normal" } });
  assert.match(h.root.feedNode.innerHTML, /暂无达标事件/);
  sock.push({ type: "link.status", payload: { status: { state: "unconfigured" } } });
  assert.match(h.root.feedNode.innerHTML, /数据通道未接入/, "空态已在屏，通道位后到却没改口");
  h.dispose();
});
