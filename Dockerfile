FROM oven/bun:1.3.14-slim

ARG GIT_SHA=dev
ENV MEMORYBENCH_GIT_SHA=${GIT_SHA}
ENV NODE_ENV=production
ENV PORT=8080
ENV PROTOCOL_PYTHON=/opt/protocol-venv/bin/python
ENV PYTHONPATH=/app/src
ENV PYTHONUNBUFFERED=1

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl python3 python3-venv python3-pip && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY src/protocol/requirements.txt ./src/protocol/requirements.txt
RUN python3 -m venv /opt/protocol-venv && \
    /opt/protocol-venv/bin/pip install --no-cache-dir -r src/protocol/requirements.txt pandas openpyxl

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY tsconfig.json ./
COPY src ./src
COPY cloud/src/types.ts ./cloud/src/types.ts
COPY cloud/container ./cloud/container

RUN mkdir -p /app/data/runs /app/data/protocol/cache && \
    chown -R bun:bun /app/data

USER bun
EXPOSE 8080

CMD ["bun", "run", "cloud/container/server.ts"]
