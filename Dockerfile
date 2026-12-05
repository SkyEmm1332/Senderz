FROM node:22-alpine

ENV NODE_ENV=production \
    SENDERZ_HOST=0.0.0.0 \
    SENDERZ_INBOX=/tmp/PhoneDrop

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

RUN mkdir -p /app/data /tmp/PhoneDrop \
    && chown -R node:node /app /tmp/PhoneDrop

USER node

EXPOSE 10000

CMD ["node", "server/index.js"]
