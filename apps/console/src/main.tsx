/**
 * console SPA 入口：createRoot + RouterProvider（react-router/dom），不用 StrictMode。
 * 路由表在 routes.tsx；editor / ops / preview 三页都由路由 lazy 拆 chunk。
 */
import "@soforge/live-layout-stage/tokens/tokens.css";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router/dom";
import { router } from "./routes.tsx";

const root = document.getElementById("root");
if (root === null) throw new Error("console: 找不到 #root 挂载点");
createRoot(root).render(<RouterProvider router={router} />);
