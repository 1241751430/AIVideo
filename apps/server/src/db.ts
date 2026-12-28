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
    this.raw.exec(SCHEMA);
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
