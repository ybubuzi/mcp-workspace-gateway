FROM mirror.ccs.tencentyun.com/library/node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --fetch-retries=1 --fetch-timeout=30000 && npm cache clean --force
COPY src/gateway.js src/protocol.js src/shared.js src/relay.js src/execution.js src/events.js src/probe.js src/wait-lab.js src/wait-matrix.js src/active-channel.js src/owner.js src/upstreams.js src/console.js src/plugin-keys.js src/policy.js src/admin.html src/workspace.html ./src/
USER node
ENV CONTAINER=1 NODE_ENV=production
CMD ["node","--max-old-space-size=128","src/gateway.js","/run/private/gateway.json"]
