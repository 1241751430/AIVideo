### ---------- build stage ----------
# Node 22.13+：服务端用内置 node:sqlite（22.13 起免 flag），版本再低会在启动时报找不到模块。
FROM node:22.13-bookworm-slim AS build

ENV DEBIAN_FRONTEND=noninteractive
ENV CI=true
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

WORKDIR /app

RUN corepack enable

# 先只拷清单再 install：源码变动不会让依赖层缓存失效。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/cli/package.json ./apps/cli/package.json
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/core/package.json ./packages/core/package.json
COPY packages/providers/package.json ./packages/providers/package.json
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/graph/package.json ./packages/graph/package.json
COPY packages/node-sdk/package.json ./packages/node-sdk/package.json
COPY packages/plugin-host/package.json ./packages/plugin-host/package.json
COPY packages/plugins-core/package.json ./packages/plugins-core/package.json

RUN pnpm install --frozen-lockfile

COPY . .

RUN pnpm build

### ---------- runtime stage ----------
FROM node:22.13-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

WORKDIR /app

# python3：Python 节点桥 / render.py；ffmpeg：渲染与媒体质检；espeak-ng：Linux 下的本地配音；字体：烧录字幕。
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 ffmpeg ca-certificates espeak-ng fontconfig fonts-noto-cjk \
  && rm -rf /var/lib/apt/lists/*

# 整份构建产物拷过来：pnpm 的 workspace 软链（node_modules/.pnpm、@aivideo/* → packages/*、apps/*）是相对链接，原样有效。
COPY --from=build /app ./

# 运行时状态：SQLite 库、CAS 产物、已安装插件与插件 venv、上传与临时工作目录。
RUN mkdir -p /app/data /app/data/cas /app/data/plugins /app/data/work /app/data/uploads

ENTRYPOINT ["node", "apps/cli/dist/index.js"]
CMD ["help"]
