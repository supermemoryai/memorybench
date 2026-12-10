FROM oven/bun:1.3.14-slim

ARG GIT_SHA=dev
ENV MEMORYBENCH_GIT_SHA=${GIT_SHA}
ENV NODE_ENV=production
ENV PORT=8080
ENV PROTOCOL_PYTHON=/opt/protocol-venv/bin/python
ENV LMEV2_PYTHON=/opt/lmev2-venv/bin/python
ENV PYTHONPATH=/app/src
ENV PYTHONUNBUFFERED=1

RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates curl git python3 python3-venv python3-pip && \
    rm -rf /var/lib/apt/lists/*

COPY --from=ghcr.io/astral-sh/uv:0.6.14 /uv /usr/local/bin/uv

WORKDIR /app

COPY src/protocol/requirements.txt ./src/protocol/requirements.txt
RUN python3 -m venv /opt/protocol-venv && \
    /opt/protocol-venv/bin/pip install --no-cache-dir -r src/protocol/requirements.txt pandas openpyxl

ENV UV_PYTHON_INSTALL_DIR=/opt/uv-python
RUN uv venv --python 3.11 /opt/lmev2-venv && \
    uv pip install --python /opt/lmev2-venv/bin/python --no-cache \
      --index-url https://download.pytorch.org/whl/cpu \
      "torch==2.7.1" "torchvision==0.22.1" && \
    uv pip install --python /opt/lmev2-venv/bin/python --no-cache \
      "longmemeval-v2-artifact @ git+https://github.com/xiaowu0162/LongMemEval-V2@2cc8c540bdb87fe6761629b585e727e1c4704520" \
      httpx "transformers==5.3.0" && \
    chmod -R a+rX /opt/uv-python /opt/lmev2-venv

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
