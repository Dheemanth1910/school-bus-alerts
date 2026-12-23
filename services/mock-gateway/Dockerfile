FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared ./packages/shared
COPY services/mock-gateway ./services/mock-gateway

RUN npm ci
RUN npm run --workspace=packages/shared build
RUN npm run --workspace=services/mock-gateway build

FROM node:22-alpine AS runner
WORKDIR /app

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/services/mock-gateway/package.json ./services/mock-gateway/
COPY --from=builder /app/services/mock-gateway/dist ./services/mock-gateway/dist
COPY --from=builder /app/node_modules ./node_modules

EXPOSE 4001
CMD ["node", "services/mock-gateway/dist/index.js"]
