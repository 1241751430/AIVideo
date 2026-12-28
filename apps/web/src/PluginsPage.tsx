/**
 * @file PluginsPage.tsx
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 插件管理页：已加载插件（状态/节点列表/启停/重载/卸载）、安装（npm 包名或本地目录）、节点一览与协议说明。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { useEffect, useState } from "react";
import { Download, RefreshCw, RotateCw, Trash2 } from "lucide-react";
import { api, type NodeDefinition, type PluginInfo } from "./api";
import { useToast } from "./ui";

export interface PluginsProps {
  nodes: NodeDefinition[];
  refreshKey: number;
  onChanged: () => void;
}

/**
 * 功能：插件管理页：安装/启停/卸载插件，列出每个插件的节点与节点总数。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export default function PluginsPage({ nodes, refreshKey, onChanged }: PluginsProps) {
  const toast = useToast();
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);

  const reload = (): void => {
    api
      .plugins()
      .then((res) => setPlugins(res.plugins))
      .catch((error: Error) => toast(`加载插件失败：${error.message}`, "err"));
  };

  useEffect(reload, [refreshKey]);

  const install = async (): Promise<void> => {
    if (!source.trim()) {
      return;
    }
    setBusy(true);
    try {
      await api.installPlugin(source.trim());
      toast("插件已安装", "ok");
      setSource("");
      reload();
      onChanged();
    } catch (error) {
      toast(`安装失败：${(error as Error).message}`, "err");
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (plugin: PluginInfo): Promise<void> => {
    try {
      await api.togglePlugin(plugin.manifest.id, !plugin.enabled);
      toast(plugin.enabled ? "已禁用" : "已启用", "ok");
      reload();
      onChanged();
    } catch (error) {
      toast((error as Error).message, "err");
    }
  };

  const reloadPlugin = async (plugin: PluginInfo): Promise<void> => {
    try {
      await api.reloadPlugin(plugin.manifest.id);
      toast("已重载", "ok");
      reload();
      onChanged();
    } catch (error) {
      toast((error as Error).message, "err");
    }
  };

  const remove = async (plugin: PluginInfo): Promise<void> => {
    if (!window.confirm(`卸载插件「${plugin.manifest.name}」？其目录将被移除。`)) {
      return;
    }
    try {
      await api.removePlugin(plugin.manifest.id);
      toast("已卸载", "ok");
      reload();
      onChanged();
    } catch (error) {
      toast((error as Error).message, "err");
    }
  };

  return (
    <div className="page">
      <div className="page-title">
        <h1>插件</h1>
        <button className="btn sm" onClick={reload}>
          <RefreshCw size={13} /> 刷新
        </button>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="row wrap">
          <input
            className="input"
            style={{ flex: 1, minWidth: 260 }}
            placeholder="npm 包名（如 aivideo-plugin-xxx）或本地目录（如 ./plugins/examples/echo-py）"
            value={source}
            onChange={(event) => setSource(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                void install();
              }
            }}
          />
          <button className="btn primary sm" onClick={() => void install()} disabled={busy}>
            <Download size={13} /> {busy ? "安装中…" : "安装"}
          </button>
        </div>
        <div className="dim" style={{ marginTop: 8, fontSize: 12 }}>
          插件 = 一个带 <code>aivideo.plugin.json</code> 清单的 npm 包或本地目录。TS 节点进程内加载；Python 节点通过常驻子进程 + NDJSON JSON-RPC 桥接入
          （<code>aivideo_nodes</code> SDK，纯标准库；带 requirements.txt 时自动建隔离 venv）。装插件即执行第三方代码，请只安装可信来源。
        </div>
      </div>

      {plugins.length === 0 ? (
        <div className="card muted">还没有安装插件。仓库自带两个示例：<code>./plugins/examples/echo-ts</code> 与 <code>./plugins/examples/echo-py</code>。</div>
      ) : (
        <div className="grid-2">
          {plugins.map((plugin) => (
            <div key={plugin.manifest.id} className="card">
              <div className="row">
                <strong>{plugin.manifest.name}</strong>
                <span className="badge">{plugin.manifest.version}</span>
                <span className={plugin.status === "loaded" ? "badge ok" : plugin.status === "incompatible" ? "badge warn" : "badge err"}>
                  {plugin.enabled ? plugin.status : "disabled"}
                </span>
                <span className="badge info">{plugin.kind === "npm" ? "npm" : "本地目录"}</span>
                <div className="spacer" />
                <button className="btn sm" onClick={() => void reloadPlugin(plugin)} title="重载（重新加载清单、TS 入口与 Python 桥）">
                  <RotateCw size={13} /> 重载
                </button>
                <button className="btn sm" onClick={() => void toggle(plugin)}>
                  {plugin.enabled ? "禁用" : "启用"}
                </button>
                <button className="btn sm ghost danger" onClick={() => void remove(plugin)} title="卸载">
                  <Trash2 size={13} />
                </button>
              </div>
              <div className="mono dim" style={{ marginTop: 4 }}>{plugin.manifest.id}</div>
              {plugin.manifest.description && <div className="muted" style={{ marginTop: 6 }}>{plugin.manifest.description}</div>}
              {plugin.error && <div className="error-line">{plugin.error}</div>}
              <div style={{ marginTop: 10 }}>
                <div className="palette-cat">提供的节点（{plugin.nodes.length}）</div>
                {plugin.nodes.map((def) => (
                  <div key={def.type} className="palette-item">
                    <div className="t">{def.title}</div>
                    <div className="s">{def.type}</div>
                  </div>
                ))}
                {plugin.nodes.length === 0 && <div className="dim">无节点</div>}
              </div>
              <div className="mono dim" style={{ marginTop: 8, fontSize: 11 }}>{plugin.dir}</div>
            </div>
          ))}
        </div>
      )}

      <div className="card" style={{ marginTop: 18 }}>
        <div className="palette-cat" style={{ marginTop: 0 }}>全部节点（内置 + 插件，共 {nodes.length} 个）</div>
        <table className="table">
          <thead>
            <tr>
              <th>类型</th>
              <th>标题</th>
              <th>分类</th>
              <th>输入 → 输出</th>
            </tr>
          </thead>
          <tbody>
            {nodes.map((def) => (
              <tr key={def.type}>
                <td className="mono">{def.type}</td>
                <td>{def.title}</td>
                <td>{def.category}</td>
                <td className="mono dim">
                  {def.inputs.map((input) => `${input.name}:${input.type}`).join(", ") || "—"} → {def.outputs.map((output) => `${output.name}:${output.type}`).join(", ") || "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
