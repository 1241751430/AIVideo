# AIVideo 平台架构设计（ComfyUI 范式）

> 日期：2026-12-28 ｜ 状态：实施中 ｜ 范围：把 AIVideo 从固定四阶段流水线重写为节点图驱动的开源插件平台
>
> 关键决策（已确认）：开源插件平台定位；TS 内核 + Python 节点包；旧编排重写、只复用底层确定性函数与 render.py/providers；插件以 npm 包 + 本地目录分发；工作流 = 自包含 JSON + 代码 DSL；**暂不做鉴权，不写测试用例**；全量范围分层交付，中间不需逐项批准。

---

## 一、设计目标

1. **图内核**：静态类型节点的 DAG，校验、拓扑调度、内容寻址缓存、取消/进度/日志事件流。旧的「四阶段流水线」与「输入指纹复用」退化为图内核的一个特例。
2. **插件生态**：第三方节点 = npm 包或本地目录；TS 节点进程内 import，**Python 节点通过子进程 JSON-RPC 桥**接入（对应 ComfyUI 的 custom_nodes，但协议显式、类型化）。
3. **模型无关**：`providers` 扩到 text / image / video / speech / music / vision，新模型由插件提供，核心不追着发版。视频请求补齐「原生音频 / 参考图角色 / 首尾帧 / 多参考」，修掉旧版无声视频+后期贴 TTS 的根问题。
4. **可分享工作流**：一份自包含 JSON（节点、连线、参数值、布局）可导入导出、可直接 POST 执行；另有 1:1 等价的 TS 代码 DSL。
5. **质量闭环**：内置 VLM 评审节点、媒体技术质检、内容审核、AIGC 标识与来源（provenance）汇总、成本账本与预算闸门。
6. **本地优先**：SQLite + 文件系统内容寻址存储，无外部数据库依赖；单机即全功能。

非目标：鉴权/多用户（接口保留 workspace_id 字段但恒为 `local`）、多机分布式调度、云端托管。

---

## 二、总体架构

```
apps/web (React 19 + Vite 8 + @xyflow/react 画布)
   │ REST + SSE
apps/server (Hono)
   ├── routes: /api/workflows /api/runs /api/nodes /api/plugins /api/artifacts /api/providers /api/settings /api/uploads /api/healthz
   ├── RunService  ──►  SQLite (data/db.sqlite, node:sqlite)
   ├── ArtifactStore ──►  CAS (data/cas/<sha256 前两位>/<sha256>)
   └── @aivideo/plugin-host
         ├─ TS 节点：node_modules 或本地目录 ESM import
         └─ Python 节点：常驻子进程 + NDJSON JSON-RPC over stdio
@aivideo/graph       图内核：类型、校验、调度、缓存、事件（纯逻辑，零 I/O）
@aivideo/node-sdk    节点/Provider 定义 API、代码 DSL、单节点运行器
@aivideo/plugins-core 内置节点（脚本/素材/配音/对齐/评审/渲染/交付…）
@aivideo/providers   模型适配器（复用 + 扩展：vision、原生音频、usage）
@aivideo/core        底层确定性函数（brief、skills、台词归属校验、narration 拼接、render 调度…）
apps/cli             命令行：serve / run / validate / node list / plugin install / workflow build
sdk/python/aivideo_nodes   Python 节点 SDK（纯 stdlib）
plugins/examples/    两个示例插件（TS + Python）
workflows/           内置模板工作流 JSON
```

数据目录 `data/`：`db.sqlite`、`cas/`、`plugins/`（已安装插件与 `.venvs/`）、`work/<runId>/`（运行临时目录，run 结束即删）、`remote-tasks/`（远端视频任务 ID 日志，用于重启后续跑）、`secrets.env`（0600，设置页写入）。上传的参考图不落 `data/uploads/`，直接吸入 CAS（`provenance.kind = user_uploaded`）。

---

## 三、图内核 `@aivideo/graph`

### 3.1 工作流 JSON（schemaVersion 1）

```json
{
  "schemaVersion": 1,
  "id": "builtin.one-click",
  "name": "一键出片",
  "description": "…",
  "nodes": [
    { "id": "n1", "type": "core.input.brief", "values": { "theme": "…" }, "position": { "x": 0, "y": 0 } }
  ],
  "edges": [
    { "id": "e1", "from": { "node": "n1", "port": "brief" }, "to": { "node": "n2", "port": "brief" } }
  ],
  "groups": [{ "id": "g1", "title": "脚本", "nodeIds": ["n1", "n2"] }]
}
```

- `values`：未连线输入端的字面参数值（等价于 ComfyUI widgets_values）；连线优先。
- `position` / `groups`：仅编辑器使用；执行器忽略。
- 未知节点类型是**校验诊断**而非崩溃：编辑器以占位节点显示「缺失插件」。

### 3.2 端口类型

- 基础：`text` `number` `boolean` `json` `any`
- 媒体：`image` `video` `audio`（运行时值是 `ArtifactRef`）
- 领域：`brief` `script` `storyboard` `shot` `shot[]` `captions` `manifest` `license`
- 兼容规则：相等；`any` 通配；`image|video|audio` 之间不互通（除 `any`）；`T[]` 只接 `T[]`。
- **媒体端口即语义**：`image` / `video` / `audio` 三个端口类型本身就是「我要一张图/一段视频/一段音频」的声明；产物统一以 `ArtifactRef { id(sha256), mime, size, kind }` 传递，不需要额外的语义标签。

### 3.3 节点定义

```ts
interface NodeDefinition {
  type: string;            // 命名空间.名称，如 core.script.generate
  title: string;
  category: string;        // 输入 / 脚本 / 素材 / 声音 / 后期 / 评审 / 交付 / 插件
  version: string;         // 参与缓存键
  description?: string;
  inputs: Array<{ name: string; type: PortType; required?: boolean; default?: unknown; widget?: WidgetSpec }>;
  outputs: Array<{ name: string; type: PortType }>;
  flags?: { remote?: boolean; cache?: boolean; review?: boolean; isOutput?: boolean };
}
type WidgetSpec = { kind: "text" | "textarea" | "number" | "slider" | "select" | "boolean" | "json" | "secret"; options?: string[]; min?: number; max?: number; step?: number; placeholder?: string };
```

- `remote`：可能调用远端模型/产生费用的节点（未配置远端模型时节点自行本地兜底）；预算闸门与成本账本据此拦截与记账。
- `cache: false`：禁止缓存（如随机取样节点）。
- `review: true`：执行前暂停等待人工确认。图内核在执行每个节点前检查 `def.flags?.review || node.review` 并调用 `host.review` 回调；服务端在 `guided` 运行模式下接入该回调（发 `node.review` 事件、run 置 `waiting`，等 `POST /api/runs/:id/confirm` 放行/拒绝）。工作流节点也可以单独标 `review: true`。
- `isOutput: true`：默认执行目标。

### 3.4 校验（`validateWorkflow`）

产出 `Diagnostic[]`（`error | warning`，带 `nodeId?` `edgeId?` `code`）：
- 未知节点类型 → 警告（缺失插件）
- 必填输入既未连线也无值 → 错误
- 端口不存在 / 方向错 / 类型不兼容 → 错误
- 环路 → 错误（逐环列出节点）
- 值不满足 widget 约束（number 范围、select 选项、required 文本）→ 错误

### 3.5 执行与缓存

- **目标**：默认所有 `isOutput` 节点；可指定「运行到选中节点」。执行集合 = 目标的祖先闭包。
- **调度**：依赖计数 + 就绪队列，默认并发 4（`AIVIDEO_GRAPH_CONCURRENCY`）。
- **缓存键**：`sha256( nodeType + "@" + version + "|" + stableStringify(values) + "|" + 输入值指纹 )`；输入值指纹：产物按 `id`（即 sha256），结构化值按规范化 JSON。命中缓存直接取产物、标 `cached`、不调用执行器。
- **运行上下文** `NodeContext`：`{ runId, nodeId, workDir, signal, log(msg), progress(0..1), getEnv(name), reportUsage(usage), artifacts }`；密钥统一走进程环境（`.env` / `data/secrets.env`），不单独下发 `secrets` 对象。
- **事件**：`run.started / node.started / node.progress / node.log / node.review / node.finished(cached, output) / node.failed / node.skipped / run.finished / run.failed / run.cancelled`。
- **错误策略**：节点失败只让自身与下游失败（下游标 `skipped`），其余分支继续；`retry` 只强制重跑失败节点，祖先照常走缓存。**当前没有自动 fallback profile**：某条分支失败后重跑时用 `--profile` 或 Setting 页换档。
- **循环/扇出**：图是 DAG，没有 `map` 子图。镜头级批处理内建在节点里：`storyboard` 是一个含 `shots` 数组的结构化产物，`core.image.generate` / `core.video.generate` / `core.audio.tts` / `core.timeline.align` 都按镜吞吐并输出 `shotId → ArtifactRef` 映射，所以画布上仍然是「一个素材节点」而不是每镜一个节点。

---

## 四、节点 SDK 与 Python 桥

### 4.1 TS SDK（`@aivideo/node-sdk`）

```ts
export const myNode = defineNode({
  type: "acme.echo", title: "回显", category: "示例", version: "1.0.0",
  inputs: [{ name: "text", type: "text", required: true }],
  outputs: [{ name: "out", type: "text" }],
  async execute({ inputs }) { return { out: `<${inputs.text}>` }; }
});
```

- 插件包可默认导出 `NodeDefinition[]`，或导出 `register(api)` 注册节点/Provider。
- `runNode(nodeModule, { values, inputs })` 单节点运行器（离线调试）：在临时目录里直接调用执行器，不起服务。
- 代码 DSL（`@aivideo/node-sdk/dsl`）：

```ts
const wf = workflow("一键出片", (w) => {
  const brief = w.add("core.input.brief", { theme: "夏季防晒喷雾" });
  const script = w.add("core.script.generate", {}, { brief: brief.out("brief") });
  const video = w.add("core.output.video", {}, { manifest: w.add(/*…*/).out("manifest") });
  return { video: video.out("video") };
});
```

`wf.toJSON()` 与 JSON 严格 1:1（节点/连线/字面值），`aivideo workflow build file.ts -o out.json`。

### 4.2 Python SDK（`sdk/python/aivideo_nodes`）

```python
from aivideo_nodes import node, ok
@node("acme.python_echo", category="示例", inputs={"text": {"type": "text", "required": True}}, outputs={"out": {"type": "text"}})
def echo(inputs, values, context):
    return ok(out="<" + inputs["text"] + ">")
```

`python -m aivideo_nodes --module <包名> --manifest` 打印包内节点定义 JSON（`aivideo.plugin.json` 的 `python.module` 指向该包；桥启动时用 `--serve`）。

### 4.3 桥协议（NDJSON over stdio）

每插件一个常驻子进程（Python）。宿主 → 插件：`initialize`（协议版本+握手）、`execute`（`id/nodeType/inputs/values/context`）、`cancel`、`shutdown`。
插件 → 宿主：`progress`、`log`、`result`（`outputs`）、`error`。
- **媒体交换走文件**：输入 `ArtifactRef` 由宿主物化到 `<workDir>/inputs/<port>/<name>`，Python 收到 `{path, mime, size}`；Python 输出 `{path, mime}`（绝对路径或相对 workDir），宿主吸入 CAS 得到 `ArtifactRef`。
- 结构化值走 JSON 内联。
- 请求串行；取消通过 `cancel` 通知 + 超时强杀。
- Python 环境：插件有 `requirements.txt` 时安装期建独立 venv `data/plugins/.venvs/<pluginId>/`（无 `uv` 时用 `python3 -m venv`），否则用系统 `python3`。

---

## 五、插件系统

### 5.1 清单 `aivideo.plugin.json`（包根）

```json
{
  "id": "example.py-nodes", "name": "示例 Python 节点", "version": "1.0.0",
  "engines": { "aivideo": ">=0.2.0" },
  "ts": "dist/index.js",
  "python": { "module": "aivideo_plugin_example", "requirements": "requirements.txt" },
  "providers": [{ "type": "acme-video", "capability": "video", "entry": "dist/provider.js" }],
  "nodes": [],
  "workflows": ["workflows/*.json"]
}
```

发现顺序：`data/plugins/node_modules/<包>` → `data/plugins/<目录>`（本地开发软链或拷贝）。安装：`aivideo plugin install <npm:name[@ver]|/abs/path>`（npm `--ignore-scripts --prefix data/plugins`），卸载/启用/列表落库 `plugins` 表。
**信任边界**：装插件即执行第三方代码，与 ComfyUI 一致，不做沙箱承诺；文档明示来源自担。

### 5.2 协议版本

`PROTOCOL_VERSION = 1`；`engines.aivideo` 用简易 semver 范围校验（`>=x.y.z`）；不满足时插件标记 `incompatible` 并在 UI 显示原因。

---

## 六、内置节点（`@aivideo/plugins-core`）

| 节点 | 输入 → 输出 | 说明 |
|---|---|---|
| `core.input.brief` | 参数 → `brief` | 快捷表单来源（从工作流里的该节点派生表单） |
| `core.skill.select` | `brief` → `skill` | 复用 `autoSelectSkill` / 远端选择逻辑（core） |
| `core.script.generate` | `brief, skill` → `script` | 远端文本模型 + 本地规则兜底；台词逐字还原 |
| `core.storyboard.build` | `brief, script, skill` → `storyboard, captions` | 复用既有分镜规则 + 角色外观拼接 |
| `core.audio.tts` | `storyboard, script` → `audio[]`（shotId 映射） | 逐镜/逐角色音色合成；复用 narration 拼接 |
| `core.timeline.align` | `storyboard, audio[]` → `storyboard`（时间轴对齐） | **首选**：按 TTS 实测时长重算/放大镜头时长；ffprobe 不可用时按字数估算并注明 |
| `core.captions.build` | `storyboard` → `captions` | 按对齐后的时长生成 SRT |
| `core.image.generate` | `storyboard, brief?` → `images, storyboard` | 逐镜生图（支持参考图角色）；未配置远端图片模型时原样透传并在日志说明 |
| `core.video.generate` | `storyboard, image[]?` → `video[]` | 逐镜生视频（支持 `audio: native`、参考图角色、首尾帧） |
| `core.bgm.pick` | `bgmStyle, 时长` → `audio?` | 用户上传 > 音乐 provider |
| `core.render.video` | `storyboard, 媒体, 音频, captions, manifest` → `video` | 复用 `workers/media/render.py`（ffmpeg） |
| `core.media.qc` | `video` → `qc`（+ 透传 `video`） | 黑屏/静音/时长检测（复用 render.py 逻辑或 ffmpeg 直接探测） |
| `core.judge.vlm` | `images, video?, storyboard?` → `scores` | 视觉模型对镜头图打分（一致性/构图/文字/主体）；无 vision provider 时明确 `skipped` |
| `core.moderation.check` | `text/json` → `moderation` | 文本审核（可配词表） |
| `core.deliver.package` | `script, storyboard, video, images, videos, qc, scores, moderation` → `deliverable` | 汇总 provenance、AIGC 标识、script.md、来源表（缺来源照实记录，不擅自拒收） |
| `core.output.video` | `video`（+`deliverable`?）→ `video` | 输出节点，UI 在此给预览/下载 |

**默认工作流** `workflows/one-click.json`（id `builtin.one-click`）连接以上 16 个节点；`workflows/script-only.json`（id `builtin.script-only`）只跑输入→技能→脚本→分镜→字幕，不产生任何远端费用。

## 七、Provider 层

- `ProviderCapability` 扩 `vision`；`VideoGenerationRequest` 新增 `audio?: "native" | "none"`、`referenceImages?: string[]`（角色参考）与 `frameMode?: "first_last" | "reference"`；`ImageRequest` 已有 `referenceImages`。
- 所有生成请求返回 `{ outputPath, usage?: { unit, amount, model } }`；`ProviderConfig` 增加 `pricing?: { unit: string; perUnitUsd?: number }` 供账本计价。
- 出厂配置：**Volcengine 默认视频模型切到 `doubao-seedance-2-0-pro`（`referenceImageRole: reference_image` + `audio: native`）**；保留 1.0 作为备选档；OpenAI/DashScope/本地 say 等沿用。新增 `openai-vision`（复用 openai-compatible text 通道，`capability: vision`）。
- 新模型通过 `aivideo.config.yaml` 的 `providers` 配置 + `@aivideo/providers` 内置 type 装配，也可以由插件提供：`plugin-host` 加载插件时收集清单 `providers` 与 `register(api).registerProvider(spec)`，服务端 `plugin-providers.ts` 在插件加载/安装/卸载/启停/重载后调用 `registerProviderFactory(capability, type, factory)` 同步注册表（先回收上一轮插件注册的 type），按能力分 text / image / video / speech / music / vision。
- 火山引擎 Seedance 视频 Generation 有远端任务日志：按「模型 + 提示词 + 时长 + 比例 + 音频 + 台词 + 参考图指纹」记 taskId 到 `data/remote-tasks/<key>.json`（`AIVIDEO_REMOTE_TASK_DIR` 可覆盖），进程重启后同镜重跑先续跑旧任务，成功后清理，避免重复下单。

## 八、服务端（apps/server）

### 8.1 路由

- `GET /api/healthz`：健康、版本、插件数、节点数。
- `GET /api/nodes`：全部节点定义（内置 + 插件），`?q=` 搜索。`GET /api/nodes/:type`。
- `GET|POST /api/workflows`、`GET|PUT|DELETE /api/workflows/:id`、`POST /api/workflows/validate`、`POST /api/workflows/import`、`GET /api/workflows/:id/export`（内置模板 `PUT` 会被拒，另存走 `POST`）。
- `POST /api/runs`（`{workflow|workflowId, inputs?, targetNodeIds?, profile?, guided?}`，`guided: true` 为分步确认）→ 建 run 并入队。
- `GET /api/runs`、`GET /api/runs/:id`（状态 + 节点执行记录 + 输出 + `pendingReviewNode`）、`GET /api/runs/:id/events`（SSE，`Last-Event-ID` 重放）、`POST /api/runs/:id/cancel`、`POST /api/runs/:id/retry`（失败节点）、`POST /api/runs/:id/confirm`（body `{approved}`，分步确认放行/拒绝）。
- `GET /api/artifacts/:id`（元数据）、`GET /api/artifacts/:id/content`（Range 流）、`POST /api/uploads`（整段请求体 → CAS artifact，`provenance.kind = user_uploaded`）。
- `GET /api/plugins`、`POST /api/plugins/install`（body `{source}`）、`POST /api/plugins/:id/reload`、`POST /api/plugins/:id/toggle`（body `{enabled}`）、`DELETE /api/plugins/:id`。
- `GET /api/providers`（生效 profile、能力、健康、定价）、`POST /api/providers/test`。
- `GET /api/costs`（账本汇总）、`GET/PUT /api/settings`（并发、预算）。
- 静态：托管 `apps/web/dist`（未构建回退内置极简页）。

### 8.2 存储（SQLite，`node:sqlite`）

- `runs(id, workflow_json, inputs_json, profile, status, created_at, finished_at, error)`
- `node_executions(run_id, node_id, node_type, status, cache_key, started_at, finished_at, output_json, error, cost_usd)`
- `run_events(run_id, seq, at, type, data_json)`（SSE 重放）
- `artifacts(id, sha256, mime, size, kind, name, meta_json, provenance_json, created_at)`
- `workflows(id, name, json, builtin, plugin_id, updated_at)`（`plugin_id` 由迁移 v2 加入；插件模板不可被用户覆盖）
- `plugins(id, name, version, path, kind, enabled, manifest_json, status)`
- `costs(id, run_id, node_id, provider, model, unit, amount, usd, at)`
- `settings(key, value)`
- CAS：`data/cas/<前两位>/<sha256>`，写入原子（临时文件 + rename）。
- 迁移：`Db.migrate()` 按 `PRAGMA user_version` 顺序执行事务式迁移（v1 基线表，v2 `workflows.plugin_id`）；旧库（`user_version=0`）从 v1 的 `CREATE IF NOT EXISTS` 幂等补上。

### 8.3 运行队列

持久化队列，并发 `settings.concurrency`（默认 1 个 run，图内并发默认 4）；启动时把 `queued/running/waiting` 的 run 重新入队（缓存让已完成节点秒过）；取消 → AbortSignal → 杀子进程组；分步确认的 run 在节点执行前暂停并置 `waiting`，取消时以「未通过」唤醒等待中的确认；预算闸门在执行 `remote` 节点前检查 `settings.budgetUsd`（warn/block）。

## 九、前端（apps/web）

- 三页：**工作台**（工作流库 + 画布编辑器 + 运行面板）、**运行**（历史/详情/产物预览/日志）、**插件 / 节点 / 设置**。
- 画布：`@xyflow/react`；自定义节点（类型着色端口、内联 widget、媒体缩略图、状态徽标）；连线时同校验器做类型/环检测；左侧节点面板（分类 + 搜索）；右侧检查器（参数、说明、输出预览、provenance）；底部运行面板（节点状态、进度、日志过滤、取消/重试）。
- **快捷出片**：选中内置模板后，由 `core.input.brief` 节点派生表单（对应旧的 CreateCard）；提交即 `POST /api/runs` 并跳运行页。
- 运行页：逐节点时间线、缓存命中、成本、产物灯箱/下载、SSE 断线补拉。
- 暗色设计令牌沿用旧工作台；`core.input.brief.images` 是参考图上传控件（`POST /api/uploads` → `ArtifactRef` 数组，可逐张移除），画布 toolbar 有「分步确认」开关，运行面板与运行页对等待确认的节点给出放行/拒绝按钮。

## 十、CLI（apps/cli）

`aivideo serve` · `aivideo run <workflow.json|id> [--guided]` · `aivideo validate <workflow.json>` · `aivideo node list` · `aivideo plugin list|install|remove` · `aivideo workflow build <dsl.ts>` · `aivideo providers test` · `aivideo init`。`--guided` 在交互式终端里逐节点询问放行/拒绝。旧 `create/generate/render/cleanup` 由 `run` 与模板工作流取代，README 同步重写。

## 十一、质量 / 合规 / 成本

- `core.media.qc`：ffprobe 时长 + 黑屏/静音检测，输出结构化 `qc`（警告不抛错）。
- `core.judge.vlm`：把镜头图交视觉模型打分（当前只出 `scores` 报告，不做自动重生成）；无 vision provider 时在日志与输出里明确 `skipped`。
- `core.moderation.check`：词表 + 可选模型审核。
- `core.deliver.package`：汇总 provenance 与 AIGC 标识，生成 `deliverable`（含来源表、`scriptMarkdown`、qc/scores/moderation 结论）；是否放行由使用方据此判断。
- 成本：每次 remote 调用记账；运行详情展示合计；预算超限拦截并在事件日志说明。

## 十二、兼容与迁移

旧 `project/` 目录不再由服务端读取；`core/workflow.ts` 的**编排**被移除，只保留底层函数（`brief.ts`、`skills.ts`、`narration.ts` 的拼接、`utils.ts`、`render.ts`、`renderManifest.ts`、`shotFiles.ts`、`config.ts`）。`providers` 保留并扩展。旧 `apps/server/jobs/*` 与旧路由、旧 web 组件删除或改写。

## 十三、实现波次

- **W0**：文档 + `graph` 内核 + `node-sdk`（含 DSL）+ 配置/类型更新 + TS/Python SDK 骨架 + 示例插件。
- **W1**：providers 扩展 + `plugins-core` 全部内置节点 + render.py 接新 manifest + server（DB/CAS/队列/路由/插件宿主）+ CLI。
- **W2**：apps/web 画布编辑器 + 快捷出片 + 运行页 + 插件/设置页。
- **W3**：VLM 评审 / 审核 / AIGC / 成本账本 / 预算 / 工作流导入导出 / 内置模板 / Docker / README / 收尾清理。

> 按用户指示：本阶段不写测试用例、不做鉴权。

### 实施状态（2026-12-28）

- W0–W3 代码已全部落地：`@aivideo/graph`、`@aivideo/node-sdk`（含 DSL）、`sdk/python/aivideo_nodes`、`@aivideo/plugin-host`、`@aivideo/plugins-core`（16 个内置节点）、新 `apps/server`（SQLite + CAS + RunService + 插件/提供者/设置/成本路由）、新 `apps/cli`、新 `apps/web`（工作台 / 画布编辑器 / 运行 / 插件 / 设置）、两个示例插件与两个内置工作流。
- 部署：`Dockerfile` 改用 `node:22.13-bookworm-slim`（`node:sqlite` 免 flag），`docker-compose.yml` 挂载 `./data`、`./workflows`、`./plugins/examples`、`./assets/bgm-library`。
- 端到端验证（本机无 ffmpeg 的部分为环境限制）：TS 与 Python 示例插件安装/执行/缓存命中；`builtin.script-only` 两次运行第二次全节点 `cached`；`/api/healthz`、`/api/workflows`、`/api/plugins`、`/api/providers` 正常；无头浏览器打开工作台与画布（16 节点 38 连线）无控制台错误。
- 尚未完成：`render` / `qc` 节点依赖 ffmpeg，需在装有 ffmpeg 的机器或 Docker 镜像内做一次真实出片验证。
