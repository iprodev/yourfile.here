<p align="center">
  <img src="web/public/icons/icon.svg" width="88" height="88" alt="">
</p>

<h1 align="center">yourfile.here</h1>

<p align="center"><strong>Your file. Here. Then nowhere.</strong></p>

<p align="center">
  Send files straight from one device to another, encrypted, with nothing stored on a server.<br>
  A link for people far away. Tap-to-send for devices nearby.
</p>

<p align="center">
  <img src="docs/screenshots/send-phone.png" width="240" alt="The Home tab on a phone in light mode: a lime-green card with Pip, a smiling file, the words Your file. Here. and a Choose files button, above shortcut tiles">
  &nbsp;
  <img src="docs/screenshots/incoming-phone.png" width="240" alt="A phone in dark mode asking whether to save 2 files from Amber Heron, showing the verification code 581 790">
</p>

---

**Contents:** [What it does](#what-it-does) · [Install on your server](#install-on-your-server) · [Everyday commands](#everyday-commands) · [If something goes wrong](#if-something-goes-wrong) · [Using the app](#using-the-app) · [Privacy](#privacy) · [For developers](#for-developers)

## What it does

yourfile.here is an app that opens in any modern browser and can be installed like a normal app on phones and computers. It has four tabs:

- **Home**: pick files and get a link, or scan a link's QR code. Whoever opens the link gets the files straight from your device. The link stops working when you close the app.
- **Nearby**: every device with the app open on the same Wi-Fi shows up on its own. Tap one to send files or a text message. Devices elsewhere can join with a six-digit pairing code or a temporary room. With no internet, two devices on the same Wi-Fi or hotspot can still connect by scanning each other's QR code.
- **This device**: your device's name, light or dark look, language, pairing, rooms, whether a history is kept, and the button to install the app.
- **About**: what yourfile.here is, Privacy and Terms of use (each opens as a sheet), and the version.

Files never touch the server. The server only introduces the two devices to each other; the files travel directly between them, encrypted. When a direct connection is impossible, they travel encrypted through a relay (the "TURN server") that can't read them. On a slow path (far apart, or a network that loses packets) a transfer spreads over up to eight connections at once, which makes it several times faster, through the relay too.

<p align="center">
  <img src="docs/screenshots/nearby-desktop.png" width="720" alt="The Nearby tab on a computer in dark mode: a radar with three devices around you, and the list to send to them">
</p>

## Install on your server

This takes about 15 minutes. You copy and paste a few commands; the installer does the rest and **asks before it changes anything**.

It is safe on a server that already runs other websites or apps. It only adds its own containers, one nginx site, firewall rules for its own ports, and its own small nftables table (with a service that loads it at boot) that stops the relay from sending oversized or fragmented UDP. It never restarts nginx, never touches other containers, and checks afterwards that your other sites still answer exactly as before.

### What you need

| | |
| --- | --- |
| A Linux server (VPS) | Ubuntu or Debian is easiest. At least 1 GB of memory; 2 GB is comfortable. |
| `root` access | You can log in as root, or your user can use `sudo`. |
| A domain on Cloudflare | This guide uses `yourfile.here`. Use your own domain wherever you see it. |
| About 10 minutes of attention | The first build takes a few minutes while you wait. |

You **don't** need to install Docker or nginx first. If they are missing, the installer offers to install them.

### Step 1. Set up Cloudflare

Log in to [dash.cloudflare.com](https://dash.cloudflare.com) and open your domain. You need your server's public IP address (your hosting company shows it in its control panel; it looks like `203.0.113.10`).

**1a. Go to DNS → Records and add two records.**

| Type | Name | IPv4 address | Proxy status |
| --- | --- | --- | --- |
| `A` | `@` (your domain itself) | your server's IP | **Proxied** (orange cloud) |
| `A` | `turn` | your server's IP | **DNS only** (grey cloud) |

The cloud colour matters. Click the cloud to switch it.

- The orange cloud gives the app HTTPS. Without it, browsers refuse to run the app.
- The grey cloud lets devices reach the relay server directly. Cloudflare can't carry that traffic, so with an orange cloud the relay silently stops working.

**1b. Choose how Cloudflare reaches your server.** Pick one:

- **Recommended: Full (strict).** The connection from Cloudflare to your server is encrypted too. The installer sets it all up if you give it a Cloudflare API token. Make one now:
  1. Click your profile icon (top right) → **My Profile** → **API Tokens** → **Create Token** → **Create Custom Token**.
  2. Give it any name. Under **Permissions**, add these three rows:
     - **Zone** · **SSL and Certificates** · **Edit**
     - **Zone** · **Zone Settings** · **Edit**
     - **Zone** · **Zone** · **Read**
  3. Under **Zone Resources**: **Include** · **Specific zone** · your domain.
  4. **Continue to summary** → **Create Token**, and copy the token. You paste it into the installer in Step 3; it isn't saved anywhere.

  Leave the SSL/TLS mode as it is: the installer switches it to Full (strict) itself, after checking that everything works.
- **Simpler: Flexible.** Go to **SSL/TLS → Overview** and choose **Flexible**. You can switch to Full (strict) any time later with `sudo ./yourfile https`.

**1c. Only if you chose Flexible: go to SSL/TLS → Edge Certificates and turn on Always Use HTTPS.** The app only works over HTTPS, so this sends anyone who types `http://` to the right place. (With a token, the installer turns it on for you.)

DNS changes can take a few minutes to take effect. You can carry on meanwhile.

### Step 2. Get the app onto your server

Connect to your server. On Windows, open **PowerShell**; on a Mac, open **Terminal**. Then type (with your server's IP):

```sh
ssh root@203.0.113.10
```

Now copy and paste these two lines:

```sh
cd /opt
sudo git clone https://github.com/iprodev/yourfile.here.git
```

> Logged in as `root` and it says `sudo: command not found`? Leave out the word `sudo` in every command in this guide.

<details>
<summary><strong>It asks for a username and password</strong> (the repository is private)</summary>

GitHub doesn't accept your normal password here. Make a token instead:

1. On GitHub, open **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Name it `yourfile server`, set **Repository access** to *Only select repositories* → `iprodev/yourfile.here`.
3. Under **Permissions → Repository permissions**, set **Contents** to *Read-only*. Nothing else.
4. Click **Generate token** and copy it.

Back on the server, enter your GitHub username, and paste the token when it asks for the password (nothing appears while you paste; that's normal). Updates later ask for it again.

</details>

<details>
<summary><strong>It says <code>git: command not found</code></strong></summary>

Install git, then run the clone command again:

```sh
sudo apt update && sudo apt install -y git
```

</details>

### Step 3. Run the installer

From the folder you cloned the repository into (`/opt/yourfile.here` if you followed Step 2 as written):

```sh
cd /opt/yourfile.here
sudo ./yourfile install
```

It works through six steps and shows a ✔ for every check that passes. It asks you three things; the suggested answer is in brackets, and pressing **Enter** accepts it:

1. **Domain for the app** — your domain, for example `yourfile.here`.
2. **Domain for the TURN server** — press Enter to accept `turn.yourfile.here`.
3. **This server's public IPv4 address** — it finds this itself; press Enter.
4. **Cloudflare API token** — paste the token from Step 1b and press Enter. Nothing appears while you paste; that's normal. Chose Flexible? Just press Enter.

Then it shows exactly what it will change and asks **Go ahead?** Type `y` and press Enter. If you type `n`, nothing is changed.

A successful install ends like this:

```
Checking the result
  ✔ nginx passes requests to the app
  ✔ Live connections (WebSockets) work through nginx
  ✔ HTTPS on port 443 works
  ✔ Your other sites answer exactly as before

✔ yourfile.here 0.1.0 is installed.
Open https://yourfile.here in your browser.
```

**What the symbols mean**

| You see | Meaning | What to do |
| --- | --- | --- |
| ✔ (green) | That check passed. | Nothing. |
| ! (yellow) | A warning. The install carries on. | Read it; it says what to fix, usually in Cloudflare. |
| ✘ (red) | The installer stopped. | Read the message: it says what's wrong and how to fix it. Nothing after that point was changed. Fix it, then run the same command again. |

### Step 4. Open the app

Open `https://yourfile.here` (your domain) in your browser. You should see **your file here**.

To double-check everything, including Cloudflare and DNS:

```sh
sudo ./yourfile doctor
```

It ends with **✔ Everything looks right.** or lists each problem with the exact fix.

### Step 5. Only if your hosting company has a firewall in its control panel

Some hosting companies (Hetzner, AWS, Google Cloud, Oracle, Azure, DigitalOcean and others) have a firewall **outside** the server, in their website. If yours does, allow these incoming ports there:

| Port | Protocol | Why |
| --- | --- | --- |
| `80` | TCP | Cloudflare reaches your server here (probably already open for your other sites) |
| `443` | TCP | Only with Full (strict): Cloudflare reaches your server here (probably already open for your other sites) |
| `3478` | TCP and UDP | The relay server |
| the relay range the installer printed (for example `49160-49200`) | UDP | Relayed transfers |
| the lanes' port and range the installer printed (for example `3479` and `49300-49499`) | UDP | Extra connections that make relayed transfers on slow paths faster |
| only if you turned on the relay for apps: the two ports `sudo ./yourfile p2p` printed (for example `3340` and `7842`) | `3340` TCP, `7842` UDP | The relay for apps (see [Everyday commands](#everyday-commands)) |

If you're not sure, it's safe to skip this: the app works for most people without the relay. If transfers between some networks fail, come back to this step.

## Everyday commands

Run these from the folder you cloned the repository into: `cd /opt/yourfile.here` if you followed Step 2 as written, or wherever you cloned it (`./yourfile` is in that folder).

| Command | What it does |
| --- | --- |
| `sudo ./yourfile status` | Is it running? |
| `sudo ./yourfile doctor` | Finds problems and tells you how to fix each one |
| `sudo ./yourfile https` | Switches an install that uses Flexible to Full (strict). Asks for the API token from Step 1b. |
| `sudo ./yourfile update` | Gets the newest version and restarts only this app. Links that are open at that moment stop working, so update when nobody is sending. Open and installed apps then switch to the new version by themselves (see [Updates](#updates)). |
| `sudo ./yourfile logs` | Shows what the app is doing. Press **Ctrl+C** to stop watching. |
| `sudo ./yourfile p2p` | Turns on the relay for apps. The phone and desktop apps send to each other over a connection of their own, faster than a browser's on long or lossy paths; when two of them are on different networks, this relay introduces them so they can connect directly, and carries their connection when they can't (encrypted end to end, like everything else). Shows its plan and asks first. `sudo ./yourfile p2p off` turns it off again. To check it from outside your server, run the **Live check** workflow on GitHub (Actions → Live check). |
| `sudo ./yourfile clean` | Shows how much of this app's build cache and old images can go: everything but the newest build's, which the next update starts from. Changes nothing until you add `--yes`, then removes it and says how much it freed. Updates already do this after each build; other projects' build cache on the server is never touched. |
| `sudo ./yourfile uninstall` | Removes the app, its builder and build cache, its nginx site, its UDP guard and its firewall rules. Your settings are kept in case you reinstall. |
| `sudo ./yourfile uninstall --purge` | The same, and also deletes the settings |
| `./yourfile version` | Shows the installed version |

New versions are listed on the [Releases](https://github.com/iprodev/yourfile.here/releases) page.

## If something goes wrong

Start with `sudo ./yourfile doctor`. If that doesn't solve it, find what you see below.

| What you see | What to do |
| --- | --- |
| **Error 521** or **522** from Cloudflare | Cloudflare can't reach your server. Run `sudo ./yourfile status`. If the app is running, port 80 is probably closed in your hosting company's firewall (Step 5). |
| **Error 525** or **526** from Cloudflare | Cloudflare is set to Full (strict) but your server has no certificate for the domain. Run `sudo ./yourfile https` with a token (Step 1b), or set SSL/TLS to **Flexible**. |
| **Cloudflare couldn't reach this server on port 443, so it was switched back** | Your site still works (Flexible). Open port 443 (TCP) in your hosting company's firewall (Step 5), then run `sudo ./yourfile https`. |
| **The API token can't…** | The token is missing a permission or the domain. Make a new one exactly as in Step 1b. |
| **Too many redirects** | Set SSL/TLS to **Flexible** in Cloudflare, or run `sudo ./yourfile https` to use Full (strict). If another site on this server forces HTTPS for every domain, that's the cause: ask for help rather than changing it. |
| The page doesn't load at all | Check the `@` record in Cloudflare points to your server's IP with the **orange** cloud. New records can take a few minutes. |
| **Open this page over HTTPS** | You opened `http://` or the server's IP. Open `https://yourfile.here`, and turn on **Always Use HTTPS** (Step 1c). The `@` record must have the **orange** cloud. |
| Transfers get stuck on **Connecting…** between different networks (e.g. phone data to home Wi-Fi) | The relay isn't reachable. Check the `turn` record has the **grey** cloud, then open the ports in Step 5. |
| Two devices on the same Wi-Fi don't see each other | Some networks give one device an IPv4 address and the other IPv6, so they look like different networks. Pair them once in **This device → Pair a device**; they find each other from then on. |
| Strangers' devices appear in Nearby | On some mobile networks many people share one address. Nothing arrives without being accepted. To avoid it, use pairing or a room. |
| ✘ **Port 3478 is already in use** | Another TURN server runs on this server. The installer stops so it doesn't break it. Ask whoever runs it, or ask for help. |
| ✘ **Another nginx site already uses yourfile.here** | Your server already has an nginx site for this domain. Remove that site yourself (or pick another domain), then run the installer again. |
| ✘ **nginx's current configuration already has an error** | Something else in nginx is broken. Run `sudo nginx -t`: it shows the file and line. Fix it, then run the installer again. |
| **Only … MB of memory is free** or the build stops halfway | Add 2 GB of swap and run the installer again: `sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile` |
| ✘ **Files in … were edited by hand** during `update` | Run `sudo git -C <that folder> stash` with the folder the message names (for example `sudo git -C /opt/yourfile.here stash`), then `sudo ./yourfile update` again. |
| Anything else | Run `sudo ./yourfile logs`, copy the last lines, and [open an issue](https://github.com/iprodev/yourfile.here/issues). |

## Using the app

The site has help pages for all of this, in every language the app speaks, with pictures of the app in that language: `/help` (in the app, **About → Help**).

### Send a link

1. On the **Home** tab, pick files (or drop them on the page). On a computer, **Folder** sends a whole folder, and its folders arrive with it; dropping a folder does the same. **Text** sends a message instead.
2. Copy the link and send it any way you like, or tap **QR code** and let someone next to you scan it, with their camera or with **Scan QR** on the app's Home tab, which opens the link right there in the app.
3. Keep the app open until the other person has the files. Each person who opens the link gets their own copy, and you can see their progress. The screen stays on meanwhile, since a phone that locks would pause the app.

If your connection drops for a moment (a phone moving from Wi-Fi to mobile data, say) or the server restarts for an update, the link stays the same: the app shows **Reconnecting…** and takes it back by itself, and anyone who opens it meanwhile waits. **Stop sharing** ends it for good. A transfer that's under way when the connection drops waits too, for up to two minutes, and carries on where it stopped once both devices are back online, nearby as well as by link.

Several files arrive together: Chrome and Edge save them into a folder the recipient picks. Other browsers, phones included, show what arrived with a preview, and **Share** (to Photos, Files or another app) and **Download** (several files as one ZIP).

### Nearby devices

Open the app on two devices on the same Wi-Fi and they appear in each other's **Nearby** tab, with random names like *Quiet Otter* (change yours in **This device**).

- **Tap a device** to send files, or drop files on it. Use **Send a message** for text, like a link or a password.
- Each device is shown with its type, such as *iPhone* or *Windows PC*.
- The other device is asked first. Both screens show the **same six-digit code**; if the codes differ, decline. On a computer, Enter accepts and Escape declines.
- Until the files have arrived, **Cancel** beside the device stops them. Either side can stop a transfer, and the other device is told.
- Files from a device you paired with (below) arrive without asking; more than 2 GB at once still asks first, since a browser holds them in memory until they're saved. Turn that off in **This device → Receiving**.
- When the files are there, the other device shows them with a preview, to **Share** or **Download**.
- A device missing? **Don't see a device?** under the list goes through what to check, with a way to each fix.

For devices that aren't on the same network:

- **Pair a device** (in **This device**): one shows a six-digit code, the other types it in. Then both show a second code, made from what the two devices sent each other: if it's the same on both, tap **Pair** on each. Paired devices find each other from then on, on any network. The server never learns what pairs them, and a device only takes files without asking from one that proves it's the device it paired with.
- **Temporary room** (in **This device**): one device creates a room and gets a five-letter code; everyone who enters it sees each other until they leave.

With no internet (Wi-Fi without a connection, or a phone's hotspot), devices can't find each other by themselves, but they can still connect:

- **Connect offline** (in **Nearby**): on one device choose **Show my code**; on the other choose **Scan a code** and point the camera at it (or **Choose a photo** of it). That device then shows a code of its own, which the first one scans with **Scan their code**. The two are connected, and each appears in the other's list as *Connected offline*, for as long as the app stays open on both. Transfers work exactly as usual, without the server, on that same connection. The app says whether the two reach each other across the network or only over the internet. The app has to have been opened once before (online), so it's saved on the device.
- **No Wi-Fi to share** (the Android app and the Windows app): under **Connect offline**, **Make a hotspot** has the device make a Wi-Fi network of its own, with no internet behind it, and shows a QR code the other device's camera joins it by (or its name and password, for the Wi-Fi settings). Once the other device has joined, connect the two as above; two copies of the app find each other by themselves. Android asks first for **Nearby devices** (or **Location**, before Android 13), which it requires of any app that makes a hotspot; the app never reads your location. On Windows it needs a Wi-Fi adapter that does Wi-Fi Direct. A Mac can't: macOS gives apps no way to make a Wi-Fi network.
- A transfer that's under way when the internet drops keeps going if the two devices are on the same network, and the device stays in the list until it finishes.

### A computer that's always ready to receive

A home server, a NAS or a Raspberry Pi can take what your devices send, without a screen: the command-line app (each release has it for Linux on Intel/AMD, Arm and RISC-V, for macOS and for Windows, and as a Docker image). Pair it once with your devices, and it saves what they send, and turns down anyone else:

```sh
yourfile-cli pair --name "Home server"     # shows a code: type it on your phone, under Pair a device, then compare the second code
yourfile-cli nearby --name "Home server" --paired --out ~/Inbox
```

How to run it as a service or with Docker: [app/README.md](app/README.md).

### History

The clock button at the top opens **History**: what this device sent and received, the newest first, under the day it happened, each with its files' names and size, the other device's name (or that it went by link), and the time. Only what arrived in full is in it, and a text is listed without what it said. The list is kept on the device and nowhere else. **Clear history** empties it, and **This device → Keep a history** turns it off, which also empties it.

### Install it as an app

- **Android (Chrome)**: menu ⋮ → **Install app**. It then also appears in the **Share** menu of other apps, so you can share photos straight into it.
- **iPhone and iPad**: tap **Install** at the top of the app (or **This device → Install yourfile.here**) for the steps in Safari or Chrome: Share → **Add to Home Screen** (in Safari 26, Share is under **•••**). iOS has no install prompt for web apps, so the app shows the steps instead; the button at the top goes once they've been shown.
- **Computer (Chrome or Edge)**: the install icon at the right of the address bar, or **This device → Install yourfile.here**.
- **Chromebook**: as on a computer. It then appears in the **Share** menu, and in the Files app's **Open with** for photos, videos, music, documents and archives, which makes a link for them.

The installed app opens in its own window, like any other app.

### Updates

The app updates itself. After `sudo ./yourfile update`, every open or installed copy notices the new version within half an hour (or right away when it's opened or brought back to the screen), downloads it in the background and reloads into it. It never does that in the middle of something: while a link is live, a file is on its way, a dialog is open or someone is typing, it waits and shows **Version … is ready** with a **Restart now** button, and reloads once the app is idle and out of sight. **About** shows the version and has **Check for updates**.

### Your own relay

Connections can go through a relay of your own (a TURN server), alongside ours, instead of it, or for everything: on your network, where devices are kept apart (a guest or office Wi-Fi) or behind a second router, so the data stays there; near you, where ours is far away; or for every transfer, so the other device never sees your address. In **This device → Advanced**, enter its address (`turn:192.168.1.10:3478`, or `turns:` for TLS), username and password, and **Test** it. Then choose:

- **Alongside ours**: when the devices can't connect directly, yours first, then ours if yours doesn't work out.
- **Instead of ours**: the same, only yours.
- **Always**: everything this device sends and receives goes through yours, even when it could connect directly.

It's kept on that device only, and one side is enough: the other device reaches the relay's address. **Copy setup link** or **QR code** carries it to your other devices, which ask before they use it and then test it (the link includes the password, and none of it reaches our server). On the other device, scan the code from inside the app with **Scan a setup code** (also in **Scan QR** on Home), open the link, or paste the link into the address field. Files stay encrypted end to end through any relay.

Where the app is installed:

- **Android and computers**: the app and the browser share what's saved, and a link to the app opens in it when it's installed (Chrome 139 and later on computers). Opened while the app is open, the link doesn't reload it, so a transfer carries on.
- **iPhone and iPad**: an app on the Home Screen keeps its own storage, apart from Safari, and links always open in Safari. So scan the code from inside the app, with **Scan a setup code**.

The quickest way to run one is [YourTURN](https://github.com/iprodev/YourTURN): a relay in one click on Windows, macOS, Linux or an Android phone. Turn it on, then scan its **yourfile.here** QR code on each device (from inside the app with **Scan a setup code**, or with the camera), or open the link next to it. It uses YourTURN's username and password, not its shared secret, whose passwords expire. On an Android phone sharing its hotspot, the devices on that hotspot can use the phone as their relay.

Other apps can make a setup link too: its format is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (**Setup links**).

A relay on your network, with [coturn](https://github.com/coturn/coturn) on a machine at 192.168.1.10 (`/etc/turnserver.conf`):

```ini
listening-ip=192.168.1.10
relay-ip=192.168.1.10
listening-port=3478
min-port=49160
max-port=49200
lt-cred-mech
user=office:a-long-random-password
realm=office.lan
no-tls
no-dtls
no-cli
# The devices on your network are the peers it relays to; some configurations refuse private addresses.
allowed-peer-ip=192.168.1.0-192.168.1.255
```

On a server on the internet, leave out `allowed-peer-ip`, set `external-ip` if it's behind NAT, and open UDP 3478 and the relay ports in its firewall.

### Link previews

A link to the app pasted into WhatsApp, Telegram, Facebook, X, Slack or LinkedIn shows a preview: the app's picture, a title and a line about it, in the language of the phone that makes the preview where the app knows it. A shared link's preview only says that someone is sharing something with you, never what. Telegram and X don't say which language they want: add `?lang=` and a language code to the address (`https://yourfile.here/?lang=fa`) for a preview in that language, and the app opens in it too. The codes: en, fa, ckb (Sorani), kmr (Kurmanji), ar, tr, fr, es, pt, de, sv.

A platform keeps a preview for a while after it first sees a link. To see a new one at once: Facebook's [Sharing Debugger](https://developers.facebook.com/tools/debug/) (**Scrape Again**), and for Telegram, send the link to [@WebpageBot](https://t.me/WebpageBot).

### Light and dark

The app follows your device: light when your device is light, dark when it's dark. To choose one yourself, open **This device → Appearance** and pick **Light** or **Dark**; **Automatic** goes back to following the device. The choice is kept on that device only.

### Languages

The app speaks English, Persian (فارسی), Kurdish in both Sorani (کوردیی ناوەندی) and Kurmanji (Kurmancî), Arabic (العربية), Turkish, French, Spanish, Portuguese, German and Swedish, and picks the one your device uses; Persian, Sorani and Arabic read right to left. When your device's language isn't one of them, it's English. To choose one yourself, open **This device → Language**; **Automatic** goes back to following the device. The Privacy and Terms of use pages are in English only, and say so in your language.

## Privacy

- Files, file names and messages go directly between devices, encrypted. The server never sees them and stores nothing.
- A share link contains its own key after the `#`. Browsers never send that part to the server.
- Nearby transfers need the recipient's OK, and both screens show a code that would differ if anyone interfered.
- Connect offline and **Scan QR** use the camera (or a photo you choose) only to read a QR code, on the device. Nothing goes through the server.
- No accounts, no tracking, no cookies, no analytics. The web server keeps no access log.
- The history of what you sent and received is kept on your device only, without the files or a text's words, and can be cleared or turned off.

The full text is in the app under **About → Privacy** and **About → Terms of use**.

How this works in detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## For developers

You need Go 1.24 or newer (the Docker image, CI and releases build with the newest release, 1.27) and Node.js 22.

```sh
make web        # build the web app into server/public
make run        # run on http://localhost:8080
make test       # Go vet and tests, TypeScript check, translations, transfer unit tests
make e2e        # end-to-end tests in Chrome
```

For hot reload, run `npm --prefix web run dev` next to `make run`.

To release: change `VERSION` (it's the version people see in **About**), commit, then `git tag v0.2.0 && git push origin v0.2.0`, or publish a release with the new tag `v0.2.0` on GitHub's Releases page, or run the Release workflow on `main` (Actions → Release → Run workflow), which tags the commit with `VERSION` itself. A release publishes what the App workflow built and tested for that commit, so it waits for that workflow to pass. GitHub publishes the release with the source and the installer, the Android app (an APK per kind of phone and an AAB for Google Play; the same app runs on Android TV and Chromebooks), the app for computers (a setup program for Windows on Intel/AMD and one for Windows on Arm, a disk image for macOS, and for Linux on Intel/AMD and on Arm a folder, a .deb package and an AppImage), the command-line app (for Linux on Intel/AMD, 64-bit and 32-bit Arm and RISC-V, for macOS and for Windows, and as a Docker image, `ghcr.io/<owner>/yourfile-cli`), and checksums; servers install it with `sudo ./yourfile update`, and the apps offer it under This device, **Check for updates**. Details, configuration options and a manual install guide are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

Contact: [info@yourfile.here](mailto:info@yourfile.here)

© 2026 yourfile.here
