/**
 * @file ChatPage.tsx
 * @author zhangbaohong
 * @date 2026-12-30
 * @description 对话编排页：左侧会话列表，右侧聊天流。agent 组装/修改工作流后以提案卡片呈现
 * （节点数、复用预估、付费重跑节点），用户「保存并运行 / 保存 / 去画布查看」放行后才落库执行。
 * 提案不直接执行：只有最新提案可操作，历史提案置灰。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type ChatMessage, type ChatProposal, type ChatSession } from "./api";
import { timeAgo, useToast } from "./ui";

const EXAMPLE_PROMPTS = [
  "给防晒喷雾做一条 20 秒抖音短视频",
  "只要脚本和字幕，不要生成画面",
  "用参考图里的瓶身做角色，出一条 15 秒产品视频"
];

interface ChatPageProps {
  sessionId: string | null;
  onSelect: (id: string | null) => void;
  onOpenEditor: (workflowId: string) => void;
  onOpenRun: (runId: string) => void;
}

/**
 * 功能：对话编排主页面：会话列表 + 聊天流 + 提案卡片。
 * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
 */
export default function ChatPage({ sessionId, onSelect, onOpenEditor, onOpenRun }: ChatPageProps) {
  const toast = useToast();
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [detail, setDetail] = useState<{ session: ChatSession; messages: ChatMessage[] } | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [acceptedIds, setAcceptedIds] = useState<Set<string>>(new Set());
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const loadSessions = useCallback(() => {
    api.chatSessions().then((res) => setSessions(res.sessions)).catch(() => undefined);
  }, []);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    if (!sessionId) {
      setDetail(null);
      return;
    }
    api
      .chatSession(sessionId)
      .then(setDetail)
      .catch((error) => {
        toast(error instanceof Error ? error.message : String(error), "err");
        onSelect(null);
      });
  }, [sessionId, toast, onSelect]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [detail?.messages.length, sending]);

  /**
   * 功能：发送一条消息：没有会话就先建一个；发送期间输入框禁用；结束后重拉会话详情（消息以服务端为准）。
   */
  const send = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || sending) {
        return;
      }
      setSending(true);
      setInput("");
      try {
        let sid = sessionId;
        if (!sid) {
          const created = await api.createChatSession();
          sid = created.session.id;
          onSelect(sid);
        }
        const response = await api.chatSend(sid, trimmed);
        if (response.role === "error") {
          toast(response.reply, "err");
        }
        const refreshed = await api.chatSession(sid);
        setDetail(refreshed);
        loadSessions();
        setTimeout(() => inputRef.current?.focus(), 0);
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), "err");
        setInput(trimmed);
      } finally {
        setSending(false);
      }
    },
    [sessionId, sending, onSelect, loadSessions, toast]
  );

  /**
   * 功能：放行最新提案：run=true 保存并运行后跳运行页；run=false 只保存；第三种入口跳画布查看。
   */
  const accept = useCallback(
    async (run: boolean, openEditor: boolean) => {
      if (!sessionId) {
        return;
      }
      try {
        const result = await api.acceptChatProposal(sessionId, run);
        if (detail) {
          const latest = [...detail.messages].reverse().find((m) => m.proposal_json);
          if (latest) {
            setAcceptedIds((prev) => new Set([...prev, latest.id]));
          }
        }
        loadSessions();
        if (run && result.runId) {
          onOpenRun(result.runId);
        } else if (openEditor) {
          onOpenEditor(result.workflowId);
        } else {
          toast(`已保存为 ${result.workflowId}`);
        }
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), "err");
      }
    },
    [sessionId, detail, loadSessions, onOpenRun, onOpenEditor, toast]
  );

  /**
   * 功能：新建会话并选中。
   */
  const createNew = useCallback(() => {
    api
      .createChatSession()
      .then((res) => {
        onSelect(res.session.id);
        loadSessions();
        setTimeout(() => inputRef.current?.focus(), 0);
      })
      .catch((error) => toast(error instanceof Error ? error.message : String(error), "err"));
  }, [onSelect, loadSessions, toast]);

  /**
   * 功能：删除会话；删的是当前会话就回到空态。
   */
  const removeSession = useCallback(
    (id: string) => {
      api
        .deleteChatSession(id)
        .then(() => {
          if (id === sessionId) {
            onSelect(null);
          }
          loadSessions();
        })
        .catch((error) => toast(error instanceof Error ? error.message : String(error), "err"));
    },
    [sessionId, onSelect, loadSessions, toast]
  );

  /** 最新提案的消息 id：只有它可操作，历史提案置灰。 */
  const latestProposalId = useMemo(() => {
    if (!detail) {
      return null;
    }
    for (const message of [...detail.messages].reverse()) {
      if (message.proposal_json) {
        return message.id;
      }
    }
    return null;
  }, [detail]);

  return (
    <div className="chat-layout">
      <aside className="chat-sidebar">
        <button className="btn primary" style={{ width: "100%" }} onClick={createNew}>
          ＋ 新会话
        </button>
        <div className="chat-session-list">
          {sessions.map((session) => (
            <div
              key={session.id}
              className={`chat-session-item${session.id === sessionId ? " active" : ""}`}
              onClick={() => onSelect(session.id)}
            >
              <div className="chat-session-title">{session.title}</div>
              <div className="chat-session-meta">
                {session.messageCount ?? 0} 条 · {timeAgo(session.created_at)}
              </div>
              <button
                className="chat-session-delete"
                title="删除会话"
                onClick={(event) => {
                  event.stopPropagation();
                  removeSession(session.id);
                }}
              >
                ×
              </button>
            </div>
          ))}
          {sessions.length === 0 && <div className="chat-empty-hint">还没有会话</div>}
        </div>
      </aside>

      <main className="chat-main">
        {!detail ? (
          <div className="chat-welcome">
            <h2>描述你想做的视频，我来编排工作流</h2>
            <p>生成的是提案：确认后才会保存并运行。付费步骤会在提案里明确标出。</p>
            <div className="chat-examples">
              {EXAMPLE_PROMPTS.map((prompt) => (
                <button key={prompt} className="btn" onClick={() => void send(prompt)}>
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="chat-messages">
            {detail.messages.map((message) => (
              <MessageItem
                key={message.id}
                message={message}
                active={message.id === latestProposalId && !acceptedIds.has(message.id) && !message.accepted}
                onAccept={accept}
                onOpenEditor={onOpenEditor}
              />
            ))}
            {sending && <div className="bubble assistant pending">正在编排工作流…（通常 5–20 秒）</div>}
            <div ref={bottomRef} />
          </div>
        )}

        <div className="chat-input-bar">
          <textarea
            ref={inputRef}
            className="chat-input"
            rows={2}
            placeholder={detail ? "描述需求或提出修改（例如：第三镜换成夜景）" : "描述你想做的视频…"}
            value={input}
            disabled={sending}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void send(input);
              }
            }}
          />
          <button className="btn primary chat-send" disabled={sending || !input.trim()} onClick={() => void send(input)}>
            发送
          </button>
        </div>
      </main>
    </div>
  );
}

/**
 * 功能：单条消息渲染：user / assistant 气泡、error 气泡（带诊断）、提案卡片。
 * @author zhangbaohong  @date 2026-12-30  @see https://github.com/1241751430/AIVideo.git
 */
function MessageItem({
  message,
  active,
  onAccept,
  onOpenEditor
}: {
  message: ChatMessage;
  active: boolean;
  onAccept: (run: boolean, openEditor: boolean) => void;
  onOpenEditor: (workflowId: string) => void;
}) {
  if (message.role === "user") {
    return <div className="bubble user">{message.content}</div>;
  }
  if (message.role === "error") {
    let diagnostics: Array<{ message: string }> = [];
    try {
      diagnostics = message.diagnostics_json ? (JSON.parse(message.diagnostics_json) as Array<{ message: string }>) : [];
    } catch {
      diagnostics = [];
    }
    return (
      <div className="bubble error">
        <div>{message.content}</div>
        {diagnostics.length > 0 && (
          <ul className="chat-diagnostics">
            {diagnostics.slice(0, 6).map((item, index) => (
              <li key={index}>{item.message}</li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  // assistant：有 proposal_json 是提案卡片，否则是说明文本（含 clarify 追问）。
  let proposal: ChatProposal | null = null;
  let workflowName = "";
  let edgeCount = 0;
  if (message.workflow_json) {
    try {
      const wf = JSON.parse(message.workflow_json) as { name?: string; edges?: unknown[] };
      workflowName = wf.name ?? "";
      edgeCount = wf.edges?.length ?? 0;
    } catch {
      // 忽略坏数据
    }
  }
  if (message.proposal_json) {
    try {
      proposal = JSON.parse(message.proposal_json) as ChatProposal;
    } catch {
      proposal = null;
    }
  }

  if (!proposal) {
    return <div className="bubble assistant">{message.content}</div>;
  }

  const { estimate } = proposal;
  const actionLabel = proposal.action === "create" ? "新建" : "修改";
  const accepted = Boolean(message.accepted);
  return (
    <div className={`proposal-card${active ? "" : " stale"}`}>
      <div className="proposal-head">
        <span className={`badge ${active ? "ok" : ""}`}>{active ? "提案" : accepted ? "已放行" : "已过期"}</span>
        <strong>{workflowName || "未命名工作流"}</strong>
        <span className="chat-meta">
          {actionLabel} · {estimate.total} 节点 · {edgeCount} 连线
        </span>
      </div>
      <div className="proposal-reuse">
        {estimate.unchanged > 0 ? (
          <>
            <span className="badge info">{estimate.unchanged}/{estimate.total} 可复用</span>
            <span className="chat-meta">
              重跑 {estimate.rerun} 个{estimate.rerunRemote.length > 0 ? `（含 ${estimate.rerunRemote.length} 个付费节点）` : ""}
            </span>
          </>
        ) : (
          <span className="chat-meta">{estimate.rerunRemote.length > 0 ? `含 ${estimate.rerunRemote.length} 个付费节点，运行会消耗远端额度` : "无付费节点"}</span>
        )}
      </div>
      {estimate.rerunRemote.length > 0 && (
        <ul className="proposal-remote">
          {estimate.rerunRemote.map((item) => (
            <li key={item.nodeId}>
              <span className="badge warn">$</span> {item.title}（{item.type}）
            </li>
          ))}
        </ul>
      )}
      <div className="bubble assistant" style={{ margin: 0 }}>
        {message.content}
      </div>
      <div className="proposal-actions">
        <button className="btn primary" disabled={!active} onClick={() => onAccept(true, false)}>
          保存并运行
        </button>
        <button className="btn" disabled={!active} onClick={() => onAccept(false, false)}>
          保存
        </button>
        <button className="btn ghost" disabled={!active} onClick={() => onAccept(false, true)}>
          去画布查看
        </button>
      </div>
    </div>
  );
}
