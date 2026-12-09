# Instructions for agents working in this repository

## Deploying to the shared VPS

This app is deployed on a VPS that **already runs other applications**. Keeping them running matters more than finishing the install.

**Use the installer.** `sudo ./yourfile install` carries out the three phases below: it checks the server without changing anything, picks free ports, records how every other nginx site responds, shows its plan and asks before changing anything, then verifies the result and compares the other sites against the baseline. `sudo ./yourfile doctor` diagnoses an existing install, `update` upgrades it, `https` switches it to Cloudflare Full (strict), and `uninstall` removes exactly what it added.

Running it without a terminal (as an agent):

1. Answers come from environment variables: `DOMAIN` (required), `TURN_DOMAIN` (default `turn.<domain>`), `PUBLIC_IP` (detected), and `CF_API_TOKEN` for Full (strict). Without a token it uses Flexible.
2. Run it once **without** `--yes`. With no terminal it never waits: it runs every check, prints the plan, answers "no" to "Go ahead?" and stops with "Nothing was changed".
   ```sh
   sudo DOMAIN=yourfile.here CF_API_TOKEN='<token from the owner>' ./yourfile install
   ```
3. Show the owner the checks and the plan. Only after they approve, run the same command with `--yes`.
4. Report the "Checking the result" section, then run `sudo ./yourfile doctor`.

The Cloudflare API token is a secret: pass it only as the environment variable on the command line. Never write it to a file, `.env`, a commit or a log, and never print it. The installer doesn't store it.

Follow the manual phases only if the installer can't be used, and get the owner's explicit approval before each change.

### Ground rules

This project owns only:

- the Docker Compose project `yourfile-here` (services `app` and `turn`, the `yourfile-here:latest` and `yourfile-here-turn:latest` images and the `yourfile-here_*` networks, including the TURN network's bridge `yf-turn`)
- once the owner turns it on (`sudo ./yourfile p2p`): the relay for apps, the same project's service `p2p`, running the public image `n0computer/iroh-relay` at the build `docker-compose.yml` pins (uninstalling removes the image only if this project brought it to the server), and its certificate and key in `/etc/ssl/yourfile-here/` (`p2p-relay.crt`, `p2p-relay.key`)
- one nginx site file for `yourfile.here` (and its `sites-enabled` symlink)
- firewall allow rules for the TURN ports (both relays) and, once it's on, the relay for apps' two ports, if a firewall is active
- the nftables table `inet yourfile_here` (the UDP guard, `deploy/udp-guard.nft`: drops UDP leaving `yf-turn` that is fragmented or larger than 1500 bytes) and the systemd unit `yourfile-here-firewall.service` that loads it at boot (`/etc/systemd/system/yourfile-here-firewall.service`)
- its own Docker builder `yourfile-here` (a buildx builder with the docker-container driver, kept in `.buildx/` in this directory, not in anyone's `~/.docker`, so it isn't among the builders others see and never becomes their default): its container `buildx_buildkit_yourfile-here0`, which runs only while it builds (at most 2 GB of memory, lower CPU priority than other containers), its volume `buildx_buildkit_yourfile-here0_state` (this project's build cache), and the image `moby/buildkit` at the build `yourfile` pins (uninstalling removes it only if this project brought it to the server)
- this repository directory (with `.buildx/`) and its `.env`

Everything else on the server belongs to someone else. Never stop, restart, remove or edit other containers, images, volumes, networks, systemd services, nginx files or firewall rules, or other nftables tables (only ever `nft ... table inet yourfile_here`, never `nft flush ruleset`).

Never run:

- `docker system prune`, `docker volume prune`, `docker network prune`, `docker image prune -a`, or any `docker rm`/`docker stop` that could match other containers
- `docker builder prune` or `docker buildx prune` on Docker's built-in builder (its cache is every project's): this project's build cache is in its own builder, and `sudo ./yourfile clean` is the way to clear it
- `systemctl restart nginx` or `systemctl stop nginx` (use `nginx -t`, then a reload)
- `ufw reset`, `ufw enable` on a server where ufw is inactive, `iptables -F`, or anything that rewrites existing rules
- `apt upgrade`/`apt full-upgrade`, or upgrades of Docker or nginx: they can restart services

If something conflicts with another app, change this project, not the other app. If a change can't be made without touching something else, stop and ask.

Keep secrets out of the conversation: generate `TURN_SECRET` on the server straight into `.env`, never print `.env`, and never commit it. The TURN container gets the secret through its environment and keeps it off coturn's command line, so `ps` doesn't show it either.

Use `sudo` where needed. If `docker` says permission denied, use `sudo docker`; do not add users to groups without asking.

### Phase 1: look, change nothing

Run read-only checks and report a short summary:

```sh
cat /etc/os-release; nproc; free -h; df -h /
docker --version; docker compose version
sudo docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Status}}'
sudo docker network ls
sudo ss -tulpn                       # who uses 80, 443, 8080, 3478, 3479, 49160-49200 and 49300-49499?
nginx -v; sudo nginx -T 2>/dev/null | grep -nE 'server_name|listen|include|upstream|map '
ls /etc/nginx/sites-enabled /etc/nginx/conf.d 2>/dev/null
sudo ufw status verbose 2>/dev/null || sudo nft list ruleset 2>/dev/null | head -50
curl -4 -s https://ifconfig.me; echo
getent hosts yourfile.here turn.yourfile.here
```

Also record a **baseline** for every existing nginx site: for each `server_name`, note the status code of `curl -s -o /dev/null -w '%{http_code}' -H 'Host: <name>' http://127.0.0.1/`. Compare against it after every change.

Check in particular:

- **Port 8080** on 127.0.0.1 (the app). If taken, pick a free port such as 18080.
- **3478 tcp/udp** (TURN). If another TURN server already uses it, stop and ask.
- **49160-49200 udp** (TURN relay). If any are taken, pick another free range of about 40 ports.
- **3479 udp and 49300-49499 udp** (the relay for transfers' extra connections, "lanes": a second coturn in the TURN container). If taken, pick another free port and a free range of up to 200 ports (`TURN_LANE_PORT`, `TURN_LANE_MIN_PORT`, `TURN_LANE_MAX_PORT`); Docker runs a process of about 1.7 MB per published port.
- **3340 tcp and 7842 udp** (the relay for apps; only once the owner turns it on). `sudo ./yourfile p2p` picks free ones in 3340-3350 (TCP) and 7842-7850 (UDP) itself.
- **nginx**: no existing `server_name yourfile.here`; whether the server uses `sites-available`/`sites-enabled` or `conf.d`; no other `upstream yourfile_app`, `$yourfile_connection` map, `$yourfile_via_cloudflare` geo, or `yourfile_site`/`yourfile_visitor` connection zones (the site file declares these at the http level); `worker_processes` and `worker_connections`, which set this site's connection limit.
- **Memory**: the containers are capped at 256 MB each, and the first build needs roughly 1-2 GB while it runs (this project's builder is capped at 2 GB).
- **Docker buildx**: `docker buildx version` works (Docker's own plugin), so the project builds with a builder of its own; without it, the installer builds with Docker's built-in builder and says that its cache is then shared.
- **DNS**: `turn.yourfile.here` should resolve to this server's public IP (DNS only in Cloudflare). `yourfile.here` should resolve to Cloudflare addresses (proxied, SSL mode Flexible).

Then present the plan: the exact files, ports and rules you will add. Wait for approval.

### Phase 2: install, one approved step at a time

1. **Docker**: if missing, ask before installing it (the distribution package or Docker's official repository). Never upgrade an existing install.
2. **Configuration**:
   ```sh
   cp .env.example .env && chmod 600 .env
   sed -i "s/^PUBLIC_IP=.*/PUBLIC_IP=$(curl -4 -s https://ifconfig.me)/" .env
   sed -i "s/^TURN_SECRET=.*/TURN_SECRET=$(openssl rand -hex 32)/" .env
   ```
   Set `APP_PORT`, `TURN_MIN_PORT`, `TURN_MAX_PORT`, `TURN_LANE_PORT`, `TURN_LANE_MIN_PORT` and `TURN_LANE_MAX_PORT` in `.env` if Phase 1 found conflicts. `ANDROID_APP_FINGERPRINTS` is optional: the owner gives it (the Android app's signing certificate, not a secret) when links should open in the app.
3. **Containers** (Compose only touches this project). Build with this project's own builder, as the installer does, so its cache isn't mixed into everyone's (`docker-compose.yml` builds the same two images):
   ```sh
   export BUILDX_CONFIG="$PWD/.buildx"
   sudo -E docker buildx create --name yourfile-here --driver docker-container --driver-opt memory=2g --driver-opt cpu-shares=512 \
     --driver-opt image=moby/buildkit:v0.35.1@sha256:baf6138eb8c37644800c7c913fba051e840ebb9ba13eaf92d92ef9a1712d0b4c   # the image `yourfile` pins (BUILDKIT_IMAGE)
   sudo -E docker buildx build --builder yourfile-here --load -t yourfile-here:latest --label com.docker.compose.project=yourfile-here .
   sudo -E docker buildx build --builder yourfile-here --load -t yourfile-here-turn:latest --label com.docker.compose.project=yourfile-here -f deploy/turn.Dockerfile deploy
   sudo -E docker buildx stop yourfile-here
   sudo docker compose up -d
   sudo docker compose ps          # app becomes "healthy"
   curl -s http://127.0.0.1:${APP_PORT:-8080}/healthz
   ```
4. **nginx**: copy `deploy/nginx/site.conf.template` to `/etc/nginx/sites-available/yourfile.here` and symlink it into `sites-enabled` (or copy it to `conf.d/yourfile.here.conf` on servers that use that layout). In the copy, replace `__DOMAIN__` with the domain, `__APP_PORT__` with `APP_PORT`, `__SITE_CONN__` with a fifth of `worker_processes` × `worker_connections` (count `auto` as the number of CPUs; at least 64) and `__VISITOR_CONN__` with 64, and delete the `listen [::]:80;` line if the server has no IPv6. Then:
   ```sh
   sudo nginx -t && sudo systemctl reload nginx
   ```
   If `nginx -t` fails, remove only the file you added, run `nginx -t` again, and report. Never reload a config that failed the test.
5. **Firewall**: only if one is active, add allow rules for this project and nothing else:
   ```sh
   sudo ufw allow 3478/tcp comment 'yourfile.here TURN'
   sudo ufw allow 3478/udp comment 'yourfile.here TURN'
   sudo ufw allow 49160:49200/udp comment 'yourfile.here TURN relay'
   sudo ufw allow 3479/udp comment 'yourfile.here TURN lanes'
   sudo ufw allow 49300:49499/udp comment 'yourfile.here TURN lanes relay'
   ```
   Port 80 should already be open for nginx. If no firewall is active, say so and leave it that way.

### Phase 3: verify

```sh
curl -s -H 'Host: yourfile.here' http://127.0.0.1/healthz
curl -s -o /dev/null -w '%{http_code}\n' --max-time 3 -H 'Host: yourfile.here' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' 'http://127.0.0.1/ws?role=sender'   # expect 101
curl -sI https://yourfile.here | head -1
curl -s -o /dev/null -w '%{http_code}\n' --max-time 4 -H 'Host: yourfile.here' "http://$(curl -4 -s https://ifconfig.me)/healthz"   # expect 000: only Cloudflare gets in
sudo docker compose logs --tail 20 turn
```

Re-run the Phase 1 baseline for every other site and confirm nothing changed. Report the results.

From a machine with Chrome, `FORCE_RELAY=1 BASE_URL=https://yourfile.here npm --prefix web run e2e` proves TURN works end to end: the link, nearby and app suites run with every byte relayed (the goodbye, resume, offline, relay, subnets, hotspot and isolated suites, and the app suite's server-error check, skip themselves). `sudo ./yourfile doctor` also asks the relay for a session and reports when it's full (486), checks that the app gives the relay's credentials to a device in nearby mode and to nobody else (it opens a nearby session as a browser does, and closes it again), and checks the UDP guard.

### Rollback

`sudo ./yourfile uninstall` removes the containers, this project's builder and its build cache, the nginx site (then tests and reloads nginx), the UDP guard and the firewall rules recorded in `.env`. By hand:

```sh
sudo docker compose down
sudo BUILDX_CONFIG="$PWD/.buildx" docker buildx rm yourfile-here   # its container and its cache (volume) too
sudo docker image rm moby/buildkit:v0.35.1   # only if BUILDKIT_IMAGE_PULLED=1 in .env (this project brought it)
sudo rm /etc/nginx/sites-enabled/yourfile.here /etc/nginx/sites-available/yourfile.here
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl disable --now yourfile-here-firewall.service    # also deletes table inet yourfile_here
sudo rm /etc/systemd/system/yourfile-here-firewall.service && sudo systemctl daemon-reload
sudo ufw delete allow 3478/tcp; sudo ufw delete allow 3478/udp; sudo ufw delete allow 49160:49200/udp
sudo ufw delete allow 3479/udp; sudo ufw delete allow 49300:49499/udp
sudo ufw delete allow 3340/tcp; sudo ufw delete allow 7842/udp     # only if the relay for apps was on (its ports in .env)
```

### The relay for apps

Off until the owner asks for it. The phone and desktop apps send to each other over QUIC; the relay for apps (an iroh relay, the `p2p` service, `deploy/iroh-relay.toml`) introduces two apps on different networks so they can connect directly, and carries their connection when they can't. `sudo ./yourfile p2p` picks free ports, makes the relay a self-signed certificate for `TURN_DOMAIN` (the app hands it to the apps, which trust it for that relay alone), starts the relay, checks it answers, and only then restarts the app so it tells apps about it; if the relay doesn't come up, it turns it off again and the app is left as it was. As with `install`, run it once without `--yes` to get the plan (with no terminal it answers "no" and changes nothing), show it to the owner, and run it with `--yes` only after they approve. The relay lets in only apps the site knows, at most 25 MB/s each; `sudo ./yourfile doctor` checks it while it's on.

`sudo ./yourfile doctor` checks the relay from the server: that it answers on 127.0.0.1 and at `TURN_DOMAIN`'s public address with its own certificate, and that its UDP port answers QUIC. Whether the hosting company's firewall lets the internet in can only be seen from outside: the **Live check** workflow does that from a GitHub runner (Actions → Live check → Run workflow, or `gh workflow run live.yml`). It runs `web/e2e/live-p2p.mjs`, which needs only Node 22 and the app's command-line tool (`cargo build --release --manifest-path app/Cargo.toml -p yourfile-cli`), starts no server or relay of its own, needs no root and changes nothing (no iptables, no sysctl): it checks the relay's TCP port, certificate and UDP port the way an app does, then sends a file between two copies of the tool through the site, once only through the relay for apps and once free to connect directly, and says which way each went, how fast, and what failed (DNS, a blocked port, the certificate, or the relay turning the apps away). On the server itself it works too, without Node or Rust installed, through Docker, but building the tool takes about 10 minutes and up to 2 GB of memory, so do it when the server is quiet, and remember that from there it can't see the hosting company's firewall:

```sh
sudo docker run --rm -v "$PWD/app":/app -w /app rust:1-bookworm cargo build --locked --release -p yourfile-cli
sudo docker run --rm --network host -v "$PWD":/w -w /w node:22-bookworm-slim node web/e2e/live-p2p.mjs
sudo rm -rf app/target    # the build, when done (and: sudo docker image rm rust:1-bookworm node:22-bookworm-slim)
```

`sudo ./yourfile p2p off` stops it, restarts the app without it and closes the ports it opened in the firewall; the certificate, ports and token stay in `.env` and `/etc/ssl/yourfile-here/` for the next time. By hand:

```sh
sudo sed -i 's/^P2P_RELAY_URLS=.*/P2P_RELAY_URLS=/; s/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=/' .env
sudo docker compose --profile p2p rm -sf p2p && sudo docker compose up -d app
sudo ufw delete allow 3340/tcp; sudo ufw delete allow 7842/udp     # the ports in .env (P2P_PORT, P2P_QUIC_PORT)
```

### Updating

`sudo ./yourfile update` pulls, rebuilds and restarts only this project, and re-renders the nginx site from the template (keeping the old one if `nginx -t` fails). On an install from before 0.6.0 it first picks free ports for the lanes' relay, saves them in `.env` and, if a firewall is active, allows them (recorded for uninstall).

It builds the new version with this project's own builder while the old one keeps running, and restarts the containers only once that worked. After a successful build it keeps only that build's cache (the next update starts from it: the web app's and the server's dependencies, the base images) and removes the rest of this project's cache, and this project's old images that no tag points at any more, each by its own id. If the builder can't be started (no buildx, or BuildKit's image can't be pulled) or fails to build, it builds with Docker's built-in builder instead and says so: that cache is shared, and nothing of this project cleans it.

### Cleaning the build cache

`sudo ./yourfile clean` shows what of this project's build cache and old images can go: everything but the newest build's cache, which the next update starts from. Without `--yes` it changes nothing (and says so); with `--yes` it removes that and reports what it freed and what it left. Run it without `--yes` first and show the owner what it would remove. It reads the cache with BuildKit's own tool in this project's builder and removes each record by its id there, so nothing outside that builder can be reached. `sudo ./yourfile doctor` shows the cache's size, and says when it's larger than 5 GB.

Builds before 0.17.3 used Docker's built-in builder, whose cache every project on the server shares; `clean` never touches it. What those builds left there can only be told apart from other projects' cache by its descriptions, which aren't reliable (BuildKit reuses records across builds and overwrites them), so clear it only by hand, with the owner, one id at a time (`docker builder prune -f --filter id=<id>`), or leave it to Docker's own garbage collection.

## Changing the code

- Before pushing, run `make test` (Go vet and tests, TypeScript check, translations, the transfer unit tests) and the end-to-end suites the change touches: `make e2e E2E_SUITES="relay"` runs only the suites named (the files in `web/e2e/`). CI runs every suite on each push, in parallel jobs (`.github/workflows/ci.yml`), so a full `make e2e` is only worth it locally for a change that reaches every transfer (connections, signaling, the transfer protocol). Check CI's result before building on the change. A new suite goes in `web/package.json`'s `e2e` script and in one of CI's jobs, which CI checks.
- The protocol between devices (`docs/PROTOCOL.md`) is shared with the app's core (`app/core`, Rust): frames, offers, encryption and the short code have worked examples in `protocol/vectors/`, made by the web app's code (`web/test/vectors.test.ts`) and checked by both. Changing any of them on purpose means changing the document, remaking the vectors (`UPDATE_VECTORS=1 npm --prefix web run unit`) and changing the core (`cd app && cargo test`) together.
- A change to the app (`app/`) is checked with `cd app && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test`, and, when it touches connections or transfers, against browsers: `make app && make e2e E2E_SUITES=native`. So is a change to the web app's transfers or signaling, which the app has to keep up with.
- The app's interface (`app/ui`, Flutter; see its README) is checked with `make app-check`: `flutter analyze`, the screens with a fake core, and the bridge with the real one. Its own workflow (`.github/workflows/app.yml`) runs that and builds the app for every system, as a release has it, when the app changes; a change to only the Dart or Android side doesn't run the browser suites. A release publishes those builds rather than building again (`.github/tested-builds.sh`), so it can only be run once the App workflow has passed for the commit. After changing the bridge's Rust side (`app/ui/rust/src/api/`), make both generated sides again (`flutter_rust_bridge_codegen generate` in `app/ui`) and commit them. Signing keys and keystores are never committed: releases take theirs from the repository's secrets.
- Every text on screen goes through `t()` from `web/src/lib/i18n.ts`, written in English. A new or changed text needs its translation in every catalog in `web/src/i18n/` (`node web/scripts/i18n.mjs missing <lang>` lists them); `make test` fails until it has them. The app's texts (`t()` in `app/ui/lib`) are translated in the same catalogs; `node web/scripts/i18n.mjs app` then writes the app's own copies of them (`app/ui/assets/i18n/`), and `make test` fails while those are behind.
- The help pages (`web/help/`, one page per topic, made into plain pages at `/help/<lang>/` by `npm run build`) say what the app does, step by step: a change to what a person sees or does needs them changed too. The texts only they say have catalogs of their own (`web/help/i18n/`; `node web/scripts/i18n.mjs help-missing <lang>` lists what's missing), and a button they name comes from the app's catalog, so it reads as the app says it. Their screenshots are of the real app, in each language (`web/help/shots/<lang>/`): after a change to a screen they show, make them again with `node web/scripts/help-shots.mjs` (after `make build`; `SHOTS=nearby node web/scripts/help-shots.mjs fa` makes only that scene, in that language).
- The service worker is built from `web/sw.js`; don't add one to `web/public/`. Installed apps reload into every new build by themselves (`web/src/lib/update.ts`), so anything that must not be interrupted by an update (a new kind of transfer, say) has to call `useBusy`.
- What the app gives devices (`/api/config`) is checked by `doctor` on a server, with the installer's own functions; `deploy/check-doctor.sh` runs them in CI against the image built from the commit (locally: `make build && deploy/check-doctor.sh bin/yourfile-here`). A change to what the app gives, or to those checks, has to pass it.
- Bump `VERSION` for a release; it's what people see in About. The privacy text (`web/src/components/AboutPages.tsx`) describes what the server, the relay and nginx log: update it when that changes.
- Commit as the repository owner, iProDev `<1952944+iprodev@users.noreply.github.com>`.
- Do not add AI or tool attribution anywhere: no `Co-Authored-By` lines, session links or "generated with" footers in commits or pull requests, and no assistant or tool names in code or docs.
