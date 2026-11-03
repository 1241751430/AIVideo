/**
 * @file vitest.config.ts
 * @author zhangbaohong
 * @date 2026-11-03
 * @description apps/web 的单元测试配置：jsdom 环境 + React 插件，只跑 src 下的 *.test.ts(x)。
 * 与 vite.config.ts 分开，是为了让「开发/构建」和「跑测试」各自只导自己需要的配置——
 * 测试要覆盖 document（参考图区的拖拽、进度条），构建则完全不关心这一层。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"]
  }
});