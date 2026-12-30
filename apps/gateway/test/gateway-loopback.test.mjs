/**
 * T-1.2 环回绑定与状态端点局部性（docs/03 T-1.2 / DEC-18 / DEC-26 / REQ-21 / REQ-30 / AC-A-23 / AC-A-28）
 *
 * 「只绑环回」是一条负向断言，最容易写成空转：网关起不来（端口被占、机器没有局域网）
 * 也会让「局域网里打不开」看起来成立。所以每个真实网络用例都配一个**对照组**：
 * 同一台机器、同一类端口，裸 `node:http` 监听 0.0.0.0 / 局域网地址是能通的——
 * 于是网关这边的拒绝只能来自 `evaluateBind()` 这道闸门，而不是环境碰巧。
 *
 * 夹具目录建在仓库之外（不进扫描面）；端口由 `listen(0)` 现取，避免撞已在跑的网关。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOOPBACK_HOST } from "@soforge/live-layout-shared/server";
import {
  CONFIG_WRITE_ORIGINS,
  GatewayLogger,
  STATUS_PATH,
  LOG_EXPORT_PATH,
  WS_PATH,
  bindFromGatewayUrl,
  configWriteAllowed,
  configWriteOrigins,
  evaluateBind,
  gatewayConfigOrigin,
  gatewayPaths,
  isLoopbackAddress,
  isLoopbackHost,
  startGateway,
  statusAllowed,
} from "../../../dist/gateway-node/index.js";

const scratch = [];
function tempPaths() {
  const repoRoot = mkdtempSync(join(tmpdir(), "llp-gw-bind-"));
  scratch.push(repoRoot);
  const paths = gatewayPaths({ repoRoot });
  mkdirSync(paths.configDir, { recursive: true });
  return paths;
}
after(() => {
  while (scratch.length > 0) rmSync(scratch.pop(), { recursive: true, force: true });
});

/** 现取一个空闲端口（在指定接口上试，避免拿到只属于环回的号） */
function freePort(host) {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once("error", rejectPort);
    probe.listen(0, host, () => {
      const addr = probe.address();
      probe.close(() => resolvePort(addr.port));
    });
  });
}

/** 本机局域网 IPv4（直播现场必有；CI 上可能没有，用例自己降级并说明） */
function lanIPv4() {
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return null;
}
const LAN_IP = lanIPv4();

/** 一次 TCP 连接是成是败（用于证明「监听得到」与「拒绝得掉」） */
function tryConnect(host, port) {
  return new Promise((resolveOutcome) => {
    const sock = connect({ host, port });
    sock.once("connect", () => {
      sock.destroy();
      resolveOutcome({ ok: true });
    });
    sock.once("error", (error) => {
      sock.destroy();
      resolveOutcome({ ok: false, code: error.code });
    });
  });
}

const quietLogger = () => new GatewayLogger({ sink: () => {}, keepLines: 64 });

/* ------------------------------------------------------------------ *
 * 1. 纯函数闸门
 * ------------------------------------------------------------------ */

test("evaluateBind 只放行环回字面量，其余给出可读原因与出错字段", () => {
  for (const host of ["127.0.0.1", "127.0.0.53", "::1", "[::1]"]) {
    const d = evaluateBind({ host, port: 5310 });
    assert.equal(d.ok, true, `${host} 应当允许绑定`);
  }
  for (const host of [
    "0.0.0.0",
    "::",
    "[::]",
    "localhost",
    LAN_IP ?? "192.168.1.20",
    "",
    "127.0.0.1.1",
    "256.1.1.1",
  ]) {
    const d = evaluateBind({ host, port: 5310 });
    assert.equal(d.ok, false, `${host || "(空)"} 不得被放行`);
    assert.equal(d.field, "host");
    assert.match(d.reason, /环回/, "拒绝理由要说明该填什么（REQ-34 的可诊断口径）");
  }
  for (const port of [0, -1, 5310.5, 70000, Number.NaN]) {
    const d = evaluateBind({ host: LOOPBACK_HOST, port });
    assert.equal(d.ok, false, `端口 ${port} 非法`);
    assert.equal(d.field, "port");
  }
});

test("对端地址判定认得 Node 的 IPv4 映射形态，且不认得名字", () => {
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(
    isLoopbackAddress("::ffff:127.0.0.1"),
    true,
    "Node 在双栈下会把 IPv4 写成 ::ffff: 前缀",
  );
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("[::1]"), true);
  assert.equal(isLoopbackAddress("localhost"), false, "hosts 文件里的名字不算环回（绑定要可复现）");
  assert.equal(isLoopbackAddress("::ffff:192.168.1.20"), false);
  assert.equal(isLoopbackAddress(undefined), false);
  assert.equal(isLoopbackAddress(""), false);
  assert.equal(statusAllowed("::ffff:127.0.0.1"), true);
  assert.equal(statusAllowed(LAN_IP ?? "10.0.0.5"), false);
  assert.equal(isLoopbackHost("127.255.255.254"), true, "127.0.0.0/8 整段都是环回");
});

test("配置里的 transport.gateway 不能把网关带到局域网去", () => {
  assert.deepEqual(bindFromGatewayUrl("ws://127.0.0.1:5311"), { host: "127.0.0.1", port: 5311 });
  for (const url of [
    "ws://0.0.0.0:5310",
    "ws://192.168.1.20:5310",
    "ws://localhost:5310",
    "ws://127.0.0.1:0",
    "http://127.0.0.1:notaport",
    "",
    undefined,
  ]) {
    const target = bindFromGatewayUrl(url);
    assert.equal(isLoopbackHost(target.host), true, `${JSON.stringify(url)} 解析后仍须落在环回`);
    assert.equal(
      target.host,
      LOOPBACK_HOST,
      `非法或不可复现的地址退回默认环回：${JSON.stringify(url)}`,
    );
  }
});

/* ------------------------------------------------------------------ *
 * 2. 对照组：闸门是承重的
 * ------------------------------------------------------------------ */

test("对照组：没有闸门时，同一台机器确实能监听非环回地址", async () => {
  const port = await freePort("0.0.0.0");
  const ref = createServer((_req, res) => res.end("open"));
  await new Promise((r) => ref.listen(port, "0.0.0.0", r));
  try {
    const hit = await tryConnect(LAN_IP ?? "127.0.0.1", port);
    assert.equal(hit.ok, true, "对照组失败说明环境本身不允许监听，后面的拒绝证明不了闸门");
  } finally {
    await new Promise((r) => ref.close(r));
  }
});

/* ------------------------------------------------------------------ *
 * 3. 真实启动
 * ------------------------------------------------------------------ */

test("startGateway 拒绝非环回绑定：返回可读结果，不抛、不监听", async () => {
  for (const host of ["0.0.0.0", "::", "localhost", LAN_IP ?? "192.168.1.30"]) {
    const port = await freePort("127.0.0.1");
    const started = await startGateway({
      host,
      port,
      paths: tempPaths(),
      logger: quietLogger(),
      autoStartSource: false,
      heartbeatMs: 0,
    });
    assert.equal(started.ok, false, `${host} 不该起得来`);
    assert.equal(started.code, "bind-rejected");
    assert.equal(started.port, port);
    assert.match(started.reason, /环回/);
    assert.equal((await tryConnect("127.0.0.1", port)).ok, false, "被拒后该端口上不得有监听");
  }
});

test("端口被占用返回 port-in-use，而不是把异常抛给调用方（REQ-27）", async () => {
  const port = await freePort("127.0.0.1");
  const squatter = createServer();
  await new Promise((r) => squatter.listen(port, "127.0.0.1", r));
  try {
    const started = await startGateway({
      host: "127.0.0.1",
      port,
      paths: tempPaths(),
      logger: quietLogger(),
      autoStartSource: false,
      heartbeatMs: 0,
    });
    assert.equal(started.ok, false);
    assert.equal(started.code, "port-in-use");
    assert.match(started.reason, /占用/);
  } finally {
    await new Promise((r) => squatter.close(r));
  }
});

test("起来后只绑在 127.0.0.1；局域网接口上打不通（AC-A-23）", async () => {
  const port = await freePort("127.0.0.1");
  const started = await startGateway({
    host: "127.0.0.1",
    port,
    paths: tempPaths(),
    logger: quietLogger(),
    autoStartSource: false,
    heartbeatMs: 0,
  });
  assert.equal(started.ok, true, started.ok ? "" : started.reason);
  const gw = started.server;
  try {
    assert.equal(gw.bound.host, "127.0.0.1");
    assert.match(gw.bound.wsUrl, new RegExp(`^ws://127\\.0\\.0\\.1:${port}${WS_PATH}$`));
    assert.equal(await tryConnectLoopback(port), true);
    if (LAN_IP === null) {
      // 本机没有可用的局域网接口：这一腿没跑成，只能登记，不得当作已通过
      assert.equal(statusAllowed("192.168.1.20"), false, "缺局域网接口，退化为纯函数判定");
    } else {
      const off = await tryConnect(LAN_IP, port);
      assert.equal(off.ok, false, `局域网地址 ${LAN_IP} 上竟能连上网关：${off.code}`);
      assert.ok(
        ["ECONNREFUSED", "EADDRNOTAVAIL", "EPERM", "ENOTFOUND"].includes(off.code),
        `意外的失败码 ${off.code}`,
      );
    }
  } finally {
    await gw.close();
  }
});

function tryConnectLoopback(port) {
  return tryConnect("127.0.0.1", port).then((r) => r.ok);
}

/* ------------------------------------------------------------------ *
 * 4. HTTP 面
 * ------------------------------------------------------------------ */

test("状态端点在环回上可读、内容自证 loopbackOnly；非 GET 一律 405", async () => {
  const port = await freePort("127.0.0.1");
  const started = await startGateway({
    host: "127.0.0.1",
    port,
    paths: tempPaths(),
    logger: quietLogger(),
    autoStartSource: false,
    heartbeatMs: 0,
  });
  assert.equal(started.ok, true);
  const gw = started.server;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${STATUS_PATH}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const body = await res.json();
    assert.equal(body.bind.loopbackOnly, true);
    assert.equal(body.bind.host, "127.0.0.1");
    assert.equal(body.bind.port, port);
    assert.match(body.bind.note, /127\.0\.0\.1/);
    assert.equal(body.ok, true);
    assert.equal(typeof body.redaction.note, "string");
    assert.equal(body.transport.perView, 1, "每视图一条连接（DEC-21）");

    const post = await fetch(`http://127.0.0.1:${port}${STATUS_PATH}`, { method: "POST" });
    assert.equal(post.status, 405);
    const missing = await fetch(`http://127.0.0.1:${port}/nope`);
    assert.equal(missing.status, 404);
    const known = (await missing.json()).known;
    assert.ok(known.includes(STATUS_PATH), "404 要告诉调用者有哪些路径");

    const exported = await fetch(`http://127.0.0.1:${port}${LOG_EXPORT_PATH}`);
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get("content-type"), /text\/plain/);
  } finally {
    await gw.close();
  }
});

/* ------------------------------------------------------------------ *
 * 来源白名单里的 IPv6 写法（REQ-47 / AC-A-54 的可达链条）
 *
 * `evaluateBind()` 认 `[::1]` 这种带括号的绑定形制（`:90` 把它列进允许清单），且
 * **原样带出** host（不按 `address()` 校正）；装配层又把 `ctx.served.host` 喂给
 * `gatewayConfigOrigin()` 算网关自托管源。所以括号形制一定会流到拼源那一步 ——
 * 那里若再包一次括号，产出的 `http://[[::1]]:5310` 任何浏览器都发不出，
 * 同源页面的 `config.apply` 被自己写的名单全拒，而 `/status` 显示的还是那枚畸形成员。
 * ------------------------------------------------------------------ */

test("gatewayConfigOrigin 对同一地址的带括号与不带括号写法产出同一个源（不得二次包裹）", () => {
  const PORT = 5310;
  // 可达链条自证：绑定闸门确实会把带括号的 host 原样带出来，不是本用例虚构的前提
  const bound = evaluateBind({ host: "[::1]", port: PORT });
  assert.equal(bound.ok, true, "前置失效：[::1] 本应是允许的绑定形制");
  assert.equal(bound.host, "[::1]", "前置失效：闸门本应原样带出 host，不按 address() 校正");

  const expected = `http://[::1]:${PORT}`;
  assert.equal(gatewayConfigOrigin(PORT, bound.host), expected, "带括号的绑定值被二次包裹");
  assert.equal(gatewayConfigOrigin(PORT, "::1"), expected, "裸 IPv6 与带括号写法不同源");
  assert.equal(
    gatewayConfigOrigin(PORT, "[::1]"),
    gatewayConfigOrigin(PORT, "::1"),
    "同一地址的两种写法必须算出同一个源",
  );
  assert.equal(
    gatewayConfigOrigin(PORT, "[::1]").includes("[["),
    false,
    "产出的源里出现了嵌套方括号",
  );
  // 对照组：IPv4 一侧两种写法同样收敛，且没被顺手加上方括号
  assert.equal(gatewayConfigOrigin(PORT, "127.0.0.1"), `http://127.0.0.1:${PORT}`);
  assert.equal(gatewayConfigOrigin(PORT, "  [::1]  ").includes("[["), false, "带空白未归一");

  // 装配面：整份名单里不得留任何畸形成员（/status 直接外显这串）
  const origins = configWriteOrigins(PORT, "[::1]");
  assert.equal(
    origins.some((o) => o.includes("[[")),
    false,
    `白名单里混进了二次包裹的源：${origins.join(" | ")}`,
  );
  assert.ok(origins.includes(expected), "自托管源没按浏览器实际会发的那串算");
});

/* ------------------------------------------------------------------ *
 * DEC-112：来源白名单的成员与判定向量**直接读契约件**比对，测试里不再抄第三份清单
 *
 * 为什么必须这样钉：`transport.origin` 那段（`staticOrigins` / `evaluatedAgainst` / `vectors`
 * / `sameOriginInvariant`）本来就是两侧共用的判据复制品，用例再抄一份静态数组就成了第三个
 * 来源——而抄的那份恰恰会停在本载体回捞时的样子：只有 live 一枚。DEC-86 把 console 迁到下一枚
 * 端口时改的是 Go 与契约件，本载体的静态名单没跟着动，于是配置台页（Origin = console 的 Vite 源）
 * 在 Node 网关上**六条写帧一条都发不动**，症状长得像「页面坏了」而不是「名单缺一员」。
 * 本批是一次真进程实测撞出来的：从 console 源发 `storage.save` ⇒ `storageRejectedOrigin` +1、
 * `lastError.code` = `storage-origin`、盘一个字节不动，而按契约件那个来源应当写得进。
 * ------------------------------------------------------------------ */

const CONTRACT_ORIGIN = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "contract", "gateway-v1.json"),
    "utf8",
  ),
).transport.origin;

test("静态名单 = 契约件 `transport.origin.staticOrigins`（枚数与序都对得上；缺的那枚就是配置台）", () => {
  assert.deepEqual(
    [...CONFIG_WRITE_ORIGINS],
    CONTRACT_ORIGIN.staticOrigins,
    `静态名单与契约件不同源：代码 ${JSON.stringify(CONFIG_WRITE_ORIGINS)} / 契约 ${JSON.stringify(
      CONTRACT_ORIGIN.staticOrigins,
    )}`,
  );
});

test("契约件 `transport.origin.vectors` 的每一条判定向量都在本载体复现（含无 Origin 放行与同源现算）", () => {
  const { port, host } = CONTRACT_ORIGIN.evaluatedAgainst;
  const origins = configWriteOrigins(port, host);
  for (const vector of CONTRACT_ORIGIN.vectors) {
    assert.equal(
      configWriteAllowed(vector.origin, origins),
      vector.expect,
      `向量失效：origin=${JSON.stringify(vector.origin)} 期望 ${vector.expect}（${vector.why}）；名单 ${origins.join(" | ")}`,
    );
  }
  // 装配面自证：整份名单比静态兜底只多一枚自托管源，且这枚**不来自**契约件的字面复制
  assert.equal(
    origins.length,
    CONTRACT_ORIGIN.staticOrigins.length + 1,
    `名单枚数不是「静态成员 + 现算同源」：${origins.join(" | ")}`,
  );
  assert.equal(
    configWriteAllowed(`http://${host}:${port}`, CONFIG_WRITE_ORIGINS),
    false,
    "静态兜底名单本不该含自托管源（含了就是判定面与装配面抄了同一份）",
  );
});

test("同源不变量按契约件 `sameOriginInvariant` 逐条走：带括号与裸写算出同一个源，名单里无畸形成员", () => {
  const { port } = CONTRACT_ORIGIN.evaluatedAgainst;
  for (const row of CONTRACT_ORIGIN.sameOriginInvariant) {
    const expected = row.expectTemplate.replace("{port}", String(port));
    assert.equal(gatewayConfigOrigin(port, row.host), expected, `模板拼装失效：${row.host}`);
    assert.equal(
      gatewayConfigOrigin(port, row.host),
      gatewayConfigOrigin(port, row.expectSameAs),
      `同一地址的两种写法不同源：${row.host} vs ${row.expectSameAs}`,
    );
  }
});
