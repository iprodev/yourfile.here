BIN := bin/yourfile-here
VERSION := $(shell cat VERSION)
E2E_ADDR := 127.0.0.1:18080

.PHONY: all web build run test app e2e clean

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

# The app's core and its command-line tool (app/, Rust), which e2e/native.mjs
# runs against the web app: make app && make e2e E2E_SUITES=native.
app:
	cd app && cargo build --release -p yourfile-cli

# Two headless Chrome tabs, one real WebRTC transfer. Needs Chrome (CHROME_PATH).
# E2E_SUITES runs only those (make e2e E2E_SUITES="link relay"), as CI's
# parallel jobs do; left empty, all of them.
E2E_SUITES ?=
e2e: build
	@ICE_SERVERS='[]' ADDR=$(E2E_ADDR) ./$(BIN) & pid=$$!; \
	trap "kill $$pid" EXIT; sleep 1; \
	cd web && if [ -n "$(E2E_SUITES)" ]; then \
		for suite in $(E2E_SUITES); do BASE_URL=http://$(E2E_ADDR) node e2e/$$suite.mjs || exit 1; done; \
	else BASE_URL=http://$(E2E_ADDR) npm run e2e; fi

clean:
	rm -rf bin
	find server/public -mindepth 1 ! -name .gitkeep -delete
