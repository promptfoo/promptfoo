FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS base

# Update Alpine packages to get latest security patches
RUN apk upgrade --no-cache

RUN addgroup -S promptfoo && adduser -S promptfoo -G promptfoo
# Python providers, prompts and assertions use Alpine's Python. Keep pip for
# optional packages. It must match the minor offered by the Alpine repositories.
# Self-hosters can request a specific minor with --build-arg PYTHON_VERSION=3.14.
ARG PYTHON_VERSION=
RUN apk add --no-cache "python3${PYTHON_VERSION:+~=${PYTHON_VERSION}}" py3-pip && \
    ln -sf python3 /usr/bin/python

# Install dependencies only when needed
FROM base AS builder
# Check https://github.com/nodejs/docker-node/tree/b4117f9333da4138b03a546ec926ef50a31506c3#nodealpine to understand why libc6-compat might be needed.
RUN apk add --no-cache libc6-compat
WORKDIR /app

ARG VITE_PUBLIC_BASENAME
ARG PROMPTFOO_REMOTE_API_BASE_URL

# Set environment variables for the build
ENV VITE_IS_HOSTED=1 \
    VITE_TELEMETRY_DISABLED=1 \
    VITE_PUBLIC_BASENAME=${VITE_PUBLIC_BASENAME} \
    PROMPTFOO_REMOTE_API_BASE_URL=${PROMPTFOO_REMOTE_API_BASE_URL}

# Install dependencies (deterministic + cached). Copy workspace package manifests
# before npm ci so the root lockfile can install all workspaces reproducibly.
COPY package.json package-lock.json ./
COPY vendor/rimraf-compat ./vendor/rimraf-compat
COPY src/app/package.json ./src/app/package.json
COPY site/package.json ./site/package.json
# Block dependency lifecycle scripts during install, then rebuild only the esbuild
# package the build needs. The specs must be exact directories: `npm rebuild esbuild`
# matches every folder of that name anywhere in the tree, so a nested dependency aliased
# to `esbuild` would get its install script run and defeat --ignore-scripts.
# Leverage BuildKit cache
RUN --mount=type=cache,target=/root/.npm \
    npm ci --install-links --include=peer --ignore-scripts && \
    npm rebuild ./node_modules/esbuild

# Copy the rest of the application code
COPY . .

WORKDIR /app
RUN npm run build && chmod -R go+rX,go-w package.json dist vendor/rimraf-compat

# Install production dependencies separately so the runtime image excludes
# the app and docs build tools. Keep optional native packages, peers, and tsx.
FROM base AS production-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY vendor/rimraf-compat ./vendor/rimraf-compat
ARG INCLUDE_OPENCODE_SDK=false
# Promote the locked OpenCode peer only for custom images. npm ci still applies
# the root overrides and checks package integrity without running install scripts.
RUN case "$INCLUDE_OPENCODE_SDK" in \
      false) ;; \
      true) version=$(node -p "require('./package-lock.json').packages['node_modules/@opencode-ai/sdk'].version") && \
            npm pkg set "dependencies.@opencode-ai/sdk=$version" ;; \
      *) echo "INCLUDE_OPENCODE_SDK must be true or false" >&2; exit 1 ;; \
    esac
# npm omits packages declared as both dev and optional dependencies with --omit=dev.
# Remove this stage's dev declarations to retain those SDKs. Keep the lockfile
# unchanged and copy the original manifest from the builder into the final image.
RUN --mount=type=cache,target=/root/.npm \
    npm pkg delete devDependencies && \
    npm ci --omit=dev --workspaces=false --install-links --include=peer --ignore-scripts && \
    npm rebuild ./node_modules/esbuild

# Keep this stage independent of the build/install stages and their npm caches.
FROM base AS runtime-base
ARG INCLUDE_NPM=false
RUN case "$INCLUDE_NPM" in \
      false) rm -rf /usr/local/lib/node_modules /usr/local/bin/np[mx] ;; \
      true) ;; \
      *) echo "INCLUDE_NPM must be true or false" >&2; exit 1 ;; \
    esac && \
    rm -rf /root/.npm /usr/local/lib/node_modules/corepack /usr/local/bin/corepack \
           /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg

# Copy the resulting filesystem so removed package managers aren't shipped in lower layers.
FROM scratch AS server
COPY --from=runtime-base / /
ENTRYPOINT ["docker-entrypoint.sh"]
WORKDIR /app
# Keep executable code owned by root. The server writes state in its home directory.
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/vendor/rimraf-compat ./vendor/rimraf-compat

RUN ln -s /app /app/node_modules/promptfoo && \
    ln -s /app/dist/src/entrypoint.js /usr/local/bin/promptfoo && \
    ln -s /app/dist/src/entrypoint.js /usr/local/bin/pf && \
    mkdir -p /home/promptfoo/.promptfoo && chown promptfoo:promptfoo /home/promptfoo/.promptfoo

# Alpine publishes fixes between rebuilds of the Node image, and the `apk upgrade` in the
# base stage is replayed from the build cache until that image changes. A new value here
# re-runs only this step, so the dependency and build layers stay cached. CI passes one
# for every build.
ARG OS_PACKAGE_REFRESH=
RUN apk upgrade --no-cache

ENV API_PORT=3000
ENV HOST=0.0.0.0
ENV PROMPTFOO_SELF_HOSTED=1
ENV PROMPTFOO_RUNNING_IN_DOCKER=1
ARG PROMPTFOO_OFFICIAL_DOCKER_IMAGE=0
ENV PROMPTFOO_OFFICIAL_DOCKER_IMAGE=${PROMPTFOO_OFFICIAL_DOCKER_IMAGE}
# pip installs CLIs such as modelaudit into the non-root user's script directory.
ENV PATH="${PATH}:/home/promptfoo/.local/bin"

USER promptfoo

EXPOSE 3000

# Set up healthcheck using Node, which is present in every stage.
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s CMD node -e "const http = require('node:http'); const req = http.get('http://127.0.0.1:3000/health', (res) => process.exit(res.statusCode >= 200 && res.statusCode < 400 ? 0 : 1)); req.on('error', () => process.exit(1)); req.setTimeout(5000, () => { req.destroy(); process.exit(1); });"

CMD ["node", "dist/src/server/index.js"]
