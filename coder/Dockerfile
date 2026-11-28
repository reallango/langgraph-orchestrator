# local-coder: Python 3.11 + git + PowerShell (Pester, PSScriptAnalyzer) + Node 24.
# Build context is the repository root: docker build -f coder/Dockerfile .
FROM python:3.11-slim-bookworm

ARG PWSH_VERSION=7.4.6
ARG PESTER_VERSION=6.2.0
ARG PSSA_VERSION=1.25.0

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    NODE_ENV=production \
    NODE_NO_WARNINGS=1 \
    PORT=3078 \
    DATA_DIR=/data \
    ENGINE_CWD=/opt/orch \
    PYTHONPATH=/opt/orch

RUN apt-get update && apt-get install -y --no-install-recommends \
      git \
      curl \
      ca-certificates \
      less \
      nano \
      procps \
      libicu72 \
      libatomic1 \
      libssl3 \
      libgssapi-krb5-2 \
      libstdc++6 \
    && rm -rf /var/lib/apt/lists/*

# Node 24 with npm, npx and corepack, so tasks can install and test JavaScript projects
# (the service itself has no npm dependencies). Only these paths: /usr/local also holds Python.
COPY --from=node:24 /usr/local/bin/node /usr/local/bin/node
COPY --from=node:24 /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && if [ -e /usr/local/lib/node_modules/corepack/dist/corepack.js ]; then \
         ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack; fi \
    && node --version && npm --version && npx --version

# PowerShell 7, pinned.
RUN mkdir -p /opt/microsoft/powershell/7 \
    && curl -fsSL "https://github.com/PowerShell/PowerShell/releases/download/v${PWSH_VERSION}/powershell-${PWSH_VERSION}-linux-x64.tar.gz" \
       -o /tmp/powershell.tar.gz \
    && tar -xzf /tmp/powershell.tar.gz -C /opt/microsoft/powershell/7 \
    && chmod +x /opt/microsoft/powershell/7/pwsh \
    && ln -s /opt/microsoft/powershell/7/pwsh /usr/bin/pwsh \
    && rm /tmp/powershell.tar.gz

# PowerShell tooling, pinned.
RUN pwsh -NoLogo -NonInteractive -Command \
      "Set-PSRepository -Name PSGallery -InstallationPolicy Trusted; \
       Install-Module -Name Pester -RequiredVersion ${PESTER_VERSION} -Scope AllUsers -Force -SkipPublisherCheck; \
       Install-Module -Name PSScriptAnalyzer -RequiredVersion ${PSSA_VERSION} -Scope AllUsers -Force"

# The coding engine.
COPY coder/requirements-engine.txt /tmp/requirements-engine.txt
RUN pip install --no-cache-dir -r /tmp/requirements-engine.txt
COPY orch /opt/orch/orch
# The engine runs as a worker uid: it must be able to read its own code whatever umask the build checkout had.
RUN chmod -R a+rX,go-w /opt/orch
RUN git config --system --add safe.directory '*'

# Unprivileged worker users: one uid per concurrent task (WORKER_UID .. WORKER_UID+15).
RUN for i in $(seq 1001 1016); do \
      groupadd -g "$i" "coder$i" && useradd -u "$i" -g "$i" -M -N -s /usr/sbin/nologin "coder$i"; \
    done

# The service.
WORKDIR /app
COPY coder/package.json ./
COPY coder/src ./src
COPY coder/public ./public
COPY coder/scripts ./scripts
RUN chmod -R a+rX,go-w /app && mkdir -p /data

VOLUME ["/data"]
EXPOSE 3078

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3078/healthz >/dev/null || exit 1

# Runs as root on purpose: it clones as root, then drops to a worker uid per task.
# The compose file drops every capability except the ones needed for that.
CMD ["node", "src/server.js"]
