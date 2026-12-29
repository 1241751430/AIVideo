/**
 * @file workflows.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 工作流存储：内置模板（workflows/ 目录）与用户工作流的读写、导入导出与校验。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { normalizeWorkflow, type Workflow } from "@aivideo/graph";
import type { LoadedPlugin } from "@aivideo/plugin-host";
import type { Db } from "./db.js";

export interface WorkflowRow {
  id: string;
  name: string;
  json: string;
  builtin: number;
  plugin_id: string | null;
  updated_at: string;
}

/** 工作流仓库：内置模板从 workflows/ 读取并同步进库，用户工作流存库。 */
export class WorkflowStore {
  /**
   * 功能：构造仓库并同步内置模板（以文件为准，文件更新会覆盖库内内置副本）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  constructor(
    private readonly db: Db,
    private readonly cwd: string
  ) {
    this.syncBuiltin();
  }

  /**
   * 功能：把仓库 workflows/*.json 同步进库（builtin=1）；文件不存在时不写入旧的。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  syncBuiltin(): void {
    const dir = join(this.cwd, "workflows");
    if (!existsSync(dir)) {
      return;
    }
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) {
        continue;
      }
      try {
        const raw = JSON.parse(readFileSync(join(dir, name), "utf8")) as Partial<Workflow>;
        const workflow = normalizeWorkflow({ ...raw, id: raw.id ?? basename(name, ".json") });
        this.upsert(workflow, true);
      } catch (error) {
        console.warn(`[workflows] 内置模板 ${name} 读取失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * 功能：列出工作流（内置在前，按名称）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  list(): Array<{ id: string; name: string; description?: string; builtin: boolean; pluginId?: string; nodeCount: number; updatedAt: string }> {
    const rows = this.db.all<WorkflowRow>("SELECT * FROM workflows ORDER BY builtin DESC, name");
    return rows.map((row) => {
      const workflow = JSON.parse(row.json) as Workflow;
      return {
        id: row.id,
        name: row.name,
        ...(workflow.description ? { description: workflow.description } : {}),
        builtin: Boolean(row.builtin),
        ...(row.plugin_id ? { pluginId: row.plugin_id } : {}),
        nodeCount: workflow.nodes.length,
        updatedAt: row.updated_at
      };
    });
  }

  /**
   * 功能：同步插件自带的工作流模板（清单 workflows 字段）：逐个 JSON 读入并以 plugin_id 标记落库；文件不存在或不合法时跳过。
   * 只写不改执行数据——与内置模板一样，用户改画布时会另存为用户工作流。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  syncPluginWorkflows(plugins: LoadedPlugin[]): void {
    // 先清掉上一轮插件工作流（插件被卸载/禁用/修改后不能留着旧模板）。
    this.db.run("DELETE FROM workflows WHERE plugin_id IS NOT NULL");
    for (const plugin of plugins) {
      if (!plugin.enabled || plugin.status !== "loaded") {
        continue;
      }
      for (const glob of plugin.manifest.workflows ?? []) {
        for (const file of expandWorkflowGlob(plugin.dir, glob)) {
          try {
            const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<Workflow>;
            const fallbackId = `plugin.${plugin.manifest.id.replace(/[^A-Za-z0-9._-]/g, "_")}.${basename(file, ".json")}`;
            const workflow = normalizeWorkflow({ ...raw, id: raw.id ?? fallbackId });
            this.upsert(workflow, true, plugin.manifest.id);
          } catch (error) {
            console.warn(
              `[workflows] 插件 ${plugin.manifest.id} 的工作流 ${file} 读取失败：${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
      }
    }
  }

  /**
   * 功能：按 id 取工作流（不存在返回 null）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  get(id: string): (Workflow & { builtin?: boolean }) | null {
    const row = this.db.get<WorkflowRow>("SELECT * FROM workflows WHERE id = ?", id);
    if (!row) {
      return null;
    }
    return { ...(JSON.parse(row.json) as Workflow), builtin: Boolean(row.builtin) };
  }

  /**
   * 功能：保存工作流：内置/插件模板 id 不可被覆盖（返回 null 表示拒绝）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  save(workflow: Partial<Workflow> & { id?: string }): Workflow | null {
    const normalized = normalizeWorkflow(workflow);
    if (normalized.id) {
      const existing = this.db.get<WorkflowRow>("SELECT * FROM workflows WHERE id = ?", normalized.id);
      if (existing && (existing.builtin || existing.plugin_id)) {
        return null;
      }
    }
    if (!normalized.id || normalized.id === "workflow") {
      normalized.id = `user.${Date.now().toString(36)}`;
    }
    this.upsert(normalized, false, null);
    return normalized;
  }

  /**
   * 功能：导出工作流为自包含 JSON 文本。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  export(id: string): string | null {
    const workflow = this.get(id);
    if (!workflow) {
      return null;
    }
    const { builtin: _builtin, ...rest } = workflow;
    void _builtin;
    return JSON.stringify(rest, null, 2);
  }

  /**
   * 功能：删除工作流（内置不可删）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  remove(id: string): boolean {
    const row = this.db.get<WorkflowRow>("SELECT * FROM workflows WHERE id = ?", id);
    if (!row || row.builtin) {
      return false;
    }
    this.db.run("DELETE FROM workflows WHERE id = ?", id);
    return true;
  }

  /**
   * 功能：导出内置模板到磁盘 workflows/ 目录（供 CLI 生成）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  writeBuiltin(workflow: Workflow, filename: string): void {
    const dir = join(this.cwd, "workflows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, filename), JSON.stringify(workflow, null, 2), "utf8");
  }

  /**
   * 功能：upsert 一行工作流记录（builtin 与 plugin_id 标记来源）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private upsert(workflow: Workflow, builtin: boolean, pluginId: string | null = null): void {
    const now = new Date().toISOString();
    this.db.run(
      "INSERT INTO workflows (id, name, json, builtin, plugin_id, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, json = excluded.json, builtin = excluded.builtin, plugin_id = excluded.plugin_id, updated_at = excluded.updated_at",
      workflow.id,
      workflow.name,
      JSON.stringify(workflow),
      builtin ? 1 : 0,
      pluginId,
      now
    );
  }
}

/**
 * 功能：展开插件清单里的 workflows 通配（仅支持 `dir/*.json` 与直接文件名）：返回插件目录内的绝对路径列表，越界路径一律丢弃。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function expandWorkflowGlob(pluginDir: string, pattern: string): string[] {
  const root = resolve(pluginDir);
  const files: string[] = [];
  const isWildcard = pattern.includes("*");
  if (isWildcard) {
    const dirPart = pattern.slice(0, pattern.lastIndexOf("/") + 1);
    const suffix = pattern.slice(pattern.lastIndexOf("*") + 1);
    const targetDir = resolve(root, dirPart || ".");
    if (!targetDir.startsWith(root) || !existsSync(targetDir)) {
      return files;
    }
    for (const name of readdirSync(targetDir)) {
      if (name.endsWith(suffix)) {
        const full = join(targetDir, name);
        if (relative(root, full).startsWith("..")) {
          continue;
        }
        files.push(full);
      }
    }
    return files;
  }
  const full = resolve(root, pattern);
  if (full.startsWith(root) && existsSync(full)) {
    files.push(full);
  }
  return files;
}
