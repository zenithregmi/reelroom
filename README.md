# Reelroom

**Your screen. Her screen. Same moment.**

Reelroom is a tiny watch-together site for two people. You share a movie from your laptop's screen (a streaming tab, or VLC / a local file in fullscreen) with audio; she opens the link on her Android phone and watches and listens in the same quality. Camera and mic are optional, off by default, and can be turned on independently by either side.

No accounts, no chat, no downloads, nothing stored. The video travels straight from browser to browser (peer-to-peer WebRTC) at the original resolution — up to 60 fps, high bitrate, stereo sound.

**Live site:** https://zenithregmi.github.io/reelroom/ (GitHub Pages; source in the `gh-pages` branch).

---

## What you need

| | Host (you) | Viewer (her) |
|---|---|---|
| Device | Windows / macOS / Linux laptop or desktop | Android phone |
| Browser | Desktop **Chrome** or **Edge** | **Chrome** on Android (or a Chromium browser) |
| Extras | Nothing to install | Nothing to install |

- Reelroom must be served over **HTTPS** on the real internet (Netlify and GitHub Pages do this for you). Browsers only allow screen capture and camera/mic on secure origins. `http://localhost` is also treated as secure for local development.
- Both people need an internet connection. For the best quality, being on the same Wi-Fi is ideal, but it is not required when a TURN relay is configured — the connection then falls back to TURN when a direct path is impossible.

## Using it

1. **Host:** open the site and click **Create a room**. You get a 6-character code and an invite link. Send the link to her (or read her the code).
2. **Viewer:** open the link (or enter the code on the home page). The page says *Waiting for the movie…* and stays put.
3. **Host:** click **Share screen & audio**.
   - For **streaming sites**, pick the browser **tab** you're watching in and tick **Share tab audio** (the picker may call it "Share audio").
   - For **VLC or local files**, pick **Entire screen** and tick **Share system audio** (Windows: "Share system audio"; on some systems the audio option only appears for Entire screen or Chrome tabs).
4. **Host:** press play in the movie/VLC as usual. Your tab captures what plays; keep the Reelroom tab open.
5. **Viewer:** the movie appears full-screen. If the browser blocks autoplay, tap **Tap to watch** once to unlock sound. The screen stays awake while watching (where the browser supports it). Use the bottom controls to turn on **Camera**, **Mic**, mute **Sound**, go **Fullscreen**, or **Leave**. The controls fade after a few seconds; tap the screen to bring them back.
6. **Host:** once she has joined, the dock at the bottom lets you turn on **Mic** and **Camera** (your small tile appears top-right on her screen), mute her microphone, or **Stop sharing**. Your screen stays captured if she refreshes or drops out, so she reconnects straight back into the movie.

The host's camera and mic are visible/heard on her phone in a small tile and through the phone's speaker. Her camera and mic appear in a small tile on the host's screen; the speaker button on that tile mutes her locally and remembers the setting.

### Good to know

- **DRM-protected services will show black.** Netflix, Prime Video, Disney+, Hotstar and similar services use DRM (Widevine/PlayReady) that makes the browser block screen capture of their video. This is enforced by the browser and cannot be bypassed by any website. Local files (VLC), downloaded videos, YouTube, and most non-DRM streaming sites work fine.
- **Pick the right audio option.** Screen capture only includes audio if you tick the audio checkbox in the picker (Chrome cannot include tab audio when sharing the entire screen, and cannot include system audio when sharing a single tab on some platforms). If no audio was captured, Reelroom shows a warning on both sides; stop sharing and share again with the right option ticked.
- **Quality:** Reelroom asks for your screen's native resolution at up to 60 fps and lets the encoder use up to 50 Mbps, prefers H.264 (then VP9/AV1/VP8) for video and stereo Opus for audio, and is configured to keep resolution under congestion. The live quality readout (`1920×1080 · 60 fps · 12.4 Mbps`) shows what is actually flowing. If the picture looks soft, the network between the two devices is the limit — try the same Wi-Fi or closer to the router.
- **Only one viewer at a time** — this is a two-person room. Opening the same room link as host in a second tab of the host's browser will wait ("already open somewhere else") because the first tab owns the room.
- **Refreshing** as host keeps you as host in that browser. As viewer, a refresh rejoins the room and gets the movie again as soon as the host is sharing.
- **Nothing is recorded or sent to a server** beyond what is needed to connect: PeerJS's public signalling server exchanges connection metadata, and optional TURN relays encrypted media only if a direct connection fails.

## Run locally

Requires **Node.js 20+** (no npm dependencies to install).

```powershell
npm run dev
# Reelroom dev server: http://localhost:4173
```

Open `http://localhost:4173` in two windows (one normal, one incognito or a second browser profile) — or open the room link on a phone. The dev server serves `public/`, emulates Netlify's `/api/turn` redirect by calling the Netlify Function handler directly, and loads `.env` / `.env.local` if present. Use `npm run dev -- --port 5000` (or `PORT=5000`) for another port.

> Testing from a phone on your Wi-Fi requires HTTPS for camera/mic and screen capture on the laptop. The simplest path is to deploy to Netlify (below); `localhost` works for two browser windows on the laptop. The phone viewer can load the page over plain `http://<laptop-ip>:4173` only for watching — her Camera/Mic buttons need HTTPS.

### Optional: TURN relay (improves connections behind strict NATs)

Signalling uses the free public PeerJS cloud (`0.peerjs.com`) and is configured automatically. Most home networks connect directly with STUN. If either side is on a strict/corporate/mobile network where direct connections fail, a TURN relay fixes it. Reelroom supports Cloudflare Realtime TURN via one tiny Netlify Function.

1. Create a TURN key in the [Cloudflare dashboard](https://dash.cloudflare.com) (Realtime → TURN) and note the **Key ID** and **API Token**.
2. Set these environment variables, locally in `.env` (see `.env.example`) and on Netlify under **Site configuration → Environment variables**:
   ```
   TURN_KEY_ID=...
   TURN_KEY_API_TOKEN=...
   ```
3. Reelroom fetches short-lived credentials from `/api/turn` (the Netlify Function `netlify/functions/turn.js` calls Cloudflare's `generate-ice-servers` endpoint). If the variables are missing or Cloudflare is unreachable, the endpoint returns an empty list and the app falls back to public STUN servers (`stun.cloudflare.com`, `stun.l.google.com`) — everything still works on networks that allow direct/STUN connections.

The TURN API token stays server-side; the browser only ever receives short-lived credentials.

## Deploy

### GitHub Pages (current live site)

The live site at https://zenithregmi.github.io/reelroom/ is served from the `gh-pages` branch, which contains the static contents of `public/` with `index.html` at its root. Update it by publishing the contents of `public/` to `gh-pages` (for example with `git subtree push --prefix public origin gh-pages` from the full project repo, or by copying the files into a `gh-pages` branch). GitHub Pages is static-only: it does not run `netlify/functions/turn.js`, so `/api/turn` is absent and the app uses its STUN fallback. For a TURN relay, deploy the full project to Netlify as below.

### Netlify

The repo is a static site plus one serverless function. There is no build step.

**Option A — connect the Git repo (recommended):** in Netlify, *Add new site → Import an existing project*, pick the repo, and use:

- **Build command:** *(leave empty)*
- **Publish directory:** `public`
- **Functions directory:** `netlify/functions`

`netlify.toml` already declares these, plus the `/api/turn` → `/.netlify/functions/turn` redirect and security headers, so defaults are picked up automatically.

**Option B — deploy from your machine with the Netlify CLI:**

```powershell
npm install -g netlify-cli
netlify deploy --prod
```

Set the optional `TURN_KEY_ID` / `TURN_KEY_API_TOKEN` variables in the Netlify UI (or `netlify env:set`) and redeploy for them to take effect.

After deploying, open the site on the laptop, create a room, and send the invite link to her phone.

## Tests

```powershell
npm test
```

Runs the zero-dependency `node --test` suite: unit tests for room codes, SDP stereo-Opus rewriting, stats/bitrate helpers and error messages, plus tests for the TURN Netlify Function handler (with a mocked Cloudflare endpoint). The browser/WebRTC flows were additionally verified end-to-end in desktop Chrome with two isolated contexts (host + mobile-sized viewer) using synthetic screen/camera sources — including camera/mic toggles, viewer refresh, host refresh, stop/reshare, autoplay blocking and the no-audio warning.

## Project layout

```
public/                     Static site (published as-is)
  index.html                Home page + host lobby/stage + viewer panel/stage markup
  styles.css                Dark cinema theme, responsive layout
  app.js                    Hash routing (#CODE), home page, ICE discovery, entry point
  js/core.js                Pure helpers/constants (room codes, SDP, stats, messages)
  js/rtc.js                 Screen/camera/mic capture, codec preference, sender tuning
  js/ui.js                  Small DOM/toast/copy/peer helpers
  js/host.js                Host session: signalling, screen capture, offers, controls
  js/viewer.js              Viewer session: joining/retries, answers, playback, controls
  vendor/peerjs.min.js      PeerJS 1.5.5 (signalling/DataConnection only), license included
  favicon.svg
netlify/functions/turn.js   Netlify Function: short-lived Cloudflare TURN credentials
netlify.toml                Publish/functions config, /api/turn redirect, headers
scripts/dev-server.mjs      Zero-dependency local dev server (static + /api/turn)
tests/                      node --test unit tests
.env.example                TURN variables template
```

## How the connection works (for the curious)

- **Signalling:** The host opens a PeerJS peer with a fixed id (`reelroom-v1-<CODE>-host`). The viewer opens a random PeerJS peer and a reliable, chunked JSON DataConnection to the host, then sends `hello`. Only then does the host create a media offer, so a viewer who joins before sharing simply waits.
- **Media:** A single native `RTCPeerConnection` is always offered by the host, with six fixed transceiver slots: 0 screen video, 1 movie audio, 2 host camera, 3 host mic, 4 her camera, 5 her mic. Slots 0–3 are send-only from the host (slots 1–3 may start with no track); slots 4–5 are bidirectional so she can attach her camera/mic later with `replaceTrack()` — no renegotiation needed to turn cameras or mics on and off. Every new offer (new share, viewer reconnect, recovery) uses a fresh peer connection and a generation number so stale ICE candidates and answers are ignored.
- **Recovery:** If the media connection drops, the viewer asks for a fresh offer (`media-restart`) over the still-open DataConnection and falls back to reconnecting signalling if nothing arrives. If her DataConnection drops, she retries a few times; the host keeps the screen capture running and re-offers as soon as she is back. If the host refreshes, the room is re-opened under the same id and the viewer reconnects into it.
- **Audio routing:** The movie (video + audio) plays in the main full-screen video; the host's microphone plays through a separate audio element so you can hear them even with the video muted or the tile hidden. Her mic is played on the host's side through the small tile video (muted by the tile's speaker button when desired).

## Troubleshooting

| Symptom | Fix |
|---|---|
| Black screen for Netflix / Prime Video / Disney+ / Hotstar | DRM blocks screen capture in the browser. Use a local file or non-DRM source. |
| She sees the picture but hears nothing | Stop sharing and share again, ticking the audio checkbox in the picker. When sharing **Entire screen**, Chrome only offers system audio (not tab audio); when sharing a **tab**, tick *Share tab audio*. Check the "Audio on" pill on the host dock. |
| "Tap to watch" overlay on her phone | Autoplay with sound is blocked until one tap. Tap it once. |
| Room not found / Connection lost | The host's room wasn't open yet or the connection failed after retries. Tap **Try again**; make sure the host's tab is open. |
| "This room is already open somewhere else" | The host already has this room open in another tab/window. Use that tab, or close it and wait a couple of seconds. |
| Connects but video keeps failing / stuck on Connecting | Often a strict network. Configure TURN (above), or put both devices on the same Wi-Fi. |
| Her Camera/Mic buttons do nothing | Camera and microphone require HTTPS. Make sure the site is opened via its Netlify `https://` URL. |
| Host buttons greyed out | Her camera is off / she hasn't joined yet. The host's camera and mic can only be turned on while she's in the room. |
| Quality readout lower than expected | The bitrate adapts to the network between the two devices. Prefer the same Wi-Fi and avoid congested VPNs. |

## License

Reelroom's own code is provided as-is for personal use. PeerJS is included under its MIT license (`public/vendor/peerjs.LICENSE`).
