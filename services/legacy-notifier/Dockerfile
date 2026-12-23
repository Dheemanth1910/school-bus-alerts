FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared ./packages/shared
COPY services/legacy-notifier ./services/legacy-notifier

RUN npm ci
RUN npm run --workspace=packages/shared build
RUN npm run --workspace=services/legacy-notifier build

FROM node:22-alpine AS runner
WORKDIR /app

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/services/legacy-notifier/package.json ./services/legacy-notifier/
COPY --from=builder /app/services/legacy-notifier/dist ./services/legacy-notifier/dist
COPY --from=builder /app/node_modules ./node_modules

EXPOSE 3000
CMD ["node", "services/legacy-notifier/dist/index.js"]
