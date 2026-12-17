# Discord Music Bot

A standalone Discord music bot that queues and plays audio in a voice channel from:

- **YouTube** — videos, playlists, or free-text search
- **Spotify** — tracks, albums, and playlists (metadata from Spotify, audio matched and played from YouTube)

Built with TypeScript, [discord.js](https://discord.js.org/) v14, [@discordjs/voice](https://github.com/discordjs/voice), `yt-dlp`, and FFmpeg (`ffmpeg-static`). Everything runs locally; no database or external hosting is required.

> **Spotify audio is never downloaded or streamed by the bot.** Spotify's terms and API do not allow bots to stream its catalog. For a Spotify link, the bot looks up the track metadata and finds a matching YouTube video with `yt-dlp`, then plays that YouTube audio. See [Spotify setup](#spotify-setup).

---

## Features

- Slash commands: `/play`, `/skip`, `/stop`, `/pause`, `/resume`, `/queue`, `/nowplaying`, `/remove`, `/shuffle`, `/loop`, `/volume`, `/help`
- Queue per server with a configurable size limit, pagination, removal, and shuffle
- Natural track end, `/skip`, and playback errors are handled separately:
  - Loop **off** — play through the queue
  - Loop **track** — repeat the current track when it ends (`/skip` still advances)
  - Loop **queue** — finished/skipped tracks go to the back of the queue
  - A track that fails to play is reported and dropped; it is never requeued
- Stays in the voice channel after the queue finishes and leaves automatically after a configurable idle timeout
- Volume control (0–100) applied to the current and all later tracks
- Clean shutdown on `Ctrl+C` / `SIGTERM`
- Friendly, escaped error messages for common failures (missing tools, region locks, age-restricted videos, Spotify access errors, etc.)
- Fully unit-tested core (298 tests) with fake yt-dlp, Spotify, voice, and audio-player dependencies

---

## Requirements

- **Node.js 22 or newer** (developed and tested on Node 24). yt-dlp also uses this Node runtime to solve YouTube's JavaScript player challenges. yt-dlp calls also exclude YouTube's `tv_samsung` client, which often returns HTTP 403 errors or lacks audio formats.
- **npm** (comes with Node.js)
- A **Discord bot application** with a token
- Optional: a **Spotify** app (Client ID + Secret, and a refresh token for playlist contents)
- Internet access from the machine running the bot

`npm install` downloads the bundled FFmpeg binary (`ffmpeg-static`). `npm run setup:tools` downloads `yt-dlp` into `.tools/`.

---

## Quick start

```bash
npm install
npm run setup:tools
```

Then complete the steps below, copy `.env.example` to `.env`, and fill in your credentials.

```bash
cp .env.example .env      # Windows PowerShell: Copy-Item .env.example .env
npm run doctor            # verifies Node, credentials, yt-dlp, FFmpeg, Spotify
npm run deploy            # registers the slash commands
npm run dev               # starts the bot (tsx watch)
```

For production use:

```bash
npm run build
npm start
```

---

## Discord setup

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**. Under **Installation**, keep **Guild Install** enabled (the bot's slash commands are guild-only and use the `bot` + `applications.commands` scopes).
2. Open **General Information** and copy the **Application ID** (needed only if you want to set `DISCORD_CLIENT_ID` explicitly; otherwise the bot derives it from the token during setup/deploy).
3. Open **Bot** → **Reset Token** and copy the token into `DISCORD_TOKEN` in `.env`.
4. **Privileged intents are not required.** The bot only uses `Guilds` and `GuildVoiceStates`, which are non-privileged. Leave the switches on the **Bot** page off. It uses slash commands exclusively, so it does not need the Message Content intent.
5. Invite the bot to your server. Either use **Installation → Install Link** or open **OAuth2 → URL Generator** with:
   - Scopes: `bot`, `applications.commands`
   - Permissions: **View Channels**, **Send Messages**, **Embed Links**, **Connect**, **Speak**

   Or open a URL like this (replace `YOUR_APP_ID`):

   ```
   https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&permissions=3165184&scope=bot%20applications.commands&integration_type=1
   ```

   The bot does not need Administrator or any privileged permission.
6. Optional: set `DISCORD_GUILD_ID` to your server ID to register slash commands to that server only. Guild commands appear immediately; global commands (when `DISCORD_GUILD_ID` is blank) can take up to an hour to appear. To copy a server ID, enable **Discord Settings → Advanced → Developer Mode**, then right-click the server → **Copy Server ID**.
7. Run `npm run deploy`. Re-run it whenever command definitions change. When `DISCORD_GUILD_ID` is set, the deploy script registers commands in that server **and clears the global command set**, because Discord shows global and guild commands together (which would make every command appear twice). Commands then only exist in the configured server; leave `DISCORD_GUILD_ID` blank if you want global commands everywhere.

### Voice channel rules

- The bot joins the voice channel **you are currently in** when you run `/play`.
- Stage channels are not supported; use a regular voice channel.
- If the bot is already connected to a different voice channel in that server, `/play` asks you to join that channel or use `/stop` first.
- The bot needs **Connect** and **Speak** in the target voice channel; it checks these before joining.
- When the queue finishes, the bot stays connected for `IDLE_DISCONNECT_SECONDS` (default 300 seconds) so you can add more tracks without rejoining. It then leaves and clears the session.
- If the voice connection drops and cannot recover within about 5 seconds, playback stops, the queue is cleared, and the bot notifies the text channel.

---

## Spotify setup

Spotify support is optional. The bot never streams Spotify audio: it reads metadata and searches YouTube for a playable match.

### What works with what

| Setup | Single track link | Album link | Playlist link |
| --- | --- | --- | --- |
| No Spotify credentials | ✅ title-only match via public oEmbed | ❌ needs credentials | ❌ needs credentials |
| `SPOTIFY_CLIENT_ID` + `SPOTIFY_CLIENT_SECRET` | ✅ full metadata (artist, duration, artwork) | ✅ official track list | ❌ needs user authorization |
| Credentials + `SPOTIFY_REFRESH_TOKEN` | ✅ | ✅ | ✅ only for playlists the authorized account **owns or collaborates on** |

- **No credentials:** single Spotify track links still work. The bot fetches the public title and artwork from `https://open.spotify.com/oembed`, searches YouTube with the title, and adds a note explaining that only public metadata was used.
- **Client Credentials:** used for track metadata (`GET /tracks/{id}`) and albums (`GET /albums/{id}`, `GET /albums/{id}/tracks`).
- **User authorization (refresh token):** needed for playlists, which are read through the current `GET /playlists/{id}/items` endpoint.

### Spotify's current (2026) API rules that affect this bot

Spotify changed its Web API access rules in 2026. In short:

- Spotify now places new apps in a restricted **Development / Personal** mode tied to the app owner's account. The app owner needs **Spotify Premium**, and the app can only act on a small number of accounts.
- Playlist contents are only available for playlists the **authorized user owns or collaborates on**. Spotify-owned editorial playlists, private playlists you don't own, and most other users' public playlists cannot be read through the API.
- The old `/playlists/{id}/tracks` endpoint was removed for new apps; the bot uses `/playlists/{id}/items` and accepts both the new `items[].item` shape and legacy track fields.
- Spotify's **artist top-tracks** endpoint is no longer available, so Spotify **artist links are not supported**. Podcast/episode links are also unsupported.
- If you need tracks from a playlist the app cannot read, paste individual track links with `/play`.

Spotify can change these rules again. If a Spotify request fails, run `npm run doctor` first — its Spotify check performs a real token exchange and track lookup and shows the error returned by Spotify.

### Creating the Spotify app

1. Go to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) and create an app (choose **Web API** if asked which APIs you plan to use).
2. Open the app's **Settings** and add this **Redirect URI**:

   ```
   http://127.0.0.1:8888/callback
   ```

   Spotify no longer accepts `localhost` for new apps, so use the numeric loopback address. If port 8888 is taken, use another port and add the matching redirect URI (see below).
3. Copy the **Client ID** and **Client Secret** into `.env`:

   ```dotenv
   SPOTIFY_CLIENT_ID=...
   SPOTIFY_CLIENT_SECRET=...
   ```

   Leave `SPOTIFY_REFRESH_TOKEN` blank for now if you only need tracks/albums.

### Authorizing playlist access

To read playlist contents you need a refresh token for the Spotify account that owns or collaborates on the playlist:

```bash
npm run spotify:auth
```

- The script starts a temporary loopback server on `http://127.0.0.1:8888/callback`, opens your browser (or prints the URL), and waits up to 5 minutes.
- Log in as the account that owns or collaborates on the playlist and approve access. The requested scopes are `playlist-read-private playlist-read-collaborative`.
- On success it prints a line like `SPOTIFY_REFRESH_TOKEN=...`. Add that line to `.env` and restart the bot.

Optional auth settings (environment variables, not stored in `.env` by default):

| Variable | Purpose |
| --- | --- |
| `SPOTIFY_AUTH_PORT` | Port for the loopback callback server. Default `8888`. Add `http://127.0.0.1:<port>/callback` to your Spotify app if you change it. |
| `SPOTIFY_AUTH_REDIRECT_URI` | Full loopback redirect URI (for example `http://127.0.0.1:9000/callback`). Must use `127.0.0.1`. |
| `SPOTIFY_AUTH_NO_BROWSER` | Set to any non-empty value to stop the script opening a browser automatically (the URL is still printed). |

### How Spotify matching works

- For each Spotify track, the bot searches YouTube for `"<artists> - <title>"` (or just the title when artists are unknown) using `yt-dlp`'s `ytsearch1:`.
- The first YouTube result is queued, using the Spotify artwork, Spotify URL (for the embed title link), and Spotify metadata where available. If the YouTube result's duration differs slightly, the Spotify duration is shown.
- Tracks with no YouTube match are skipped; the reply note reports how many were skipped.
- Local files and podcast episodes in a playlist are ignored.
- Spotify albums and playlists are capped at `MAX_PLAYLIST_ITEMS` usable tracks (default 50). Local files and podcast episodes in a playlist are ignored while filling that cap; tracks that have no YouTube match are counted as skipped in the reply note and do not take another track's place.
- Matching relies on YouTube search results, so obscure tracks, region-locked videos, or heavily remixed titles may not match. The bot shows a note when tracks are skipped.

---

## Commands

All commands are server-only slash commands. Replies disable mention parsing.

| Command | Description |
| --- | --- |
| `/play input` | Queue a YouTube video/playlist link, a Spotify track/album/playlist link, or YouTube search text. Joins your current voice channel if needed. |
| `/skip` | Skip the current track. The next track starts silently; the reply shows what is now playing (or that playback stopped). |
| `/stop` | Stop playback, clear the queue, and leave the voice channel immediately. Also cancels a pending `/play` that is still resolving. |
| `/pause` | Pause the current track. |
| `/resume` | Resume a paused track. |
| `/queue [page]` | Show the current track and upcoming queue (10 tracks per page). Pages are clamped to the valid range. |
| `/nowplaying` | Show the current track, requester, source, loop mode, queue length, and playback progress. |
| `/remove position` | Remove an upcoming track by its 1-based queue position (as shown in `/queue`). |
| `/shuffle` | Shuffle the upcoming tracks. The current track keeps playing. Needs at least 2 upcoming tracks. |
| `/loop mode` | Set loop mode: `off`, `track`, or `queue`. |
| `/volume [percent]` | Set volume from 0 to 100. Omit `percent` to display the current level. |
| `/help` | Show command help (ephemeral — only visible to you). |

### Behavior details

- **Queue positions** count only upcoming tracks, starting at 1. The currently playing track is not in the numbered list.
- **YouTube watch links always play the video.** If the link also contains a playlist/mix parameter (for example `watch?v=...&list=RD...` from a copied song or YouTube Music), only that video is queued. To queue a whole playlist, use an explicit `youtube.com/playlist?list=...` link.
- **Queue limit:** `MAX_QUEUE_SIZE` (default 100) limits upcoming tracks; the current track is not counted. If a playlist or album would overflow the queue, the tracks that fit are added and the reply reports how many were not added.
- **`/play` input limits:** playlist/album requests take at most `MAX_PLAYLIST_ITEMS` tracks (default 50). Live streams, upcoming premieres, and Spotify local files/podcast episodes are not queued. YouTube playlist items that turn out to be live are skipped; if none are playable, you get an error.
- **Looping:**
  - `off` — advance through the queue normally.
  - `track` — when the current track ends naturally, it is requeued at the front and plays again. `/skip` bypasses the track loop.
  - `queue` — when a track ends naturally or is skipped, it goes to the back of the queue. A track that errors is dropped instead.
- **Idle disconnect:** after the last track ends (or the last track is skipped and nothing else is queued), the bot stays connected for `IDLE_DISCONNECT_SECONDS` (default 300) and leaves automatically. Set it to `0` to leave immediately. Running `/play` during that window starts playback in the existing session.
- **Volume:** the volume is stored per session, applied to the current track immediately, and applied to every later track as it starts. New sessions start at `DEFAULT_VOLUME` (default 100).
- **State is in memory:** queues, loop mode, and volume reset when the bot process restarts.

---

## Configuration

Copy `.env.example` to `.env` and adjust values. Environment variables already set in the process take precedence over `.env`.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DISCORD_TOKEN` | ✅ | — | Bot token from the Discord Developer Portal. An accidental `Bot ` prefix is stripped. |
| `DISCORD_CLIENT_ID` | — | derived from token | Numeric Application ID. If blank, it is decoded from the token prefix. |
| `DISCORD_GUILD_ID` | — | blank (global) | Numeric server ID for instant guild-scoped command registration. Blank registers global commands. |
| `SPOTIFY_CLIENT_ID` | — | blank | Spotify app Client ID. Enables track/album metadata. |
| `SPOTIFY_CLIENT_SECRET` | — | blank | Spotify app Client Secret. Required together with the Client ID. |
| `SPOTIFY_REFRESH_TOKEN` | — | blank | User-authorized refresh token from `npm run spotify:auth`. Needed for playlists. |
| `SPOTIFY_MARKET` | — | blank | Two-letter market code (e.g. `US`, `GB`, `DE`) passed to Spotify catalog requests. |
| `YTDLP_PATH` | — | auto-detect | Override the `yt-dlp` executable. Auto-detection checks `.tools/` first, then `PATH`. |
| `YTDLP_COOKIES_FILE` | — | blank | Path to a Netscape-format `cookies.txt` exported from a signed-in browser. Helps with age-restricted or bot-checked videos. Treat it like a password. |
| `MAX_QUEUE_SIZE` | — | `100` | Maximum upcoming tracks per server (1–1000). |
| `MAX_PLAYLIST_ITEMS` | — | `50` | Maximum tracks taken from one playlist/album/search request (1–200). |
| `IDLE_DISCONNECT_SECONDS` | — | `300` | Seconds to stay connected after the queue finishes before leaving (0–86400). `0` leaves immediately. |
| `DEFAULT_VOLUME` | — | `100` | Initial volume for new sessions (0–100). |
| `LOG_LEVEL` | — | `info` | One of `debug`, `info`, `warn`, `error`. |

`npm run doctor` validates the whole configuration and reports every problem at once.

---

## npm scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Run the bot with `tsx watch` (restarts on source changes). |
| `npm run build` | Compile TypeScript to `dist/`. |
| `npm start` | Run the compiled bot (`node dist/index.js`). |
| `npm run deploy` | Register slash commands with Discord (`DISCORD_GUILD_ID` for guild commands and clears global commands; otherwise registers global commands). |
| `npm run doctor` | Check Node version, Discord credentials, yt-dlp, optional cookies file, FFmpeg (including libopus), and Spotify reachability. |
| `npm run setup:tools` | Download the latest `yt-dlp` for your platform into `.tools/` (Windows x64, macOS, Linux x64/arm64/armv7). Use `npm run setup:tools -- --force` to replace an existing copy. |
| `npm run spotify:auth` | Run the browser authorization flow and print a `SPOTIFY_REFRESH_TOKEN`. |
| `npm test` | Run the Vitest suite once. |
| `npm run test:watch` | Run Vitest in watch mode. |
| `npm run typecheck` | Type-check with `tsc --noEmit`. |
| `npm run lint` | Lint with `oxlint`. |

---

## How it works

```
src/
  index.ts                 Entry point: load .env/config, start bot, handle SIGINT/SIGTERM
  bot.ts                   Discord client wiring, command error reporting, shutdown
  config.ts                .env loading and config validation
  doctor.ts                `npm run doctor` checks
  spotify-auth.ts          `npm run spotify:auth` loopback OAuth flow
  deploy-commands.ts       Slash-command registration
  logger.ts                Leveled console logger
  types.ts                 Shared Track/Requester/UserError/ToolError types
  commands/
    definitions.ts         Slash command definitions (guild-only)
    handlers.ts            Command handlers and validation
  music/
    links.ts               YouTube/Spotify URL and search classification
    queue.ts               Pure queue bookkeeping (current, upcoming, loop, shuffle, remove)
    resolver.ts            Turns any /play input into playable Track objects
    manager.ts             Per-guild sessions, /play serialization, cancellation, lifecycle
    session.ts             Playback state machine for one guild (player, stream, timers)
    voice.ts               joinVoiceChannel wrapper with reconnect/lost handling
    embeds.ts              Embed builders with Discord limit handling and markdown escaping
    sources/
      youtube.ts           yt-dlp wrapper: metadata, playlists, search, error mapping
      spotify.ts           Spotify Web API client (Client Credentials + refresh token)
      streamer.ts          yt-dlp audio stream -> @discordjs/voice AudioResource
  utils/format.ts          Duration formatting, markdown escaping, progress bar, truncation
scripts/
  setup-tools.mjs          Downloads and verifies yt-dlp
tests/                     Vitest unit tests with fakes for yt-dlp, Spotify, voice, player
```

### Playback pipeline

1. `/play` validates the caller's voice channel and permissions, defers the reply, and resolves the input via `TrackResolver`.
2. **YouTube links** are parsed into canonical URLs and resolved with `yt-dlp --dump-single-json` (videos) or `--flat-playlist` (playlists up to the limit).
3. **Spotify links** are resolved via the Spotify Web API (or oEmbed fallback) and each track is matched to a YouTube result via `ytsearch1:`.
4. `MusicManager` serializes `/play` per guild, joins the voice channel if needed, adds tracks to the queue, and starts playback when idle.
5. `GuildSession` spawns `yt-dlp -f bestaudio/best --no-playlist --js-runtimes node:<node path> --extractor-args "youtube:player_client=default,-tv_samsung" -o - <url>` and passes its stdout to `createAudioResource(..., { inputType: StreamType.Arbitrary, inlineVolume: true })`. `@discordjs/voice` / `prism-media` transcodes that stream with the bundled FFmpeg to Opus and sends it to Discord. Giving yt-dlp the Node runtime lets it solve YouTube's JavaScript player challenges, and skipping the `tv_samsung` client avoids its frequent HTTP 403 responses and stalled fallbacks.
6. Advancing runs from the `AudioPlayer`'s transition back to `Idle`:
   - natural end → `advance('ended')`
   - `/skip` → `advance('skipped')`
   - player/stream error or stream-open failure → an error notice, then `advance('error')`. A yt-dlp failure while streaming is forwarded to the resource's output stream, so it is reported as a playback error instead of looking like a finished track.
7. All Discord I/O (voice connector, streamer, notifier, resolver, player, timers) is injectable, which is why the playback logic can be tested without a live Discord connection, FFmpeg, or network.

### Error presentation

- `UserError` — expected user-facing problem (bad link, queue full, missing permission, no match). Shown in an error embed, markdown-escaped.
- `ToolError` — local tooling problem such as missing `yt-dlp` or FFmpeg. Shown to the user and logged.
- Unexpected errors — logged with stack trace; the user sees a generic error message.
- Error embeds are ephemeral when they are follow-ups; `/play` errors after deferring are edited into the deferred reply.

---

## Troubleshooting

Run `npm run doctor` first. It checks every prerequisite and prints a hint for each failure.

| Symptom | Fix |
| --- | --- |
| Slash commands don't appear | Invite the bot with the `applications.commands` scope, then run `npm run deploy`. With `DISCORD_GUILD_ID` set, commands appear instantly in that server; global commands can take up to an hour. |
| Every command appears twice | Commands are registered both globally and in your server. Run `npm run deploy` with the current version: when `DISCORD_GUILD_ID` is set it registers guild commands and clears the global set. Restart/refresh Discord if the menu still shows cached entries. |
| `yt-dlp was not found` | Run `npm run setup:tools`, or set `YTDLP_PATH` to an existing executable. |
| `YouTube wants to verify this request isn't a bot` | Wait and retry, update yt-dlp (`npm run setup:tools -- --force`), or set `YTDLP_COOKIES_FILE` to a `cookies.txt` exported from a signed-in browser. |
| `Couldn't play "…"` and the queue moves on | That track's stream failed; the error embed shows why. If it mentions `HTTP Error 403` or `unable to download video data`, update yt-dlp (`npm run setup:tools -- --force`), retry in a moment, or set `YTDLP_COOKIES_FILE`. Other queued tracks keep playing. |
| Track appears to end immediately with no error | Fixed in the current version: yt-dlp stream failures are now surfaced instead of being treated as the track ending. Make sure you restarted the bot with the latest code. |
| `That video is age-restricted` / private / members-only | Use cookies with an account that can view it, or choose another video. |
| `That video is region-locked` | The video is not available from the machine's region. Try another video. |
| `YouTube won't open that playlist` / `This playlist type is unviewable` | Auto-generated mixes, Watch Later, and some system playlists can't be opened as playlists. Paste the individual video link instead, or use a normal `youtube.com/playlist?list=...` link. |
| `FFmpeg was not found` or no audio | Re-run `npm install` so `ffmpeg-static` downloads its binary, then check `npm run doctor`. |
| Bot joins but there is no sound | Check `LOG_LEVEL=debug`; make sure the bot has Speak permission and isn't server-muted; verify FFmpeg has libopus (doctor reports this). |
| `I need the Connect and Speak permissions` | Grant Connect and Speak to the bot's role in that voice channel. |
| `Could not join that voice channel (timed out)` | Usually a missing permission, channel limit, or Discord voice issue. Try a different voice channel. |
| `I'm already connected to <#channel>` | Join that voice channel, or run `/stop` to make the bot leave. |
| Bot leaves after a while | It's the idle timeout (`IDLE_DISCONNECT_SECONDS`, default 5 minutes after the queue ends). Increase it if desired. |
| Spotify says credentials are needed / 403 / empty playlist | See [Spotify setup](#spotify-setup). Editorial and other users' playlists cannot be read; run `npm run spotify:auth` as the playlist owner/collaborator. |
| Spotify `invalid_grant` or refresh token rejected | Run `npm run spotify:auth` again and replace `SPOTIFY_REFRESH_TOKEN`. If Spotify issued no refresh token, remove the app from your Spotify account's apps-with-access page and retry. |
| `Invalid configuration` / `Configuration problems` | Read the listed issues; `npm run doctor` shows the same checks with hints. |

> **Hosting note:** YouTube frequently challenges or blocks datacenter IPs with "confirm you're not a bot". A home/residential connection or cookies from a browser signed into YouTube are usually the most reliable options.

---

## Testing and development

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

The test suite covers configuration parsing, link parsing, queue semantics, formatting/embeds, yt-dlp wrappers, Spotify API handling, the resolver, the streamer, management/session behavior, and every slash command handler. Tests use injected fakes and never call YouTube, Spotify, Discord, or FFmpeg.

Live verification without a Discord token:

```bash
npm run doctor
```

With credentials configured, `npm run deploy` verifies the Discord token and application ID, and `npm run doctor` verifies yt-dlp, FFmpeg, and (if configured) Spotify.

Known limitations:

- No automated end-to-end Discord voice test is included; a real `DISCORD_TOKEN`, a voice channel, and network access are required for that.
- Matching Spotify tracks to YouTube is heuristic (first search result); a match can be unavailable, region-locked, or fail to stream. When that happens the bot reports the failure and continues with the next queued track.
- Spotify artist links, podcasts, and episodes are intentionally unsupported.
- YouTube live streams and premieres are not played.
- YouTube auto-generated mix/radio playlists (`list=RD...`), Watch Later, and other system playlists cannot be opened as playlists; paste the video or an explicit playlist link instead.
- Queues are in-memory and are lost on restart.

---

## Security and usage notes

- Never commit `.env`, `SPOTIFY_REFRESH_TOKEN`, or a `cookies.txt` file. They are equivalent to passwords. `.env`, `.tools/`, `node_modules/`, and `dist/` are git-ignored.
- The bot only requests the Discord gateway intents and permissions it needs and restricts all commands to servers.
- Spotify audio is never downloaded, recorded, or streamed; the bot only reads public/authorized metadata and plays matching YouTube audio.
- Respect copyright, YouTube's Terms of Service, Spotify's Developer Terms, and the laws that apply to you. Use the bot for content you are allowed to play in your community.
- `yt-dlp` and FFmpeg are third-party tools downloaded/installed separately; review their licenses and update them regularly (`npm run setup:tools -- --force`).
- This project is provided as-is for personal/community use with no warranty.
