# Instructions for agents working in this repository

## Deploying to the shared VPS

This app is deployed on a VPS that **already runs other applications**. Keeping them running matters more than finishing the install. Work in the three phases below, in order, and get the owner's explicit approval before each change.

### Ground rules

This project owns only:

- the Docker Compose project `yourfile-here` (services `app` and `turn`, the `yourfile-here:latest` image and the `yourfile-here_*` networks)
- one nginx site file for `yourfile.here` (and its `sites-enabled` symlink)
- firewall allow rules for the TURN ports, if a firewall is active
- this repository directory and its `.env`

Everything else on the server belongs to someone else. Never stop, restart, remove or edit other containers, images, volumes, networks, systemd services, nginx files or firewall rules.

Never run:

- `docker system prune`, `docker volume prune`, `docker network prune`, `docker image prune -a`, or any `docker rm`/`docker stop` that could match other containers
- `systemctl restart nginx` or `systemctl stop nginx` (use `nginx -t`, then a reload)
- `ufw reset`, `ufw enable` on a server where ufw is inactive, `iptables -F`, or anything that rewrites existing rules
- `apt upgrade`/`apt full-upgrade`, or upgrades of Docker or nginx: they can restart services

If something conflicts with another app, change this project, not the other app. If a change can't be made without touching something else, stop and ask.

Keep secrets out of the conversation: generate `TURN_SECRET` on the server straight into `.env`, never print `.env`, and never commit it.

Use `sudo` where needed. If `docker` says permission denied, use `sudo docker`; do not add users to groups without asking.

### Phase 1: look, change nothing

Run read-only checks and report a short summary:

```sh
cat /etc/os-release; nproc; free -h; df -h /
docker --version; docker compose version
sudo docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Status}}'
sudo docker network ls
sudo ss -tulpn                       # who uses 80, 443, 8080, 3478 and 49160-49200?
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
- **nginx**: no existing `server_name yourfile.here`; whether the server uses `sites-available`/`sites-enabled` or `conf.d`; no other `upstream yourfile_app` or `$yourfile_connection` map.
- **Memory**: the containers are capped at 256 MB each, and the first `docker compose build` needs roughly 1-2 GB while it runs.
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
   Set `APP_PORT`, `TURN_MIN_PORT` and `TURN_MAX_PORT` in `.env` if Phase 1 found conflicts.
3. **Containers** (Compose only touches this project):
   ```sh
   sudo docker compose build
   sudo docker compose up -d
   sudo docker compose ps          # app becomes "healthy"
   curl -s http://127.0.0.1:${APP_PORT:-8080}/healthz
   ```
4. **nginx**: copy `deploy/nginx/yourfile.here.conf` to `/etc/nginx/sites-available/yourfile.here` and symlink it into `sites-enabled` (or copy it to `conf.d/yourfile.here.conf` on servers that use that layout). If `APP_PORT` isn't 8080, change the port in the copied file's `upstream`, not in the repository. Then:
   ```sh
   sudo nginx -t && sudo systemctl reload nginx
   ```
   If `nginx -t` fails, remove only the file you added, run `nginx -t` again, and report. Never reload a config that failed the test.
5. **Firewall**: only if one is active, add allow rules for this project and nothing else:
   ```sh
   sudo ufw allow 3478/tcp comment 'yourfile.here TURN'
   sudo ufw allow 3478/udp comment 'yourfile.here TURN'
   sudo ufw allow 49160:49200/udp comment 'yourfile.here TURN relay'
   ```
   Port 80 should already be open for nginx. If no firewall is active, say so and leave it that way.

### Phase 3: verify

```sh
curl -s -H 'Host: yourfile.here' http://127.0.0.1/healthz
curl -s -o /dev/null -w '%{http_code}\n' --max-time 3 -H 'Host: yourfile.here' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' 'http://127.0.0.1/ws?role=sender'   # expect 101
curl -sI https://yourfile.here | head -1
sudo docker compose logs --tail 20 turn
```

Re-run the Phase 1 baseline for every other site and confirm nothing changed. Report the results.

From a machine with Chrome, `FORCE_RELAY=1 BASE_URL=https://yourfile.here npm --prefix web run e2e` proves TURN works end to end.

### Rollback

```sh
sudo docker compose down
sudo rm /etc/nginx/sites-enabled/yourfile.here /etc/nginx/sites-available/yourfile.here
sudo nginx -t && sudo systemctl reload nginx
sudo ufw delete allow 3478/tcp; sudo ufw delete allow 3478/udp; sudo ufw delete allow 49160:49200/udp
```

### Updating

```sh
git pull && sudo docker compose up -d --build
```

If `deploy/nginx/yourfile.here.conf` changed, copy it again, keep any local port change, then `nginx -t` and reload.

## Changing the code

- Run `make test` (Go vet and tests, TypeScript check) and `make e2e` before pushing.
- Commit as the repository owner, iProDev `<1952944+iprodev@users.noreply.github.com>`.
- Do not add AI or tool attribution anywhere: no `Co-Authored-By` lines, session links or "generated with" footers in commits or pull requests, and no assistant or tool names in code or docs.
