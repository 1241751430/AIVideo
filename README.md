# AI Video Agent CLI

[English](./README.md) | [简体中文](./README.zh-CN.md)

AI Video Agent CLI is a local AI-powered video production tool. Provide a topic, key content, or reference images — the agent picks a content skill, generates copy & storyboard, prepares render assets, and exports a video when `ffmpeg` is available.

## 30-Second Quick Start

```bash
# Clone, then run with Docker by default
./aivideo create
```

The launcher script handles everything automatically:

- First run: creates `.env`, builds the Docker image (if Docker is available) or runs `pnpm install && pnpm build`
- First `create`/`generate`: auto-runs `init` to generate `aivideo.config.yaml`
- First-run guidance is shown once; later runs skip setup prompts unless dependencies or Docker files need rebuilding
- Enters interactive mode — just describe the video you want

> To use remote models (OpenAI / Qwen / Doubao etc.), add API keys to `.env` first. The app picks a provider profile from the API key you filled in.

Non-interactive example:

```bash
./aivideo generate --brief "Theme: Summer sunscreen spray; Content: lightweight; Duration: 30s"
```

## Requirements

**Recommended: Docker + Docker Compose** (no host-level Node.js / Python / ffmpeg needed). The `./aivideo` launcher prefers Docker automatically; set `AIVIDEO_MODE=docker` to force Docker.

Alternative host-level: Node.js 20.19+ (22.12+ recommended) · pnpm 10+ · Python 3.10+ · ffmpeg/ffprobe

> The frontend toolchain (Vite 8 / Vitest 4) requires Node.js `^20.19.0` or `>=22.12.0`; anything older fails during install or when running tests.

> Without `ffmpeg` you can still generate scripts, storyboards, and subtitles, but cannot export the final video.
> Video commands preflight these binaries before rendering. If they are missing, use Docker or add `--dry-run` to generate only scripts and storyboards.

<details>
<summary>Installing ffmpeg (host-level only)</summary>

**macOS**: `brew install ffmpeg`

**Ubuntu / Debian**: `sudo apt update && sudo apt install -y ffmpeg`

**CentOS / Rocky**: install from your distro's package source; ensure both `ffmpeg` and `ffprobe` are in `PATH`.

Verify: `ffmpeg -version && ffprobe -version`
</details>

## Commands

| Command | Description |
|---------|-------------|
| `./aivideo create` | Interactive quick-create (recommended) |
| `./aivideo serve` | Start the Shot-Wall Workbench web UI (http://127.0.0.1:8787) |
| `./aivideo generate --brief "..."` | One-line non-interactive generation |
| `./aivideo generate --brief-file ./brief.txt` | Generate from a brief file |
| `./aivideo skills list` | Show built-in skills |
| `./aivideo providers test [--live]` | Validate provider config |
| `./aivideo render --project <id\|path>` | Re-render an existing project |
| `./aivideo cleanup --keep-days 7` | Remove expired projects |
| `./aivideo init` | Manually initialize config (usually automatic) |

`create` is a terminal TUI (@clack): arrow keys to choose, Enter to confirm, Ctrl+C to cancel. Leave the first question blank for advanced step-by-step mode; inside text steps type `/back` to revisit the previous question or `/cancel` to abort. A configuration summary (selected models, local vs. remote) is shown before generation starts. Running plain `generate` with no input in a terminal offers to resume an existing project.

## Shot-Wall Workbench (Web UI)

```bash
./aivideo serve          # then open http://127.0.0.1:8787
```

A local-first, no-login dark workbench built on the same pipeline the CLI uses:

- **Create (bento)** — brief box with live structured-key chips, built-in skill card gallery, execution mode (auto / guided step-by-step checkpoints) and output mode (video / script-only); pick aspect ratio / language / platform; **drag-and-drop reference images** (png / jpg / webp, ≤20 files, ≤10 MB each — uploaded one request per image, so request size stays flat as you add files; the first shots use them as scene assets)
- **Pipeline stepper** — ①script → ②assets → ③narration → ④render with a derived progress bar and live SSE logs; guided mode pauses at each checkpoint (script review / shot wall / narration preview / final accept)
- **Shot wall** — thumbnail-first cards with duration / shot-type / transition / asset badges, per-shot video/image preview and narration audition, inline editing drawer (title / narration / visual prompt / caption / duration / transition — the transition is `cut` or `fade` and only moves the cut point: it never deletes narration audio or generated assets), single-shot regeneration ("retry asset / retry audio"), **drag-handle reordering** (rewrites storyboard, manifest, captions and marks the video stale) and **one-click batch retry** of all failed shots
- **Delivery** — cinema-style in-browser player (HTTP Range), download, and **Open Folder** which launches Finder/Explorer/xdg-open on the project directory
- **Workbench ergonomics** — sidebar search + status filters with relative timestamps, log toolbar (keyword filter / follow-bottom toggle / copy-all / expand), shot lightbox, glass toasts and confirm dialogs, hash deep-links (`#/job/<id>`) that survive refresh, a live health light + provider badges, and read-only views for legacy / corrupt project dirs
- **Resume-safe** — server restart re-queues interrupted jobs; disk artifacts are the single source of truth. Redo and retry run only the target stage (or an explicitly requested range) and stop at its end instead of rolling on through the rest of the chain

### Keyboard shortcuts

| Key | Action |
|-----|--------|
| `N` | New project (go to the create page) |
| `/` | Focus the sidebar search box |
| `?` | Open the shortcuts cheat-sheet |
| `Esc` | Close the top-most overlay (lightbox / sheet / dialog) |
| `⌘`/`Ctrl` + `Enter` | Submit the create form |
| `←` / `→` | Previous / next shot inside the lightbox |

Notes:

- The server binds `127.0.0.1` only and has **no authentication** — intended for local / self-hosted LAN use, do not expose it publicly. Override with `AIVIDEO_SERVER_HOST` / `AIVIDEO_SERVER_PORT`.
- Automatic cleanup is **off by default**. Set `AIVIDEO_RETENTION_DAYS=<days>` to delete project directories whose last write is older than that; jobs that are queued, running, or waiting at a checkpoint are never removed. The server sweeps once at startup and every 6 hours. `./aivideo cleanup --keep-days <days>` does the same on demand.
- In Docker (`docker compose up server`, image `aivideo-agent:local`), `AIVIDEO_CONTAINER=1` makes Open Folder degrade gracefully: the UI shows the host path (`./project/<id>` on the mounted volume) to open manually.
- Without `ffmpeg`, script/storyboard/audio artifacts still work end-to-end; only the render stage fails with a clear error (use script mode or install ffmpeg / use Docker).
- Dev mode with hot reload: `pnpm dev:server` (API) + `pnpm dev:web` (Vite UI on :5173, proxying `/api`).

### API surface

| Endpoint | Purpose |
|----------|---------|
| `POST /api/projects` | Create job (`briefText`, `uploadId` — see the three upload rows below — `bgmUploadId`, `dialogue`, `mode`, `generationMode`, `skill`, `durationSeconds`, `aspectRatio`, `language`, `platform`, `providerProfile`) |
| `POST /api/uploads` | Open a reference-image upload session; returns `uploadId` / `maxImages` (20) / `maxBytes` (10 MB) |
| `PUT /api/uploads/:uploadId/:index` | Upload reference image `index` (0-based, must be contiguous); the body is the raw image bytes, ≤10 MB per request |
| `PUT /api/uploads/:uploadId/bgm` | Upload background music into the session (raw audio bytes, ≤20 MB); the create request consumes it via `bgmUploadId` — `PUT /:id/bgm` is already 409 once the job exists |
| `GET` / `DELETE /api/uploads/:uploadId` | Inspect received images / discard the session (idle sessions are swept after 24 h) |
| `GET /api/projects` / `GET /api/projects/:id` | List / inspect jobs + legacy project dirs |
| `DELETE /api/projects/:id` / `POST /api/projects/:id/cancel` | Remove / cancel |
| `PUT` / `DELETE /api/projects/:id/bgm` | Replace / clear the project's background music (overwrite-style; clearing is idempotent) |
| `GET /api/projects/:id/events` | SSE stream (status + logs, `Last-Event-ID` replay) |
| `POST /api/projects/:id/review` | Checkpoint decision: `approve` / `cancel` / `redo-stage` |
| `PUT /api/projects/:id/artifacts/script` · `PUT /api/projects/:id/shots/:shotId` | Inline edits (invalidation matrix applied automatically) |
| `PUT /api/projects/:id/shots/order` | Reorder shots (`shotIds` permutation; rewrites storyboard/manifest/captions/script, marks video stale) |
| `POST /api/projects/:id/shots/:shotId/retry` | Single-shot retry: `target: asset` or `audio` |
| `POST /api/projects/:id/shots/retry-batch` | Batch retry (explicit `shotIds` or default: every shot with no assets) — one re-queue of the assets stage, which finishes there and leaves the video marked stale |
| `POST /api/projects/:id/rerender` | Re-queue render |
| `GET /api/projects/:id/file?path=` · `GET /api/projects/:id/video` · `GET /api/projects/:id/input-image?index=` | Sandboxed artifact preview / Range video stream / uploaded reference image |
| `POST /api/projects/:id/open-folder` | Open project dir in the host file manager |
| `GET /api/healthz` · `GET /api/skills` · `GET /api/summary` | Liveness · skill cards · active providers/defaults |

Static assets are served with cache headers: `index.html` is `no-cache`, hashed bundles under `assets/` are `immutable` — a UI update never leaves a stale shell behind.

## Structured Brief Input

`--brief` and `create` both accept structured briefs (Chinese & English keys):

```
Theme: Summer sunscreen spray; Content: lightweight, non-greasy; Aspect: 9:16; Duration: 30s
```

Free-form descriptions also work. Images can be passed via `--images`, uploaded during `create`, or dragged into the workbench create page.

### User-supplied dialogue

Write your lines under a `dialogue:` / `台词：` key and they are used **verbatim** — every punctuation mark, space and line break is preserved, and the AI is never allowed to rewrite, shorten or reorder them. The block always runs to the end of the brief, so it can contain `;`, `；` and newlines without being mistaken for key/value separators:

```
Theme: Summer sunscreen spray; Aspect: 9:16; Duration: 30s
台词：这瓶防晒，我用了三年。
出门前十五分钟，涂满一整枚硬币的量；
别心疼，晒黑更心疼。
```

Every line lands in `script.json` with `src: "user"`. If the model paraphrases one, it is replaced with your exact wording; if it drops one, that line is put back — no line you wrote can go missing from the finished video. Lines are split on sentence-ending punctuation and newlines only, and are never trimmed internally. The same text can be passed as `--dialogue "…"` on the CLI or as `dialogue` in the `POST /api/projects` body.

Scenes without dialogue (or with no `dialogue` at all) behave exactly as before — `lines` is simply absent from the scene, and `narration` remains the voiceover.

## Deployment

<details>
<summary>Option 1: Docker (recommended)</summary>

Use Docker for both local development and normal usage. The host only needs Docker Desktop; Node.js, Python, and ffmpeg are provided by the image.

```bash
# First run: creates .env, builds the image, and starts interactive creation
./aivideo create
```

For remote models, edit `.env` first:

```env
# Volcengine Ark example
ARK_API_KEY=your-key
ARK_MODEL=doubao-seed-2-0-pro-260215
ARK_IMAGE_MODEL=doubao-seedream-4-0-250828
ARK_VIDEO_MODEL=doubao-seedance-1-0-pro-250528
```

> With an image model configured (like the Ark Seedream above), video mode generates real scene images for each storyboard shot instead of falling back to title cards.
> With a video model configured as well (like the Ark Seedance above), video mode generates real motion clips per shot instead of static scene images.

Common Docker runs:

```bash
# Interactive video creation
./aivideo create

# Non-interactive video generation
./aivideo generate --brief "Theme: Summer sunscreen spray; Duration: 30s"

# Test configured providers
./aivideo providers test --live

# Force Docker even if Node.js is installed on the host
AIVIDEO_MODE=docker ./aivideo create
```

You can also call Docker Compose directly:

```bash
docker compose build
docker compose run --rm aivideo create
docker compose run --rm aivideo generate --brief "Theme: Summer sunscreen spray; Duration: 30s"
```

The launcher auto-builds on first run or when Docker files change. After the first successful setup, repeated commands run directly.

- Container includes ffmpeg / Node.js / Python
- `project/` mounted from host
- `.env` is injected through Docker Compose; `aivideo.config.yaml` is baked into the image, and `./aivideo` rebuilds automatically when it changes
- Final videos are written to `project/<project-id>/output/final.mp4`

</details>

<details>
<summary>Option 2: Host-level</summary>

Ensure Node.js 20.19+ (22.12+ recommended), pnpm, Python 3, and ffmpeg are installed, then:

```bash
./aivideo create
```

The script auto-runs `pnpm install && pnpm build` on first use and auto-runs `init`.

Manual alternative:

```bash
pnpm install && pnpm build
pnpm cli create
```

</details>

<details>
<summary>Option 3: Single Linux server</summary>

Recommended: 4 vCPU / 8 GB RAM / SSD / stable outbound network.

```bash
# Clone repo, edit .env
./aivideo providers test --live
./aivideo generate --brief "Theme: AI office assistant; Duration: 30s"
```

Schedule via cron or CI.

</details>

<details>
<summary>Advanced flags</summary>

- `--no-persist-artifacts`: remove brief.json / script.md / storyboard.json after generation
- `--cleanup-after-render`: remove audio, captions, and temp render files after export
- `--dry-run`: generate script and storyboard without rendering the final video
- `--gpu`: enable GPU-accelerated video encoding (auto-detects hardware encoder)
- `--provider-profile <name>`: select a provider profile; when multiple API keys are filled, use it to force `default|openai|china|volcengine`
- `.env` `OPENAI_MODEL` / `DASHSCOPE_MODEL` / `ARK_MODEL` switches the matching text model, for example `ARK_MODEL=doubao-seed-2-0-pro-260215`
- `.env` `OPENAI_IMAGE_MODEL` / `DASHSCOPE_IMAGE_MODEL` / `ARK_IMAGE_MODEL` switches the matching image model, for example `ARK_IMAGE_MODEL=doubao-seedream-4-0-250828` — when the active profile has a real image model, video mode generates scene images for every shot instead of using title cards
- `.env` `ARK_VIDEO_MODEL` switches the Ark Seedance video model, for example `ARK_VIDEO_MODEL=doubao-seedance-1-0-pro-250528` — when the active profile has a real video model, video mode generates motion clips per shot instead of static scene images
- Env var `AIVIDEO_MODE=docker|host` forces the launcher's runtime mode

</details>

## GPU Acceleration

The render pipeline supports GPU-accelerated video encoding via ffmpeg hardware encoders. When enabled, the system auto-detects the best available encoder for your platform:

| Platform | Encoder | Requirement |
|----------|---------|-------------|
| macOS | `h264_videotoolbox` | Apple Silicon or Intel with VideoToolbox |
| Linux (NVIDIA) | `h264_nvenc` | NVIDIA GPU + CUDA drivers |
| Linux (Intel/AMD) | `h264_vaapi` | VA-API compatible GPU + drivers |
| Windows | `h264_nvenc` / `h264_amf` | NVIDIA or AMD GPU + drivers |

**Enable GPU per command:**

```bash
./aivideo generate --brief "Theme: Summer sunscreen spray" --gpu
./aivideo render --project <id> --gpu
```

**Enable GPU by default** in `aivideo.config.yaml`:

```yaml
defaults:
  gpu: true
```

> If `--gpu` is enabled but no hardware encoder is detected, the system falls back to `libx264` (CPU) automatically with a warning.

## Render Reliability

The renderer validates the render manifest before starting ffmpeg work and checks the final output with `ffprobe`.
When possible, non-critical failures are downgraded so the project can still export a usable video:

- Hardware encoding failure falls back to `libx264`
- Reference images are normalized to temporary PNG files before clip rendering
- Invalid or unreadable narration audio is replaced with silence
- Invalid image or audio clips fall back to silent title cards
- Concat stream-copy failure retries with re-encoding
- Subtitle burn-in failure keeps the video without burned subtitles
- BGM mixing failure keeps the video without BGM
- Final output is checked for video stream, duration, and expected resolution

## Background Music

BGM resolves in one place, at the end of the `audio` stage, and never fails the film:

1. **Your upload wins.** A track uploaded at create time (`bgmUploadId`) or later via `PUT /api/projects/:id/bgm` becomes `audio/bgm.<ext>` and is used as-is — no provider is consulted.
2. **Otherwise the music provider picks a track by `bgmStyle`.** The built-in `local-library-music` provider searches `assets/bgm-library/` (see that folder's README for the matching rules and how to point it elsewhere with `baseURL`). Tracks keep their own extension, so a `.wav` library item lands as `audio/bgm.wav`.
3. **Otherwise the film has no BGM, and the UI says so.** The delivery panel shows "本片无 BGM" instead of staying silent about it; the renderer simply finds no track and mixes nothing.

Provider failures are logged (`BGM 获取失败…本片无 BGM`) rather than raised — narration and picture are the film. The BGM file is part of the render fingerprint, so changing or removing it marks the video stale; the renderer loops short tracks with `-stream_loop -1`, and the audio stage warns in the log when a track is under half the film length.

## Security Notes

- API keys are read from `.env` only — never commit them
- Remote provider `baseURL` values are restricted to trusted hosts by default; custom gateways require `allowCustomBaseURL: true` in `aivideo.config.yaml`
- Input images: png / jpg / jpeg / webp, max 10 MB each
- Default workload limits on duration and image count

## Runtime Boundaries

- Optimized for short-form video and image-based assembly
- Long videos follow `script → storyboard → segmented assets → local composition`
- Without remote models, the system still produces copy, storyboard, subtitles, and render structure
- No automatic publishing to Douyin, WeChat Channels, Bilibili, or other platforms
