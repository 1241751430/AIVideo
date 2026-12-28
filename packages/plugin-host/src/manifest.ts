/**
 * @file manifest.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 插件清单（aivideo.plugin.json）读取、semver 范围校验与插件目录发现。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { NodeDefinition } from "@aivideo/graph";

export const PLUGIN_MANIFEST_FILE = "aivideo.plugin.json";
export const HOST_VERSION = "0.2.0";

export interface PluginProviderDeclaration {
  type: string;
  capability: "text" | "image" | "video" | "speech" | "music" | "vision";
  entry?: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  engines?: { aivideo?: string };
  ts?: string;
  python?: { module: string; requirements?: string };
  providers?: PluginProviderDeclaration[];
  nodes?: NodeDefinition[];
  workflows?: string[];
  description?: string;
}

/** 发现到的插件：清单 + 所在目录 + 来源类型。 */
export interface DiscoveredPlugin {
  manifest: PluginManifest;
  dir: string;
  kind: "local" | "npm";
}

/**
 * 功能：解析简易 semver 比较（x.y.z），返回负数/0/正数。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((part) => Number(part) || 0);
  const pb = b.split(".").map((part) => Number(part) || 0);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

/**
 * 功能：判断宿主版本是否满足插件声明的 engines.aivideo 范围（支持 >=、>、<=、<、= 与 ^ / ~ 前缀）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function satisfiesEngine(range: string | undefined, host: string = HOST_VERSION): boolean {
  if (!range || !range.trim()) {
    return true;
  }
  return range.split("||").some((clause) => {
    const trimmed = clause.trim();
    if (!trimmed) {
      return false;
    }
    const match = trimmed.match(/^(>=|>|<=|<|=|\^|~)?\s*v?(\d+\.\d+\.\d+)$/);
    if (!match) {
      return true;
    }
    const op = match[1] ?? ">=";
    const target = match[2]!;
    const cmp = compareSemver(host, target);
    switch (op) {
      case ">=":
        return cmp >= 0;
      case ">":
        return cmp > 0;
      case "<=":
        return cmp <= 0;
      case "<":
        return cmp < 0;
      case "=":
        return cmp === 0;
      case "^": {
        const major = target.split(".")[0];
        return cmp >= 0 && host.split(".")[0] === major;
      }
      case "~": {
        const [major, minor] = target.split(".");
        return cmp >= 0 && host.split(".")[0] === major && host.split(".")[1] === minor;
      }
      default:
        return true;
    }
  });
}

/**
 * 功能：读取一个插件目录的清单；缺失或非法时返回 null。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function readPluginManifest(dir: string): PluginManifest | null {
  const file = join(dir, PLUGIN_MANIFEST_FILE);
  if (!existsSync(file)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as PluginManifest;
    if (!parsed || typeof parsed.id !== "string" || typeof parsed.name !== "string") {
      return null;
    }
    return { ...parsed, version: parsed.version ?? "0.0.0" };
  } catch {
    return null;
  }
}

/**
 * 功能：扫描插件根目录：`<root>/<dir>`（本地目录）与 `<root>/node_modules/<pkg>`（npm 包）中所有带清单的插件。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function discoverPlugins(pluginsRoot: string): DiscoveredPlugin[] {
  const found: DiscoveredPlugin[] = [];
  if (!existsSync(pluginsRoot)) {
    return found;
  }
  const scan = (dir: string, kind: DiscoveredPlugin["kind"]): void => {
    if (!existsSync(dir)) {
      return;
    }
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".") || name === "node_modules") {
        continue;
      }
      const full = join(dir, name);
      try {
        if (!statSync(full).isDirectory()) {
          continue;
        }
      } catch {
        continue;
      }
      const manifest = readPluginManifest(full);
      if (manifest) {
        found.push({ manifest, dir: resolve(full), kind });
      } else if (kind === "npm" && name.startsWith("@")) {
        // scoped 包：@scope/pkg
        for (const scoped of readdirSync(full)) {
          const scopedDir = join(full, scoped);
          const scopedManifest = readPluginManifest(scopedDir);
          if (scopedManifest) {
            found.push({ manifest: scopedManifest, dir: resolve(scopedDir), kind });
          }
        }
      }
    }
  };
  scan(pluginsRoot, "local");
  scan(join(pluginsRoot, "node_modules"), "npm");
  return found;
}
