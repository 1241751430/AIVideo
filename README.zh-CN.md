# AIVideo — 节点图驱动的开源视频创作平台

[English](./README.md) | [简体中文](./README.zh-CN.md)

AIVideo 是一个本地优先的开源插件平台：把「文案 → 分镜 → 素材 → 配音 → 渲染 → 质检 → 交付」拆成一张**类型化节点图**，在画布上拖拽编排、在工作流 JSON 或代码 DSL 里固化、以插件方式接入任意 TS / Python 节点与模型。

它不做「又一个固定四阶段流水线」。编排属于用户，能力属于插件，模型属于 Provider —— 内核只负责校验、调度、缓存与事件流。

完整架构设计见 [`docs/aivideo-platform-design.md`](./docs/aivideo-platform-design.md)。

---

## 30 秒上手

```bash
# 1. 克隆后启动工作台（有 Docker 用 Docker，没有则宿主直跑）
./aivideo serve
# 浏览器打开 http://127.0.0.1:8787

# 2. 或者无头跑内置「一键出片」工作流（覆盖简报字段）
./aivideo run workflows/one-click.json --input brief.theme=夏季防晒喷雾 --input brief.durationSeconds=20
```

首次运行，启动脚本会自动：

- 缺失时从 `.env.example` 生成 `.env`（远程模型密钥也可以在「设置」页里填，写入 `data/secrets.env`，权限 0600）
- 有 Docker 时按需构建镜像（`docker compose build`）；否则执行一次 `pnpm install && pnpm build`
- 在 `./data` 下初始化 SQLite 库、内容寻址存储（CAS）、插件目录

远程模型按已配置的 API Key 自动选择 profile：填入 `ARK_API_KEY` 即走火山引擎（默认视频模型 `doubao-seedance-2-0-pro`，主模型 `doubao-seed-2-0-pro-260215`）；填 `OPENAI_API_KEY` / `DASHSCOPE_API_KEY` 则对应切换；都没有时使用本地规则文案 + 标题卡兜底，不会伪称「已生成」。

「一键出片」会真的消耗远端额度（文案 / 图片 / 视频 / 语音）。建议先在「设置」页点一次「测试连通」，并把月度预算闸门填上（默认 0 表示不限）。只想看脚本与分镜、不花钱时，用内置的 `workflows/script-only.json`。

---

## 环境要求

**推荐：Docker + Docker Compose**（宿主机无需 Node / Python / ffmpeg）。`./aivideo` 默认优先 Docker，`AIVIDEO_MODE=docker|host` 可强制。

宿主机直跑：**Node.js 22.13+**（服务端用 Node 内置 `node:sqlite`）· pnpm 10+ · Python 3.10+（Python 插件桥与 `workers/media/render.py`）· ffmpeg / ffprobe（渲染与媒体质检）

没有 ffmpeg 也能跑脚本、分镜、字幕节点；渲染节点会明确报 `ffmpeg is required but not found in PATH`，不会悄悄跳过。

---

## 架构

```
apps/web (React 19 + Vite 8 + @xyflow/react)
   │ REST + SSE
apps/server (Hono)
   ├── routes   /api/healthz /nodes /workflows /runs /artifacts /uploads /plugins /providers /settings /costs
   ├── RunService  ──►  SQLite  data/db.sqlite（node:sqlite, WAL）
   ├── CasStore    ──►  CAS     data/cas/<sha256 前两位>/<sha256>
   └── @aivideo/plugin-host
         ├─ TS 插件：进程内 ESM import
         └─ Python 插件：常驻子进程 + NDJSON JSON-RPC over stdio
@aivideo/graph         图内核：端口类型、校验、拓扑调度、内容寻址缓存、运行事件（零 I/O）
@aivideo/node-sdk      节点 / 插件定义辅助、代码 DSL、单节点运行器
@aivideo/plugins-core  16 个内置节点
@aivideo/providers     模型适配器：text / image / video / speech / music / vision
@aivideo/core          底层确定性函数：brief、skills、prompt、narration 拼接、render 清单…
apps/cli               aivideo 命令行
sdk/python/aivideo_nodes  Python 节点 SDK（纯标准库）
plugins/examples/      TS + Python 各一个示例插件
workflows/             内置工作流模板 JSON
```

运行目录 `data/`（已在 `.gitignore` 中）：

| 路径 | 作用 |
|---|---|
| `data/db.sqlite` | runs / node_executions / run_events / artifacts / cache / workflows / plugins / costs / settings |
| `data/cas/` | 内容寻址产物（图片、视频、音频、JSON、上传文件），按 sha256 去重 |
| `data/plugins/` | 已安装插件（本地目录拷贝 + npm 包 `node_modules/` + `.venvs/`） |
| `data/work/` | 每次运行的临时工作目录，运行结束即清理 |
| `data/remote-tasks/` | 远端视频任务日志（任务指纹 → taskId），进程重启后同镜续跑、避免重复下单 |
| `data/secrets.env` | 设置页写入的密钥（0600） |

---

## 核心概念

### 工作流 JSON（`schemaVersion: 1`）

```json
{
  "schemaVersion": 1,
  "id": "builtin.one-click",
  "name": "一键出片",
  "nodes": [
    { "id": "brief", "type": "core.input.brief", "values": { "theme": "夏季防晒喷雾", "durationSeconds": 30 }, "position": { "x": 0, "y": 0 } }
  ],
  "edges": [
    { "id": "e1", "from": { "node": "brief", "port": "brief" }, "to": { "node": "script", "port": "brief" } }
  ],
  "groups": [{ "id": "g1", "title": "脚本", "nodeIds": ["brief", "script"] }]
}
```

- `values` 是未连线输入端口的字面参数（对应 ComfyUI 的 widgets）；连线优先。
- `position` / `groups` 只给编辑器用，执行器忽略。
- 未知节点类型只是**校验诊断**，不会崩溃：编辑器显示为缺失插件占位。
- 导出的 JSON 自包含（节点、连线、参数、布局），发给别人即可导入运行（对方需装齐所需插件）。

### 端口类型

- 基础：`text` `number` `boolean` `json` `any`
- 媒体：`image` `video` `audio`（运行时是 CAS 引用 `ArtifactRef { id, sha256, mime, size, kind, meta }`）
- 领域：`brief` `script` `storyboard` `shot` `shot[]` `captions` `manifest` `skill` `license` `deliverable`
- 兼容规则：类型相等、`any` 通配、`T[]` 只接 `T[]`；`image`/`video`/`audio` 互不兼容。

### 节点定义

```ts
interface NodeDefinition {
  type: string;            // 命名空间.名称，如 core.script.generate
  title: string;
  category: string;        // 输入 / 脚本 / 素材 / 声音 / 后期 / 评审 / 交付 / 插件
  version: string;         // 参与缓存键
  inputs: Array<{ name: string; type: PortType; required?: boolean; default?: unknown; widget?: WidgetSpec }>;
  outputs: Array<{ name: string; type: PortType }>;
  flags?: { remote?: boolean; cache?: boolean; review?: boolean; isOutput?: boolean };
}
```

- `remote`：可能调用远端模型并产生费用（未配置远端模型时节点自己走本地兜底并在日志说明）；执行前过预算闸门，执行后记成本账本。
- `cache: false`：禁用缓存。
- `isOutput`: 默认运行目标（「运行」不指定目标时自动取所有输出节点的祖先闭包）。

### 校验与执行

- 校验：必填未接、端口不存在/方向错/类型不兼容、环路、widget 约束（数字范围、select 选项、必填文本）。
- 调度：依赖计数 + 就绪队列，图内并发默认 4（`AIVIDEO_GRAPH_CONCURRENCY`）；服务端同时跑的 run 默认 1 个（设置页可改）。
- 缓存：`sha256( nodeType@version | stableStringify(values) | 输入指纹 | 远端 profile 环境指纹 )`。命中标 `cached`，不调用执行器、不花钱；改一个参数只重跑受影响的下游。
- 事件：`run.started / node.started / node.progress / node.log / node.review / node.finished / node.failed / node.skipped / run.finished / run.failed / run.cancelled`，落库并可由 SSE（`Last-Event-ID` 重放）订阅。

---

## 内置节点

| 节点 | 输入 → 输出 | 说明 |
|---|---|---|
| `core.input.brief` | 参数 → `brief` | 快捷出片表单的来源 |
| `core.skill.select` | `brief` → `skill` | 复用既有技能选择 |
| `core.script.generate` | `brief, skill` → `script` | 远端文本模型；失败回退本地规则并注明 |
| `core.storyboard.build` | `brief, script, skill` → `storyboard` | 分镜规则 + 角色外观拼接 |
| `core.image.generate` | `storyboard, 参考图?` → `image[]` | 逐镜生图（支持参考图） |
| `core.video.generate` | `storyboard, image[]?` → `video[]` | 逐镜生视频：原生音频 `audio: native`、参考图角色、首尾帧 |
| `core.audio.tts` | `storyboard, script` → `audio`（shotId 映射） | 逐镜、逐角色音色合成；多段台词拼接 |
| `core.timeline.align` | `storyboard, audio` → `storyboard` | 按 TTS **实测时长**回填镜头时长，修掉旧版旁白被截断 |
| `core.captions.build` | `storyboard` → `captions` | 按对齐后时长生成 SRT |
| `core.bgm.pick` | `bgmStyle, 时长` → `audio?` | 从 `assets/bgm-library/` 按风格挑曲；没有就不配乐 |
| `core.render.video` | `storyboard, 媒体, 音频, captions, 清单` → `video` | 调 `workers/media/render.py`（ffmpeg） |
| `core.media.qc` | `video` → `qc` + 透传 `video` | ffmpeg 黑屏 / 静音 / 时长检测，只告警不抛错 |
| `core.judge.vlm` | `image[] / video` → `scores` | 视觉模型看片打分；无 vision provider 时明示跳过 |
| `core.moderation.check` | `text` → `moderation` | 词表审核 |
| `core.deliver.package` | `script, storyboard, video, qc` → `deliverable` | 汇总 provenance、AIGC 标识、script.md、来源表 |
| `core.output.video` | `video` → `video` | 输出节点（`isOutput`），界面在此预览/下载 |

内置模板：`workflows/one-click.json`（16 节点、38 连线、4 个分组）与 `workflows/script-only.json`（5 节点，不生成画面也不渲染，零远端成本）。

---

## 代码 DSL

```ts
import { workflow } from "@aivideo/node-sdk/dsl";

export default workflow("字幕速成", (w) => {
  const brief = w.add("core.input.brief", { theme: "咖啡新品", durationSeconds: 15 });
  const skill = w.add("core.skill.select", {}, { brief: brief.out("brief") });
  const script = w.add("core.script.generate", {}, { brief: brief.out("brief"), skill: skill.out("skill") });
  const board = w.add("core.storyboard.build", {}, { brief: brief.out("brief"), script: script.out("script") });
  const captions = w.add("core.captions.build", {}, { board: board.out("storyboard") });
  return { captions: captions.out("captions") };
}, "user.captions-quick");
```

`wf.toJSON()` 与工作流 JSON 严格 1:1。编译：

```bash
./aivideo workflow build my-workflow.ts -o my-workflow.json
./aivideo validate my-workflow.json
```

---

## 插件

一个插件 = 目录或 npm 包，根下有 `aivideo.plugin.json`：

```json
{
  "id": "example.echo-py",
  "name": "示例 Python 节点",
  "version": "1.0.0",
  "engines": { "aivideo": ">=0.2.0" },
  "ts": "src/index.js",
  "python": { "module": "aivideo_plugin_echo", "requirements": "requirements.txt" }
}
```

```bash
./aivideo plugin list
./aivideo plugin install ./plugins/examples/echo-ts     # 本地目录：拷贝到 data/plugins/
./aivideo plugin install ./plugins/examples/echo-py
./aivideo plugin install some-npm-plugin                # npm 包：npm --ignore-scripts --prefix data/plugins
./aivideo plugin remove example.echo-ts
./aivideo node list                                     # 内置 + 插件节点；插件节点标 [插件] 分类
```

也可以在「插件」页填写来源安装、启停（落库 `settings.disabledPlugins`）、重载、卸载。Python 插件桥是常驻子进程，改动后点「重载」即可热更新，不用重启服务。

插件还能声明带 `providers` 的模型提供者（清单字段或 `register(api).registerProvider()`，工厂模块导出 `default (id, config) => provider` 或 `createProvider`）和 `workflows` 工作流模板（如 `["workflows/*.json"]`）。两者都随插件加载/启停/卸载同步：Provider 登记进 `@aivideo/providers` 注册表并在停用时回收；插件工作流以 `plugin_id` 落库，启停/卸载时随之出现或消失。

**TS 插件**（`plugins/examples/echo-ts`）：

```js
export const nodes = [{
  definition: {
    type: "example.echo_ts", title: "示例·文本回显", category: "示例", version: "1.0.0",
    inputs: [{ name: "text", type: "text", required: true }],
    outputs: [{ name: "out", type: "text" }, { name: "length", type: "number" }]
  },
  async execute({ inputs }) { return { out: `=> ${inputs.text}`, length: String(inputs.text ?? "").length }; }
}];
export default { nodes };
```

使用 `@aivideo/node-sdk` 的 `defineNode` / `definePlugin` 可获得类型提示；`runNode(node, { values })` 用于离线单节点调试。

**Python 插件**（`plugins/examples/echo-py`，纯标准库）：

```python
from aivideo_nodes import node, ok

@node(
    "example.python_echo", title="示例·文本反转", category="示例",
    inputs={"text": {"type": "text", "required": True}},
    outputs={"reversed": {"type": "text"}, "length": {"type": "number"}},
)
def reverse_text(inputs, values, context):
    context.progress(0.5)
    context.log("python echo 节点执行")
    text = str(inputs.get("text", ""))
    return ok(reversed=text[::-1], length=len(text))
```

桥协议（NDJSON over stdio，`PROTOCOL_VERSION = 1`）：宿主 → 插件 `initialize / execute / cancel / shutdown`；插件 → 宿主 `progress / log / result / error`。媒体走文件交换：输入 `ArtifactRef` 物化到工作目录，Python 输出 `{path, mime}` 由宿主吸回 CAS；结构化值走 JSON 内联。带 `requirements.txt` 的插件安装时建独立 venv `data/plugins/.venvs/<pluginId>/`。

> **信任边界**：装插件即执行第三方代码（与 ComfyUI custom_nodes 相同），不做沙箱隔离；只装你信任的来源。

---

## 命令行

| 命令 | 说明 |
|---|---|
| `./aivideo serve [--port 8787]` | 启动平台工作台（浏览器 + REST API + SSE） |
| `./aivideo chat "需求描述" [--run] [--timeout 秒]` | 对话编排：agent 组装工作流并出提案（复用预估 + 付费节点清单）；`--run` 放行并执行到完成 |
| `./aivideo run <workflow.json\|id> [--input n.field=val] [--profile p] [--guided] [--timeout 秒]` | 无头执行并等待完成；`--input` 支持 `brief.theme=...`、`brief.durationSeconds=20`、`flag=true`；`--guided` 分步确认（每个节点执行前在终端询问放行/拒绝） |
| `./aivideo validate <workflow.json>` | 校验类型 / 端口 / 环路 / 参数约束 |
| `./aivideo node list [--q 关键字]` | 列出全部节点（`$remote` 标可能产生远端调用，`⇤OUT` 标输出节点） |
| `./aivideo plugin list\|install <源>\|remove <id>` | 插件管理 |
| `./aivideo workflow list\|import <json>\|build <dsl.ts> [-o out.json]` | 工作流管理 |
| `./aivideo providers test [--profile p] [--live]` | 校验 provider 配置；`--live` 真实调用一次 |
| `./aivideo costs` | 成本账本：累计美元与按 provider 分组 |
| `./aivideo init` | 缺失时写入 `aivideo.config.yaml` / `.env.example` |
| `./aivideo help` | 全部子命令与示例 |

`./aivideo` 启动脚本等同 CLI 的薄封装：自动建 `.env`、按需构建、按 `AIVIDEO_MODE` 选 Docker 或宿主。

---

## 工作台（网页版）

`./aivideo serve` 后打开 `http://127.0.0.1:8787`，无登录（见「边界」）：

- **工作流库**：内置模板卡片 + 用户工作流；新建、导入、删除、一键运行。
- **聊天**（hash 路由 `#/chat`）：对话式出片入口——用自然语言描述需求，agent 编排工作流并以提案卡片呈现（节点/连线数、缓存复用预估、付费重跑节点清单）；「保存并运行 / 保存 / 去画布查看」放行后才落库执行，放行状态服务端持久化。编排模型取 profile 的 `orchestrator` 键（缺省回退 text；本地规则兜底会明确拦截并提示配置）。设计见 `docs/agent-orchestrator-design.md`。
- **画布编辑器**（hash 路由 `#/editor/<id>`）：`@xyflow/react` 节点画布，左侧节点面板（分类 + 搜索）、自定义节点（类型着色端口、内联 widget、媒体缩略图、状态徽标）、右侧检查器（参数、说明、输出值/预览）。支持校验、保存、另存（内置模板/插件模板不可覆盖，保存自动另存副本）、导入/导出 JSON、快捷出片表单（由 `core.input.brief` 节点派生，其中 `images` 参数是参考图上传控件）、「运行到此处」（只跑选中节点及其上游）、「分步确认」（每个节点执行前暂停，在运行面板放行/拒绝）、取消；底部运行面板实时显示节点状态、进度与日志（SSE + 断线补拉）。
- **运行记录**（`#/runs/<id>`）：左侧历史、右侧逐节点时间线（缓存命中 / 成本 / 错误 / 产物灯箱和下载 / 实时日志）；分步确认的 run 显示「等待确认」与放行/拒绝按钮。
- **插件**（`#/plugins`）：安装、启停、重载、卸载；列出每个插件提供的节点。
- **设置**（`#/settings`）：当前 profile 各能力对应的 provider、密钥填写（写入 `data/secrets.env`）、连接测试、run 并发、月度预算闸门、成本汇总。
- 顶栏健康灯轮询 `/api/healthz`。

---

## Provider 与配置

`aivideo.config.yaml` 定义 `providers` 与 `profiles`，每个 capability（`text / image / video / speech / music / vision`）在一个 profile 里指向一个 provider；`defaults.profile` 指定默认档，缺省时按可用 API Key 自动推断。

- 出厂内置：`local-rule-text`、`local-say`（macOS `say`）、`noop-image`、`noop-video`、`local-library-music`（读 `assets/bgm-library/`，没有就明说不配乐）；远端 OpenAI 兼容（OpenAI、DashScope、火山引擎）文本/图像/视觉，火山引擎 Seedance 视频与 Ark TTS。
- `vision` 能力供 `core.judge.vlm` 使用；新增 `openai-vision`、`volcengine-vision`。
- 视频请求支持 `audio: "native"`（Seedance 2.0 原生音画）、参考图角色（`reference_image`，最多 9 张）、显式首尾帧。
- 会调用远端模型/会花钱的节点标了 `remote`，执行前过预算闸门（`settings.budgetUsd`，按本月累计，`<=0` 不限）；Provider 返回 `usage`，配置了 `pricing.perUnitUsd` 时账本按用量折美元（未配定价则记 `$0`，只记用量）。

环境变量见 [`.env.example`](./.env.example)：`OPENAI_API_KEY / OPENAI_MODEL / OPENAI_IMAGE_MODEL / OPENAI_VISION_MODEL`、`DASHSCOPE_*`、`ARK_API_KEY / ARK_MODEL / ARK_IMAGE_MODEL / ARK_VIDEO_MODEL / ARK_VISION_MODEL`、`ARK_TTS_APP_ID / ARK_TTS_ACCESS_KEY / ARK_TTS_VOICE`。

BGM 素材库：把曲目放进 `assets/bgm-library/`（目录与说明在仓库里，音频本身不在）。

---

## 质量 / 合规 / 成本

- `core.media.qc`：ffmpeg `blackdetect` / `silencedetect` + 时长，输出结构化 `qc` 诊断（只告警）。
- `core.judge.vlm`：抽帧 + 视觉模型打分，无 vision provider 时在日志中明示跳过，不静默通过。
- `core.moderation.check`：文本审核。
- `core.deliver.package`：强制来源声明，生成 `deliverable.json`（AIGC 标识、来源表、`script.md`）。
- 审计链：`runs → node_executions → artifacts(provenance) → costs`。

---

## API 摘要

`GET /api/healthz` · `GET /api/nodes[/:type]` · `GET|POST /api/workflows`、`GET|PUT|DELETE /api/workflows/:id`、`POST /api/workflows/validate|import`、`GET /api/workflows/:id/export` · `GET|POST /api/runs`（body 可带 `guided: true`）、`GET /api/runs/:id`、`GET /api/runs/:id/events`（SSE）、`POST /api/runs/:id/cancel|retry|confirm`、`DELETE /api/runs/:id` · `GET /api/artifacts/:id[/content]`（Range 流）、`POST /api/uploads` · `GET /api/plugins`、`POST /api/plugins/install`、`POST /api/plugins/:id/reload|toggle`、`DELETE /api/plugins/:id` · `GET /api/providers`、`POST /api/providers/test|secrets` · `GET|PUT /api/settings` · `GET /api/costs` · `GET|POST /api/chat/sessions`、`GET /api/chat/sessions/:id`、`POST /api/chat/sessions/:id/messages`（对话编排：agent 组装工作流，提案先出后放行）、`POST /api/chat/sessions/:id/accept`、`DELETE /api/chat/sessions/:id`

> 对话编排（agent 层）的设计与协议见 [`docs/agent-orchestrator-design.md`](./docs/agent-orchestrator-design.md)：编排模型取 profile 的 `orchestrator` 键（缺省回退 text），输出完整工作流 JSON 过校验护栏，提案落库前强制 `user.chat.*` 前缀。

---

## 开发

```bash
pnpm install
pnpm build                          # 逐包 tsc + vite build

pnpm --filter @aivideo/server dev   # tsx 直跑服务端（前端用下面的 dev）
pnpm --filter @aivideo/web dev      # Vite 开发服（/api 代理到 8787）
# 或分别：node apps/cli/dist/index.js …；node apps/server/dist/index.js
```

包依赖关系（自底向上）：`shared → core → {graph, providers} → {node-sdk, plugins-core} → plugin-host → server → cli`；`web` 只依赖 API。

---

## 边界与不做的

- **无鉴权、单用户**：服务默认只监听 `127.0.0.1`；本阶段不做登录/多租户（接口保留 `workspace_id` 恒为 `local`）。不要直接暴露到公网。
- **不做插件沙箱**：TS 插件进程内运行，Python 插件以当前用户身份起子进程。
- **插件可以新增 Provider**：插件清单的 `providers` 字段与 `registerProvider(api)` 在插件加载时同步进 `@aivideo/providers` 注册表（`apps/server/src/plugin-providers.ts`），卸载/禁用/重载时回收并以插件清单为准重新登记；Provider 工厂是插件目录内的 ESM 模块，导出 `default (id, config) => provider` 或 `createProvider(id, config)`，然后在 `aivideo.config.yaml` 的 `providers` 里按 `type` 引用。
- **本阶段不写测试用例**（按项目决策，后续按波次补）。
- 多机分布式调度、云端托管不在范围内。

旧版四阶段流水线（`project/` 目录、`apps/cli` 的 `create/generate/render`、旧 `apps/server/jobs/*` 与镜头墙）已在本分支重写移除；旧 `project/` 下的样例产物不再由服务端读取，可自行清理。
