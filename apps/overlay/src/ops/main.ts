/**
 * T-2.1 · 本机层入口脚本（挂载薄壳，与 src/probe/main.ts 同一形制）。
 *
 * 只装三样东西：生成的令牌（与观众可见层同一份来源）、本机层自己的 chrome 样式、
 * 分区壳。这里没有 fetch / WebSocket / 定时器——骨架期不请求任何端点，
 * 数据绑定属于 T-2.3（弹幕）与 T-2.7（诊断），配置写回属于 T-2.4 与 T-2.2。
 */
import "../tokens/tokens.css";
import "./ops.css";
import { mountOps } from "./ops.ts";

mountOps(document);
