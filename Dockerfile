# Build the web app, embed it in the Go binary, ship a tiny static image.
#
# Each image is pinned by its digest as well as its tag, so a server builds the
# same thing every time (and a cached image never stands in for a newer one):
# Dependabot (.github/dependabot.yml) proposes newer digests once a month.

FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY VERSION /src/VERSION
COPY web/ ./
RUN mkdir -p ../server/public && npm run build

# A recent Go release: go.mod's version is only the oldest that can build it.
FROM golang:1.27-alpine@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS server
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
COPY VERSION /src/VERSION
COPY --from=web /src/server/public ./public
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=$(cat /src/VERSION)" -o /out/yourfile-here .

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=server /out/yourfile-here /yourfile-here
EXPOSE 8080
ENTRYPOINT ["/yourfile-here"]
