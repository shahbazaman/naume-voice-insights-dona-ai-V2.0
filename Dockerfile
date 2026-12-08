FROM node:24-alpine AS builder
WORKDIR /app

COPY package.json ./
COPY backend/package.json backend/package-lock.json ./backend/
COPY frontend/package.json frontend/package-lock.json ./frontend/

RUN npm ci --prefix backend && npm ci --prefix frontend

COPY backend ./backend
COPY frontend ./frontend

RUN npm run build --prefix backend && npm run build --prefix frontend

FROM node:24-alpine AS runner
WORKDIR /app

RUN apk add --no-cache ffmpeg

ENV NODE_ENV=production
ENV PORT=4000
ENV SERVE_FRONTEND=true

COPY package.json ./
COPY backend/package.json backend/package-lock.json ./backend/
RUN npm ci --omit=dev --prefix backend

COPY --from=builder /app/backend/dist ./backend/dist
COPY --from=builder /app/frontend/dist ./frontend/dist

RUN chown -R node:node /app
USER node

EXPOSE 4000
CMD ["npm", "start"]
