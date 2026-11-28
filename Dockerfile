# Build the web app, embed it in the Go binary, ship a tiny static image.

FROM node:22-alpine AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY VERSION /src/VERSION
COPY web/ ./
RUN mkdir -p ../server/public && npm run build

# The newest Go release: go.mod's version is only the oldest that can build it.
FROM golang:1.27-alpine AS server
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
COPY VERSION /src/VERSION
COPY --from=web /src/server/public ./public
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=$(cat /src/VERSION)" -o /out/yourfile-here .

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=server /out/yourfile-here /yourfile-here
EXPOSE 8080
ENTRYPOINT ["/yourfile-here"]
