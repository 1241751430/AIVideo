/**
 * @file main.tsx
 * @author zhangbaohong
 * @date 2026-12-28
 * @description apps/web 入口：引入全局样式并挂载根组件（ToastProvider 在 App 内）。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
