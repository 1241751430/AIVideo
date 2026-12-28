/**
 * @file artifacts.ts
 * @author zhangbaohong
 * @date 2026-12-28
 * @description 内容寻址产物存储（CAS）：文件按 sha256 落 data/cas/<前两位>/<sha256>，元数据登记进 SQLite；实现图内核的 ArtifactStore。
 * @see https://github.com/1241751430/AIVideo.git
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactRef, ArtifactStore } from "@aivideo/graph";
import type { Db } from "./db.js";

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".srt": "text/plain",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json"
};

/**
 * 功能：按扩展名猜 mime（未知回退 application/octet-stream）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function guessMime(path: string): string {
  const dot = path.lastIndexOf(".");
  if (dot < 0) {
    return "application/octet-stream";
  }
  return MIME_BY_EXT[path.slice(dot).toLowerCase()] ?? "application/octet-stream";
}

/**
 * 功能：按 mime 猜默认扩展名（用于 materialize 文件名）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function defaultExtension(mime: string): string {
  const entry = Object.entries(MIME_BY_EXT).find(([, value]) => value === mime);
  return entry ? entry[0] : ".bin";
}

/**
 * 功能：按 mime 推断产物 kind（image/video/audio/text/json/file）。
 * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
 */
export function kindForMime(mime: string): NonNullable<ArtifactRef["kind"]> {
  if (mime.startsWith("image/")) {
    return "image";
  }
  if (mime.startsWith("video/")) {
    return "video";
  }
  if (mime.startsWith("audio/")) {
    return "audio";
  }
  if (mime === "application/json") {
    return "json";
  }
  if (mime.startsWith("text/")) {
    return "text";
  }
  return "file";
}

/** CAS 产物存储：文件在 data/cas，元数据在 SQLite artifacts 表。 */
export class CasStore implements ArtifactStore {
  /**
   * 功能：构造存储：记录 CAS 根目录与数据库句柄。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  constructor(
    readonly casRoot: string,
    private readonly db: Db
  ) {
    mkdirSync(casRoot, { recursive: true });
  }

  /**
   * 功能：把本地文件吸入 CAS（sha256 去重，已存在则复用）并登记元数据。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async putFile(path: string, meta: Partial<ArtifactRef> = {}): Promise<ArtifactRef> {
    if (!existsSync(path)) {
      throw new Error(`待存产物不存在：${path}`);
    }
    const buffer = readFileSync(path);
    return this.putBuffer(buffer, { name: meta.name ?? path.slice(path.lastIndexOf("/") + 1), ...meta });
  }

  /**
   * 功能：把字节吸入 CAS：按 sha256 落盘（tmp + rename），已存在则跳过拷贝，元数据 upsert。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async putBuffer(buffer: Buffer, meta: Partial<ArtifactRef> = {}): Promise<ArtifactRef> {
    const digest = createHash("sha256").update(buffer).digest("hex");
    const target = this.blobPath(digest);
    if (!existsSync(target)) {
      mkdirSync(join(this.casRoot, digest.slice(0, 2)), { recursive: true });
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, buffer);
      renameSync(tmp, target);
    }
    const existing = this.db.get<{ id: string }>("SELECT id FROM artifacts WHERE id = ?", digest);
    const mime = meta.mime ?? guessMime(meta.name ?? "");
    const kind = meta.kind ?? kindForMime(mime);
    if (!existing) {
      this.db.run(
        "INSERT INTO artifacts (id, sha256, mime, size, kind, name, meta_json, provenance_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        digest,
        digest,
        mime,
        buffer.length,
        kind,
        meta.name ?? null,
        meta.meta ? JSON.stringify(meta.meta) : null,
        meta.provenance ? JSON.stringify(meta.provenance) : null,
        new Date().toISOString()
      );
    }
    return this.metaToRef(digest, mime, buffer.length, kind, meta.name, meta.meta, meta.provenance);
  }

  /**
   * 功能：把 JSON 值序列化后存为产物（application/json）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async putJson(value: unknown, meta: Partial<ArtifactRef> = {}): Promise<ArtifactRef> {
    const buffer = Buffer.from(JSON.stringify(value, null, 2), "utf8");
    return this.putBuffer(buffer, { mime: "application/json", kind: "json", ...meta });
  }

  /**
   * 功能：把产物物化到目标目录；若已存在同名文件且内容一致则直接复用路径。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async materialize(ref: ArtifactRef, destDir: string, filename?: string): Promise<string> {
    mkdirSync(destDir, { recursive: true });
    const record = this.getRecord(ref.id);
    const name = filename ?? ref.name ?? `${ref.id.slice(0, 12)}${defaultExtension(ref.mime)}`;
    const dest = join(destDir, name);
    if (existsSync(dest)) {
      const same = statSync(dest).size === (record?.size ?? ref.size);
      if (same) {
        return dest;
      }
    }
    copyFileSync(this.blobPath(ref.id), dest);
    return dest;
  }

  /**
   * 功能：读取 JSON 产物内容。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async readJson<T = unknown>(ref: ArtifactRef): Promise<T> {
    const buffer = await this.readBuffer(ref);
    return JSON.parse(buffer.toString("utf8")) as T;
  }

  /**
   * 功能：读取产物原始字节。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  async readBuffer(ref: ArtifactRef): Promise<Buffer> {
    return readFileSync(this.blobPath(ref.id));
  }

  /**
   * 功能：产物在 CAS 中的绝对路径。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  blobPath(id: string): string {
    return join(this.casRoot, id.slice(0, 2), id);
  }

  /**
   * 功能：按产物 id 查元数据记录（含 mime/size/kind/name/meta/provenance）。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  getRecord(id: string): ArtifactRef | null {
    const row = this.db.get<{
      id: string;
      mime: string;
      size: number;
      kind: string | null;
      name: string | null;
      meta_json: string | null;
      provenance_json: string | null;
      created_at: string;
    }>("SELECT id, mime, size, kind, name, meta_json, provenance_json, created_at FROM artifacts WHERE id = ?", id);
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      mime: row.mime,
      size: row.size,
      ...(row.kind ? { kind: row.kind as ArtifactRef["kind"] } : {}),
      ...(row.name ? { name: row.name } : {}),
      ...(row.meta_json ? { meta: JSON.parse(row.meta_json) as Record<string, unknown> } : {}),
      ...(row.provenance_json ? { provenance: JSON.parse(row.provenance_json) as Record<string, unknown> } : {})
    };
  }

  /**
   * 功能：组装返回给节点的 ArtifactRef。
   * @author zhangbaohong  @date 2026-12-28  @see https://github.com/1241751430/AIVideo.git
   */
  private metaToRef(
    id: string,
    mime: string,
    size: number,
    kind: ArtifactRef["kind"],
    name?: string,
    meta?: Record<string, unknown>,
    provenance?: Record<string, unknown>
  ): ArtifactRef {
    return { id, mime, size, ...(kind ? { kind } : {}), ...(name ? { name } : {}), ...(meta ? { meta } : {}), ...(provenance ? { provenance } : {}) };
  }
}
