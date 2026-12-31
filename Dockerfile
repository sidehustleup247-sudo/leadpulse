FROM node:22-slim AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --include=dev
COPY server/src ./server/src
RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy compiled server + root frontend static assets + vendored MapLibre CSP bundle
COPY --from=builder /app/server/dist ./server/dist
COPY *.html *.js *.css ./
COPY vendor ./vendor

USER node
EXPOSE 8080
CMD ["npm", "start"]
