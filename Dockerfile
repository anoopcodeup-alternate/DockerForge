# Use an official Node runtime as parent image
FROM node:20-alpine AS deps

# Install Docker CLI and Git so DockerForge can clone & execute target docker builds
RUN apk add --no-cache git docker-cli

WORKDIR /app

# Copy dependency configs and install (cached layer)
COPY package*.json ./
RUN npm ci

# ---- Builder stage ----
FROM deps AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Set production env BEFORE building so Next.js optimises the bundle correctly
ENV NODE_ENV=production
RUN npm run build

# ---- Runner stage ----
FROM node:20-alpine AS runner
WORKDIR /app

# Re-install Docker CLI and Git in the final image (needed at runtime)
RUN apk add --no-cache git docker-cli

ENV NODE_ENV=production
ENV PORT=3000

COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

EXPOSE 3000

CMD ["node", "server.js"]
