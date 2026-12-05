# The benchmark harness plus its pinned datasets and official scoring files, with a small
# job runner as the entry point (deploy/runner/server.py). Built by `wrangler deploy`
# from deploy/cloudflare, with this directory as the build context.
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app

# Exact versions of every dependency, as used for the runs made from a checkout.
COPY requirements.lock ./
RUN pip install -r requirements.lock

COPY pyproject.toml README.md ./
COPY smevals ./smevals
COPY configs ./configs
COPY docs ./docs
COPY third_party ./third_party
COPY deploy/runner ./deploy/runner

# Every pinned dataset and official script is checked against its recorded sha256 here,
# so an image cannot be built with altered benchmark files. Anything missing is downloaded.
RUN python -m smevals.cli fetch > /tmp/fetch.log && tail -n 3 /tmp/fetch.log && python -c "import smevals.benchmarks, scipy, nltk, anthropic, requests"

EXPOSE 8080
CMD ["python", "deploy/runner/server.py"]
