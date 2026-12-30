/**
 * 官方通道协议层的移植验收（DEC-110；判据出处 T-3.2 / T-3.3 / REQ-16 / REQ-21 / REQ-26 / REQ-34）
 *
 * 对位 Go 侧的 `internal/openlive/{sign,frame,client}_test.go` 与 `mapping_test.go`，
 * 臂的形状按「移植批要与被移植实现同判据」的原则照搬，不按 Node 习惯重写：
 *   1. **签名走已知答案**（现网 1.0→7007 那条读数所用向量），不写「算得出就算对」的自证臂；
 *   2. **护栏臂带对照**：先证假传输在本夹具下**会**被调用，再证护栏触发时它没被调用；
 *      只有后一条的话，任何「传输本身坏了」都能让臂假绿；
 *   3. **判定优先级单独一臂**：包头不成形 vs 版本越界同时成立时报哪一个，是移植时最容易
 *      合并且合并后仍然「全绿」的地方（`frame.ts` 的注释点名了这一点）。
 *
 * 夹具里的房号 / app_id / 身份码一律是明显假的形制（`TEST-`、`42`），
 * 且六位以上数字都写数字分隔符，避免撞 `room-id-literal`（REQ-1 / AC-A-01 的扫描面含测试源码）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import {
  ApiError,
  Client,
  CMD_DM,
  CMD_DM_MIRROR,
  CMD_GIFT,
  CMD_GUARD,
  CMD_INTERACTION_END,
  CMD_LIKE,
  CMD_ROOM_ENTER,
  CMD_SUPER_CHAT,
  CMD_SUPER_CHAT_DEL,
  CLOSE_TERMINATE_GRACE_MS,
  DEFAULT_DEDUP_CAPACITY,
  HEADER_SIZE,
  KNOWN_ANSWER,
  NOTE_CONTROL,
  NOTE_DUPLICATE,
  NOTE_MALFORMED,
  NOTE_MAPPED,
  NOTE_MIRROR,
  NOTE_UNPARSED,
  OpenEventFeed,
  SIGNED_HEADERS,
  SIGNATURE_METHOD,
  SIGNATURE_VERSION,
  UNCONSUMED_CMDS,
  VER_BROTLI,
  VER_DEFLATE,
  VER_PLAIN,
  actorId,
  authReplyCode,
  decodeFrames,
  encodeFrame,
  guardTier,
  interactionEnd,
  isPacketStream,
  isSignatureLayer,
  md5Hex,
  normalizeLimits,
  openliveCredential,
  parseAppId,
  parseMessage,
  randomNonce,
  signString,
  signerFromCredential,
  Signer,
  wrapClientSocket,
} from "../../../dist/gateway-node/index.js";

/* -------------------------------- ① 签名 -------------------------------- */

/**
 * 已知答案向量：`access_key_id` / `access_key_secret` / 正文 / nonce / timestamp 五入参定死，
 * 期望的两枚出参是 Go 侧现网验签（1.0 → 7007，即签名层放行）时用同一批字节算出来的。
 * 本文件不重述「签名串怎么拼」，因为那正是 `signString` 自己要做的事——
 * 断言只吃最终摘要，改任何一段拼接规则都会让它变红。
 */
const KAT = KNOWN_ANSWER;

test("签名已知答案：六个签名头 + 字典序 + 无尾换行（T-3.2 / REQ-21）", () => {
  const signer = new Signer({
    accessKeyId: KAT.accessKeyId,
    accessKeySecret: KAT.accessKeySecret,
    nonce: () => KAT.nonce,
    now: () => Number(KAT.timestamp) * 1000,
  });
  const headers = signer.headers(KAT.body);
  // 六枚签名头 + Authorization + Content-Type + Accept = 9 枚，一枚都不许多
  assert.deepEqual(
    Object.keys(headers).sort(),
    [...SIGNED_HEADERS, "Authorization", "Content-Type", "Accept"].sort(),
    "签名头集合与 Go 侧 `Signer.Headers` 不同",
  );
  assert.equal(headers["x-bili-content-md5"], KAT.contentMd5, "content-md5 不是已知答案");
  assert.equal(headers.Authorization, KAT.authorization, "Authorization 不是已知答案");
  assert.equal(headers["x-bili-signature-method"], SIGNATURE_METHOD);
  assert.equal(headers["x-bili-signature-version"], SIGNATURE_VERSION);
  assert.equal(headers["x-bili-accesskeyid"], KAT.accessKeyId);
  assert.equal(headers["x-bili-signature-nonce"], KAT.nonce);
  assert.equal(headers["x-bili-timestamp"], KAT.timestamp, "时间戳必须是秒而不是毫秒");

  const joined = signString(Object.fromEntries(SIGNED_HEADERS.map((k) => [k, headers[k]])));
  const segments = joined.split("\n");
  assert.equal(segments.length, 6, "签名串应有六段");
  assert.ok(!joined.endsWith("\n"), "签名串不得有尾换行（有则 4008）");
  assert.deepEqual(
    segments.map((s) => s.split(":")[0]),
    [...SIGNED_HEADERS].sort(),
    "签名串必须按头名字典序，不是声明序",
  );
});

test("签名的两枚独立构成：正文 md5 与 HMAC 都对得上原语", () => {
  // 已知答案是「合起来对」，这里把两枚原语各自钉一次：
  // 只留合起来的臂，改错 md5 的编码（hex vs base64）时可能两错相消。
  assert.equal(md5Hex(KAT.body), KAT.contentMd5);
  assert.equal(
    createHash("md5").update(Buffer.from(KAT.body, "utf8")).digest("hex"),
    KAT.contentMd5,
    "content-md5 应等于对**实际发出字节**算的 md5（不是对 JSON.parse 后重序列化算）",
  );
  const nonce = randomNonce();
  assert.match(nonce, /^[0-9a-f]{32}$/, "nonce 形制：32 位小写十六进制");
});

/* -------------------------------- ② 包帧 -------------------------------- */

/** 造一枚任意 ver / headerLen 的线上包（`encodeFrame` 只产上行 ver=1，下行夹具要能变形） */
function rawFrame(ver, op, body, opts = {}) {
  const headLen = opts.headerLen ?? HEADER_SIZE;
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  const buf = Buffer.alloc(headLen + payload.length);
  buf.writeUInt32BE(opts.packLen ?? headLen + payload.length, 0);
  buf.writeUInt16BE(headLen, 4);
  buf.writeUInt16BE(ver, 6);
  buf.writeUInt32BE(op >>> 0, 8);
  buf.writeUInt32BE(opts.seq ?? 1, 12);
  payload.copy(buf, headLen);
  return buf;
}

test("包帧：上行编码形制与一帧多包的解码（协议明文段）", () => {
  const up = encodeFrame(7, '{"a":1}');
  assert.equal(up.readUInt32BE(0), up.length, "pack_len = 整包字节数");
  assert.equal(up.readUInt16BE(4), HEADER_SIZE, "header_len = 16");
  assert.equal(up.readUInt16BE(6), VER_PLAIN, "上行 ver 恒 1（不是 0 也不是 2）");
  assert.equal(up.readUInt32BE(8), 7);
  assert.equal(up.readUInt32BE(12), 1, "上行 seq_id 恒 1");
  assert.equal(up.subarray(HEADER_SIZE).toString("utf8"), '{"a":1}');

  const two = Buffer.concat([
    rawFrame(1, 8, '{"code":0}'),
    rawFrame(1, 5, '{"cmd":"X","data":{}}'),
  ]);
  const packets = decodeFrames(two);
  assert.equal(packets.length, 2, "一帧多包是常态，必须整帧解完而不是只取第一包");
  assert.deepEqual(
    packets.map((p) => p.op),
    [8, 5],
  );
  assert.equal(packets[0].headerLen, HEADER_SIZE);
});

test("包帧：ver=2 两种压缩都吃、ver=3 brotli、解压产物是包流时递归展开", () => {
  const leaf = rawFrame(1, 5, '{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{}}');
  const cases = [
    ["gzip", gzipSync(leaf)],
    ["zlib", deflateSync(leaf)],
  ];
  for (const [name, packed] of cases) {
    const packets = decodeFrames(rawFrame(VER_DEFLATE, 5, packed));
    assert.equal(packets.length, 1, `${name} 应解出一包`);
    assert.equal(packets[0].op, 5);
    // 外层壳不保留：叶子包按「不压缩」记账（与 Go 侧一致），且交回的是**内层包的正文**
    assert.equal(packets[0].ver, VER_PLAIN, `${name} 展开后的 ver 归 1`);
    assert.equal(
      packets[0].body.toString("utf8"),
      '{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{}}',
      `${name} 的正文应是内层包解出的 JSON`,
    );
    assert.equal(packets[0].headerLen, HEADER_SIZE, `${name} 的内层包头长度`);
  }
  const br = decodeFrames(rawFrame(VER_BROTLI, 5, brotliCompressSync(leaf)));
  assert.equal(
    br[0].body.toString("utf8"),
    '{"cmd":"LIVE_OPEN_PLATFORM_DM","data":{}}',
    "brotli 档",
  );

  // 解压产物不是包流（裸 JSON）时按单包正文交回，不当垃圾丢
  const bare = decodeFrames(rawFrame(VER_DEFLATE, 5, gzipSync(Buffer.from('{"code":0}'))));
  assert.equal(bare.length, 1);
  assert.equal(bare[0].body.toString("utf8"), '{"code":0}');
});

test("包帧判定优先级：包头不成形先判 bad-header，版本越界才判 unknown-version", () => {
  // 两条同时越界：pack_len < header_len **且** ver=99。合并判定会给出其中任意一个还全绿，
  // 这一臂断的是顺序（Go 的 `DecodeFramesWith` 同序）。
  const both = rawFrame(99, 5, "x", { packLen: 8 });
  let code = "";
  try {
    decodeFrames(both);
  } catch (err) {
    code = err.code;
  }
  assert.equal(code, "bad-header", "包头自洽性检查必须先于版本检查");

  assert.equal(caughtCode(rawFrame(99, 5, "x")), "unknown-version");
  assert.equal(caughtCode(Buffer.from("短")), "short-header");
  // header_len 大于 pack_len / pack_len 越过剩余流，两枚都是 bad-header
  assert.equal(caughtCode(rawFrame(1, 5, "abc", { headerLen: 40, packLen: 30 })), "bad-header");
  assert.equal(caughtCode(rawFrame(1, 5, "abcdef", { packLen: 9_999 })), "bad-header");
});

function caughtCode(buf, limits) {
  try {
    decodeFrames(buf, limits);
  } catch (err) {
    return err.code;
  }
  throw new Error("预期抛出 FrameError，但解成功了");
}

test("包帧三道炸弹闸：超量、超深、超包数，各自给独立码", () => {
  const big = Buffer.alloc(64 * 1024, 0x61); // 压得动，展开后 64 KiB
  const packed = gzipSync(big);
  assert.equal(
    caughtCode(rawFrame(VER_DEFLATE, 5, packed), { maxDecompressed: 1024 }),
    "decompress-limit",
  );
  // 正常档位下同一夹具必须解得开——否则上一行证明的是「夹具本身坏了」
  const ok = decodeFrames(rawFrame(VER_DEFLATE, 5, packed), { maxDecompressed: 1 << 20 });
  assert.equal(ok[0].body.length, big.length, "对照臂：上限放宽后同一夹具应解得出");

  const many = Buffer.concat(
    Array.from({ length: 6 }, () => rawFrame(1, 5, '{"cmd":"A","data":{}}')),
  );
  assert.equal(caughtCode(many, { maxPackets: 4 }), "too-many-packets");
  assert.equal(decodeFrames(many, { maxPackets: 6 }).length, 6, "对照臂：上限内解完");

  // 自套自的包流：每解一层还是包流，深度闸要断在 maxDepth 而不是无限递归
  let nest = rawFrame(1, 5, "x");
  const layers = [];
  for (let i = 0; i < 6; i += 1) {
    nest = rawFrame(VER_DEFLATE, 5, gzipSync(Buffer.concat([nest])));
    layers.push(nest);
  }
  assert.equal(caughtCode(layers[5], { maxDepth: 2 }), "too-deep");
  // 上限调足后同一叠能解完（证明 too-deep 是闸挡的，不是形制不对）
  assert.equal(decodeFrames(layers[1], { maxDepth: 8 }).length, 1);

  // `isPacketStream` 只看自洽性：裸 JSON 与超包数都判 false
  const lim = normalizeLimits({ maxPackets: 2 });
  assert.equal(isPacketStream(Buffer.from('{"code":0}'), lim), false);
  assert.equal(isPacketStream(Buffer.alloc(0), lim), false, "空流不是包流（count>0 才真）");
});

/* ------------------------------ ③ HTTP 护栏 ------------------------------ */

/** 记录调用的假传输：护栏若失效，`calls` 就会非空 */
function trackingSender(reply) {
  const calls = [];
  return {
    calls,
    send: async (req) => {
      calls.push(req);
      return reply ? reply(req) : { status: 200, body: Buffer.from('{"code":0,"data":{}}') };
    },
  };
}

/** 官方信封的包法：`post()` 只认带数字 code 的信封，夹具必须按线上形制给 */
const envelope = (data, code = 0) => ({
  status: 200,
  body: Buffer.from(JSON.stringify({ code, message: "", request_id: "r-test", data })),
});

/** 一枚够走完一轮 start 的回执（对照臂要用它证明「合法配置确实打得到传输位」） */
const startReply = () =>
  envelope({
    game_info: { game_id: "g-1" },
    websocket_info: { auth_body: "AUTH", wss_link: ["wss://a.example/p"] },
    anchor_info: { room_id: 12345, uid: 678, open_id: "open-1" },
  });

const signer = new Signer({
  accessKeyId: "k",
  accessKeySecret: "s",
  nonce: () => "n",
  now: () => 1_700_000_000_000,
});

test("HTTP 面四道出网护栏都在 sender 之前挡下（护栏真是它挡的）", async () => {
  const good = trackingSender(startReply);
  // 对照臂先取：同一枚 client 在合法配置下**确实**会打到传输位
  await new Client({ signer, sender: good.send, base: "https://live-open.biliapi.com" }).start(
    "CODE",
    42,
  );
  assert.equal(good.calls.length, 1, "对照臂失败：合法配置没打到传输位，后面的臂都无意义");

  const noSigner = trackingSender();
  await assert.rejects(
    () => new Client({ sender: noSigner.send }).start("CODE", 42),
    /未配置签名器/,
  );
  assert.equal(noSigner.calls.length, 0, "缺签名器仍发起了请求");

  const plainHttp = trackingSender();
  await assert.rejects(
    () =>
      new Client({
        signer,
        sender: plainHttp.send,
        base: "http://live-open.biliapi.com",
      }).start("CODE", 42),
    /非 https/,
  );
  assert.equal(plainHttp.calls.length, 0, "明文基点仍发起了请求（签名头会连同一把 key 出去）");

  const offlist = trackingSender();
  await assert.rejects(
    () =>
      new Client({
        signer,
        sender: offlist.send,
        base: "https://evil.example.com",
        egressHosts: undefined,
      }).start("CODE", 42),
    (err) => err.code === "egress-denied",
  );
  assert.equal(offlist.calls.length, 0, "白名单外主机仍发起了请求");

  const emptyCode = trackingSender();
  await assert.rejects(
    () => new Client({ signer, sender: emptyCode.send }).start("   ", 42),
    /身份码为空/,
  );
  assert.equal(emptyCode.calls.length, 0, "空身份码不该去打线上");

  const zeroApp = trackingSender();
  await assert.rejects(
    () => new Client({ signer, sender: zeroApp.send }).start("CODE", 0),
    /app_id 未配置/,
  );
  assert.equal(zeroApp.calls.length, 0, "app_id=0 不该去打线上");
});

test("官方信封分类：非 0 业务码成 ApiError、缺数字 code 不算成功、签名层单独可辨", async () => {
  const denied = new Client({
    signer,
    sender: trackingSender(() => ({
      status: 200,
      body: Buffer.from('{"code":4006,"message":"签名版本不对","request_id":"r-1"}'),
    })).send,
  });
  const err = await denied.heartbeat("g-1").then(
    () => null,
    (e) => e,
  );
  assert.ok(err instanceof ApiError, "业务码非 0 必须抛 ApiError");
  assert.equal(err.code, 4_006);
  assert.equal(err.requestId, "r-1", "request_id 要留着，运营报障靠它");
  assert.equal(isSignatureLayer(err), true, "4006 属签名层（请求没走到业务校验）");
  assert.equal(err.apiMessage, "签名版本不对");

  const notEnvelope = trackingSender(() => ({ status: 200, body: Buffer.from("<html>") }));
  await assert.rejects(
    () => new Client({ signer, sender: notEnvelope.send }).heartbeat("g-1"),
    /不是约定信封/,
  );
  // 最难查的假绿：JSON 是对象但没有数字 code（放行会变成「成功但 data 为空」）
  const noCode = trackingSender(() => ({ status: 200, body: Buffer.from('{"data":{"x":1}}') }));
  await assert.rejects(
    () => new Client({ signer, sender: noCode.send }).heartbeat("g-1"),
    /没有数字 code/,
  );
  assert.equal(noCode.calls.length, 1, "这一臂自己打过一次传输位（护栏在 sender 之后）");

  const redirect = trackingSender(() => ({ status: 302, body: Buffer.from("") }));
  await assert.rejects(
    () => new Client({ signer, sender: redirect.send }).heartbeat("g-1"),
    (e) => e instanceof ApiError && e.http === 302,
    "3xx 不跟随，原样判失败",
  );

  const tooBig = trackingSender(() => ({
    status: 200,
    body: Buffer.alloc(1024 * 1024 + 1, 0x61),
  }));
  await assert.rejects(
    () => new Client({ signer, sender: tooBig.send }).heartbeat("g-1"),
    (e) => e.code === "response-too-large",
  );

  // 传输位抛错要归因成「没抵达服务端」，不能当成业务码
  const netFail = trackingSender(() => {
    throw new Error("socket hang up");
  });
  await assert.rejects(
    () => new Client({ signer, sender: netFail.send }).heartbeat("g-1"),
    /未抵达服务端/,
  );
});

test("start 回执：必填位缺一即失败，非 wss 地址只计数不拨号", async () => {
  const reply = (data) => trackingSender(() => envelope(data));

  const sender = reply({
    game_info: { game_id: "g-9" },
    websocket_info: {
      auth_body: "AUTH-BODY",
      wss_link: ["wss://a.example/p", "ws://b.example/p", "", "https://c.example/p"],
    },
    anchor_info: { room_id: 12345, uid: 678, open_id: "open-1" },
  });
  const info = await new Client({ signer, sender: sender.send }).start("CODE", 42);
  assert.equal(info.gameId, "g-9");
  assert.equal(info.authBody, "AUTH-BODY");
  assert.deepEqual(info.links, ["wss://a.example/p"], "只有 wss:// 进拨号清单");
  assert.equal(info.insecureLinks, 3, "三枚非 wss 地址计入被挡下数");
  assert.equal(info.roomId, "12345");
  assert.equal(info.uid, "678");
  assert.equal(info.openId, "open-1");

  for (const [name, data] of [
    ["缺 game_id", { websocket_info: { auth_body: "A", wss_link: ["wss://a/p"] } }],
    ["缺 auth_body", { game_info: { game_id: "g" }, websocket_info: { wss_link: ["wss://a/p"] } }],
    ["全非 wss", { game_info: { game_id: "g" }, websocket_info: { auth_body: "A" } }],
    [
      "wss 里混非串",
      { game_info: { game_id: "g" }, websocket_info: { auth_body: "A", wss_link: [1] } },
    ],
  ]) {
    const s = reply(data);
    await assert.rejects(() => new Client({ signer, sender: s.send }).start("CODE", 42), name);
    assert.equal(s.calls.length, 1, `${name}：应当打了 start 再判回执`);
  }

  // anchor_info 缺失不影响连接（这三枚只是可观测字段）
  const noAnchor = reply({
    game_info: { game_id: "g" },
    websocket_info: { auth_body: "A", wss_link: ["wss://a/p"] },
  });
  const loose = await new Client({ signer, sender: noAnchor.send }).start("CODE", 42);
  assert.deepEqual([loose.roomId, loose.uid, loose.openId], ["", "", ""]);
});

test("end 把「场次已关闭」当成功吞下，heartbeat 不吃这一档（同一码两种语义）", async () => {
  const gone = trackingSender(() => ({
    status: 200,
    body: Buffer.from('{"code":7000,"message":"game not found"}'),
  }));
  const client = new Client({ signer, sender: gone.send });
  await client.end(42, "g-1"); // 不抛
  await assert.rejects(
    () => client.heartbeat("g-1"),
    (e) => e.code === 7000,
  );
  assert.equal(gone.calls.length, 2, "两臂各发一次");
  // 空 game_id 不该发出去
  const idle = trackingSender();
  await assert.rejects(() => new Client({ signer, sender: idle.send }).end(42, ""), /game_id 为空/);
  assert.equal(idle.calls.length, 0);
});

/* ------------------------------ ④ 映射 ------------------------------ */

/**
 * 官方长链的下行形制夹具。
 *
 * 键名**按一手实现写**（blivedm `models/open_live.py` 的 `DanmakuMessage.from_command`
 * 逐条 `data['msg']` / `data['uface']`，DEC-113），不是按主站非官方那路写：
 * 上一版夹具用的是 `text` / `face`，于是「映射读什么键」这件事被夹具自己坐实成了错的形制
 * ——用例全绿而真包一条都映射不出来。`uid` 保留：官方文档把它列为兼容字段（上游模型不读它）。
 */
const dmData = {
  open_id: "OPEN-UID-1",
  union_id: "UNION-1",
  uid: 999,
  uname: "观众甲",
  uface: "https://face/1.jpg",
  msg_id: "m-1",
  msg: "第一条",
  dm_type: 0,
  timestamp: 1_700_000_000,
};

test("映射：身份键带 open 命名空间，正文与 origin 落契约形制（REQ-16）", () => {
  const feed = new OpenEventFeed();
  const out = feed.map({ cmd: CMD_DM, data: dmData });
  assert.equal(out.note, NOTE_MAPPED);
  assert.deepEqual(out.event, {
    t: "chat.raw",
    actor: {
      openId: "bilibili:open:OPEN-UID-1",
      uid: 999,
      nickname: "观众甲",
      face: "https://face/1.jpg",
    },
    text: "第一条",
    origin: "open",
  });
  assert.equal(actorId(""), "", "空 open_id 不造身份");

  // 正文三档顺序：msg 领先旧键 text / content（DEC-113 改判的正是这一枚顺序）
  const both = feed.map({
    cmd: CMD_DM,
    data: {
      ...dmData,
      msg_id: "m-2",
      msg: "取这个",
      text: "不取这个",
      content: "也不取",
      open_id: "O3",
    },
  });
  assert.equal(both.event.text, "取这个", "官方长链的正文键是 msg，必须领先");
  // 旧键回落仍在：本通道至今没有一条真包证过形制，删掉旧键等于把没证到的写成确定
  const legacy = feed.map({
    cmd: CMD_DM,
    data: {
      ...dmData,
      msg_id: "m-3",
      msg: undefined,
      text: undefined,
      content: "只有 content",
      open_id: "O2",
    },
  });
  assert.equal(legacy.event.text, "只有 content", "msg 缺席时按 text → content 回落");
  const legacyText = feed.map({
    cmd: CMD_DM,
    data: { ...dmData, msg_id: "m-4", msg: undefined, text: "只有 text", open_id: "O4" },
  });
  assert.equal(legacyText.event.text, "只有 text");

  // 头像两档：uface 领先 face（上游模型只读 uface，face 是非官方那路的键）
  const face = feed.map({
    cmd: CMD_DM,
    data: {
      ...dmData,
      msg_id: "m-5",
      uface: "https://face/new.jpg",
      face: "https://face/old.jpg",
      open_id: "O5",
    },
  });
  assert.equal(face.event.actor.face, "https://face/new.jpg", "uface 必须优先于 face");
  const onlyFace = feed.map({
    cmd: CMD_DM,
    data: {
      ...dmData,
      msg_id: "m-6",
      uface: undefined,
      face: "https://face/old.jpg",
      open_id: "O6",
    },
  });
  assert.equal(onlyFace.event.actor.face, "https://face/old.jpg", "只有 face 时不丢头像");
});

test("映射：去重、缺身份、缺正文各归各档，且空 msg_id 不拦（REQ-13 计入状态）", () => {
  const feed = new OpenEventFeed(2);
  const first = feed.map({ cmd: CMD_DM, data: dmData });
  const again = feed.map({ cmd: CMD_DM, data: dmData });
  assert.equal(first.note, NOTE_MAPPED);
  assert.equal(again.note, NOTE_DUPLICATE);
  assert.equal(again.event, null);
  assert.equal(feed.dupes, 1);

  // 空去重键一律放行：宁可重复上屏也不要漏弹幕
  const noKey = { ...dmData, msg_id: "", open_id: "O-NO-KEY" };
  assert.equal(feed.map({ cmd: CMD_DM, data: noKey }).note, NOTE_MAPPED);
  assert.equal(feed.map({ cmd: CMD_DM, data: noKey }).note, NOTE_MAPPED);

  // 只有 uid 没有 open_id：不退化（两条链路的 id 空间不同源）
  const noOpen = feed.map({ cmd: CMD_DM, data: { uid: 1, text: "x", msg_id: "z1" } });
  assert.equal(noOpen.note, NOTE_MALFORMED);
  assert.equal(feed.malformed, 1);

  const noText = feed.map({ cmd: CMD_DM, data: { open_id: "O4", msg_id: "z2" } });
  assert.equal(noText.note, NOTE_MALFORMED);

  // 环形 FIFO：超窗后旧键被挤掉（代价点名，不是缺陷）
  assert.equal(feed.dedup.capacity, 2);
  assert.equal(feed.dedup.size <= DEFAULT_DEDUP_CAPACITY, true);
});

test("映射：礼物金额透传不换算、档位词表外不发、LIKE 自累加成累计口径", () => {
  const feed = new OpenEventFeed();
  // 单价键 = price（一手实现 GiftMessage 读的正是它），gift_price 只在旧夹具里存在
  const gift = feed.map({
    cmd: CMD_GIFT,
    data: { open_id: "O", gift_name: "小电视", price: 2000, gift_num: 3, msg_id: "g1" },
  });
  assert.deepEqual(gift.event, {
    t: "event.gift",
    actor: { openId: "bilibili:open:O" },
    giftName: "小电视",
    coinValue: 2000,
    count: 3,
  });
  // 单位是金瓜子（上游注释：1000 = 1元）⇒ 不除以 100；连击分片缺 gift_num 时按 1
  const single = feed.map({
    cmd: CMD_GIFT,
    data: { open_id: "O", gift_name: "花", gift_price: 7, coin_value: 9, id: 55 },
  });
  assert.equal(
    single.event.coinValue,
    7,
    "price 缺席时按 gift_price → coin_value 回落（两轮扫描：先非零）",
  );
  assert.equal(single.event.count, 1, "缺 gift_num 按 1");
  assert.equal(single.event.giftName, "花");

  assert.deepEqual(
    [guardTier(3), guardTier(2), guardTier(1), guardTier(0), guardTier(9)],
    ["舰长", "提督", "总督", "", ""],
  );
  const badGuard = feed.map({
    cmd: "LIVE_OPEN_PLATFORM_GUARD",
    data: { guard_level: 9, user_info: { open_id: "O" } },
  });
  assert.equal(badGuard.note, NOTE_MALFORMED, "表外档位不发事件（tier 是契约必填非空串）");
  // GUARD 的身份在 user_info 里（一手实现 GuardBuyMessage.from_command 只从那里取），
  // 顶层只有 guard_* / price：映射层不下探就会让每一条上舰都判 malformed。
  const guard = feed.map({
    cmd: "LIVE_OPEN_PLATFORM_GUARD",
    data: {
      user_info: { open_id: "O2", uname: "舰长甲", uface: "https://face/g.jpg" },
      guard_level: 1,
      guard_num: 2,
      guard_unit: "月",
      msg_id: "gd1",
    },
  });
  assert.deepEqual(guard.event, {
    t: "event.guard",
    actor: {
      openId: "bilibili:open:O2",
      nickname: "舰长甲",
      face: "https://face/g.jpg",
    },
    tier: "总督",
    months: 2,
  });
  // 单位不是「月」时 guard_num 不是月数（上游注释：例如 `*3天`），宁可缺 months 也不写错月数
  const dayGuard = feed.map({
    cmd: "LIVE_OPEN_PLATFORM_GUARD",
    data: { user_info: { open_id: "O3" }, guard_level: 3, guard_num: 3, guard_unit: "*3天" },
  });
  assert.equal(dayGuard.note, NOTE_MAPPED);
  assert.equal("months" in dayGuard.event, false, "单位是天时不把 num 当月份数");
  // 顶层旧键形制仍在（历史夹具 / 可能的形制变化）
  const legacyGuard = feed.map({
    cmd: "LIVE_OPEN_PLATFORM_GUARD",
    data: { open_id: "O4", guard_level: 1, num: 4, msg: "上了个舰" },
  });
  assert.deepEqual(legacyGuard.event, {
    t: "event.guard",
    actor: { openId: "bilibili:open:O4" },
    tier: "总督",
    months: 4,
    text: "上了个舰",
  });

  // LIKE 的官方字段是 like_count（对单个用户最近 2 秒的点赞次数聚合）= 增量，
  // 而契约的 total 是累计口径（packages/shared/src/events.ts:442 是**赋值**不是累加）
  // ⇒ 本侧必须自己累加，否则一次点赞会把累计数打回 7。
  const like1 = feed.map({ cmd: CMD_LIKE, data: { open_id: "O", like_count: 7, msg_id: "l1" } });
  assert.deepEqual(like1.event, { t: "metric.like", total: 7 });
  const like2 = feed.map({ cmd: CMD_LIKE, data: { open_id: "O", like_count: 5, msg_id: "l2" } });
  assert.deepEqual(like2.event, { t: "metric.like", total: 12 }, "增量自累加成累计数");
  const like3 = feed.map({ cmd: CMD_LIKE, data: { open_id: "O", like_count: -3, msg_id: "l3" } });
  assert.deepEqual(like3.event, { t: "metric.like", total: 12 }, "非正增量不得把累计数打回");
  // 旧形制回落：服务端给的累计数按 max 合流，重连不会把已经涨上去的数拉下来
  const legacyLike = feed.map({ cmd: CMD_LIKE, data: { total_count: 128 } });
  assert.deepEqual(legacyLike.event, { t: "metric.like", total: 128 }, "total_count 仍透传");
  const belowLike = feed.map({ cmd: "LIVE_OPEN_PLATFORM_LIKE", data: { total_count: 3 } });
  assert.deepEqual(belowLike.event, { t: "metric.like", total: 128 }, "小于现累计的绝对数不回退");

  const start = feed.map({ cmd: "LIVE_OPEN_PLATFORM_LIVE_START", data: {} });
  assert.deepEqual(start.event, { t: "metric.live", state: "started" });
  const end = feed.map({ cmd: "LIVE_OPEN_PLATFORM_LIVE_END", data: {} });
  assert.deepEqual(end.event, { t: "metric.live", state: "ended" });
});

test("映射：控制信号与明确不消费的 cmd 都可见，不静默丢", () => {
  const feed = new OpenEventFeed();
  const ended = feed.map({
    cmd: CMD_INTERACTION_END,
    data: { game_id: "g-1" },
  });
  assert.equal(ended.note, NOTE_CONTROL);
  assert.deepEqual(
    interactionEnd({ cmd: CMD_INTERACTION_END, data: {} }),
    { gameId: "" },
    "信号成立但无归因要能单独计（endNoGame）",
  );
  assert.equal(interactionEnd({ cmd: CMD_DM, data: { game_id: "g-1" } }), null);

  const unknown = feed.map({ cmd: "LIVE_OPEN_PLATFORM_LOTTERY", data: {} });
  assert.equal(unknown.note, NOTE_UNPARSED);
  const paused = feed.map({ cmd: "LIVE_OPEN_PLATFORM_LIVE_PAUSED", data: {} });
  assert.equal(paused.note, NOTE_UNPARSED, "暂停 ≠ 关播，不许落到 metric.live");
  assert.equal(feed.unparsed, 2);
  assert.equal(feed.control, 1);

  // 解析层：非 JSON / 非对象 / 无 cmd / data 不是对象，各自形制
  assert.equal(parseMessage("not json"), null);
  assert.equal(parseMessage("[1,2]"), null);
  assert.equal(parseMessage('{"data":{"a":1}}'), null, "无 cmd 不算业务包");
  assert.deepEqual(parseMessage('{"cmd":"X","data":"y"}'), { cmd: "X", data: {} });
  assert.equal(authReplyCode('{"code":0}'), 0);
  assert.equal(authReplyCode('{"code":"0"}'), null, "字符串 code 不算认证放行");
  assert.equal(authReplyCode("<html>"), null);
});

test("映射：跨房镜像弹幕单独一档，SC 撤回计入不消费（DEC-113）", () => {
  const feed = new OpenEventFeed();
  // 镜像包与正身同形制（一手实现把两者交给同一个 DanmakuMessage），所以「读得出正文」不是判据；
  // 判据是它**不得**变成一条带 origin=open 的本房 chat.raw，否则台账会串房。
  const mirror = feed.map({
    cmd: CMD_DM_MIRROR,
    data: { ...dmData, msg_id: "mir-1", msg: "别的房间的话", open_id: "OTHER-1" },
  });
  assert.equal(mirror.note, NOTE_MIRROR);
  assert.equal(mirror.event, null);
  assert.equal(feed.mirror, 1);
  assert.equal(feed.unparsed, 0, "认得但不消费 ≠ 不认识的 cmd：混计就看不出「弹幕类型已开通」");
  // 镜像不进去重窗口：正身那条同 msg_id 的弹幕仍须能上屏
  assert.equal(feed.dedup.size, 0, "镜像不得占用去重位，否则本房同 id 的弹幕会被当重复吞掉");
  assert.equal(feed.map({ cmd: CMD_DM, data: { ...dmData, open_id: "O9" } }).note, NOTE_MAPPED);

  const scDel = feed.map({
    cmd: CMD_SUPER_CHAT_DEL,
    data: { message_id: 4242, open_id: "OPEN-UID-1" },
  });
  assert.equal(scDel.note, NOTE_UNPARSED);
  assert.equal(feed.unparsed, 1);

  // 登记表与 switch 必须同源：清单里每一枚都得是**不产出事件**的（否则 UNCONSUMED_CMDS 说谎）
  for (const cmd of UNCONSUMED_CMDS) {
    const probe = feed.map({ cmd, data: { open_id: `probe-${cmd}`, msg_id: `probe-${cmd}` } });
    assert.equal(probe.event, null, `${cmd} 在 UNCONSUMED_CMDS 里却产出了事件`);
  }
  // 清单自身不得与消费的 cmd 相交（DM 那一枚是最危险的误登记：把它列进去就等于关掉弹幕）
  const consumed = [CMD_DM, CMD_GIFT, CMD_GUARD, CMD_SUPER_CHAT, CMD_LIKE, CMD_ROOM_ENTER];
  for (const cmd of consumed) {
    assert.equal(UNCONSUMED_CMDS.includes(cmd), false, `${cmd} 不得出现在不消费清单里`);
  }
});

/* --------------------------- ⑤ 凭据选取（T-3.6） --------------------------- */

test("凭据：default 优先 → 单条目兜底 → 多条目不猜第一条；app_id 三态", () => {
  const entry = { accessKey: "ak", accessSecret: "as", authCode: "code", appId: 1_801_576_965 };
  const direct = openliveCredential({ credentials: { default: entry, other: entry } });
  assert.equal(direct.ref, "default");
  assert.equal(direct.accessKeyId, "ak");
  assert.equal(direct.appIdState, "present");
  assert.equal(direct.entryExists, true);

  const only = openliveCredential({ credentials: { mine: { ...entry, appId: "42" } } });
  assert.equal(only.ref, "mine", "default 不在且表内恰好一条 ⇒ 用它");
  assert.equal(only.appId, 42, "纯数字串与标量数同档（用户手加引号不该判未配置）");

  const ambiguous = openliveCredential({
    credentials: { a: { accessKey: "x" }, b: entry },
  });
  assert.equal(ambiguous.ref, "default", "多条且没有 default ⇒ 仍报 default 的缺项");
  assert.equal(ambiguous.entryExists, false);
  assert.equal(ambiguous.accessKeySecret, "", "不许拿 b 项目的密钥去开 a 项目的场");

  const placeholder = openliveCredential({
    credentials: {
      default: {
        accessKey: "<在此填写>",
        accessSecret: "",
        authCode: "code",
        appId: 0,
      },
    },
  });
  assert.equal(placeholder.entryExists, true, "条目在盘，只是字段是占位");
  assert.equal(placeholder.accessKeyId, "", "占位值当空串处理（否则签名会拿模板串去打线上）");
  assert.equal(placeholder.authCode, "code", "占位判定按字段各自算，不做整条一票否决");
  assert.equal(placeholder.appIdState, "placeholder");

  assert.deepEqual(parseAppId(undefined), { appId: 0, state: "missing" });
  assert.deepEqual(parseAppId(""), { appId: 0, state: "missing" });
  assert.deepEqual(parseAppId("abc"), { appId: 0, state: "placeholder" });
  assert.deepEqual(parseAppId(-3), { appId: 0, state: "placeholder" });
  assert.deepEqual(parseAppId(true), { appId: 0, state: "placeholder" });
  assert.deepEqual(parseAppId(1.5), { appId: 0, state: "placeholder" });

  // 签名器构造位：两枚 access 键都是真值才建，占位或缺键一律 null（T-3.6 的降级入口）
  assert.ok(signerFromCredential(entry) instanceof Signer);
  assert.ok(signerFromCredential({ accessKey: "ak", accessSecret: "as" }) instanceof Signer);
  assert.equal(signerFromCredential({ accessKey: "<在此填写>", accessSecret: "as" }), null);
  assert.equal(signerFromCredential({ accessKey: "ak" }), null);
  assert.equal(signerFromCredential("not an object"), null);
});

/* ---------------------- ⑥ 拨号位的收尾语义（DEC-110 现网实测） ---------------------- */

/**
 * 假 socket：只为锁 `wrapClientSocket` 的三条判定而存在，刻意**不**自动回 close 帧——
 * 现网那条长连就是这样：本端发完 close 帧后服务端不应答，socket 一直挂在 ESTABLISHED。
 */
function fakeSocket() {
  const bus = new EventEmitter();
  const calls = { closes: [], terminate: 0, sends: 0 };
  const socket = {
    OPEN: 1,
    readyState: 1,
    send: (data, opts, cb) => {
      calls.sends += 1;
      cb?.();
    },
    close: (code, reason) => {
      calls.closes.push({ code: code ?? 1000, reason: reason ?? "" });
    },
    terminate: () => {
      calls.terminate += 1;
      socket.readyState = 3;
    },
    on: (event, listener) => bus.on(event, listener),
    once: (event, listener) => bus.once(event, listener),
    removeListener: (event, listener) => bus.removeListener(event, listener),
    fire: (event, ...args) => bus.emit(event, ...args),
  };
  return { socket, calls };
}

const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("拨号位收尾：closed 由本端记账给、宽限到点强拆 socket（Go 侧 nc.Close() 的同档语义）", async () => {
  const seen = { messages: [], closes: [], errors: [] };
  const { socket, calls } = fakeSocket();
  const conn = wrapClientSocket(socket, {
    onMessage: (data) => seen.messages.push(data),
    onClose: (info) => seen.closes.push(info),
    onError: (err) => seen.errors.push(err.message),
  });

  assert.equal(conn.closed, false, "刚握手完不算已收尾");
  conn.send(Buffer.from([1, 2]));
  assert.equal(calls.sends, 1, "OPEN 态照常下发");

  // 对端不应答关闭握手时，本端也要把「已收尾」记上（否则会话层每次心跳都以为连接还活着）
  conn.close(1008, "round-end");
  assert.equal(conn.closed, true, "closed 是本端记账，不是等对端回 close 帧");
  assert.deepEqual(calls.closes, [{ code: 1008, reason: "round-end" }]);
  conn.send(Buffer.from([3]));
  assert.equal(calls.sends, 1, "收尾之后不再往死 socket 上排队");
  conn.close(1000, "again");
  assert.equal(calls.closes.length, 1, "close 幂等：第二次不该再发一帧");

  // 宽限到点强拆（这条就是 2026-12-30 现网实测那条僵死长连的回归锁）
  assert.equal(calls.terminate, 0, `宽限期内还不该拆 socket（宽限 ${CLOSE_TERMINATE_GRACE_MS}ms）`);
  await nap(CLOSE_TERMINATE_GRACE_MS + 150);
  assert.equal(calls.terminate, 1, "宽限到点必须 terminate，否则 TCP 会一直挂着");

  // 文本帧也按字节交回，且 ArrayBuffer 形制要归一成 Buffer
  const asArray = new Uint8Array([7, 8, 9]).buffer;
  socket.fire("message", asArray, false);
  assert.equal(Buffer.isBuffer(seen.messages[0]), true, "下行一律归一成 Buffer");
  assert.deepEqual([...seen.messages[0]], [7, 8, 9]);
});

test("拨号位收尾：对端先断则记 closed、本端不再补发 close 帧", () => {
  const seen = { closes: [], errors: [] };
  const { socket, calls } = fakeSocket();
  const conn = wrapClientSocket(socket, {
    onMessage: () => {},
    onClose: (info) => seen.closes.push(info),
    onError: (err) => seen.errors.push(err.message),
  });
  socket.fire("close", 1006, Buffer.from("bye", "utf8"));
  assert.deepEqual(seen.closes, [{ code: 1006, reason: "bye" }], "对端的关闭码要原样交回会话层");
  assert.equal(conn.closed, true);
  conn.close(1000, "late");
  assert.equal(calls.closes.length, 0, "已经断掉的连接不该再发 close 帧");
  assert.equal(calls.terminate, 0);

  // error 走同一本账：报一次给会话层，并把连接记成不可用
  const other = fakeSocket();
  const second = wrapClientSocket(other.socket, {
    onMessage: () => {},
    onClose: () => {},
    onError: (err) => seen.errors.push(err.message),
  });
  other.socket.fire("error", new Error("socket hang up"));
  assert.equal(second.closed, true, "error 之后 closed 也必须为真（此前恒为 false 是缺陷）");
  assert.equal(seen.errors.at(-1), "socket hang up");
  second.close();
  assert.equal(other.calls.closes.length, 0, "error 已置 gone，close() 不该再动手");
});
