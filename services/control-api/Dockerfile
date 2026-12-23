FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared ./packages/shared
COPY apps/dashboard ./apps/dashboard
COPY tools/simulator ./tools/simulator
COPY services/control-api ./services/control-api

RUN npm ci
RUN npm run --workspace=packages/shared build
RUN npm run --workspace=apps/dashboard build
RUN npm run --workspace=@school-bus/simulator build
RUN npm run --workspace=services/control-api build

FROM node:22-alpine AS runner
WORKDIR /app

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/packages/shared ./packages/shared
COPY --from=builder /app/apps/dashboard/dist ./apps/dashboard/dist
COPY --from=builder /app/tools/simulator ./tools/simulator
COPY --from=builder /app/services/control-api/package.json ./services/control-api/
COPY --from=builder /app/services/control-api/dist ./services/control-api/dist
COPY --from=builder /app/node_modules ./node_modules

EXPOSE 3000
CMD ["node", "services/control-api/dist/index.js"]
