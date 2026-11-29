BIN := bin/yourfile-here
VERSION := $(shell cat VERSION)
E2E_ADDR := 127.0.0.1:18080

.PHONY: all web build run test e2e clean

all: build

# Build the web app into server/public, where the Go binary embeds it.
web:
	cd web && npm ci && npm run build

build: web
	cd server && go build -trimpath -ldflags "-s -w -X main.version=$(VERSION)" -o ../$(BIN) .

run: build
	./$(BIN)

test:
	cd server && go vet ./... && go test -race ./...
	cd web && npm run typecheck && npm run -s i18n && npm run -s unit

# Two headless Chrome tabs, one real WebRTC transfer. Needs Chrome (CHROME_PATH).
e2e: build
	@ICE_SERVERS='[]' ADDR=$(E2E_ADDR) ./$(BIN) & pid=$$!; \
	trap "kill $$pid" EXIT; sleep 1; \
	cd web && BASE_URL=http://$(E2E_ADDR) npm run e2e

clean:
	rm -rf bin
	find server/public -mindepth 1 ! -name .gitkeep -delete
