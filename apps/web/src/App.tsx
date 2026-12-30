/**
 * @file App.tsx
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 工作台根组件：顶栏（品牌 + 导航 + 健康灯）+ 四个视图（工作流库 / 画布编辑器 / 运行记录 / 插件 / 设置）的 hash 路由切换；加载节点定义与健康状态。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { useCallback, useEffect, useState } from "react";
import { api, type NodeDefinition } from "./api";
import ChatPage from "./ChatPage";
import EditorPage from "./EditorPage";
import HomePage from "./HomePage";
import PluginsPage from "./PluginsPage";
import RunsPage from "./RunsPage";
import SettingsPage from "./SettingsPage";
import { ToastProvider } from "./ui";

type Page = "home" | "editor" | "runs" | "plugins" | "settings" | "chat";

/**
 * 功能：解析 hash 路由：#/editor/<workflowId>、#/runs/<runId>、#/chat[/<sessionId>]、#/plugins、#/settings、默认 home。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function parseHash(): { page: Page; id: string | null } {
  const hash = window.location.hash.replace(/^#\/?/, "");
  const [page, ...rest] = hash.split("/");
  const id = rest.length > 0 ? decodeURIComponent(rest.join("/")) : null;
  switch (page) {
    case "editor":
      return { page: "editor", id };
    case "runs":
      return { page: "runs", id };
    case "chat":
      return { page: "chat", id };
    case "plugins":
      return { page: "plugins", id: null };
    case "settings":
      return { page: "settings", id: null };
    default:
      return { page: "home", id: null };
  }
}

/**
 * 功能：应用根：管理节点定义/健康状态与 hash 路由，按页面渲染对应视图。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function Shell() {
  const [route, setRoute] = useState(parseHash());
  const [nodes, setNodes] = useState<NodeDefinition[]>([]);
  const [health, setHealth] = useState<{ ok: boolean; version: string; nodes: number; plugins: number } | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const bump = useCallback(() => setRefreshKey((value) => value + 1), []);

  useEffect(() => {
    const onHash = (): void => setRoute(parseHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const loadNodes = useCallback(() => {
    api.nodes().then((res) => setNodes(res.nodes)).catch(() => undefined);
    api.healthz().then((res) => setHealth(res)).catch(() => setHealth(null));
  }, []);

  useEffect(() => {
    loadNodes();
  }, [loadNodes, refreshKey]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      api.healthz().then(setHealth).catch(() => setHealth(null));
    }, 8000);
    return () => window.clearInterval(timer);
  }, []);

  const navigate = (hash: string): void => {
    window.location.hash = hash;
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          AIVideo
        </div>
        <nav className="nav">
          <button className={route.page === "home" ? "active" : ""} onClick={() => navigate("#/")}>
            工作流
          </button>
          <button className={route.page === "chat" ? "active" : ""} onClick={() => navigate("#/chat")}>
            聊天
          </button>
          <button className={route.page === "editor" ? "active" : ""} onClick={() => navigate(route.id ? `#/editor/${encodeURIComponent(route.id)}` : "#/")}>
            画布
          </button>
          <button className={route.page === "runs" ? "active" : ""} onClick={() => navigate("#/runs")}>
            运行记录
          </button>
          <button className={route.page === "plugins" ? "active" : ""} onClick={() => navigate("#/plugins")}>
            插件
          </button>
          <button className={route.page === "settings" ? "active" : ""} onClick={() => navigate("#/settings")}>
            设置
          </button>
        </nav>
        <div className="topbar-spacer" />
        <span className="health" title="服务健康状态">
          <span className={`health-dot${health?.ok ? "" : " off"}`} />
          {health ? `v${health.version} · ${health.nodes} 节点 · ${health.plugins} 插件` : "服务离线"}
        </span>
      </header>

      {route.page === "home" && (
        <HomePage
          onOpen={(id) => navigate(id ? `#/editor/${encodeURIComponent(id)}` : "#/editor")}
          onRun={(runId) => navigate(`#/runs/${encodeURIComponent(runId)}`)}
          refreshKey={refreshKey}
        />
      )}
      {route.page === "chat" && (
        <ChatPage
          sessionId={route.id}
          onSelect={(id) => navigate(id ? `#/chat/${encodeURIComponent(id)}` : "#/chat")}
          onOpenEditor={(workflowId) => navigate(`#/editor/${encodeURIComponent(workflowId)}`)}
          onOpenRun={(runId) => navigate(`#/runs/${encodeURIComponent(runId)}`)}
        />
      )}
      {route.page === "editor" && (
        <EditorPage
          workflowId={route.id}
          nodes={nodes}
          onSaved={bump}
          onOpenRun={(runId) => navigate(`#/runs/${encodeURIComponent(runId)}`)}
        />
      )}
      {route.page === "runs" && (
        <RunsPage selectedRunId={route.id} onSelect={(id) => navigate(id ? `#/runs/${encodeURIComponent(id)}` : "#/runs")} nodes={nodes} />
      )}
      {route.page === "plugins" && <PluginsPage nodes={nodes} refreshKey={refreshKey} onChanged={bump} />}
      {route.page === "settings" && <SettingsPage />}
    </div>
  );
}

/**
 * 功能：根导出：包上 ToastProvider。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export default function App() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  );
}
