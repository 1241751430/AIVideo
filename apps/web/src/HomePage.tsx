/**
 * @file HomePage.tsx
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 工作流库首页：卡片列表（内置模板 + 用户工作流），支持新建、导入、删除、打开画布与一键运行。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { useEffect, useState } from "react";
import { Download, FilePlus2, PencilRuler, Play, Trash2, Upload } from "lucide-react";
import { api, type Workflow, type WorkflowListItem } from "./api";
import { useToast } from "./ui";

interface HomeProps {
  onOpen: (workflowId: string | null) => void;
  onRun: (runId: string) => void;
  refreshKey: number;
}

/**
 * 功能：首页：工作流卡片列表 + 新建/导入/删除/一键运行。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export default function HomePage({ onOpen, onRun, refreshKey }: HomeProps) {
  const toast = useToast();
  const [items, setItems] = useState<WorkflowListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [runningId, setRunningId] = useState<string | null>(null);

  const reload = (): void => {
    api
      .workflows()
      .then((res) => setItems(res.workflows))
      .catch((error: Error) => toast(`加载工作流失败：${error.message}`, "err"))
      .finally(() => setLoading(false));
  };

  useEffect(reload, [refreshKey]);

  const runNow = async (item: WorkflowListItem): Promise<void> => {
    setRunningId(item.id);
    try {
      const workflow = (await api.workflow(item.id)) as Workflow;
      const result = await api.createRun({ workflow });
      toast(`已提交运行：${item.name}`, "ok");
      onRun(result.run.id);
    } catch (error) {
      toast(`运行失败：${(error as Error).message}`, "err");
    } finally {
      setRunningId(null);
    }
  };

  const remove = async (item: WorkflowListItem): Promise<void> => {
    if (!window.confirm(`删除工作流「${item.name}」？`)) {
      return;
    }
    try {
      await api.deleteWorkflow(item.id);
      toast("已删除", "ok");
      reload();
    } catch (error) {
      toast(`删除失败：${(error as Error).message}`, "err");
    }
  };

  const importFile = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }
    file
      .text()
      .then((text) => {
        const parsed = JSON.parse(text) as Workflow;
        if (!Array.isArray(parsed.nodes)) {
          throw new Error("不是有效的工作流 JSON");
        }
        return api.importWorkflow(parsed);
      })
      .then(() => {
        toast("已导入", "ok");
        reload();
      })
      .catch((error: Error) => toast(`导入失败：${error.message}`, "err"));
    event.target.value = "";
  };

  return (
    <div className="page">
      <div className="page-title">
        <h1>工作流</h1>
        <div className="row">
          <label className="btn sm">
            <Upload size={13} /> 导入工作流
            <input type="file" accept=".json" hidden onChange={importFile} />
          </label>
          <button className="btn sm primary" onClick={() => onOpen(null)}>
            <FilePlus2 size={13} /> 新建工作流
          </button>
        </div>
      </div>
      {loading ? (
        <div className="muted">加载中…</div>
      ) : items.length === 0 ? (
        <div className="card muted">还没有工作流。点击「新建工作流」从空白画布开始，或导入一个 JSON。</div>
      ) : (
        <div className="wf-cards">
          {items.map((item) => (
            <div key={item.id} className="wf-card">
              <div className="row">
                <h3>{item.name}</h3>
                <div className="spacer" />
                {item.builtin && item.pluginId ? (
                  <span className="badge info" title={`来自插件 ${item.pluginId}`}>插件模板</span>
                ) : item.builtin ? (
                  <span className="badge info">内置</span>
                ) : (
                  <span className="badge">自定义</span>
                )}
              </div>
              <div className="muted" style={{ minHeight: 36 }}>
                {item.description ?? "—"}
              </div>
              <div className="row dim" style={{ fontSize: 11.5 }}>
                <span>{item.nodeCount} 节点</span>
                <span>·</span>
                <span>{item.id}</span>
              </div>
              <div className="wf-card-actions">
                <button className="btn sm primary" onClick={() => void runNow(item)} disabled={runningId === item.id}>
                  <Play size={12} /> {runningId === item.id ? "提交中…" : "一键运行"}
                </button>
                <button className="btn sm" onClick={() => onOpen(item.id)}>
                  <PencilRuler size={12} /> 打开画布
                </button>
                <a className="btn sm ghost" href={api.exportWorkflowUrl(item.id)} title="导出 JSON">
                  <Download size={12} />
                </a>
                {!item.builtin && (
                  <button className="btn sm ghost danger" onClick={() => void remove(item)} title="删除">
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="card" style={{ marginTop: 18 }}>
        <strong>怎么用</strong>
        <div className="muted" style={{ marginTop: 6 }}>
          画布左侧是节点面板，双击或拖入画布添加节点；拖拽端口连线（自动按类型/环路校验）。选中节点在右侧检查器编辑参数。
          「一键出片」内置模板已把 输入 → 脚本 → 画面/视频 → 配音 → 渲染 → 质检/交付 连好，点「快捷出片」填表即可运行。
          第三方节点以 npm 包或本地目录提供，见「插件」页；TS 节点进程内加载，Python 节点走子进程桥。
        </div>
      </div>
    </div>
  );
}
