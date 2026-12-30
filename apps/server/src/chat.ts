/**
 * @file chat.ts
 * @author zhangbaohong
 * @date 2026-12-30
 * @description 对话编排服务：会话与消息的持久化、编排回合调度（@see agent.ts）、提案-放行。
 * 提案不立即落库：assistant 消息携带 workflow_json，用户 accept 时才存入 WorkflowStore
 * （强制 user.chat.* 前缀，杜绝覆盖内置模板）并可一键创建 run。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { randomUUID } from "node:crypto";
import { normalizeWorkflow, type Diagnostic, type Workflow } from "@aivideo/graph";
import { invalidateConfigCache, orchestratorFor } from "@aivideo/plugins-core";
import type { NodeRegistry } from "./registry.js";
import { diffWorkflows, runAgentTurn, type ChatHistoryItem, type ReuseEstimate } from "./agent.js";
import type { Db } from "./db.js";
import type { RunService } from "./runs.js";
import type { WorkflowStore } from "./workflows.js";

export interface ChatSessionRow {
  id: string;
  title: string;
  workflow_id: string | null;
  created_at: string;
}

export interface ChatMessageRow {
  id: string;
  session_id: string;
  role: string;
  content: string;
  workflow_json: string | null;
  diagnostics_json: string | null;
  proposal_json: string | null;
  /** 提案是否已被放行（落库）。放行后的提案不能再操作。 */
  accepted: number;
  created_at: string;
}

/** sendMessage 的响应：提案卡片所需的一切都在里面。 */
export interface ChatTurnResponse {
  sessionId: string;
  messageId: string;
  role: "assistant" | "error";
  reply: string;
  action?: "create" | "patch" | "clarify";
  question?: string;
  /** 提案附带的工作流（仅前端预览，未落库）。 */
  workflow?: Workflow;
  proposal?: ReuseEstimate;
  /** 校验修复失败时携带，供前端展示诊断。 */
  diagnostics?: Diagnostic[];
}

export interface AcceptResult {
  workflowId: string;
  runId?: string;
}

/** 提案 JSON（消息 proposal_json 列）。 */
interface ProposalPayload {
  estimate: ReuseEstimate;
  action: "create" | "patch";
}

export class ChatService {
  constructor(
    private readonly deps: {
      db: Db;
      workflows: WorkflowStore;
      runs: RunService;
      registry: NodeRegistry;
    }
  ) {}

  // ---------- 会话 ----------

  /**
   * 功能：新建会话；可绑定一个已有工作流起步（agent 的 patch 会基于它）。
   * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
   */
  createSession(workflowId?: string): ChatSessionRow {
    if (workflowId && !this.deps.workflows.get(workflowId)) {
      throw new Error(`工作流不存在：${workflowId}`);
    }
    const row: ChatSessionRow = {
      id: `chat.${randomUUID().slice(0, 8)}`,
      title: "新会话",
      workflow_id: workflowId ?? null,
      created_at: new Date().toISOString()
    };
    this.deps.db.run("INSERT INTO chat_sessions (id, title, workflow_id, created_at) VALUES (?, ?, ?, ?)", row.id, row.title, row.workflow_id, row.created_at);
    return row;
  }

  /**
   * 功能：会话列表（按创建时间倒序，带消息数）。
   * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
   */
  listSessions(): Array<ChatSessionRow & { messageCount: number }> {
    const rows = this.deps.db.all<ChatSessionRow>("SELECT * FROM chat_sessions ORDER BY created_at DESC");
    return rows.map((row) => ({
      ...row,
      messageCount: this.deps.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?", row.id)?.n ?? 0
    }));
  }

  /**
   * 功能：会话详情 + 全部消息（按时间正序）。
   * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
   */
  getSession(id: string): { session: ChatSessionRow; messages: ChatMessageRow[] } | null {
    const session = this.deps.db.get<ChatSessionRow>("SELECT * FROM chat_sessions WHERE id = ?", id);
    if (!session) {
      return null;
    }
    return { session, messages: this.deps.db.all<ChatMessageRow>("SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at", id) };
  }

  /**
   * 功能：删除会话及其消息。
   * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
   */
  deleteSession(id: string): boolean {
    const session = this.deps.db.get<ChatSessionRow>("SELECT * FROM chat_sessions WHERE id = ?", id);
    if (!session) {
      return false;
    }
    this.deps.db.run("DELETE FROM chat_messages WHERE session_id = ?", id);
    this.deps.db.run("DELETE FROM chat_sessions WHERE id = ?", id);
    return true;
  }

  // ---------- 编排回合 ----------

  /**
   * 功能：发送一条用户消息并执行编排回合。编排模型取 profile.orchestrator（缺省回退 text）；
   * 只配了本地兜底文本模型（isRemote=false）时明确报错降级，不假装可编排。
   * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
   */
  async sendMessage(sessionId: string, text: string): Promise<ChatTurnResponse> {
    const session = this.deps.db.get<ChatSessionRow>("SELECT * FROM chat_sessions WHERE id = ?", sessionId);
    if (!session) {
      throw new Error(`会话不存在：${sessionId}`);
    }
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error("消息不能为空");
    }

    this.insertMessage(sessionId, "user", trimmed, null, null, null);
    if (session.title === "新会话") {
      this.deps.db.run("UPDATE chat_sessions SET title = ? WHERE id = ?", trimmed.slice(0, 24), sessionId);
    }

    // 编排模型可用性：未配置或只有本地规则兜底时降级为错误消息（写进对话流，前端如实展示）。
    invalidateConfigCache();
    const orchestrator = orchestratorFor();
    if (!orchestrator?.provider) {
      const content = "未配置编排模型：请到「设置」页填写文本模型 API Key（或在 aivideo.config.yaml 的 profile 里为 orchestrator 指定更强的模型）。";
      const messageId = this.insertMessage(sessionId, "error", content, null, null, null);
      return { sessionId, messageId, role: "error", reply: content };
    }
    if (!orchestrator.provider.isRemote) {
      const content = "当前文本模型是本地兜底实现，无法胜任工作流编排：请到「设置」页配置远端模型 API Key 后再使用对话编排。";
      const messageId = this.insertMessage(sessionId, "error", content, null, null, null);
      return { sessionId, messageId, role: "error", reply: content };
    }

    const currentWorkflow = this.currentWorkflowOf(sessionId, session.workflow_id);
    const history: ChatHistoryItem[] = this.deps.db
      .all<ChatMessageRow>("SELECT * FROM chat_messages WHERE session_id = ? AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT 20", sessionId)
      .reverse()
      .map((row) => ({ role: row.role as "user" | "assistant", content: row.content }));

    try {
      const result = await runAgentTurn({
        model: orchestrator.provider,
        definitions: this.deps.registry.definitionMap(),
        currentWorkflow,
        history,
        userText: trimmed
      });
      if (result.action === "clarify" || !result.workflow) {
        const messageId = this.insertMessage(sessionId, "assistant", result.reply, null, null, null);
        return {
          sessionId,
          messageId,
          role: "assistant",
          reply: result.reply,
          action: "clarify",
          question: result.question
        };
      }
      const estimate = diffWorkflows(currentWorkflow, result.workflow, this.deps.registry.definitionMap());
      const proposal: ProposalPayload = { estimate, action: result.action };
      const messageId = this.insertMessage(sessionId, "assistant", result.reply, JSON.stringify(result.workflow), null, JSON.stringify(proposal));
      return {
        sessionId,
        messageId,
        role: "assistant",
        reply: result.reply,
        action: result.action,
        workflow: result.workflow,
        proposal: estimate
      };
    } catch (error) {
      const diagnostics = (error as { diagnostics?: Diagnostic[] }).diagnostics;
      const content = error instanceof Error ? error.message : String(error);
      const messageId = this.insertMessage(sessionId, "error", content, null, diagnostics ? JSON.stringify(diagnostics) : null, null);
      return {
        sessionId,
        messageId,
        role: "error",
        reply: content,
        ...(diagnostics ? { diagnostics } : {})
      };
    }
  }

  /**
   * 功能：放行最新提案：工作流落库（强制 user.chat.* 前缀）并可选直接创建 run。
   * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
   */
  accept(sessionId: string, options: { run?: boolean } = {}): AcceptResult {
    const session = this.deps.db.get<ChatSessionRow>("SELECT * FROM chat_sessions WHERE id = ?", sessionId);
    if (!session) {
      throw new Error(`会话不存在：${sessionId}`);
    }
    const row = this.deps.db.get<ChatMessageRow>(
      "SELECT * FROM chat_messages WHERE session_id = ? AND workflow_json IS NOT NULL ORDER BY created_at DESC LIMIT 1",
      sessionId
    );
    if (!row?.workflow_json) {
      throw new Error("会话里没有可放行的提案");
    }
    const proposed = JSON.parse(row.workflow_json) as Partial<Workflow>;
    // 提案 id 一律重写为 user.chat.*：不覆盖内置模板与用户已有工作流。
    const saved = this.deps.workflows.save({ ...proposed, id: `user.chat.${Date.now().toString(36)}` });
    if (!saved) {
      throw new Error("提案落库失败");
    }
    this.deps.db.run("UPDATE chat_messages SET accepted = 1 WHERE id = ?", row.id);
    this.deps.db.run("UPDATE chat_sessions SET workflow_id = ? WHERE id = ?", saved.id, sessionId);
    if (!options.run) {
      return { workflowId: saved.id };
    }
    const run = this.deps.runs.createRun({ workflowId: saved.id });
    return { workflowId: saved.id, runId: run.id };
  }

  // ---------- 内部 ----------

  /**
   * 功能：解析会话的「当前工作流」：优先已接受的落库版本，否则取最近一条带工作流的 assistant 消息（上一轮提案）。
   * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
   */
  private currentWorkflowOf(sessionId: string, workflowId: string | null): Workflow | null {
    if (workflowId) {
      const saved = this.deps.workflows.get(workflowId);
      if (saved) {
        return saved;
      }
    }
    const row = this.deps.db.get<ChatMessageRow>(
      "SELECT * FROM chat_messages WHERE session_id = ? AND workflow_json IS NOT NULL ORDER BY created_at DESC LIMIT 1",
      sessionId
    );
    return row?.workflow_json ? normalizeWorkflow(JSON.parse(row.workflow_json) as Partial<Workflow>) : null;
  }

  /**
   * 功能：插入一条消息并返回 id。
   * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
   */
  private insertMessage(
    sessionId: string,
    role: string,
    content: string,
    workflowJson: string | null,
    diagnosticsJson: string | null,
    proposalJson: string | null
  ): string {
    const id = `msg.${randomUUID().slice(0, 12)}`;
    this.deps.db.run(
      "INSERT INTO chat_messages (id, session_id, role, content, workflow_json, diagnostics_json, proposal_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      sessionId,
      role,
      content,
      workflowJson,
      diagnosticsJson,
      proposalJson,
      new Date().toISOString()
    );
    return id;
  }
}
