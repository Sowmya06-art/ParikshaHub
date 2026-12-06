# Dockerfile

FROM node:20-alpine

WORKDIR /app

# Prisma requires OpenSSL on Alpine Linux
RUN apk add --no-cache openssl

COPY package*.json ./
RUN npm config set fetch-retries 5 \
 && npm config set fetch-retry-mintimeout 20000 \
 && npm config set fetch-retry-maxtimeout 120000 \
 && npm config set maxsockets 3 \
 && npm install --no-audit --no-fund

COPY prisma ./prisma
RUN npx prisma generate

COPY tsconfig.json ./
COPY src ./src

CMD ["npx", "tsx", "src/services/application-service.ts"]