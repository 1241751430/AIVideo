# AIVideo — a node-graph, open-plugin video creation platform

[English](./README.md) | [简体中文](./README.zh-CN.md)

AIVideo is a local-first, open-source plugin platform. It turns "copy → storyboard → assets → voice → render → QC → delivery" into one **typed node graph** you arrange on a canvas, freeze into workflow JSON or a code DSL, and extend with any TS or Python node and any model.

It is not another fixed four-stage pipeline. Orchestration belongs to the user, capabilities belong to plugins, models belong to providers — the core only validates, schedules, caches and emits events.

Full architecture: [`docs/aivideo-platform-design.md`](./docs/aivideo-platform-design.md) (Chinese).

---

## 30-second start

```bash
# 1. Clone, then start the workbench (Docker if available, host otherwise)
./aivideo serve
# open http://127.0.0.1:8787

# 2. Or run the built-in "one-click" workflow headless, overriding brief fields
./aivideo run workflows/one-click.json --input brief.theme="summer sunscreen spray" --input brief.durationSeconds=20
```

On first run the launcher:

- creates `.env` from `.env.example` when missing (API keys can also go in the Settings page — written to `data/secrets.env`, mode 0600)
- builds the Docker image when Docker is available (`docker compose build`), otherwise runs `pnpm install && pnpm build` once
- initialises the SQLite database, the content-addressed store (CAS) and the plugin directory under `./data`

Remote models are selected automatically from whichever API keys are configured: with `ARK_API_KEY` you get Volcengine (default video model `doubao-seedance-2-0-pro`, text model `doubao-seed-2-0-pro-260215`); `OPENAI_API_KEY` / `DASHSCOPE_API_KEY` switch providers; with no keys you get local rule-based copy and title-card assets, stated plainly rather than pretending a model ran.

"One-click" really spends remote quota (copy / images / video / speech). Test connectivity on the Settings page and set a monthly budget gate first (0 means unlimited). To produce only copy, storyboard and captions without spending, run the built-in `workflows/script-only.json`.

---

## Requirements

**Recommended: Docker + Docker Compose** (no host Node / Python / ffmpeg needed). The `./aivideo` launcher prefers Docker; force either path with `AIVIDEO_MODE=docker|host`.

Host-level: **Node.js 22.13+** (the server uses built-in `node:sqlite`) · pnpm 10+ · Python 3.10+ (Python plugin bridge and `workers/media/render.py`) · ffmpeg / ffprobe (rendering and media QC)

Without ffmpeg the script, storyboard and caption nodes still work; the render node fails loudly with `ffmpeg is required but not found in PATH` instead of silently skipping.

---

## Architecture

```
apps/web (React 19 + Vite 8 + @xyflow/react)
   │ REST + SSE
apps/server (Hono)
   ├── routes   /api/healthz /nodes /workflows /runs /artifacts /uploads /plugins /providers /settings /costs
   ├── RunService  ──►  SQLite  data/db.sqlite (node:sqlite, WAL)
   ├── CasStore    ──►  CAS     data/cas/<first two hex>/<sha256>
   └── @aivideo/plugin-host
         ├─ TS plugins: in-process ESM import
         └─ Python plugins: long-lived child process, NDJSON JSON-RPC over stdio
@aivideo/graph         graph kernel: port types, validation, topological scheduling, CAS cache, run events (no I/O)
@aivideo/node-sdk      node/plugin definition helpers, code DSL, single-node runner
@aivideo/plugins-core  16 built-in nodes
@aivideo/providers     model adapters: text / image / video / speech / music / vision
@aivideo/core          deterministic primitives: brief, skills, prompt, narration stitching, render manifest…
apps/cli               aivideo command line
sdk/python/aivideo_nodes  Python node SDK (stdlib only)
plugins/examples/      one TS and one Python example plugin
workflows/             built-in workflow templates
```

Runtime directory `data/` (gitignored):

| Path | Purpose |
|---|---|
| `data/db.sqlite` | runs / node_executions / run_events / artifacts / cache / workflows / plugins / costs / settings |
| `data/cas/` | content-addressed artifacts (images, video, audio, JSON, uploads), deduplicated by sha256 |
| `data/plugins/` | installed plugins (local copies + npm `node_modules/` + `.venvs/`) |
| `data/work/` | per-run temporary work dirs, removed as soon as a run finishes |
| `data/remote-tasks/` | remote video task journal (fingerprint → taskId) so a restart resumes paid shots instead of re-ordering them |
| `data/secrets.env` | keys saved from the Settings page (0600) |

---

## Core concepts

### Workflow JSON (`schemaVersion: 1`)

```json
{
  "schemaVersion": 1,
  "id": "builtin.one-click",
  "name": "One-click video",
  "nodes": [
    { "id": "brief", "type": "core.input.brief", "values": { "theme": "summer sunscreen spray", "durationSeconds": 30 }, "position": { "x": 0, "y": 0 } }
  ],
  "edges": [
    { "id": "e1", "from": { "node": "brief", "port": "brief" }, "to": { "node": "script", "port": "brief" } }
  ],
  "groups": [{ "id": "g1", "title": "Script", "nodeIds": ["brief", "script"] }]
}
```

- `values` are literal parameters for unconnected input ports (ComfyUI's widgets); edges win over values.
- `position` / `groups` are editor-only; the executor ignores them.
- An unknown node type is a **validation diagnostic**, not a crash: the editor shows a missing-plugin placeholder.
- Exported JSON is self-contained (nodes, edges, values, layout) — send it to someone and they can import and run it (with the required plugins installed).

### Port types

- Base: `text` `number` `boolean` `json` `any`
- Media: `image` `video` `audio` (runtime values are CAS refs `ArtifactRef { id, sha256, mime, size, kind, meta }`)
- Domain: `brief` `script` `storyboard` `shot` `shot[]` `captions` `manifest` `skill` `license` `deliverable`
- Compatibility: identical types, `any` wildcards, `T[]` only to `T[]`; `image`/`video`/`audio` do not interchange.

### Node definition

```ts
interface NodeDefinition {
  type: string;            // namespace.name, e.g. core.script.generate
  title: string;
  category: string;        // Input / Script / Assets / Audio / Post / Review / Delivery / Plugin
  version: string;         // part of the cache key
  inputs: Array<{ name: string; type: PortType; required?: boolean; default?: unknown; widget?: WidgetSpec }>;
  outputs: Array<{ name: string; type: PortType }>;
  flags?: { remote?: boolean; cache?: boolean; review?: boolean; isOutput?: boolean };
}
```

- `remote`: leaves the machine / costs money; passes the budget gate before running and records a cost entry after.
- `cache: false`: opt out of caching.
- `isOutput`: default run target (running without a target executes the ancestor closure of every output node).

### Validation and execution

- Validation: missing required inputs, unknown / misdirected / incompatible ports, cycles, widget constraints (number ranges, select options, required text).
- Scheduling: dependency counting with a ready queue, in-graph concurrency 4 by default (`AIVIDEO_GRAPH_CONCURRENCY`); the server runs 1 run concurrently by default (configurable in Settings).
- Cache key: `sha256( nodeType@version | stableStringify(values) | input fingerprints | remote profile environment )`. Hits are marked `cached`, skip the executor, and cost nothing; changing one parameter reruns only the affected subgraph.
- Events: `run.started / node.started / node.progress / node.log / node.review / node.finished / node.failed / node.skipped / run.finished / run.failed / run.cancelled`, persisted and available over SSE with `Last-Event-ID` replay.

---

## Built-in nodes

| Node | Inputs → outputs | Notes |
|---|---|---|
| `core.input.brief` | params → `brief` | source of the quick-create form |
| `core.skill.select` | `brief` → `skill` | reuses existing skill selection |
| `core.script.generate` | `brief, skill` → `script` | remote text model, falls back to local rules and says so |
| `core.storyboard.build` | `brief, script, skill` → `storyboard` | storyboard rules + character appearance stitching |
| `core.image.generate` | `storyboard, refs?` → `image[]` | per-shot image generation (reference images supported) |
| `core.video.generate` | `storyboard, image[]?` → `video[]` | per-shot video: native audio (`audio: native`), reference-image characters, first/last frames |
| `core.audio.tts` | `storyboard, script` → `audio` (shotId map) | per-shot, per-character voices; multi-line stitching |
| `core.timeline.align` | `storyboard, audio` → `storyboard` | rewrites shot durations from **measured** TTS length — fixes the old truncated-narration problem |
| `core.captions.build` | `storyboard` → `captions` | SRT from aligned durations |
| `core.bgm.pick` | `bgmStyle, duration` → `audio?` | picks a track from `assets/bgm-library/`; no track means no music, stated |
| `core.render.video` | `storyboard, media, audio, captions, manifest` → `video` | calls `workers/media/render.py` (ffmpeg) |
| `core.media.qc` | `video` → `qc` + passthrough `video` | ffmpeg black / silence / duration probes; warnings only |
| `core.judge.vlm` | `image[] / video` → `scores` | vision-model scoring; explicitly skipped when no vision provider |
| `core.moderation.check` | `text` → `moderation` | wordlist moderation |
| `core.deliver.package` | `script, storyboard, video, qc` → `deliverable` | provenance, AIGC label, script.md, source table |
| `core.output.video` | `video` → `video` | output node (`isOutput`); preview/download here |

Templates: `workflows/one-click.json` (16 nodes, 38 edges, 4 groups) and `workflows/script-only.json` (5 nodes, no media, no render, zero remote cost).

---

## Code DSL

```ts
import { workflow } from "@aivideo/node-sdk/dsl";

export default workflow("Quick captions", (w) => {
  const brief = w.add("core.input.brief", { theme: "new coffee", durationSeconds: 15 });
  const skill = w.add("core.skill.select", {}, { brief: brief.out("brief") });
  const script = w.add("core.script.generate", {}, { brief: brief.out("brief"), skill: skill.out("skill") });
  const board = w.add("core.storyboard.build", {}, { brief: brief.out("brief"), script: script.out("script") });
  const captions = w.add("core.captions.build", {}, { board: board.out("storyboard") });
  return { captions: captions.out("captions") };
}, "user.captions-quick");
```

`toJSON()` is 1:1 with workflow JSON. Compile with:

```bash
./aivideo workflow build my-workflow.ts -o my-workflow.json
./aivideo validate my-workflow.json
```

---

## Plugins

A plugin is a directory or npm package with `aivideo.plugin.json` at its root:

```json
{
  "id": "example.echo-py",
  "name": "Example Python nodes",
  "version": "1.0.0",
  "engines": { "aivideo": ">=0.2.0" },
  "ts": "src/index.js",
  "python": { "module": "aivideo_plugin_echo", "requirements": "requirements.txt" }
}
```

```bash
./aivideo plugin list
./aivideo plugin install ./plugins/examples/echo-ts     # local dir: copied into data/plugins/
./aivideo plugin install ./plugins/examples/echo-py
./aivideo plugin install some-npm-plugin                # npm: --ignore-scripts --prefix data/plugins
./aivideo plugin remove example.echo-ts
./aivideo node list                                     # built-ins + plugin nodes
```

The Plugins page can also install from a source, enable/disable (persisted in `settings.disabledPlugins`), reload and remove. Python plugin bridges stay alive; reload picks up edits without restarting the server.

Plugins may also declare model providers (`providers` in the manifest or `register(api).registerProvider()`, with the factory module exporting `default (id, config) => provider` or `createProvider`) and workflow templates (`workflows`, e.g. `["workflows/*.json"]`). Both follow the plugin's lifecycle: providers are registered in the `@aivideo/providers` registries and recycled when the plugin is disabled/removed; plugin workflows are stored with `plugin_id` and appear or disappear with the plugin.

**TS plugin** (`plugins/examples/echo-ts`):

```js
export const nodes = [{
  definition: {
    type: "example.echo_ts", title: "Echo", category: "Example", version: "1.0.0",
    inputs: [{ name: "text", type: "text", required: true }],
    outputs: [{ name: "out", type: "text" }, { name: "length", type: "number" }]
  },
  async execute({ inputs }) { return { out: `=> ${inputs.text}`, length: String(inputs.text ?? "").length }; }
}];
export default { nodes };
```

Use `defineNode` / `definePlugin` from `@aivideo/node-sdk` for typing; `runNode(node, { values })` runs one node offline.

**Python plugin** (`plugins/examples/echo-py`, stdlib only):

```python
from aivideo_nodes import node, ok

@node(
    "example.python_echo", title="Reverse", category="Example",
    inputs={"text": {"type": "text", "required": True}},
    outputs={"reversed": {"type": "text"}, "length": {"type": "number"}},
)
def reverse_text(inputs, values, context):
    context.progress(0.5)
    context.log("python echo node running")
    text = str(inputs.get("text", ""))
    return ok(reversed=text[::-1], length=len(text))
```

Bridge protocol (NDJSON over stdio, `PROTOCOL_VERSION = 1`): host → plugin `initialize / execute / cancel / shutdown`; plugin → host `progress / log / result / error`. Media is exchanged as files: input `ArtifactRef`s are materialised into the work dir, outputs `{path, mime}` are ingested back into CAS; structured values travel inline as JSON. Plugins with `requirements.txt` get a private venv at `data/plugins/.venvs/<pluginId>/`.

> **Trust boundary**: installing a plugin runs third-party code (same as ComfyUI custom_nodes). There is no sandbox — install only what you trust.

---

## Command line

| Command | Description |
|---|---|
| `./aivideo serve [--port 8787]` | start the workbench (browser + REST API + SSE) |
| `./aivideo chat "request" [--run] [--timeout sec]` | chat orchestration: the agent assembles a workflow and prints a proposal (reuse estimate + paid nodes); `--run` accepts it and executes to completion |
| `./aivideo run <workflow.json\|id> [--input n.field=val] [--profile p] [--guided] [--timeout sec]` | run headless and wait; `--input` accepts `brief.theme=...`, `brief.durationSeconds=20`, `flag=true`; `--guided` pauses before each node and asks allow/reject in the terminal |
| `./aivideo validate <workflow.json>` | validate types / ports / cycles / widget constraints |
| `./aivideo node list [--q keyword]` | list all nodes (`$remote` = may call a remote model, `⇤OUT` = output node) |
| `./aivideo plugin list\|install <source>\|remove <id>` | plugin management |
| `./aivideo workflow list\|import <json>\|build <dsl.ts> [-o out.json]` | workflow management |
| `./aivideo providers test [--profile p] [--live]` | check provider config; `--live` makes a real call |
| `./aivideo costs` | cost ledger totals and per-provider breakdown |
| `./aivideo init` | write `aivideo.config.yaml` / `.env.example` when missing |
| `./aivideo help` | all subcommands with examples |

The `./aivideo` script is a thin wrapper: it creates `.env`, builds on demand and picks Docker or host via `AIVIDEO_MODE`.

---

## Workbench

After `./aivideo serve`, open `http://127.0.0.1:8787` — no login (see Boundaries):

- **Workflow library**: template cards plus user workflows; create, import, delete, run.
- **Chat** (hash route `#/chat`): conversational entry — describe the video you want; the agent assembles a workflow and presents it as a proposal card (node/edge counts, cache-reuse estimate, paid re-run list); nothing persists until you accept via "save & run / save / open in editor", and the accepted state is persisted server-side. The orchestrator model comes from the profile's `orchestrator` key (falls back to `text`; local rule-based fallback is explicitly blocked with a config hint). See `docs/agent-orchestrator-design.md`.
- **Canvas editor** (`#/editor/<id>`): `@xyflow/react` canvas, node palette on the left (categories + search), custom nodes (colour-coded typed ports, inline widgets, media thumbnails, status badges), inspector on the right (values, description, outputs/preview). Validate, save, save-as (built-in and plugin templates are never overwritten — saving forks a copy), import/export JSON, the quick-create form (derived from the `core.input.brief` node; its `images` field is a reference-image upload widget), "run to this node" (executes only the selection and its ancestors), "step confirm" (pauses before each node, allow/reject in the run panel), cancel; a bottom run panel shows node status, progress and logs live (SSE with reconnect backfill).
- **Runs** (`#/runs/<id>`): history on the left, per-node timeline on the right (cache hits, cost, errors, artifact lightbox/download, live log); runs in step-confirm mode show "waiting for review" with allow/reject buttons.
- **Plugins** (`#/plugins`): install, enable/disable, reload, remove; each plugin lists its nodes.
- **Settings** (`#/settings`): provider per capability for the active profile, key entry (written to `data/secrets.env`), connectivity tests, run concurrency, monthly budget gate, cost summary.
- A health light in the header polls `/api/healthz`.

---

## Providers and configuration

`aivideo.config.yaml` declares `providers` and `profiles`; each capability (`text / image / video / speech / music / vision`) maps to one provider per profile, and `defaults.profile` names the default (auto-inferred from available API keys when unset).

- Built in: `local-rule-text`, `local-say` (macOS `say`), `noop-image`, `noop-video`, `local-library-music` (reads `assets/bgm-library/`, says so when empty); remote OpenAI-compatible text/image/vision (OpenAI, DashScope, Volcengine), Volcengine Seedance video and Ark TTS.
- `vision` powers `core.judge.vlm`; `openai-vision` and `volcengine-vision` ship in the default config.
- Video requests support `audio: "native"` (Seedance 2.0 native audio), reference-image characters (`reference_image`, up to 9), and explicit first/last frames.
- Nodes that call a remote model and can cost money are flagged `remote` and pass the budget gate first (`settings.budgetUsd`, month-to-date, `<=0` unlimited); providers return `usage`, and the ledger converts it to USD when `pricing.perUnitUsd` is configured (otherwise it records usage at `$0`).

Environment variables are in [`.env.example`](./.env.example): `OPENAI_API_KEY / OPENAI_MODEL / OPENAI_IMAGE_MODEL / OPENAI_VISION_MODEL`, `DASHSCOPE_*`, `ARK_API_KEY / ARK_MODEL / ARK_IMAGE_MODEL / ARK_VIDEO_MODEL / ARK_VISION_MODEL`, `ARK_TTS_APP_ID / ARK_TTS_ACCESS_KEY / ARK_TTS_VOICE`.

BGM library: drop tracks into `assets/bgm-library/` (the directory and its README are tracked, the audio itself is not).

---

## Quality / compliance / cost

- `core.media.qc`: ffmpeg `blackdetect` / `silencedetect` + duration, emitted as structured `qc` diagnostics (warnings only).
- `core.judge.vlm`: frame sampling + vision scoring; logged as skipped when no vision provider is configured, never silently passed.
- `core.moderation.check`: text moderation.
- `core.deliver.package`: enforces source attribution and writes `deliverable.json` (AIGC label, source table, `script.md`).
- Audit chain: `runs → node_executions → artifacts(provenance) → costs`.

---

## API summary

`GET /api/healthz` · `GET /api/nodes[/:type]` · `GET|POST /api/workflows`, `GET|PUT|DELETE /api/workflows/:id`, `POST /api/workflows/validate|import`, `GET /api/workflows/:id/export` · `GET|POST /api/runs` (body may carry `guided: true`), `GET /api/runs/:id`, `GET /api/runs/:id/events` (SSE), `POST /api/runs/:id/cancel|retry|confirm`, `DELETE /api/runs/:id` · `GET /api/artifacts/:id[/content]` (Range streaming), `POST /api/uploads` · `GET /api/plugins`, `POST /api/plugins/install`, `POST /api/plugins/:id/reload|toggle`, `DELETE /api/plugins/:id` · `GET /api/providers`, `POST /api/providers/test|secrets` · `GET|PUT /api/settings` · `GET /api/costs` · `GET|POST /api/chat/sessions`, `GET /api/chat/sessions/:id`, `POST /api/chat/sessions/:id/messages` (chat orchestration: the agent assembles workflows, proposals require explicit accept), `POST /api/chat/sessions/:id/accept`, `DELETE /api/chat/sessions/:id`

> Chat orchestration (agent layer) design and protocol: [`docs/agent-orchestrator-design.md`](./docs/agent-orchestrator-design.md) — the orchestrator model comes from the profile's `orchestrator` key (falls back to `text`), outputs a full workflow JSON through a validation guard, and proposals are force-prefixed `user.chat.*` before persisting.

---

## Development

```bash
pnpm install
pnpm build                          # per-package tsc + vite build

pnpm --filter @aivideo/server dev   # tsx watch-mode server
pnpm --filter @aivideo/web dev      # Vite dev server (proxies /api to 8787)
# or directly: node apps/cli/dist/index.js …; node apps/server/dist/index.js
```

Dependency order (bottom-up): `shared → core → {graph, providers} → {node-sdk, plugins-core} → plugin-host → server → cli`; `web` only talks to the API.

---

## Boundaries and non-goals

- **No auth, single user**: the server binds `127.0.0.1` by default; no login or multi-tenancy in this phase (the API keeps `workspace_id`, always `local`). Do not expose it publicly.
- **No plugin sandbox**: TS plugins run in-process, Python plugins spawn child processes as your user.
- **Plugins can add providers**: the manifest `providers` field and `registerProvider(api)` are synchronised into the `@aivideo/providers` registries when plugins load (`apps/server/src/plugin-providers.ts`), and recycled on uninstall/disable/reload. A provider factory is an ESM module inside the plugin directory exporting `default (id, config) => provider` or `createProvider(id, config)`; reference it by `type` from `aivideo.config.yaml`.
- **No test suite in this phase** (a project decision; to be added in later waves).
- Distributed multi-machine scheduling and cloud hosting are out of scope.

The old four-stage pipeline (`project/` artifacts, the CLI's `create/generate/render`, old `apps/server/jobs/*` and the shot wall) was rewritten away on this branch; old `project/` samples are no longer read by the server and can be deleted.
