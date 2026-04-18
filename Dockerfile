FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends ripgrep git ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev

COPY server.mjs ./

ENV NODE_ENV=production
ENV CLAUDE_BIN=/app/node_modules/.bin/claude
ENV CLAUDE_PROXY_PORT=4823

EXPOSE 4823
CMD ["node", "server.mjs"]
