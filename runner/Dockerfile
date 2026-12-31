# Pixelton runner host — Phase 3B (M0/M1: Python jobs; FFmpeg is added in M2)
FROM node:22-bookworm-slim

# Python 3 for the registered job scripts (bootstrap uses only the standard library).
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    RUNNER_HOST_PORT=8080 \
    RUNNER_HOST_BIND=0.0.0.0

WORKDIR /app
COPY package.json ./
COPY auth.mjs errors.mjs process.mjs jobs.mjs server.mjs ./
COPY scripts ./scripts

# Run as the unprivileged "node" user that ships with the base image.
USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:8080/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
