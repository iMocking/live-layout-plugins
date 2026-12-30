/**
 * 网关入口
 *
 * 两种模式（同一条不变量：**不抛、不调用 process.exit**，只回传退出码 ——
 * `apps/gateway/test/bootstrap.test.mjs` 里有一条断言在守这个）：
 *   - 默认：`runStatusCli()` 打印配置状态后返回（M0 的行为，原样保留）
 *   - `--serve`：真正起 WS + 状态端点（T-1.2），前台常驻，Ctrl-C / SIGTERM 收尾
 *
 * 绑定只能来自 `config.transport.gateway` 或 `--host/--port`，且必须是环回地址：
 * 拒绝非环回绑定发生在 `listen()` 之前（DEC-18 / AC-A-23）。
 */
import { ENVELOPE_VERSION, METRIC_KEYS, SLOT_NAMES } from "@soforge/live-layout-shared/server";
import { loadBootstrap, redactedStatus } from "./infrastructure/config/bootstrap.js";
import { watchConfigFiles } from "./infrastructure/config/config-watch.js";
import { gatewayPaths } from "./infrastructure/config/paths.js";
import { parsePersistConfig } from "./domain/config/persist-config.js";
import { EventStore, type PersistLog } from "./infrastructure/persistence/eventstore.js";
import { LOG_EXPORT_PATH } from "./interfaces/http/routes.js";
import { startGateway, type GatewayServer } from "./interfaces/gateway/gateway.js";

export interface ServeFlags {
  host?: string;
  port?: number;
  strictPort: boolean;
  heartbeatMs?: number;
  seed?: number;
  source?: "stub" | "open" | "enhancer";
  paceScale?: number;
  json: boolean;
  /** 开发载体专用：改 `config/*.yaml` 不重启进程就生效（DEC-108 补充轮） */
  reloadConfig: boolean;
}

function parseNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function after(argv: string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  return at === -1 ? undefined : argv[at + 1];
}

export function parseServeFlags(argv: string[]): ServeFlags {
  return {
    host: after(argv, "--host"),
    port: parseNumber(after(argv, "--port")),
    strictPort: !argv.includes("--loose-port"),
    heartbeatMs: parseNumber(after(argv, "--heartbeat")),
    seed: parseNumber(after(argv, "--seed")),
    source: (() => {
      const raw = after(argv, "--source");
      return raw === "open" || raw === "enhancer" || raw === "stub" ? raw : undefined;
    })(),
    paceScale: parseNumber(after(argv, "--pace")),
    json: argv.includes("--json"),
    reloadConfig: argv.includes("--reload-config"),
  };
}

export function runStatusCli(argv: string[] = process.argv.slice(2)): number {
  const asJson = argv.includes("--json");
  const bootstrap = loadBootstrap(gatewayPaths());

  if (asJson) {
    process.stdout.write(`${JSON.stringify(redactedStatus(bootstrap), null, 2)}\n`);
    return 0;
  }

  process.stdout.write(`gateway · 配置状态：${bootstrap.state}\n`);
  process.stdout.write(`  ${bootstrap.message}\n`);
  for (const issue of bootstrap.issues) {
    process.stdout.write(`  [${issue.code}] ${issue.path} — ${issue.message}\n`);
  }
  process.stdout.write(
    `  契约：envelope v${ENVELOPE_VERSION} · 指标白名单 ${METRIC_KEYS.length} 项 · 槽位 ${SLOT_NAMES.join("/")}\n`,
  );
  if (!argv.includes("--serve")) {
    process.stdout.write("  未启动服务；加 --serve 起 WebSocket 与状态端点（docs/03 T-1.2）\n");
  }
  return 0;
}

/**
 * 启动横幅的文本行。抽成纯函数是为了让测试能拿**真** handle 对它下断言（起进程要占端口）。
 *
 * ws 那一格只能直接取 `server.bound.wsUrl`：装配层给的 `bound.wsUrl` **已含** `WS_PATH`，
 * 这里再拼一次就成了 `ws://127.0.0.1:5310/ws/ws` —— 用户照横幅抄地址填浏览器源必然连不上。
 * 同一份地址在本进程里另有两处出口（`/status` 的 `bind.wsUrl` 不带路径、`/` 索引页那行带路径），
 * 拼法差异由 `test/gateway-server.test.mjs` 的同源断言锁着。
 */
export function serveBanner(server: GatewayServer): string[] {
  const { bound } = server;
  return [
    "gateway · 已启动（只绑环回，Ctrl-C 结束）",
    `  ws:     ${bound.wsUrl}`,
    `  status: ${bound.statusUrl}`,
    `  logs:   http://${bound.host}:${bound.port}${LOG_EXPORT_PATH}`,
    `  source: ${server.registry.kind} · 配置状态 ${server.bootstrap.state}`,
    `  ${server.bootstrap.message}`,
  ];
}

/**
 * 落库的诊断出口（组合根自带，不接 `GatewayLogger`）。
 *
 * 为什么不用内存日志器：库是在 `startGateway()` **之前**开的（迁移与建会话行要发生在
 * 绑定判定之前，否则「端口被拒」时已经白建了一个库），那一刻还没有网关的 logger。
 * 走 stdout 与 `--reload-config` 那几行同形制（`storage │ …`），本机跑的人一眼能看到降级原因。
 * 字段只放 `driver` / `detail` / `dropped` / `sessionId` 这类**非敏感**读数——
 * DSN 原文与凭据都不在这里出现（REQ-34 / DEC-87：解析失败也只念 `dsnRef` 名）。
 */
const storageLog: PersistLog = (level, msg, fields) => {
  const tail = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : "";
  process.stdout.write(`storage │ ${level} ${msg}${tail}\n`);
};

/**
 * 起服务并常驻。返回退出码（0 = 正常收尾，1 = 绑定被拒 / 端口占用）。
 * 调用方（`main` 的直启分支）负责把返回值写进 `process.exitCode`。
 */
export async function runServe(argv: string[] = process.argv.slice(2)): Promise<number> {
  const flags = parseServeFlags(argv);
  const paths = gatewayPaths();
  const bootstrap = loadBootstrap(paths);
  /**
   * 落库仍是**旁路**（DEC-88 / DEC-111）：`persist.enabled=false` 时连构造都不调，
   * 于是这条进程不会因为「配置里有一节 persist」就建出 `data/` 目录——「目录存在」
   * 因此仍然不是「落库开着」的证据。对位 Go `cmd/lh-app/main.go:230-242`，
   * 含「`--source` 覆盖配置里的 `source.active`」这一条（`sessions.source` 记的是**实际**跑的源）。
   */
  const persist = parsePersistConfig(bootstrap.config);
  let store: EventStore | null = null;
  if (persist.enabled) {
    const kind = flags.source ?? bootstrap.config?.source.active ?? "stub";
    store = new EventStore(persist, bootstrap.secrets ?? null, paths.dataDir, {
      sourceKind: kind,
      log: storageLog,
    });
  }
  const result = await startGateway({
    host: flags.host,
    port: flags.port,
    strictPort: flags.strictPort,
    heartbeatMs: flags.heartbeatMs,
    seed: flags.seed,
    source: flags.source,
    paceScale: flags.paceScale,
    paths,
    bootstrap,
    store,
  });

  if (!result.ok) {
    // 起服务失败也要关：开库已经建了 sessions 行并占着文件句柄，别把它留给下一个进程
    store?.close();
    process.stdout.write(
      `${JSON.stringify({ ok: false, code: result.code, reason: result.reason }, null, 2)}\n`,
    );
    return 1;
  }

  const { server } = result;
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(server.statusPayload(), null, 2)}\n`);
  } else {
    for (const line of serveBanner(server)) process.stdout.write(`${line}\n`);
  }

  /**
   * 配置热通路（`--reload-config`，开发载体专用）：改 `config/*.yaml` 后走
   * `server.reloadConfigFromDisk()` —— 进程不退、WS 连接不断、事件缓冲不清空，
   * 只把生效值 / 名单 / 主题换成盘上的版本，并给在连客户端补发快照。
   * 交付面没有这个旗标（Go 侧仍是「改文件要重启」），差异按 DEC-108 登记。
   */
  let stopConfigWatch: (() => void) | null = null;
  if (flags.reloadConfig) {
    stopConfigWatch = watchConfigFiles(
      paths.configDir,
      () => {
        void server
          .reloadConfigFromDisk("file-watch")
          .then((outcome) => {
            if (!outcome.ok) {
              process.stdout.write(
                `config │ 重读被拒绝（${outcome.reasonCode}）：${outcome.detail}\n`,
              );
              return;
            }
            if (outcome.changed.length === 0) return; // 自己写盘也会触发，无差异时保持安静
            process.stdout.write(
              `config │ 已热改：${outcome.changed.join(", ")}${
                outcome.restartSource ? " · 数据源已重放" : ""
              } · ${outcome.clientsNotified} 条连接已补发快照\n`,
            );
          })
          .catch((error: unknown) => {
            // reloadConfigFromDisk 内部不抛；走到这里说明是我自己的 bug，也不能带走进程
            process.stdout.write(`config │ 重读异常（已忽略）：${(error as Error).message}\n`);
          });
      },
      {},
    );
    process.stdout.write(
      `  config: 已监视 ${paths.configDir}（改 config.yaml / config.local.yaml 立即生效，不重启进程）\n`,
    );
  }

  await new Promise<void>((resolveDone) => {
    let finishing = false;
    const finish = (): void => {
      if (finishing) return;
      finishing = true;
      stopConfigWatch?.();
      void server.close().then(() => resolveDone());
    };
    process.on("SIGINT", finish);
    process.on("SIGTERM", finish);
  });
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href;

if (invokedDirectly) {
  const argv = process.argv.slice(2);
  if (argv.includes("--serve")) {
    void runServe(argv).then((code) => {
      process.exitCode = code;
    });
  } else {
    process.exitCode = runStatusCli(argv);
  }
}
