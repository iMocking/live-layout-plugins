/**
 * 配置文件监视（DEC-108 补充轮，**只给 Node 并行开发载体用**）
 *
 * 为什么不用进程重启顶替：`node --watch` 与 nodemon 盯的是**代码**，改一次就把进程换掉，
 * 而排障时最常改的是 `config/config.yaml` / `config/config.local.yaml`。重启会连 WS 连接、
 * 事件环形缓冲、当日清单的在途状态一起冲掉——正好毁掉「复现刚才那一屏」的能力。这里改走
 * `GatewayServer.reloadConfigFromDisk()`：进程不退、连接不断，改完文件秒级生效。
 *
 * 四个形制要点（都是本机实测出来的，不是照抄写法）：
 *   1. **监视目录而不是某个文件**：编辑器保存常是「写临时件 + 改名覆盖」，按文件监视会跟着
 *      inode 一起失效（Windows 上尤其常见），目录级 `fs.watch` 才罩得住这条路径；
 *   2. **只认那两枚配置文件**：`config/` 下还有 `packaging.yml` 等条目，它们与网关装载无关，
 *      触发一次重读只是白跑一趟校验；`filename` 为 `null` 时（事件溢出 / Watchman）**保守重读**；
 *   3. **去抖**：一次保存通常发 2～4 个事件（`change` 与 `rename` 成对），不去抖会把装载跑几遍；
 *   4. **不抛**：目录不存在、`fs.watch` 自身报错都转成 `onError` 的回调结果——装载侧的失败面
 *      由 `bootstrap.state` 与 `reloadConfigFromDisk()` 处理，这里只负责「什么时候该重读」。
 */
import { watch, type FSWatcher } from "node:fs";
import { basename } from "node:path";

/** 网关装载的那两枚文件（`paths.configBaseFile` / `paths.configLocalFile` 的末段） */
export const WATCHED_CONFIG_FILES = new Set(["config.yaml", "config.local.yaml"]);

export interface ConfigWatchOptions {
  /** 连续事件压成一次重读的窗口，默认 250ms */
  debounceMs?: number;
  /** 每次真正触发重读前回调（`file` 为事件报出的文件名，可能为 `null`） */
  onTrigger?: (file: string | null) => void;
  /** 监视器不可用（目录缺失 / 平台拒绝监视）时的可读结果 */
  onError?: (detail: string) => void;
}

/**
 * 起监视，返回停止函数（幂等）。
 *
 * 返回的停止函数一定可以安全调用多次；`debounceMs` 设 0 即逐事件触发（测试里用它绕开计时器）。
 */
export function watchConfigFiles(
  dir: string,
  onChange: (file: string | null) => void,
  options: ConfigWatchOptions = {},
): () => void {
  const debounceMs = options.debounceMs ?? 250;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: string | null = null;
  let watcher: FSWatcher | null = null;
  let stopped = false;

  const flush = (): void => {
    timer = null;
    if (stopped) return;
    const file = pending;
    pending = null;
    options.onTrigger?.(file);
    onChange(file);
  };

  const handle = (event: string, file: string | null): void => {
    if (stopped) return;
    if (file !== null && !WATCHED_CONFIG_FILES.has(basename(file))) return;
    pending = file;
    if (debounceMs <= 0) {
      flush();
      return;
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
    timer.unref?.();
  };

  try {
    watcher = watch(dir, { persistent: false }, (event, file) => handle(event, file));
  } catch (error) {
    options.onError?.(`${dir}: ${(error as Error).message}`);
    return () => {
      stopped = true;
    };
  }

  watcher.on("error", (error) => {
    // 目录被删 / 监视句柄失效：不能把监视器的异常变成进程的异常
    options.onError?.(`监视器错误：${error.message}`);
  });

  return () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    pending = null;
    try {
      watcher?.close();
    } catch {
      // 已经失效的句柄，关不掉就算了
    }
    watcher = null;
  };
}
