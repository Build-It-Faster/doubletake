FROM oven/bun:1.3.13-debian AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY scripts/build.ts scripts/build.ts
COPY src ./src
RUN bun run build

FROM oven/bun:1.3.13-debian
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY --from=build /app/dist ./dist
COPY src/server ./src/server
COPY scripts/backup.ts scripts/doctor.ts scripts/migrate-state.ts ./scripts/
RUN mkdir /app/data && chown bun:bun /app/data
USER bun
ENV HOST=0.0.0.0 PORT=3000 DATA_DIR=/app/data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD bun -e 'const r = await fetch("http://127.0.0.1:3000/api/health"); process.exit(r.ok ? 0 : 1)'
CMD ["bun", "src/server/index.ts"]
