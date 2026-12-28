# Build the official dsh source and the Lumo adapter from this repository.
# deepseek-harness is intentionally git-ignored in the host repository, but it
# is part of this build context and is the authoritative local source.
FROM node:24-bookworm-slim AS dsh-runtime-base

# `node` 基镜像不带 C 工具链，而 dsh 的构建要编一个原生插件
# （`native/system/scripts/build.ts --host-addon-only` 直接用 `cc`）。少了它，
# 构建在第 14 步以 `spawnSync cc ENOENT` 失败——错误里只说「找不到 cc」，
# 看不出是哪一步需要它，所以在这里写明。python3 同理：`node-gyp` 依赖它。
#
# 重试与 `go mod download` 那一步同源：deb.debian.org 会间歇性返回 502
# （2026-09-17 实测连续两次，每次换一批包），而镜像源抖动不该让整个构建失败。
#
# **最后一次尝试必须显式 `exit 1`**：`for` 循环的退出码是循环体最后一条命令的，
# 而最后一条是 `sleep`/`echo`（成功）——不显式退出的话，五次全失败也会以 0 收尾，
# `&& rm -rf …` 照常执行，镜像带着**没装上的工具链**被标记为构建成功。
# 这与本仓库反复记的「静默成功」是同一个形态。
RUN set -e; \
    for attempt in 1 2 3 4 5; do \
      if apt-get update \
         && apt-get install -y --no-install-recommends \
            ca-certificates build-essential python3 python3-pip python3-venv \
            poppler-utils tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng; then \
        break; \
      fi; \
      if [ "$attempt" = 5 ]; then echo "apt-get 五次均失败，放弃" >&2; exit 1; fi; \
      echo "apt-get 第 ${attempt} 次失败，重试" >&2; \
      sleep 5; \
    done; \
    rm -rf /var/lib/apt/lists/*; \
    corepack enable

FROM dsh-runtime-base AS dsh-dependencies
WORKDIR /workspace

COPY deepseek-harness/pnpm-lock.yaml /workspace/deepseek-harness/pnpm-lock.yaml
COPY deepseek-harness/pnpm-workspace.yaml /workspace/deepseek-harness/pnpm-workspace.yaml
COPY deepseek-harness/package.json /workspace/deepseek-harness/package.json
# 补丁也必须在 fetch **之前**进来：`pnpm-workspace.yaml` 的 patchedDependencies 指向
# `patches/@electron__osx-sign@1.3.3.patch`（还有两个），少了它 pnpm 直接以
# `ERR_PNPM_PATCH_NOT_FOUND` 失败——镜像根本建不出来。原先 patches/ 跟着下面第 21 行的
# 整树 COPY 一起进来，那已经太晚了。
#
# 放在这一层是对的、不是权宜：补丁与 lockfile 同属「决定下载什么」的输入。改补丁本来就
# 该让这一层失效，而改源码不该——这条分层规则本身没变。
COPY deepseek-harness/patches /workspace/deepseek-harness/patches
# Fetch the official harness dependencies before copying its source. This
# layer is keyed on the lockfile alone, so a source-only change to
# deepseek-harness never re-downloads the ~935 packages — the install below
# relinks them from the pre-populated store instead.
RUN cd /workspace/deepseek-harness && pnpm fetch

COPY deepseek-harness /workspace/deepseek-harness
# Keep workspace groups such as vendor/im intact. Only generated leftovers
# from deleted packages should be removed before the upstream build.
COPY platform/data-plane/dsh-node/prune-workspace.mjs /tmp/prune-workspace.mjs
RUN cd /workspace/deepseek-harness && node /tmp/prune-workspace.mjs
COPY platform/dsh-overrides/apply.mjs /workspace/platform/dsh-overrides/apply.mjs
COPY platform/dsh-overrides/sidebar-documentpreview /workspace/platform/dsh-overrides/sidebar-documentpreview
RUN node /workspace/platform/dsh-overrides/apply.mjs /workspace/deepseek-harness
RUN cd /workspace/deepseek-harness && pnpm install --frozen-lockfile --prefer-offline
# The source checkout can carry ignored lib/ bundles from an older dsh commit.
# Clear those generated outputs after install so the image builds from current
# source and never resolves an old package entry during the workspace bundle.
RUN cd /workspace/deepseek-harness && pnpm clean
# Build the official host/client packages plus the isolated Lumo conversation
# extension overlay in the image. The host checkout is never modified.
#
# 让上游构建脚本依次构建 host 和 client：host tsc + tsdown 先生成 Remote 声明，
# 随后 client tsc 才能消费它们。预先单独运行两个 tsc 聚合会跳过 host tsdown，
# client 编译读到缺失或过期的声明。
RUN cd /workspace/deepseek-harness \
    && if grep -q '^ref: ' .git/HEAD; then \
         dsh_commit_ref="$(sed 's/^ref: //' .git/HEAD)"; \
         if [ -f ".git/$dsh_commit_ref" ]; then \
           dsh_commit_hash="$(cat ".git/$dsh_commit_ref")"; \
         else \
           dsh_commit_hash="$(awk -v ref="$dsh_commit_ref" '$2 == ref { print $1; exit }' .git/packed-refs)"; \
         fi; \
       else \
         dsh_commit_hash="$(cat .git/HEAD)"; \
       fi \
    # Use upstream's artifact graph once. Aggregate test checks belong to CI;
    # package compilation still checks types. Lumo changes stay in later layers.
    && DSH_CLIENT_TITLE=Lumo DSH_CLIENT_COMMIT_HASH="$dsh_commit_hash" pnpm build --scope artifacts --serial

COPY platform/pnpm-lock.yaml /workspace/platform/pnpm-lock.yaml
COPY platform/pnpm-workspace.yaml /workspace/platform/pnpm-workspace.yaml
COPY platform/package.json /workspace/platform/package.json
RUN cd /workspace/platform && pnpm fetch

COPY platform/upstream/skills/ppt-master/requirements.txt /tmp/lumo-ppt-requirements.txt
COPY platform/upstream/ppt-constraints.txt /tmp/lumo-ppt-constraints.txt
RUN python3 -m venv /opt/lumo-ppt \
    && /opt/lumo-ppt/bin/python -m pip install --no-cache-dir --only-binary=:all: \
      --constraint /tmp/lumo-ppt-constraints.txt -r /tmp/lumo-ppt-requirements.txt \
    && /opt/lumo-ppt/bin/python -m pip check

# Source edits do not invalidate the Python or package download layers.
FROM dsh-dependencies AS dsh-build
COPY platform /workspace/platform
# Brand artwork changes should not invalidate the full upstream compiler cache.
RUN node /workspace/platform/dsh-overrides/brand-web.mjs /workspace/deepseek-harness
RUN cd /workspace/platform && pnpm install --frozen-lockfile --prefer-offline
RUN cd /workspace/platform && pnpm --filter @lumo/dsh-platform-ui run bundle
# Profile plugin management follows the pnpm version pinned by the platform
# workspace. Pre-warm it so first boot can install local link: plugins without
# a runtime package-manager download.
#
# 必须用 `install --global`，不能再用 `prepare`：corepack 0.3x 起 `prepare` 只把版本
# 下载进缓存、**不再设默认版本**，而 `profileManagerEnv` 在启动时导出
# `COREPACK_ENABLE_PROJECT_SPEC=0`（见 src/plugins.ts），corepack 于是既不读项目 pin、
# 也没有默认版本可用，只能去下载 **latest**。2026-09-20 实测下载到 pnpm 12.5.1，
# 它随即拿 dsh 根的 `packageManager: pnpm@11.7.0` 做校验并以 ERR_PNPM_BAD_PM_VERSION
# 退出——`dsh plugin add` 失败、dsh-node exit 1、容器无限重启。`install --global`
# 才真正写默认版本（同时同样预热缓存），使解析结果恒等于工作区 pin。
RUN corepack install --global pnpm@11.7.0

# Build tools need the test workspaces. Filter the completed trees before they
# enter the runtime image, leaving the source checkout and build inputs intact.
RUN node --input-type=module -e "import { pruneRuntimeTests } from './platform/tools/runtime-files.mjs'; pruneRuntimeTests('/workspace'); pruneRuntimeTests('/opt/lumo-ppt')"

# Keep fetch stores, compiler caches and intermediate build layers out of the
# runtime. Workspace node_modules contains the installed packages and keeps
# its relative workspace links when the complete /workspace tree is copied.
# Starting from the shared OS layer also retains Python/OCR/native tools used
# by bundled skills and optional source plugins.
FROM dsh-runtime-base AS dsh-runtime
# Source-pinned optional plugins use the official profile manager at boot.
# Keep Git in the runtime without invalidating the upstream compiler cache.
RUN set -eu; apt-get -o Acquire::Retries=5 update \
    && apt-get -o Acquire::Retries=5 install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
COPY --from=dsh-build /workspace /workspace
COPY LICENSE /workspace/LICENSE
COPY --from=dsh-build /opt/lumo-ppt /opt/lumo-ppt
# Both workspace pins were installed in dsh-build. Preserve its profile default
# and Corepack's verified packages so this layer needs no registry access.
COPY --from=dsh-build /root/.cache/node/corepack /root/.cache/node/corepack
WORKDIR /workspace/platform
ENV NODE_ENV=production
ENV LUMO_BUNDLED_SKILLS_ROOT=/workspace/platform/upstream/skills
ENV LUMO_RUFLO_BIN=/workspace/platform/dsh-plugins/ruflo-orchestration/node_modules/ruflo/bin/ruflo.js
ENV LUMO_PPT_PYTHON=/opt/lumo-ppt/bin/python
CMD ["pnpm", "--filter", "@lumo/dsh-node", "start"]

# 本地 Cluster bundle 继续沿用 DSH 完整运行时，只增加集群专属 Scheduler。
# 默认 dsh-node target 不依赖此阶段；普通 DSH 镜像构建不额外编译 Go 服务。
FROM golang:1.25-alpine AS cluster-scheduler-build
WORKDIR /src
COPY platform/control-plane /src
RUN --mount=type=cache,target=/go/pkg/mod,sharing=shared \
    --mount=type=cache,target=/root/.cache/go-build,sharing=shared \
    set -eu; \
    cd /src/scheduler; \
    go mod download; \
    mkdir -p /out; \
    CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/scheduler ./cmd/scheduler

FROM dsh-runtime AS cluster-bundle
COPY --from=cluster-scheduler-build /out/scheduler /usr/local/bin/scheduler
ENTRYPOINT ["node", "/workspace/platform/deploy/cluster-bundle.mjs"]

# Keep the normal DSH image as the default target for existing consumers.
FROM dsh-runtime AS dsh-node
