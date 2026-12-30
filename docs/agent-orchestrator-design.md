# Agent 编排层设计（对话式出片入口）

> 日期：2026-12-30 ｜ 状态：M1–M3 已实施（后端编排全链路 + ChatPage 前端 + `aivideo chat` CLI；mock 全链路、accept 落库/运行、Playwright UI 5 项全过；真实编排端到端待有效 API Key） ｜ 范围：在现有节点图平台上增加 agent 编排层——对话入口、工作流组装、提案-放行、增量修改
>
> 关键决策（基于本次评审确认）：
> 1. **内核零改动**：`@aivideo/graph`、`RunService`、缓存机制完全不动，agent 层是纯增量。
> 2. **agent 输出完整工作流 JSON，不做 diff**：工作流普遍 <100 行，全量输出可直接过 `validateWorkflow` 护栏；「增量」由图内核缓存指纹天然实现，不靠 agent 层算补丁。
> 3. **JSON 动作块协议，不扩展 provider 工具调用**：`TextGenerationRequest` 目前只有 `systemPrompt/userPrompt → string`，MVP 不改 provider 接口，用「提示词注入 + 纯 JSON 输出 + 防御性解析 + 校验修复循环」实现 agentic 行为。
> 4. **提案-放行**：agent 生成的改动先以提案卡片呈现（改动概览 + 预估成本），用户放行后才落库/执行。

---

## 一、目标与非目标

**目标**

1. **对话入口**：用户用自然语言描述需求（「给防晒喷雾做条 20 秒抖音视频」），agent 组装出可执行的工作流。
2. **多轮增量修改**：「第三镜换成夜景」→ agent 基于当前工作流重新生成 → 指纹未变的节点命中缓存，零成本零等待。
3. **提案-放行**：每次改动先出提案（节点数、连线数、改动节点数、预估新增成本、remote 节点清单），用户「保存」「保存并运行」或「去画布看看」。
4. **确定性护栏**：agent 输出必须过 `validateWorkflow`；校验失败自动把诊断回传模型修复（有限次），修不好则明确报错不落库。

**非目标**

- 不改变画布执行路径与图内核行为；不做 agent 自动「自己跑起来自己看结果再改」的闭环（那是 M3 之后的事）。
- 不做流式 token 输出（编排调用是单次文本生成，同步 REST 足够；后续可平滑升级 SSE）。
- 不做多租户、鉴权、云端托管（与平台边界一致）。

---

## 二、架构总览

```
apps/web  ChatPage (#/chat)
   │ REST（同步轮次式）
apps/server  /api/chat/*
   ├── AgentService（apps/server/src/agent.ts，编排状态机）
   │     ├── 节点目录注入：registry.definitions() 压缩序列化
   │     ├── 会话历史：chat_sessions / chat_messages 表（SQLite）
   │     ├── 编排调用：providersFor(profile).text（orchestrator 档）
   │     ├── 防御性解析 + validateWorkflow 修复循环（≤2 次重试）
   │     └── 改动对比：新旧工作流逐节点比对（type@version + values）→ 复用预估
   ├── WorkflowStore（放行后落库，强制 user.chat.* 前缀）
   └── RunService（「保存并运行」直接 createRun，走现有 SSE）
@aivideo/agent?  → 否。编排逻辑体量小，先放 apps/server/src/agent.ts；
                   独立成包仅当 CLI 也要用（`aivideo chat`）时再抽。
```

**依赖关系**：agent 层只消费 `registry`（NodeRegistry）、`workflows`（WorkflowStore）、`runs`（RunService）、`providersFor`（既有装配）——全部是现有接口，不新增包间依赖。

---

## 三、编排协议（JSON 动作块）

### 3.1 系统提示词结构

```
[角色] 你是 AIVideo 的视频工作流编排助手…
[输出格式] 只输出一个 JSON 对象，不要 markdown 围栏以外的任何文字
[动作 schema] 见 3.2
[节点目录] 由服务端注入，压缩格式（见 3.4）
[当前工作流] 有则注入 JSON；无则说明「从零创建」
[工作流 JSON 规范] schemaVersion:1、id 规则、values 是未连线输入的字面参数、
                  连线必须引用已有端口名、输出节点 core.output.video 收尾…
```

节点目录每轮全量注入：内置 16 节点 + 用户插件节点，压缩成每节点一段（type / title / category / version / flags.remote / inputs / outputs / description），几十个节点在提示词里约 3–5k token，可接受。节点数超过 ~200 时再做「先分类后精选」的两段式注入。

### 3.2 模型输出 schema

```jsonc
{
  "reply": "给用户看的中文说明（我做了什么、为什么这么编排）",
  "action": "create | patch | clarify",
  "workflow": { ... }        // action=create|patch 时必填，完整工作流 JSON
  "question": "…"            // action=clarify 时必填：信息不足时的追问
}
```

- `create`：会话无当前工作流，从零组装。
- `patch`：会话有当前工作流，按用户反馈全量重生成（节点 id 保持稳定，改动点只动 `values` 或局部节点——id 稳定是缓存命中与「改动对比」的前提，写入提示词强约束）。
- `clarify`：brief 信息不足时追问，不产出工作流。

### 3.3 解析与修复循环

1. **防御性解析**：优先取 ```json 围栏内容，退化取第一个平衡的 `{…}`；JSON.parse 失败 → 原样报错重试一次。
2. **校验护栏**：`validateWorkflow(workflow, registry.definitionMap())`，error 级诊断 → 把诊断 JSON 回传模型：「以下是校验失败项，请修正后重新输出完整 JSON」，最多 2 轮。
3. **兜底**：仍失败 → 返回结构化错误给前端（含最后一次诊断），不落库；对话流里如实说明失败原因。
4. **id 强制改写**：无论模型输出什么 id，服务端一律改写为 `user.chat.<ts36>`，杜绝覆盖内置模板。

### 3.4 节点目录压缩格式

```
- core.input.brief ｜ 输入 ｜ 出片需求表
  in: (无必填) values 可配: theme(text) durationSeconds(number 5-120) …
  out: brief→brief
  flags: (本地)
- core.video.generate ｜ 素材 ｜ 逐镜生视频（Seedance，花钱）
  in: storyboard←storyboard, images?←image[]
  out: videos→video[]
  flags: $remote
```

`$remote` 标记让 agent 能在 `reply` 里主动提示哪些步骤花钱。

---

## 四、Provider：orchestrator 档

**不新增 capability 类型**。编排模型在 profile 里复用 `text` 能力：`aivideo.config.yaml` 的 `defaults.profile` 或 `profiles.<id>` 增加 `orchestrator: <providerId>` 字段，未配置时**回退到该 profile 的 text provider**。

- 推荐指向各家最强文本模型（`doubao-seed-2-0-pro-260215` / `gpt-4.1` / `qwen-max`），文档里写明：编排质量与模型能力强相关，`local-rule-text` 无法胜任编排——此时 ChatPage 显式提示「未配置可用的编排模型，请到设置页填写 API Key」，不假装可用。
- `SAFE_PROVIDER_HOSTS` 白名单无需变更（编排走既有 openai-compatible host）。
- 编排调用本身经 `reportUsage` 记入成本账本（provider: orchestrator 所用 provider，unit: token）。

**provider 层改造点（唯一）**：`resolveProfile` 支持 `orchestrator` 键 + `chat` 相关代码通过 `providersFor(profile)` 取 text provider 时优先读 `orchestrator` 配置。`TextGenerationRequest` 接口保持不变。

---

## 五、服务端设计

### 5.1 数据表（复用现有 db.ts 迁移方式）

```sql
chat_sessions  (id TEXT PK, title TEXT, workflow_id TEXT NULL, created_at TEXT)
chat_messages  (id TEXT PK, session_id TEXT, role TEXT,          -- user | assistant | error
                content TEXT,               -- 用户原文 / agent reply / 错误说明
                workflow_json TEXT NULL,    -- proposal 卡片携带的工作流
                diagnostics_json TEXT NULL, -- 校验修复失败时的最后一次诊断
                usage_json TEXT NULL,       -- 编排调用用量（成本账本）
                created_at TEXT)
```

### 5.2 路由

| 方法/路径 | 说明 |
|---|---|
| `GET /api/chat/sessions` | 会话列表 |
| `POST /api/chat/sessions` | 新建会话 `{ workflowId? }`（可绑定已有工作流起步） |
| `GET /api/chat/sessions/:id` | 会话 + 全部消息 |
| `POST /api/chat/sessions/:id/messages` | 发消息 `{ text }` → 同步返回 `{ reply, action, workflow?, reuseEstimate?, usage? }` |
| `POST /api/chat/sessions/:id/accept` | 放行提案 `{ run?: boolean }` → `workflows.save`（+可选 `runs.create`）→ 返回 `{ workflowId, runId? }` |
| `DELETE /api/chat/sessions/:id` | 删除会话 |

同步 REST 的理由：编排是一次 5–20 秒的文本生成，加 loading 态即可；SSE 只留给 run 执行（现有机制）。

### 5.3 改动对比与复用预估（提案卡片数据）

`accept` 前服务端做轻量对比（纯函数，放 agent.ts）：

- 逐节点 key = `type@version + stableStringify(values) + 连线指纹`，与上一版工作流比对 → `{ added, removed, changed, unchanged }`
- `unchanged` 的节点在下次 run 必命中缓存 → 卡片显示「预计 12/14 复用，仅重跑：镜头 3 生图、镜头 3 生视频」
- 预估新增成本：新增/变更节点中 `flags.remote` 的，按 settings 里已配置的 `pricing.perUnitUsd` 折算；未配定价则标「按用量计费（未配定价）」。粗估即可，真实成本由账本兜底。

---

## 六、前端设计（ChatPage）

### 6.1 布局

`#/chat`，左侧会话列表（新建/删除/标题），右侧聊天流：

- **user 气泡**：原文。
- **assistant 气泡**：`reply` 文本。
- **proposal 卡片**（action=create/patch 且校验通过）：
  - 头部：工作流名 + 节点/连线计数
  - 复用预估：「12/14 节点可复用，预计重跑 2 个（含 1 个付费节点）」
  - 改动清单（patch 时）：新增/删除/参数变更节点列表，可点开看 values diff
  - 操作按钮：**保存并运行**（主）、**保存**、**去画布查看**（跳 `#/editor/<新id>`）
  - remote 节点清单 + 预估费用
- **error 气泡**：校验修复失败时展示诊断摘要 + 建议（如「镜头数超出模型上限」）。
- **clarify 气泡**：直接渲染 `question`，同 assistant 样式。

### 6.2 关键交互

- 发送中：输入框禁用 + loading 态（编排 5–20s，文案提示「正在编排工作流…」）。
- 一个会话同时只有一个 pending 提案；新消息发出后旧提案自动失效（卡片置灰）。
- 「保存并运行」→ `accept { run: true }` → 跳转 `#/runs/<runId>`（RunsPage 已有实时时间线）。
- 空会话引导：三条示例 prompt（一键出片 / 只要脚本字幕 / 用参考图做角色）。
- 无编排模型时：页面顶部常驻提示条，输入框可用但发送前拦截。

---

## 七、增量修改链路（关键路径示例）

```
用户：「给防晒喷雾做条 20 秒抖音视频」
  → agent: create（16 节点一键出片结构） → 提案 A（0 复用，预估 $0.4x）
用户：放行「保存并运行」 → run1 执行，账本记 $0.43
用户：「第三镜换成夜景」
  → agent: patch，只改 storyboard 生成/values 中第 3 镜描述与风格词，节点 id 全部保持
  → 提案 B：对比 A → brief/script/skill/其余镜头 unchanged
      → 提案卡片「13/14 复用，重跑：分镜、镜头 3 生图、镜头 3 生视频」
  → 缓存命中上游全部节点，实际新增成本 ≈ 1 次生图 + 1 次生视频
```

**前提约束**（写进提示词与文档）：patch 时节点 id 尽量保持稳定。注意：图内核缓存键是内容指纹（type@version + values + 入边指纹），**不含节点 id**——重命名节点本身不会击穿缓存，只改 id 不改内容的节点仍会命中；id 稳定的价值在于改动对比的可读性与连线完整性（下游节点的入边指纹随上游 id 变化，重命名有连线节点会连带下游重跑）。校验器额外加一条 warning 诊断：patch 场景下 id 集合大幅漂移时提示。

---

## 八、分阶段交付

| 阶段 | 内容 | 验收 |
|---|---|---|
| **M1 后端** | orchestrator 档解析、AgentService（协议+解析+修复循环+对比）、chat 表与路由、accept 落库/运行 | curl 全链路：创建会话→出提案→accept→run 完成；无效输出能修复或明确报错 |
| **M2 前端** | ChatPage 全部交互、提案卡片、复用预估展示、空态引导 | 两个场景走通：从零创建、基于 one-click 的增量修改 |
| **M3 打磨** | 会话标题自动摘要、`aivideo chat` CLI（可选）、README/文档更新、演示 prompt 调优 | 文档与实现对齐 |

## 九、风险与对策

| 风险 | 对策 |
|---|---|
| 模型输出非 JSON / JSON 截断 | 围栏+平衡括号双解析；失败重试 1 次；再失败如实报错 |
| 编造节点类型/端口 | validateWorkflow 护栏 + 诊断回传修复循环（≤2 轮） |
| patch 时 id 漂移导致下游重跑（入边指纹随 id 变） | 提示词强约束 id 稳定 + 复用预估让重跑可见（实测：缓存键是内容指纹，仅改 id 不改内容且无连线的节点仍命中） |
| 覆盖内置模板/用户工作流 | 服务端强制 `user.chat.*` id，accept 前不落库 |
| 编排调用本身花钱且无感 | 记账本（usage_json）+ 提案卡片展示本轮编排用量 |
| local-rule-text 被当编排模型 | 明确降级：识别 isRemote=false 的 text provider 时前端拦截并提示配置 |
