# =============================================================================
# Stage 1: Build - Compile TypeScript
# =============================================================================
FROM node:20.18.1-alpine3.20 AS builder
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src/ ./src/
RUN npm run build

# =============================================================================
# Stage 2: Dependencies - Install ONLY production modules
# =============================================================================
FROM node:20.18.1-alpine3.20 AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && \
    npm cache clean --force

# =============================================================================
# Stage 3: Production Runtime - Minimal hardened final image
# =============================================================================
FROM node:20.18.1-alpine3.20 AS production
ENV NODE_ENV=production

# Create unprivileged non-root UID/GID for runtime security
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001 -G nodejs

WORKDIR /app

# Copy ONLY production artifacts from earlier stages
COPY --from=deps --chown=1001:1001 /app/node_modules ./node_modules
COPY --from=builder --chown=1001:1001 /app/dist ./dist
COPY --from=builder --chown=1001:1001 /app/package.json ./

# Strip package managers from final runtime image to minimize attack surface
RUN rm -rf /usr/local/lib/node_modules/npm \
    && rm -rf /usr/local/bin/npm \
    && rm -rf /usr/local/bin/npx \
    && rm -rf /opt/yarn-* \
    && rm -rf /usr/local/bin/yarn \
    && rm -rf /usr/local/bin/yarnpkg

# Run as unprivileged non-root UID:GID
USER 1001:1001

EXPOSE 3001

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3001/healthz').then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"]

# Direct node execution (no npm start wrapper)
CMD ["node", "dist/index.js"]
