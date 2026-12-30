#!/usr/bin/env node
/**
 * @file index.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description AIVideo CLI：serve / run / validate / node list / plugin list|install|remove / workflow build|list|import / providers test / costs / init。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateWorkflow, normalizeWorkflow, type Workflow } from "@aivideo/graph";
import { appConfig, invalidateConfigCache } from "@aivideo/plugins-core";
import { loadDotEnv } from "@aivideo/core";
import { testProviders } from "@aivideo/providers";
import type { Runtime } from "@aivideo/server/headless";

/**
 * 功能：解析命令行参数为位置参数 + 选项表（--key value / --flag）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string | true> } {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const eq = key.indexOf("=");
      if (eq >= 0) {
        flags[key.slice(0, eq)] = key.slice(eq + 1);
      } else if (argv[i + 1] && !argv[i + 1]!.startsWith("--")) {
        flags[key] = argv[i + 1]!;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

/**
 * 功能：延迟加载无头运行时（仅在需要数据库/插件的命令里加载，--help 之类不初始化任何东西）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function loadRuntime(cwd: string): Promise<Runtime> {
  const mod = (await import("@aivideo/server/headless")) as { createRuntime: (cwd: string) => Promise<Runtime> };
  return mod.createRuntime(cwd);
}

/**
 * 功能：读取工作流：先按文件路径（JSON），再按内置/库内 id；支持 `.ts` DSL 脚本（导出默认/具名 workflow 对象）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function loadWorkflow(source: string, runtime: Runtime): Promise<Workflow> {
  if (source.endsWith(".ts") || source.endsWith(".js") || source.endsWith(".mjs")) {
    const mod = (await import(pathToFileURL(resolve(source)).href)) as { default?: unknown; workflow?: unknown };
    const candidate = [mod.default, mod.workflow, ...Object.values(mod)].find((value) => value && typeof value === "object" && Array.isArray((value as Workflow).nodes));
    if (!candidate) {
      throw new Error(`DSL 文件没有导出工作流对象：${source}`);
    }
    const raw = candidate as Workflow & { toJSON?: () => Workflow };
    return normalizeWorkflow(typeof raw.toJSON === "function" ? raw.toJSON() : raw);
  }
  if (existsSync(source)) {
    return normalizeWorkflow(JSON.parse(readFileSync(source, "utf8")) as Workflow);
  }
  const stored = runtime.workflows.get(source);
  if (stored) {
    return normalizeWorkflow(stored);
  }
  throw new Error(`找不到工作流：${source}`);
}

/**
 * 功能：打印帮助。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function printHelp(): void {
  console.log(`AIVideo CLI（节点图平台）

用法：
  aivideo serve [--port 8787]                     启动平台服务（工作台 + API）
  aivideo chat "需求描述" [--run] [--timeout 秒]   对话编排：agent 组装工作流并出提案；--run 放行并执行
  aivideo run <workflow.json|id> [--input n1.theme=...] [--profile p] [--guided] [--timeout 秒]
                                                  以无头方式跑一个工作流并等待完成（--guided 分步确认：每个节点执行前询问是否放行）
  aivideo validate <workflow.json>                校验工作流（节点类型/端口/类型/环路）
  aivideo node list [--q 关键字]                  列出全部节点（内置 + 插件）
  aivideo plugin list                             列出已加载插件
  aivideo plugin install <npm包|本地目录>         安装插件
  aivideo plugin remove <pluginId>                卸载插件
  aivideo workflow list                           列出工作流
  aivideo workflow build <dsl.ts> [-o out.json]   代码 DSL 编译为工作流 JSON
  aivideo workflow import <file.json>             导入工作流
  aivideo providers test [--profile p] [--live]   校验模型提供者配置
  aivideo costs                                   查看成本账本汇总
  aivideo init                                    写入 .env.example / aivideo.config.yaml（如缺失）

字段覆盖示例：--input n1.theme=夏季防晒 --input n1.durationSeconds=20`);
}

/**
 * 功能：命令分发。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function main(): Promise<void> {
  const cwd = process.cwd();
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  if (!command || command === "help" || flags.help) {
    printHelp();
    return;
  }

  if (command === "serve") {
    const here = dirname(fileURLToPath(import.meta.url));
    const serverEntry = resolve(here, "..", "..", "server", "dist", "index.js");
    const env = { ...process.env, ...(flags.port ? { AIVIDEO_SERVER_PORT: String(flags.port) } : {}) };
    const child = spawn(process.execPath, [serverEntry], { stdio: "inherit", env, cwd });
    await new Promise<void>((resolvePromise) => {
      child.on("exit", (code) => {
        process.exitCode = code ?? 0;
        resolvePromise();
      });
    });
    return;
  }

  if (command === "init") {
    loadDotEnv(cwd);
    const config = appConfig(cwd);
    if (!existsSync(join(cwd, "aivideo.config.yaml"))) {
      const { getConfigTemplate, getEnvTemplate } = await import("@aivideo/core");
      writeFileSync(join(cwd, "aivideo.config.yaml"), getConfigTemplate(cwd), "utf8");
      writeFileSync(join(cwd, ".env.example"), getEnvTemplate(cwd), "utf8");
      console.log("已写入 aivideo.config.yaml 与 .env.example");
    } else {
      console.log("配置已存在：aivideo.config.yaml");
    }
    mkdirSync(join(cwd, "data"), { recursive: true });
    void config;
    return;
  }

  const runtime = await loadRuntime(cwd);
  try {
    if (command === "validate") {
      const source = positional[1];
      if (!source) {
        throw new Error("缺少工作流文件路径");
      }
      const workflow = await loadWorkflow(source, runtime);
      const diagnostics = validateWorkflow(workflow, runtime.registry.definitionMap());
      for (const diag of diagnostics) {
        console.log(`${diag.severity === "error" ? "✗" : "⚠"} [${diag.code}] ${diag.message}${diag.nodeId ? ` (node ${diag.nodeId})` : ""}`);
      }
      if (diagnostics.length === 0) {
        console.log(`✓ 工作流校验通过：${workflow.name}（${workflow.nodes.length} 节点，${workflow.edges.length} 连线）`);
      }
      if (diagnostics.some((diag) => diag.severity === "error")) {
        process.exitCode = 1;
      }
      return;
    }

    if (command === "node" && positional[1] === "list") {
      const q = typeof flags.q === "string" ? flags.q.toLowerCase() : "";
      for (const def of runtime.registry.definitions()) {
        const line = `${def.type}  ${def.title}  [${def.category}]${def.flags?.remote ? " $remote" : ""}${def.flags?.isOutput ? " ⇤OUT" : ""}`;
        if (!q || line.toLowerCase().includes(q)) {
          console.log(line);
        }
      }
      return;
    }

    if (command === "plugin") {
      const sub = positional[1];
      if (sub === "list") {
        for (const plugin of runtime.plugins.list()) {
          console.log(`${plugin.manifest.id}@${plugin.manifest.version}  ${plugin.status}  ${plugin.kind}  ${plugin.dir}${plugin.error ? `  (${plugin.error})` : ""}`);
        }
        return;
      }
      if (sub === "install" && positional[2]) {
        const result = await runtime.plugins.install(positional[2]);
        console.log(result.ok ? `已安装插件：${result.pluginId ?? positional[2]}` : `安装失败：${result.error}`);
        if (!result.ok) {
          process.exitCode = 1;
        }
        return;
      }
      if (sub === "remove" && positional[2]) {
        const ok = await runtime.plugins.remove(positional[2]);
        console.log(ok ? "已卸载" : "未找到插件");
        process.exitCode = ok ? 0 : 1;
        return;
      }
      throw new Error("用法：aivideo plugin list | install <source> | remove <id>");
    }

    if (command === "workflow") {
      const sub = positional[1];
      if (sub === "list") {
        for (const item of runtime.workflows.list()) {
          console.log(`${item.id}  ${item.name}  ${item.builtin ? "内置" : "用户"}  ${item.nodeCount} 节点`);
        }
        return;
      }
      if (sub === "build" && positional[2]) {
        const workflow = await loadWorkflow(positional[2], runtime);
        const out = typeof flags.o === "string" ? flags.o : undefined;
        const text = JSON.stringify(workflow, null, 2);
        if (out) {
          writeFileSync(out, text, "utf8");
          console.log(`已写出：${out}`);
        } else {
          console.log(text);
        }
        return;
      }
      if (sub === "import" && positional[2]) {
        const raw = JSON.parse(readFileSync(positional[2]!, "utf8")) as Workflow;
        const saved = runtime.workflows.save(raw);
        console.log(`已导入：${saved?.id}`);
        return;
      }
      throw new Error("用法：aivideo workflow list | build <dsl> [-o out] | import <json>");
    }

    if (command === "providers" && positional[1] === "test") {
      invalidateConfigCache();
      loadDotEnv(cwd);
      const config = appConfig(cwd);
      const results = await testProviders(config, typeof flags.profile === "string" ? flags.profile : undefined, flags.live === true);
      for (const result of results) {
        console.log(`${result.ok ? "✓" : "✗"} ${result.providerId} [${result.capability}] ${result.message}`);
      }
      return;
    }

    if (command === "costs") {
      const total = runtime.db.get<{ total: number }>("SELECT COALESCE(SUM(usd), 0) AS total FROM costs")?.total ?? 0;
      console.log(`累计成本：$${total.toFixed(4)}`);
      for (const row of runtime.db.all<{ provider: string; unit: string; amount: number; usd: number; calls: number }>(
        "SELECT provider, unit, SUM(amount) AS amount, SUM(usd) AS usd, COUNT(*) AS calls FROM costs GROUP BY provider, unit ORDER BY usd DESC"
      )) {
        console.log(`  ${row.provider} [${row.unit}] × ${row.amount}（${row.calls} 次）≈ $${Number(row.usd ?? 0).toFixed(4)}`);
      }
      return;
    }

    if (command === "run") {
      const source = positional[1];
      if (!source) {
        throw new Error("缺少工作流文件或 id");
      }
      const workflow = await loadWorkflow(source, runtime);
      const diagnostics = validateWorkflow(workflow, runtime.registry.definitionMap()).filter((diag) => diag.severity === "error");
      if (diagnostics.length > 0) {
        throw new Error(`工作流校验失败：${diagnostics.map((diag) => diag.message).join("；")}`);
      }
      // --input nodeId.field=value 覆盖节点参数（数字/布尔自动解析）
      const inputs: Record<string, Record<string, unknown>> = {};
      for (let i = 0; i < process.argv.length; i += 1) {
        if (process.argv[i] !== "--input" || !process.argv[i + 1]) {
          continue;
        }
        const pair = process.argv[i + 1]!;
        const [target, rawValue] = splitOnce(pair, "=");
        const [nodeId, field] = splitOnce(target, ".");
        if (!nodeId || !field || rawValue === undefined) {
          throw new Error(`--input 格式应为 nodeId.field=value，收到：${pair}`);
        }
        inputs[nodeId] = { ...(inputs[nodeId] ?? {}), [field]: parseScalar(rawValue) };
      }
      const guided = flags.guided === true;
      if (guided && !process.stdin.isTTY) {
        throw new Error("--guided 需要交互式终端（分步确认要在每个节点执行前人工放行）");
      }
      const row = runtime.runs.createRun({
        workflow,
        ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
        ...(typeof flags.profile === "string" ? { profile: flags.profile } : {}),
        ...(guided ? { guided: true } : {})
      });
      console.log(`运行已创建：${row.id}`);
      const timeoutMs = (Number(flags.timeout) || 1800) * 1000;
      const status = guided
        ? await waitForRunGuided(runtime, row.id, timeoutMs)
        : await waitForRun(runtime, row.id, timeoutMs);
      console.log(`运行结束：${status}`);
      const detail = runtime.runs.getRunDetail(row.id) as {
        executions?: Array<{ nodeId: string; nodeType: string; status: string; error?: string; output?: Record<string, unknown> }>;
        costUsd?: number;
        error?: string;
      };
      for (const exec of detail.executions ?? []) {
        console.log(`  ${exec.status.padEnd(8)} ${exec.nodeId} ${exec.nodeType}${exec.error ? `  ✗ ${exec.error}` : ""}`);
      }
      if (detail.error) {
        console.log(`错误：${detail.error}`);
      }
      if (detail.costUsd) {
        console.log(`成本：$${detail.costUsd.toFixed(4)}`);
      }
      if (status !== "done") {
        process.exitCode = 1;
      }
      return;
    }

    if (command === "chat") {
      const prompt = positional.slice(1).join(" ").trim();
      if (!prompt) {
        throw new Error('缺少需求描述，例如：./aivideo chat "给防晒喷雾做条 15 秒抖音视频" [--run]');
      }
      const { ChatService } = (await import("@aivideo/server/chat")) as { ChatService: typeof import("@aivideo/server/chat").ChatService };
      const chat = new ChatService(runtime);
      const session = chat.createSession();
      console.log(`会话已创建：${session.id}`);
      console.log("正在编排工作流…（通常 5–20 秒）");
      const turn = await chat.sendMessage(session.id, prompt);
      console.log(`\n${turn.reply}`);
      if (turn.action === "clarify" || turn.question) {
        console.log(`\n追问：${turn.question ?? ""}`);
        return;
      }
      if (turn.workflow) {
        const estimate = turn.proposal;
        console.log(`\n提案：${turn.workflow.name ?? "未命名"}（${estimate?.total ?? turn.workflow.nodes.length} 节点 / ${turn.workflow.edges.length} 连线）`);
        if (estimate) {
          console.log(`  复用预估：${estimate.unchanged}/${estimate.total} 可复用，重跑 ${estimate.rerun} 个`);
          for (const item of estimate.rerunRemote) {
            console.log(`  付费节点：${item.title}（${item.type}）`);
          }
        }
        if (turn.action === "patch") {
          console.log(`  （增量修改：未改动节点将命中缓存）`);
        }
        if (flags.run === true) {
          const accepted = chat.accept(session.id, { run: true });
          console.log(`\n已放行并保存：${accepted.workflowId}`);
          if (accepted.runId) {
            const timeoutMs = (Number(flags.timeout) || 1800) * 1000;
            console.log(`运行已创建：${accepted.runId}`);
            const status = await waitForRun(runtime, accepted.runId, timeoutMs);
            console.log(`运行结束：${status}`);
            const detail = runtime.runs.getRunDetail(accepted.runId) as {
              executions?: Array<{ nodeId: string; nodeType: string; status: string; error?: string }>;
              costUsd?: number;
              error?: string;
            };
            for (const exec of detail.executions ?? []) {
              console.log(`  ${exec.status.padEnd(8)} ${exec.nodeId} ${exec.nodeType}${exec.error ? `  ✗ ${exec.error}` : ""}`);
            }
            if (detail.costUsd) {
              console.log(`成本：$${detail.costUsd.toFixed(4)}`);
            }
            if (status !== "done") {
              process.exitCode = 1;
            }
          }
        } else {
          console.log("\n未放行（加 --run 直接保存并执行，或在工作台「聊天」页查看提案）");
        }
      } else {
        process.exitCode = 1;
      }
      return;
    }

    throw new Error(`未知命令：${command}`);
  } finally {
    await runtime.close();
  }
}

/**
 * 功能：把字符串按首个分隔符切两段。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function splitOnce(value: string, separator: string): [string, string | undefined] {
  const index = value.indexOf(separator);
  if (index < 0) {
    return [value, undefined];
  }
  return [value.slice(0, index), value.slice(index + separator.length)];
}

/**
 * 功能：把 --input 的字符串值解析为数字/布尔/JSON，否则保持字符串。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
function parseScalar(raw: string): unknown {
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  if (raw !== "" && !Number.isNaN(Number(raw)) && /^-?\d+(\.\d+)?$/.test(raw)) {
    return Number(raw);
  }
  if ((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

/**
 * 功能：轮询等待 run 到达终态（done/failed/cancelled）或超时。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
async function waitForRun(runtime: Runtime, runId: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = runtime.runs.getRunRow(runId);
    if (!row) {
      throw new Error(`运行记录消失：${runId}`);
    }
    if (["done", "failed", "cancelled"].includes(row.status)) {
      return row.status;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  }
  return "timeout";
}

/**
 * 功能：分步确认模式下的等待：轮询 run 状态，遇到 waiting（有节点等待人工确认）时在终端询问放行/拒绝并调用 confirmRun，直到终态或超时。
 * @author zhangbaohong  @date 2026-12-29  @see https://github.com/1241751430/AIVideo.git
 */
async function waitForRunGuided(runtime: Runtime, runId: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (Date.now() < deadline) {
      const row = runtime.runs.getRunRow(runId);
      if (!row) {
        throw new Error(`运行记录消失：${runId}`);
      }
      if (["done", "failed", "cancelled"].includes(row.status)) {
        return row.status;
      }
      if (row.status === "waiting") {
        const nodeId = runtime.runs.pendingReviewNode(runId);
        if (nodeId) {
          const answer = (await rl.question(`节点 ${nodeId} 等待确认，放行？[Y/n] `)).trim().toLowerCase();
          const approved = answer === "" || answer === "y" || answer === "yes";
          const ok = runtime.runs.confirmRun(runId, approved);
          console.log(ok ? (approved ? `已放行：${nodeId}` : `已拒绝：${nodeId}`) : `确认失败：${nodeId} 已不在等待状态`);
        }
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    }
    return "timeout";
  } finally {
    rl.close();
  }
}

void main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
