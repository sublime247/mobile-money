# =============================================================================
# Stage 1: Build - Compile Go binary
# =============================================================================
FROM golang:1.22.10-alpine3.20 AS builder

WORKDIR /app

# Copy module manifests and download dependencies
COPY go.mod go.sum ./
RUN go mod download

# Copy application source (test files excluded via .dockerignore)
COPY *.go ./

# Compile Go binary statically with symbol stripping
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o ingest-go .

# =============================================================================
# Stage 2: Production Runtime - Minimal hardened final image
# =============================================================================
FROM alpine:3.20.3 AS production

RUN apk add --no-cache ca-certificates && \
    addgroup -g 1001 -S appgroup && \
    adduser -S appuser -u 1001 -G appgroup

WORKDIR /app

# Copy compiled binary from builder with non-root ownership
COPY --from=builder --chown=1001:1001 /app/ingest-go ./ingest-go

# Run as unprivileged non-root UID:GID
USER 1001:1001

EXPOSE 3002

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3002/healthz || exit 1

# Run Go application
CMD ["./ingest-go"]
