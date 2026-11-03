# AI Video Agent CLI

[English](./README.md) | [简体中文](./README.zh-CN.md)

本项目是一个本地 AI 自动制片工具。用户只需要提供主题、主要内容或参考图片，agent 就可以自动选择合适的内容 skill，生成文案、分镜、渲染素材，并在 `ffmpeg` 可用时导出最终视频。

## 30 秒上手

```bash
# 1. 克隆项目后，推荐直接用 Docker 运行
./aivideo create
```

启动脚本会自动完成以下事情：

- 首次运行：创建 `.env`、构建 Docker 镜像（如有 Docker）或执行 `pnpm install && pnpm build`
- 首次 `create`/`generate`：自动执行 `init`，生成 `aivideo.config.yaml` 等配置文件
- 首次引导只展示一次；后续运行会跳过上手提示，除非依赖或 Docker 文件需要重建
- 进入交互模式，只需描述你想做的视频，回车即可

> 如果需要远程模型能力（OpenAI / 通义千问 / 豆包等），请先在 `.env` 中填入对应 API Key。系统会根据已填写的 API Key 自动选择配置档。

非交互模式示例：

```bash
./aivideo generate --brief "主题：夏季防晒喷雾；主要内容：清爽不油腻；视频时长：30s"
```

## 环境要求

**推荐：Docker + Docker Compose**（宿主机无需安装 Node.js / Python / ffmpeg）。`./aivideo` 启动脚本会优先使用 Docker；如果必须强制 Docker，可加 `AIVIDEO_MODE=docker`。

备选宿主机直跑：Node.js 20.19+（推荐 22.12+）· pnpm 10+ · Python 3.10+ · ffmpeg/ffprobe

> 前端工具链（Vite 8 / Vitest 4）要求 Node.js `^20.19.0` 或 `>=22.12.0`；低于 20.19 会在安装依赖或跑测试时直接报错。

> 没有 `ffmpeg` 也能生成文案、分镜、字幕等中间产物，但无法导出最终视频。
> 视频渲染命令会在开始前预检这些依赖；如果缺失，可以使用 Docker，或添加 `--dry-run` 仅生成文案和分镜。

<details>
<summary>安装 ffmpeg（宿主机直跑时需要）</summary>

**macOS**：`brew install ffmpeg`

**Ubuntu / Debian**：`sudo apt update && sudo apt install -y ffmpeg`

**CentOS / Rocky**：从对应软件源安装，确保 `ffmpeg` 和 `ffprobe` 在 `PATH`。

验证：`ffmpeg -version && ffprobe -version`
</details>

## 命令一览

| 命令 | 说明 |
|------|------|
| `./aivideo create` | 交互式快速创建视频（推荐） |
| `./aivideo serve` | 启动镜头墙工作台网页版（http://127.0.0.1:8787） |
| `./aivideo generate --brief "..."` | 非交互一行生成 |
| `./aivideo generate --brief-file ./brief.txt` | 从文件读取 brief |
| `./aivideo skills list` | 查看内置 skills |
| `./aivideo providers test [--live]` | 校验 provider 配置 |
| `./aivideo render --project <id\|path>` | 重新渲染已有项目 |
| `./aivideo cleanup --keep-days 7` | 清理过期项目 |
| `./aivideo init` | 手动初始化配置（通常自动完成） |

`create` 为终端 TUI 界面（@clack）：方向键选择、Enter 确认、Ctrl+C 取消；首个问题直接留空即进入高级逐项配置；文本步骤中可输入 `/back` 返回上一步、`/cancel` 取消向导。提交前会显示配置确认页（列出生效的模型及本地/远端属性）。在终端中直接运行不带输入的 `generate` 时，会弹出已有项目的续跑选择器。

## 镜头墙工作台（网页版）

```bash
./aivideo serve          # 浏览器打开 http://127.0.0.1:8787
```

与 CLI 共用同一条流水线的本机优先、无需登录的暗色网页工作台：

- **创建（bento 布局）** — brief 输入框 + 结构化键实时识别 chips、内置模板卡横滑画廊，执行模式（全自动 / 分步确认）与产物模式（成片 / 仅脚本）；可选视频比例 / 语言 / 平台；**参考图拖拽上传**（png / jpg / webp，最多 20 张、单张 ≤10 MB——逐张分片上传，单请求体积不随张数增长；前若干镜头会直接以参考图作为画面素材）
- **流水线导航** — ①脚本 → ②素材 → ③旁白 → ④渲染，四节点 stepper + 派生进度条 + SSE 实时日志；分步确认模式在每个检查点暂停（脚本评审 / 镜头墙审阅 / 旁白试听 / 成片验收）
- **镜头墙** — 缩略图优先的镜头卡（时长/景别/转场/素材来源角标）、逐镜画面/视频预览与旁白试听、就地编辑抽屉（标题/旁白/画面词/字幕/时长）、单镜「重生成素材 / 重配音」、**拖把手排序**（同步重写分镜/manifest/字幕/脚本并标记成片过期）与**一键批量重试**全部失败镜头
- **交付** — 影院式在线播放（HTTP Range）、下载、**打开文件夹**（按平台拉起 Finder/资源管理器/xdg-open）
- **工作台手感** — 侧栏搜索 + 状态筛选（相对时间、运行呼吸点）、日志工具条（关键字过滤 / 跟底开关 / 一键复制 / 展开）、镜头灯箱、玻璃 toast 与确认弹窗、hash 深链（`#/job/<id>` 刷新可恢复）、服务健康灯 + provider 能力徽章、旧项目与损坏目录只读视图
- **断点续跑** — 服务重启自动重新排队中断任务，磁盘产物即唯一真相源；重做与重试只跑目标阶段（或显式指定的区间），到终点即收尾，不顺手重跑后续阶段

### 键盘快捷键

| 按键 | 作用 |
|------|------|
| `N` | 新建项目（跳转创建页） |
| `/` | 聚焦侧栏搜索框 |
| `?` | 打开快捷键速查表 |
| `Esc` | 关闭最上层浮层（灯箱 / 速查表 / 确认弹窗） |
| `⌘`/`Ctrl` + `Enter` | 提交创建表单 |
| `←` / `→` | 灯箱内上一个 / 下一个镜头 |

说明：

- 服务默认仅监听 `127.0.0.1` 且**无任何鉴权**，定位本机/自用，请勿直接暴露公网；可用 `AIVIDEO_SERVER_HOST` / `AIVIDEO_SERVER_PORT` 覆盖。
- 过期项目自动清理**默认关闭**。设置 `AIVIDEO_RETENTION_DAYS=<天数>` 后，最后写入时间超过该天数的项目目录会被删除；排队中、执行中、停在检查点等人工的任务永不删除。服务启动时扫一次，之后每 6 小时扫一次。`./aivideo cleanup --keep-days <天数>` 可手动做同样的事。
- Docker 运行（`docker compose up server`，镜像 `aivideo-agent:local`）时 `AIVIDEO_CONTAINER=1`，「打开文件夹」自动降级：界面展示宿主挂载路径（`./project/<id>`）供手动打开。
- 未安装 `ffmpeg` 时，脚本/分镜/旁白等产物照常可用，仅渲染阶段报明确错误（可用「仅脚本」模式或改用 Docker）。
- 开发模式热更新：`pnpm dev:server`（API）+ `pnpm dev:web`（Vite 界面 :5173，自动代理 `/api`）。

### API 简表

| 接口 | 用途 |
|------|------|
| `POST /api/projects` | 创建任务（`briefText`、`uploadId`（参考图分片上传会话，见下三行）、`mode`、`generationMode`、`skill`、`durationSeconds`、`aspectRatio`、`language`、`platform`、`providerProfile`） |
| `POST /api/uploads` | 新建参考图上传会话，返回 `uploadId` / `maxImages`（20）/ `maxBytes`（10 MB） |
| `PUT /api/uploads/:uploadId/:index` | 上传第 `index` 张参考图（0 起、须连续），请求体就是图片二进制，单请求 ≤10 MB |
| `GET` / `DELETE /api/uploads/:uploadId` | 查看已收图片 / 放弃会话（会话 24 小时无动静自动清理） |
| `GET /api/projects` / `GET /api/projects/:id` | 任务与旧项目目录列表 / 详情 |
| `DELETE /api/projects/:id` / `POST /api/projects/:id/cancel` | 删除 / 取消 |
| `GET /api/projects/:id/events` | SSE 事件流（状态+日志，支持 `Last-Event-ID` 重放） |
| `POST /api/projects/:id/review` | 检查点决策：`approve` / `cancel` / `redo-stage` |
| `PUT /api/projects/:id/artifacts/script` · `PUT /api/projects/:id/shots/:shotId` | 就地编辑（自动执行失效矩阵） |
| `PUT /api/projects/:id/shots/order` | 镜头拖拽排序（`shotIds` 全量重排，同步分镜/manifest/字幕/脚本并标记成片过期） |
| `POST /api/projects/:id/shots/:shotId/retry` | 单镜重试（`target: asset` 或 `audio`） |
| `POST /api/projects/:id/shots/retry-batch` | 批量重试（显式 `shotIds`，缺省=所有无产物镜头，只重排一次素材阶段、到该阶段即收尾） |
| `POST /api/projects/:id/rerender` | 重新排队渲染 |
| `GET /api/projects/:id/file?path=` · `GET /api/projects/:id/video` · `GET /api/projects/:id/input-image?index=` | 沙箱化工件预览 / Range 流式播放 / 参考图预览 |
| `POST /api/projects/:id/open-folder` | 拉起宿主文件管理器打开项目目录 |
| `GET /api/healthz` · `GET /api/skills` · `GET /api/summary` | 存活检查 · 模板卡 · 生效 provider 与默认配置 |

静态资源带缓存头：入口 `index.html` 为 `no-cache`，`assets/` 下哈希产物为 `immutable`——界面改版后不会出现旧壳引用已删资源的白屏。

## 自然语言输入

`--brief` 和 `create` 均支持结构化 brief（中英文 key 通用）：

```
主题：夏季防晒喷雾；主要内容：清爽不油腻；视频比例：9:16；视频时长：30s
```

也可以直接用自然语言描述，如："做一个 30 秒的夏季防晒产品视频"。图片通过 `--images` 传入、在 `create` 交互中按提示上传，或直接拖进网页工作台的创建页。

## 部署

<details>
<summary>方式一：Docker 部署（推荐）</summary>

推荐本地开发和普通使用都走 Docker。宿主机只需要安装 Docker Desktop，Node.js / Python / ffmpeg 都由镜像提供。

```bash
# 首次运行：自动创建 .env、构建镜像、进入交互创建
./aivideo create
```

如需远程模型，先编辑 `.env`：

```env
# 火山引擎 Ark 示例
ARK_API_KEY=你的Key
ARK_MODEL=doubao-seed-2-0-pro-260215
ARK_IMAGE_MODEL=doubao-seedream-4-0-250828
ARK_VIDEO_MODEL=doubao-seedance-1-0-pro-250528
```

> 配置了图片模型（如上面的 Ark Seedream）后，视频模式会为每个分镜生成真实场景图片，而不再退化为标题卡片。
> 再配置视频模型（如上面的 Ark Seedance）后，视频模式会为每个分镜生成真实动态视频片段，而不再是静态场景图。

常用 Docker 运行方式：

```bash
# 交互式创建视频
./aivideo create

# 非交互生成视频
./aivideo generate --brief "主题：夏季防晒喷雾；视频时长：30s"

# 测试已填写的模型配置
./aivideo providers test --live

# 强制使用 Docker，即使本机也装了 Node.js
AIVIDEO_MODE=docker ./aivideo create
```

也可以直接使用 Docker Compose：

```bash
docker compose build
docker compose run --rm aivideo create
docker compose run --rm aivideo generate --brief "主题：夏季防晒喷雾；视频时长：30s"
```

`./aivideo` 脚本会自动 `docker compose build`（首次或 Docker 文件变更时）。首次成功配置后，后续命令会直接执行。

- 容器内已包含 ffmpeg / Node.js / Python
- `project/` 通过挂载卷保留在宿主机
- `.env` 会通过 Docker Compose 注入环境变量；`aivideo.config.yaml` 会打入镜像，文件变更后 `./aivideo` 会自动重建镜像
- 最终视频输出在 `project/<项目ID>/output/final.mp4`

</details>

<details>
<summary>方式二：宿主机直跑</summary>

确保已安装 Node.js 20.19+（推荐 22.12+）、pnpm、Python 3、ffmpeg，然后：

```bash
./aivideo create
```

脚本会自动 `pnpm install && pnpm build`（首次时），也会自动 `init`。

也可手动操作：

```bash
pnpm install && pnpm build
pnpm cli create
```

</details>

<details>
<summary>方式三：单机 Linux 服务器</summary>

建议配置：4 vCPU / 8 GB RAM / SSD / 稳定外网。

```bash
# 克隆仓库，编辑 .env
./aivideo providers test --live
./aivideo generate --brief "主题：AI 办公助手；视频时长：30s"
```

可配合 cron / CI 调度。

</details>

<details>
<summary>高级选项</summary>

- `--no-persist-artifacts`：生成后删除 brief.json / script.md / storyboard.json
- `--cleanup-after-render`：视频导出后删除音频、字幕、临时渲染文件
- `--dry-run`：仅生成文案和分镜，不执行视频渲染
- `--gpu`：启用 GPU 加速视频编码（自动检测硬件编码器）
- `--provider-profile <name>`：指定 provider 配置档；多个 API Key 同时填写时，可用它强制选择 `default|openai|china|volcengine`
- `.env` 中的 `OPENAI_MODEL` / `DASHSCOPE_MODEL` / `ARK_MODEL` 可切换对应文案模型，例如 `ARK_MODEL=doubao-seed-2-0-pro-260215`
- `.env` 中的 `OPENAI_IMAGE_MODEL` / `DASHSCOPE_IMAGE_MODEL` / `ARK_IMAGE_MODEL` 可切换对应图片模型，例如 `ARK_IMAGE_MODEL=doubao-seedream-4-0-250828`——当前配置档带有真实图片模型时，视频模式会为每个分镜生成场景图片，而不再使用标题卡片
- `.env` 中的 `ARK_VIDEO_MODEL` 可切换 Ark Seedance 视频模型，例如 `ARK_VIDEO_MODEL=doubao-seedance-1-0-pro-250528`——当前配置档带有真实视频模型时，视频模式会为每个分镜生成动态视频片段，而不再是静态场景图
- 环境变量 `AIVIDEO_MODE=docker|host` 可强制指定 `./aivideo` 脚本的运行模式

</details>

## GPU 加速

渲染管线支持通过 ffmpeg 硬件编码器进行 GPU 加速视频编码。启用后，系统会自动检测当前平台可用的最佳编码器：

| 平台 | 编码器 | 要求 |
|------|--------|------|
| macOS | `h264_videotoolbox` | Apple Silicon 或支持 VideoToolbox 的 Intel Mac |
| Linux (NVIDIA) | `h264_nvenc` | NVIDIA GPU + CUDA 驱动 |
| Linux (Intel/AMD) | `h264_vaapi` | 支持 VA-API 的 GPU + 驱动 |
| Windows | `h264_nvenc` / `h264_amf` | NVIDIA 或 AMD GPU + 驱动 |

**按命令启用 GPU：**

```bash
./aivideo generate --brief "主题：夏季防晒喷雾" --gpu
./aivideo render --project <id> --gpu
```

**在配置中默认启用 GPU**（`aivideo.config.yaml`）：

```yaml
defaults:
  gpu: true
```

> 如果启用了 `--gpu` 但未检测到硬件编码器，系统会自动回退到 `libx264`（CPU 编码）并打印警告。

## 渲染可靠性

渲染器会在执行 ffmpeg 前校验渲染 manifest，并在导出后通过 `ffprobe` 检查最终视频。
在可降级的非关键失败场景中，系统会尽量继续导出可用视频：

- 硬件编码失败时回退到 `libx264`
- 参考图片会在 clip 渲染前转为临时安全 PNG
- 旁白音频不可读时自动替换为静音
- 图片或音频素材不可用时回退为静音标题卡片
- concat 直拷贝失败时自动改为重编码拼接
- 字幕烧录失败时保留无烧录字幕的视频
- BGM 混音失败时保留无 BGM 视频
- 最终产物会检查视频流、时长和预期分辨率

## 安全说明

- API Key 仅从 `.env` 读取，不要提交到版本库
- 远程 provider `baseURL` 默认限制为受信任域名；自定义网关需在 `aivideo.config.yaml` 中显式设置 `allowCustomBaseURL: true`
- 输入图片限 png / jpg / jpeg / webp，单张不超过 10 MB
- 任务时长和图片数量有默认上限

## 运行边界

- 当前版本优先适配短视频和图文拼装
- 长视频按 `脚本 → 分镜 → 分段素材 → 本地拼接` 流程完成
- 未配置远程模型时仍可生成文案、分镜、字幕和渲染结构
- 不包含自动发布到抖音、视频号、B 站等平台的能力
