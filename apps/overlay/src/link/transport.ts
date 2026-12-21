/**
 * T-1.4 · 传输原语（整个 `apps/overlay/src` 里**只有这一处** `new WebSocket`）
 *
 * 把它单独成一个文件有两个用处，不是为了好看：
 *  1. 上屏面的连接行为必须能被整只替换掉，`client.ts` 才能在没有浏览器的 Node 进程里被驱动
 *     （本仓的 DOM 判据都跑在源码 / 产物层，没有真浏览器可用）；
 *  2. 「不发起网络」这条边界有了一个可数的位置 —— `apps/overlay/test/link.test.mjs`
 *     按字面数 `new WebSocket` 的命中文件数，多于 1 就是接线接散了。
 *
 * 这里只做形状适配，不含任何重试 / 状态判定：那些都在 `client.ts`，才有注入接缝。
 */

/** 客户端用到的 WebSocket 子集（`addEventListener` 一族刻意不取，回调形制与既有代码一致） */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  /** 真实 WebSocket 的 CloseEvent 带 code / reason；测试假件可无参调用 */
  onclose: ((event?: { code?: number; reason?: string }) => void) | null;
  onerror: (() => void) | null;
}

/** 建立一条连接的工厂：测试注入假件，页面用 `browserSocket` */
export type SocketFactory = (url: string) => SocketLike;

/** 页面默认工厂。非浏览器环境下 `WebSocket` 不存在 ⇒ 抛错，由 `client.ts` 折成断链而不是崩溃 */
export function browserSocket(url: string): SocketLike {
  return new WebSocket(url) as unknown as SocketLike;
}
