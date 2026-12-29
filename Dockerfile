FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production
COPY package.json archive.js router.js server.js ./
COPY public/ ./public/
RUN install -d -m 0700 -o node -g node /app/data

USER node
EXPOSE 8787
CMD ["node", "server.js", "--container"]
