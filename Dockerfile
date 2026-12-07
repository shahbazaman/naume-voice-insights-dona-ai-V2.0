# syntax=docker/dockerfile:1

FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json ./
COPY backend/package*.json ./backend/
COPY frontend/package*.json ./frontend/

RUN npm ci --prefix backend && npm ci --prefix frontend

COPY backend ./backend
COPY frontend ./frontend

RUN npm run build --prefix backend && npm run build --prefix frontend

FROM node:22-alpine AS prod-deps
WORKDIR /app

COPY backend/package*.json ./backend/
RUN npm ci --omit=dev --prefix backend

FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=4000
ENV SERVE_FRONTEND=true

COPY package.json ./
COPY backend/package.json ./backend/
COPY --from=prod-deps /app/backend/node_modules ./backend/node_modules
COPY --from=builder /app/backend/dist ./backend/dist
COPY --from=builder /app/frontend/dist ./frontend/dist

RUN chown -R node:node /app
USER node

EXPOSE 4000
CMD ["npm", "start"]
