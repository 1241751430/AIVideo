/**
 * @file db.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description SQLite 持久层（Node 内置 node:sqlite）：建表与通用查询辅助。表覆盖 runs、node_executions、run_events、artifacts、cache、workflows、plugins、costs、settings。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

/** 打开（必要时创建）数据库并初始化全部表。 */
export class Db {
  readonly raw: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  /**
   * 功能：打开数据库文件、建目录并执行建表脚本（全部 IF NOT EXISTS，可重复启动）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  constructor(readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    this.raw.exec("PRAGMA journal_mode = WAL;");
    this.raw.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  /**
   * 功能：按 PRAGMA user_version 顺序执行未应用的迁移（每步一个事务）；旧库（user_version=0 但表已存在）按第 1 步幂等补记即可。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private migrate(): void {
    const current = Number((this.raw.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0);
    for (let index = current; index < MIGRATIONS.length; index += 1) {
      const step = MIGRATIONS[index]!;
      this.raw.exec("BEGIN");
      try {
        this.raw.exec(step.sql);
        this.raw.exec(`PRAGMA user_version = ${index + 1}`);
        this.raw.exec("COMMIT");
      } catch (error) {
        this.raw.exec("ROLLBACK");
        throw new Error(`数据库迁移到 v${index + 1} 失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * 功能：当前数据库 schema 版本（PRAGMA user_version）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  schemaVersion(): number {
    return Number((this.raw.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0);
  }

  /**
   * 功能：缓存并执行预编译语句。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private prepared(sql: string): StatementSync {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.raw.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  /**
   * 功能：执行写语句。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  run(sql: string, ...params: Array<string | number | null | Uint8Array>): void {
    this.prepared(sql).run(...params);
  }

  /**
   * 功能：查询单行（找不到返回 undefined）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  get<T = Record<string, unknown>>(sql: string, ...params: Array<string | number | null>): T | undefined {
    const row = this.prepared(sql).get(...params);
    return row ? ({ ...(row as Record<string, unknown>) } as T) : undefined;
  }

  /**
   * 功能：查询多行。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  all<T = Record<string, unknown>>(sql: string, ...params: Array<string | number | null>): T[] {
    return this.prepared(sql).all(...params).map((row) => ({ ...(row as Record<string, unknown>) } as T));
  }

  /**
   * 功能：关闭数据库连接。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  close(): void {
    this.statements.clear();
    this.raw.close();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT,
  workflow_json TEXT NOT NULL,
  inputs_json TEXT,
  profile TEXT,
  target_json TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS node_executions (
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  status TEXT NOT NULL,
  cache_key TEXT,
  started_at TEXT,
  finished_at TEXT,
  output_json TEXT,
  error TEXT,
  cost_usd REAL DEFAULT 0,
  PRIMARY KEY (run_id, node_id)
);

CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  kind TEXT,
  name TEXT,
  meta_json TEXT,
  provenance_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cache (
  key TEXT PRIMARY KEY,
  output_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  json TEXT NOT NULL,
  builtin INTEGER DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  name TEXT,
  version TEXT,
  dir TEXT,
  kind TEXT,
  enabled INTEGER DEFAULT 1,
  status TEXT,
  error TEXT,
  manifest_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS costs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT,
  node_id TEXT,
  provider TEXT,
  model TEXT,
  unit TEXT,
  amount REAL,
  usd REAL,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/**
 * 迁移列表：下标即版本号（1 起）。只增不改——已发布的步骤一旦有库在执行过就不能再动。
 * v1 是平台初版全部表（CREATE IF NOT EXISTS，对旧库幂等）；v2 给 workflows 加 plugin_id 纵列（插件自带工作流）。
 */
const MIGRATIONS: Array<{ name: string; sql: string }> = [
  {
    name: "baseline",
    sql: SCHEMA
  },
  {
    name: "workflows.plugin_id",
    sql: `
ALTER TABLE workflows ADD COLUMN plugin_id TEXT;
CREATE INDEX IF NOT EXISTS idx_workflows_plugin ON workflows(plugin_id);
`
  },
  {
    name: "chat",
    sql: `
CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  workflow_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  workflow_json TEXT,
  diagnostics_json TEXT,
  proposal_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id);
`
  },
  {
    name: "chat_messages.accepted",
    sql: `
ALTER TABLE chat_messages ADD COLUMN accepted INTEGER DEFAULT 0;
`
  }
];
