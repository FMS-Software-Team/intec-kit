# syntax=docker/dockerfile:1
# taskdeck selfhost image: Fastify API + pipeline (advise/review/run qua `pi` CLI).
# Node >= 22.6 để chạy .ts trực tiếp bằng --experimental-strip-types (không cần build).

ARG NODE_VERSION=22-alpine
ARG PI_VERSION=1.1.0

FROM node:${NODE_VERSION} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:${NODE_VERSION}
ARG PI_VERSION
WORKDIR /app

# git: runner tạo worktree từ TASKDECK_REPO. pi: engine chạy advise/review/cook.
RUN apk add --no-cache git \
  && npm install -g "@earendil-works/pi-coding-agent@${PI_VERSION}" \
  && npm cache clean --force \
  && pi --version \
  # Repo mount sở hữu bởi UID host khác 'node' => git chặn "dubious ownership".
  # Chạy dưới mọi repo path nên dùng wildcard thay vì liệt kê.
  && git config --system --add safe.directory '*'

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY migrations ./migrations
COPY public ./public

# Không chown .pi: đó là bind-mount từ host (auth/session của pi).
USER node
ENV NODE_ENV=production

EXPOSE 4310
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4310)+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--experimental-strip-types", "src/cli.ts", "serve"]
