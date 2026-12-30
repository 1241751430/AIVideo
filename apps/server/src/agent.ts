/**
 * @file agent.ts
 * @author zhangbaohong
 * @date 2026-12-30
 * @description Agent 编排层：把自然语言需求转成可执行的工作流 JSON。协议是「JSON 动作块」——
 * 编排模型输出单个 JSON 对象（reply + action + workflow），服务端用 validateWorkflow 做护栏，
 * 校验失败把诊断回传模型修复（≤2 轮）。增量性不靠 diff，靠图内核缓存指纹：patch 时节点 id 保持
 * 稳定，未改动节点自然命中缓存。设计见 docs/agent-orchestrator-design.md。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { stableStringify, validateWorkflow, type Diagnostic, type NodeDefinition, type Workflow } from "@aivideo/graph";

/** 编排模型一轮的动作。 */
export type AgentAction = "create" | "patch" | "clarify";

/** 一次编排回合的解析结果。 */
export interface AgentTurnResult {
  reply: string;
  action: AgentAction;
  /** action=create|patch 时的完整工作流（已通过服务端校验）。 */
  workflow?: Workflow;
  /** 校验修复失败时的最后一次诊断（error 级）。 */
  diagnostics?: Diagnostic[];
  /** 模型要求澄清的追问（action=clarify）。 */
  question?: string;
}

export interface ChatHistoryItem {
  role: "user" | "assistant";
  content: string;
}

/** 提案卡片的复用预估：与上一版工作流逐节点比对的结果。 */
export interface ReuseEstimate {
  total: number;
  /** 指纹与上一版相同的节点数：下次 run 必命中缓存，零成本复用。 */
  unchanged: number;
  /** 将重跑的节点数（新增 + 变更）。 */
  rerun: number;
  /** 将重跑的付费节点（新增/变更且 flags.remote），按 name 列出供提案卡片展示。 */
  rerunRemote: Array<{ nodeId: string; type: string; title: string }>;
}

const MAX_REPAIR_ROUNDS = 2;

// ---------------------------------------------------------------------------
// 提示词
// ---------------------------------------------------------------------------

/**
 * 功能：把节点定义压缩成编排提示词用的目录：每节点一段（类型/分类/标题/端口/remote 标记）。
 * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
 */
export function buildNodeCatalog(defs: NodeDefinition[]): string {
  return defs
    .map((def) => {
      const inputs = def.inputs
        .map((p) => `${p.name}←${p.type}${p.required ? "!" : ""}`)
        .join(", ");
      const outputs = def.outputs.map((p) => `${p.name}→${p.type}`).join(", ");
      const flags = def.flags?.remote ? "[$remote 付费]" : "";
      const desc = def.description ? `：${def.description}` : "";
      return `- ${def.type} ｜ ${def.category} ｜ ${def.title}${flags}${desc}\n  in: ${inputs || "(无)"}\n  out: ${outputs || "(无)"}`;
    })
    .join("\n");
}

/**
 * 功能：编排系统提示词：角色、输出 JSON 格式、工作流 JSON 规范与 patch 的 id 稳定性约束。
 * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
 */
export function buildSystemPrompt(): string {
  return `你是 AIVideo 的视频工作流编排助手。AIVideo 是一个节点图驱动的 AI 视频生成平台：一条「文案 → 分镜 → 素材 → 配音 → 渲染 → 质检 → 交付」的流水线被拆成类型化节点图。你的任务是根据用户需求，编排或修改一张可执行的工作流图。

【输出格式】只输出一个 JSON 对象，不要输出 JSON 以外的任何文字（包括 markdown 围栏）。格式：
{
  "reply": "给用户看的中文说明：你编排了什么、为什么这样编排、哪些步骤会产生费用",
  "action": "create | patch | clarify",
  "workflow": { ...完整工作流 JSON，action 为 create 或 patch 时必填 },
  "question": "追问用户的问题，action 为 clarify 时必填"
}

【动作选择】
- create：用户给了足够信息但当前没有工作流，从零组装。
- patch：用户对当前工作流提出修改，按修改意图重新输出完整工作流。
- clarify：缺少关键信息（主题？时长？只要脚本还是要成片？）时追问，不产出 workflow。

【工作流 JSON 规范】
- 结构：{ "schemaVersion": 1, "name": "简短中文名", "nodes": [...], "edges": [...], "groups": [...] }。不要写 id 字段，服务端会分配。
- node：{ "id": "简短英文小写id（图内唯一且稳定）", "type": "节点类型", "values": { 未连线输入端口的字面参数 }, "position": { "x": 0, "y": 0 } }。
- edge：{ "id": "e1", "from": { "node": "源节点id", "port": "源输出端口名" }, "to": { "node": "目标节点id", "port": "目标输入端口名" } }。端口名必须真实存在于节点目录。
- 端口类型兼容规则：类型相同可连；any 与任何类型可连；image/video/audio 互不兼容。只能连节点目录里列出的端口。
- 必填输入（目录里标 ! 的端口）必须连线上，或在该节点 values 里给字面值。
- values 是未连线输入端口的字面参数（文本/数字/布尔），类型要匹配 widget 约束（数字范围、select 选项）。
- 出片流程的收尾必须是 core.output.video（输出节点）。只要脚本/字幕不要成片时，以 core.captions.build 或 core.script.generate 结尾，不接渲染链。

【典型编排参考】
- 一键出片：core.input.brief → core.skill.select → core.script.generate → core.storyboard.build → core.image.generate → core.video.generate → core.audio.tts → core.timeline.align → core.captions.build → core.bgm.pick → core.render.video → core.media.qc → core.judge.vlm → core.deliver.package → core.output.video。参考图场景可在 brief.values.images 上传（由前端处理），image.generate / video.generate 接参考图。
- 只要脚本字幕：brief → skill.select → script.generate → storyboard.build → captions.build。
- 标 remote 的节点会调用付费模型，请在 reply 里明确提示这些步骤花钱。

【patch 铁律】修改时除被改动的节点外，其余节点的 id、values、连线必须原样保留。节点 id 变化会导致缓存失守、用户成本翻倍，这是最严重的错误。改参数就只改对应节点的 values；换镜头就只改 storyboard 生成链上对应的节点。`;
}

// ---------------------------------------------------------------------------
// 输出解析
// ---------------------------------------------------------------------------

/**
 * 功能：从模型输出里提取 JSON 对象：优先 ```json 围栏，退化取第一个配平的 {…}；解析后按 schema 校验动作字段。
 * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
 */
export function parseAgentOutput(text: string): AgentTurnResult {
  const raw = extractJsonObject(text);
  if (!raw) {
    throw new Error("编排模型没有输出可解析的 JSON 对象");
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`编排输出 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const action = String(parsed.action ?? "");
  if (action !== "create" && action !== "patch" && action !== "clarify") {
    throw new Error(`编排输出 action 非法：${action || "(缺失)"}`);
  }
  const result: AgentTurnResult = {
    reply: String(parsed.reply ?? ""),
    action
  };
  if (action === "clarify") {
    result.question = String(parsed.question ?? "") || "请补充更多信息。";
  } else {
    if (!parsed.workflow || typeof parsed.workflow !== "object") {
      throw new Error(`编排输出缺少 workflow 对象（action=${action}）`);
    }
    result.workflow = parsed.workflow as unknown as Workflow;
  }
  return result;
}

/**
 * 功能：提取文本中的 JSON 对象原文：先找 ```json 围栏，找不到则扫描第一个 { 起配平的大括号块（忽略字符串内的括号）。
 * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
 */
function extractJsonObject(text: string): string | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced?.[1]?.trim().startsWith("{")) {
    return fenced[1].trim();
  }
  const start = text.indexOf("{");
  if (start < 0) {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 复用预估（提案卡片）
// ---------------------------------------------------------------------------

/**
 * 功能：与上一版工作流逐节点比对：键 = type + values + 入边指纹。键相同的节点下次 run 必命中缓存；
 * 新增/变更且 flags.remote 的节点列入将重跑的付费节点。粗估即可，真实成本由账本兜底。
 * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
 */
export function diffWorkflows(prev: Workflow | null, next: Workflow, defs: Map<string, NodeDefinition>): ReuseEstimate {
  const fingerprint = (wf: Workflow): Map<string, string> => {
    const incoming = new Map<string, string[]>();
    for (const edge of wf.edges ?? []) {
      const list = incoming.get(edge.to.node) ?? [];
      list.push(`${edge.from.node}:${edge.from.port}→${edge.to.port}`);
      incoming.set(edge.to.node, list);
    }
    return new Map(
      wf.nodes.map((node) => [
        node.id,
        `${node.type}|${stableStringify(node.values ?? {})}|${stableStringify((incoming.get(node.id) ?? []).sort())}`
      ])
    );
  };
  const prevKeys = prev ? new Set(fingerprint(prev).values()) : new Set<string>();
  const nextFp = fingerprint(next);
  let unchanged = 0;
  const rerunRemote: ReuseEstimate["rerunRemote"] = [];
  for (const node of next.nodes) {
    if (prevKeys.has(nextFp.get(node.id)!)) {
      unchanged += 1;
      continue;
    }
    const def = defs.get(node.type);
    if (def?.flags?.remote) {
      rerunRemote.push({ nodeId: node.id, type: node.type, title: def.title });
    }
  }
  return {
    total: next.nodes.length,
    unchanged,
    rerun: next.nodes.length - unchanged,
    rerunRemote
  };
}

// ---------------------------------------------------------------------------
// 编排回合（调用模型 + 校验修复循环）
// ---------------------------------------------------------------------------

export interface OrchestratorModel {
  generateText(request: { systemPrompt: string; userPrompt: string }): Promise<string>;
}

export interface AgentTurnInput {
  model: OrchestratorModel;
  /** 节点定义（类型→定义），用于目录注入与校验。 */
  definitions: Map<string, NodeDefinition>;
  /** 当前工作流（已接受的落库版本，或上一轮提案）；无则视为从零创建。 */
  currentWorkflow: Workflow | null;
  /** 对话历史（不含本轮消息）。 */
  history: ChatHistoryItem[];
  /** 用户本轮输入。 */
  userText: string;
  /** 校验修复回传时的诊断（内部递归用）。 */
  repairDiagnostics?: Diagnostic[];
  /** 已尝试的编排次数（内部递归用）。 */
  attempt?: number;
}

/**
 * 功能：执行一个编排回合：构造提示词 → 调编排模型 → 解析 JSON → validateWorkflow 护栏；
 * 校验失败把 error 级诊断回传模型修复（≤2 轮），仍失败则抛出携带最后一次诊断的错误。
 * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
 */
export async function runAgentTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
  const attempt = input.attempt ?? 0;
  const catalog = buildNodeCatalog([...input.definitions.values()]);
  const current = input.currentWorkflow
    ? `【当前工作流 JSON】\n${JSON.stringify(input.currentWorkflow, null, 2)}`
    : "【当前工作流】（无，需从零创建）";
  const history = input.history.length
    ? `【对话历史】\n${input.history.map((m) => `${m.role === "user" ? "用户" : "助手"}: ${m.content}`).join("\n")}`
    : "";
  const repair = input.repairDiagnostics
    ? `【上一轮校验失败】你上次输出的工作流未通过校验，以下是诊断。请修正后重新输出完整 JSON：\n${JSON.stringify(
        input.repairDiagnostics.map((d) => ({ severity: d.severity, code: d.code, message: d.message, nodeId: d.nodeId }))
      )}`
    : "";

  const userPrompt = [repair, current, `【节点目录】\n${catalog}`, history, `【用户本轮消息】\n${input.userText}`, "请输出编排 JSON。"]
    .filter(Boolean)
    .join("\n\n");

  const text = await input.model.generateText({
    systemPrompt: buildSystemPrompt(),
    userPrompt
  });
  const result = parseAgentOutput(text);
  if (result.action === "clarify" || !result.workflow) {
    return result;
  }

  const diagnostics = validateWorkflow(result.workflow, input.definitions).filter((d) => d.severity === "error");
  // 校验器把未知节点类型标为 warning（允许编辑缺失插件的图）；编排输出必须从严：
  // 编造的类型一律视为 error，触发修复循环。
  for (const node of result.workflow.nodes) {
    if (!input.definitions.has(node.type)) {
      diagnostics.push({
        severity: "error",
        code: "agent.unknownNodeType",
        message: `未知节点类型：${node.type}（节点目录里没有，可能是编造的）`,
        nodeId: node.id
      });
    }
  }
  if (diagnostics.length === 0) {
    return result;
  }
  if (attempt >= MAX_REPAIR_ROUNDS) {
    throw Object.assign(new Error(`工作流校验失败（已修复 ${attempt} 轮）：${diagnostics.map((d) => d.message).join("；")}`), {
      diagnostics
    });
  }
  return runAgentTurn({ ...input, repairDiagnostics: diagnostics, attempt: attempt + 1 });
}
