ARG NODE_IMAGE=node:22-bookworm-slim
ARG RUNTIME_NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/cli/package.json packages/cli/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/electron/package.json packages/electron/package.json
COPY packages/ui/package.json packages/ui/package.json
RUN npm ci

COPY . .
RUN if ls docker/local-ai-gateway/*.tgz >/dev/null 2>&1; then \
    npm install --no-save docker/local-ai-gateway/*.tgz; \
  fi
RUN npm run build:docker

FROM ${NODE_IMAGE} AS cli
ARG CCR_CLI_VERSION=3.1.3
RUN npm install -g --prefix /opt/ccr-cli @musistudio/claude-code-router@${CCR_CLI_VERSION} \
  && npm cache clean --force

FROM ${NODE_IMAGE} AS s3sdk
WORKDIR /opt/ccr-s3-sdk
ARG CCR_S3_SDK_VERSION=3.1166.0
RUN npm install @aws-sdk/client-s3@${CCR_S3_SDK_VERSION} \
  && npm cache clean --force

FROM ${NODE_IMAGE} AS production-deps
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
RUN npm ci --omit=dev --workspace=@claude-code-router/core --include-workspace-root=false \
  && npm cache clean --force

FROM ${RUNTIME_NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    CCR_DATA_DIR=/data \
    CCR_WEB_HOST=127.0.0.1 \
    CCR_WEB_PORT=3459 \
    CCR_NGINX_PORT=8080 \
    CCR_GATEWAY_HOST=127.0.0.1 \
    CCR_GATEWAY_PORT=3456 \
    CCR_PUBLIC_HOST=127.0.0.1 \
    CCR_PUBLIC_PORT=3458 \
    NODE_PATH=/opt/ccr-s3-sdk/node_modules

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates libstdc++6 nginx dropbear-bin \
  && rm -rf /var/lib/apt/lists/* \
  && rm -f /etc/nginx/sites-enabled/default /etc/nginx/conf.d/default.conf \
  && rm -rf \
    /opt/yarn-* \
    /usr/local/bin/corepack \
    /usr/local/bin/npm \
    /usr/local/bin/npx \
    /usr/local/bin/yarn \
    /usr/local/bin/yarnpkg \
    /usr/local/include/node \
    /usr/local/lib/node_modules/corepack \
    /usr/local/lib/node_modules/npm \
    /usr/local/share/doc \
    /usr/local/share/man

COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY --from=production-deps /app/node_modules node_modules

COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/ui/dist/renderer /usr/share/nginx/html
COPY --from=cli /opt/ccr-cli /opt/ccr-cli
COPY --from=s3sdk /opt/ccr-s3-sdk/node_modules /opt/ccr-s3-sdk/node_modules
COPY docker/entrypoint.sh /usr/local/bin/ccr-docker-entrypoint
COPY docker/pm2.config.cjs docker/pm2.config.cjs
COPY docker/log-export.cjs docker/log-export.cjs
COPY docker/audit-export.cjs docker/audit-export.cjs
COPY docker/home-egress-failover/failover-proxy.mjs docker/home-egress-failover/failover-proxy.mjs
COPY docker/home-egress-failover/run.mjs docker/home-egress-failover/run.mjs

RUN ln -s /opt/ccr-cli/bin/ccr /usr/local/bin/ccr \
  && chmod +x /usr/local/bin/ccr-docker-entrypoint \
  && mkdir -p /data /run/nginx /var/lib/nginx /var/log/nginx

VOLUME ["/data"]
EXPOSE 8080 22

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.CCR_NGINX_PORT || '8080') + '/').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["ccr-docker-entrypoint"]
