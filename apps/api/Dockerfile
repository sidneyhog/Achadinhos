FROM node:22-bookworm
WORKDIR /app
RUN apt-get update && apt-get install -y python3 make g++ tini && rm -rf /var/lib/apt/lists/*
# Lockfile versionado + npm ci: a imagem instala exatamente as versões auditadas.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN chmod +x /app/docker-entrypoint.sh
ENV PORT=4000
EXPOSE 4000
# tini repassa os sinais do Docker; o entrypoint troca "npx tsx" por node direto (ver o script).
ENTRYPOINT ["/usr/bin/tini", "--", "/app/docker-entrypoint.sh"]
CMD ["npx", "tsx", "src/index.ts"]
