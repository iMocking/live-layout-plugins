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
import { loadBootstrap, redactedStatus } from "./bootstrap.js";
import { gatewayPaths } from "./paths.js";
import { LOG_EXPORT_PATH, startGateway, type GatewayServer } from "./server.js";

export interface ServeFlags {
  host?: string;
  port?: number;
  strictPort: boolean;
  heartbeatMs?: number;
  seed?: number;
  source?: "stub" | "open" | "enhancer";
  paceScale?: number;
  json: boolean;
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
 * ws 那一格只能直接取 `server.bound.wsUrl`：`server.ts` 给的 `bound.wsUrl` **已含** `WS_PATH`，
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
 * 起服务并常驻。返回退出码（0 = 正常收尾，1 = 绑定被拒 / 端口占用）。
 * 调用方（`main` 的直启分支）负责把返回值写进 `process.exitCode`。
 */
export async function runServe(argv: string[] = process.argv.slice(2)): Promise<number> {
  const flags = parseServeFlags(argv);
  const paths = gatewayPaths();
  const bootstrap = loadBootstrap(paths);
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
  });

  if (!result.ok) {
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

  await new Promise<void>((resolveDone) => {
    let finishing = false;
    const finish = (): void => {
      if (finishing) return;
      finishing = true;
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
