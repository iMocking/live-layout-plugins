/**
 * 网关对外门面（DDD 分层批）
 *
 * 四层的目录形制与允许方向见 `docs/02-技术方案.md` 的 DEC-109，机检在 `scripts/lint.mjs`。
 * 这枚 barrel 是 `apps/gateway/test/*.test.mjs` 的**唯一**导入点（`dist/gateway-node/index.js`），
 * 所以搬目录不改用例的导入形制；顺序仍按「内层 → 外层」，与原 15 枚的声明序对应。
 */
/* domain —— 无 IO、无适配器 */
export * from "./domain/event/rng.js";
export * from "./domain/event/timeline.js";
export * from "./domain/event/metrics-view.js";
export * from "./domain/event/event-row.js";
export * from "./domain/config/runtime-config.js";
export * from "./domain/config/persist-config.js";
export * from "./domain/policy/loopback.js";
export * from "./domain/source/openlive-mapping.js";
export * from "./domain/support/redact.js";
/* application —— 用例与会话 */
export * from "./application/session/hub.js";
export * from "./application/source/sources.js";
export * from "./application/gateway/gateway-state.js";
export * from "./application/gateway/gateway-services.js";
/* infrastructure —— 装载、写盘、日志、桩源 */
export * from "./infrastructure/config/paths.js";
export * from "./infrastructure/config/bootstrap.js";
export * from "./infrastructure/config/config-watch.js";
export * from "./infrastructure/config/openlive-credentials.js";
export * from "./infrastructure/observability/logging.js";
export * from "./infrastructure/persistence/persist.js";
/* 事件落库旁路（DEC-111 移植批）：写入/迁移在 eventstore，响应形状在 eventstore-query */
export * from "./infrastructure/persistence/eventstore.js";
export * from "./infrastructure/persistence/eventstore-query.js";
export * from "./infrastructure/source/stub-source.js";
/* 官方通道（DEC-110 移植批）：签名 → 帧 → 传输 → 长连 → 会话，映射在 domain 层 */
export * from "./infrastructure/source/openlive/sign.js";
export * from "./infrastructure/source/openlive/frame.js";
export * from "./infrastructure/source/openlive/client.js";
export * from "./infrastructure/source/openlive/ws.js";
export * from "./infrastructure/source/openlive/source.js";
/* interfaces —— 路由字面量与两个门面、装配层 */
export * from "./interfaces/http/routes.js";
export * from "./interfaces/http/respond.js";
export * from "./interfaces/http/http-face.js";
export * from "./interfaces/http/events-api.js";
export * from "./interfaces/ws/ws-face.js";
export * from "./interfaces/gateway/gateway.js";
