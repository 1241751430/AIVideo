/**
 * @file registry.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 节点注册表：合并内置节点（@aivideo/plugins-core）与插件节点（PluginHost），提供定义查询与执行器解析。
 * @see https://github.com/1241751430/AIVideo.git
 */
import type { NodeDefinition, NodeExecutor } from "@aivideo/graph";
import { builtinNodes } from "@aivideo/plugins-core";
import type { PluginHost } from "@aivideo/plugin-host";

/** 节点注册表：内置 + 插件的统一视图。 */
export class NodeRegistry {
  private readonly builtinDefs = new Map<string, NodeDefinition>();
  private readonly builtinExecutors = new Map<string, NodeExecutor>();

  /**
   * 功能：注册全部内置节点（模块加载时一次）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  constructor(private readonly host: PluginHost) {
    for (const nodeModule of builtinNodes) {
      this.builtinDefs.set(nodeModule.definition.type, nodeModule.definition);
      this.builtinExecutors.set(nodeModule.definition.type, nodeModule.execute);
    }
  }

  /**
   * 功能：全部节点定义（内置在前，插件在后；同名时内置优先）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  definitions(): NodeDefinition[] {
    const merged = new Map<string, NodeDefinition>();
    for (const def of this.builtinDefs.values()) {
      merged.set(def.type, def);
    }
    for (const def of this.host.nodeDefinitions()) {
      if (!merged.has(def.type)) {
        merged.set(def.type, def);
      }
    }
    return [...merged.values()];
  }

  /**
   * 功能：定义映射（校验器/执行器用）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  definitionMap(): Map<string, NodeDefinition> {
    return new Map(this.definitions().map((def) => [def.type, def]));
  }

  /**
   * 功能：按类型取定义。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  get(type: string): NodeDefinition | undefined {
    return this.builtinDefs.get(type) ?? this.host.nodeDefinitions().find((def) => def.type === type);
  }

  /**
   * 功能：按类型取执行器：内置优先，其次插件宿主。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  executor(type: string): NodeExecutor | undefined {
    return this.builtinExecutors.get(type) ?? this.host.executorFor(type);
  }
}
