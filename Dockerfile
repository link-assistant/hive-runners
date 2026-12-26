FROM node:26.15.1-trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ansible-core ca-certificates gh openssh-client \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /var/lib/hive /etc/hive
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --chown=node:node bin/ bin/
COPY --chown=node:node src/ src/
COPY --chown=node:node docs/hive-runners.md docs/generated-cli.md docs/
ENV HOST=0.0.0.0 PORT=8080 HIVE_STATE=/var/lib/hive/ledger HOME=/tmp
USER node
EXPOSE 8080
ENTRYPOINT ["node", "bin/hive-runners.js"]
CMD ["serve", "--config", "/etc/hive/config.lino"]
