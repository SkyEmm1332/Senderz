FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY server ./server
COPY public ./public

ENV PHONEBRIDGE_DATA=/data
ENV PHONEBRIDGE_INBOX=/data/inbox

EXPOSE 4790

CMD ["node", "server/index.js"]
