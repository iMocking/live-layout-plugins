/**
 * 端口占用与子进程收尾（docs/03 T-4.4）
 *
 * 只放**必须碰系统**的那几件事，且每条都有一个可判的返回形制：
 *  - `probePort`：Node 侧 bind 试探。端口级判定只能走 Node（Git Bash 的文本管道会吞差异）。
 *  - `listeningPids` / `processCommand`：把「谁占着这枚端口」读出来，好让报错是**可执行**的
 *    （工单要求：端口被占时给「谁占着 + 怎么释放」，不许静默顺延到别的端口）。
 *  - `killTree` / 状态文件读写：`dev` 与 `stop` 共用，收尾只按 pidfile 记账的 PID 动手。
 *
 * Windows 陷阱（本机实测过，写在这里防下一棒重踩）：在 Git Bash 里敲 `taskkill /PID …`
 * 会被 MSYS 当路径转换（报「无效参数/选项 - 'C:/Program Files/Git/PID'」且进程仍在）。
 * 本模块用 spawnSync **不带 shell** 直接传 argv，`/PID` 不会被改写；但判「端口是否已释放」
 * 仍然只信 `probePort` 的复测，不信 taskkill 的 rc。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname } from "node:path";

const IS_WIN = process.platform === "win32";

/** 试探端口是否可绑（free = 能绑）。error code 留着给报错文案用。 */
export function probePort(port, host) {
  return new Promise((res) => {
    const srv = net.createServer();
    srv.once("error", (err) => res({ port, host, free: false, code: err?.code ?? "ERR" }));
    srv.once("listening", () => srv.close(() => res({ port, host, free: true })));
    srv.listen(port, host);
  });
}

/** 并发探多枚端口，返回 [{port, host, free, code}] */
export function probePorts(list) {
  return Promise.all(list.map(({ port, host }) => probePort(port, host)));
}

/**
 * 占着某端口的 PID 集合（去重）。取不到回空数组——调用方据此降级为「给出自查命令」，
 * 不得把「查不到」写成「没人占」。
 */
export function listeningPids(port) {
  if (IS_WIN) {
    const r = spawnSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", timeout: 15000 });
    if (r.error) return [];
    const out = new Set();
    for (const line of String(r.stdout ?? "").split(/\r?\n/)) {
      const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
      if (m && Number(m[1]) === Number(port)) out.add(Number(m[2]));
    }
    return [...out];
  }
  const r = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
    encoding: "utf8",
    timeout: 15000,
  });
  if (r.error) return [];
  return [
    ...new Set(
      String(r.stdout ?? "")
        .split(/\r?\n/)
        .map((x) => Number(x.trim()))
        .filter(Boolean),
    ),
  ];
}

/** 进程命令行（归属判定用）。拿不到回 null——调用方必须降级为「不确定就别杀」。 */
export function processCommand(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (IS_WIN) {
    const ps = `(Get-CimInstance Win32_Process -Filter "ProcessId=${n}").CommandLine`;
    const r = spawnSync("powershell", ["-NoProfile", "-Command", ps], {
      encoding: "utf8",
      timeout: 20000,
    });
    const out = String(r.stdout ?? "").trim();
    return r.error || out === "" ? null : out;
  }
  const r = spawnSync("ps", ["-p", String(n), "-o", "command="], {
    encoding: "utf8",
    timeout: 15000,
  });
  const out = String(r.stdout ?? "").trim();
  return r.error || out === "" ? null : out;
}

/**
 * 该 PID 是否还活着。Windows 上先问 CommandLine（顺带给归属），拿不到再用 tasklist 兜底，
 * 免得把「查不到」读成「还活着」而拒绝清理，或反过来把已退的 PID 当活的报。
 */
export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  if (!IS_WIN) {
    try {
      process.kill(n, 0);
      return true;
    } catch (e) {
      return e?.code === "EPERM";
    }
  }
  if (processCommand(n) !== null) return true;
  const r = spawnSync("tasklist", ["/FI", `PID eq ${n}`, "/NH"], {
    encoding: "utf8",
    timeout: 15000,
  });
  return String(r.stdout ?? "").includes(String(n));
}

/**
 * 结束一棵进程树，返回 {ok, detail}。**rc 不是端口释放的证据**（见文件头），
 * 调用方必须用 probePort 复测后再下结论。
 */
export function killTree(pid, { force = true } = {}) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return { ok: false, detail: `PID 非法：${pid}` };
  if (IS_WIN) {
    const args = ["/PID", String(n), "/T"];
    if (force) args.push("/F");
    const r = spawnSync("taskkill", args, { encoding: "utf8", timeout: 20000 });
    if (r.error) return { ok: false, detail: `taskkill 不可执行：${r.error.message}` };
    if (r.status === 0) return { ok: true, detail: `taskkill ${args.join(" ")} rc=0` };
    const why = String(r.stderr ?? r.stdout ?? "")
      .trim()
      .slice(0, 140);
    return { ok: false, detail: `taskkill rc=${r.status} ${why}` };
  }
  try {
    process.kill(n, force ? "SIGKILL" : "SIGTERM");
    return { ok: true, detail: `kill -${force ? "SIGKILL" : "SIGTERM"} ${n}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/** 等端口真的空出来（杀进程是异步的，收尾判据只能复测） */
export async function waitPortsFree(list, { timeoutMs = 8000, stepMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = await probePorts(list);
  while (Date.now() < deadline && last.some((p) => !p.free)) {
    await new Promise((r) => setTimeout(r, stepMs));
    last = await probePorts(list);
  }
  return last;
}

// ---------------------------------------------------------------- pidfile

export function readState(abs) {
  try {
    return JSON.parse(readFileSync(abs, "utf8"));
  } catch {
    return null;
  }
}

export function writeState(abs, payload) {
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

export function clearState(abs) {
  rmSync(abs, { force: true });
}
