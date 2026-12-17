import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { ToolError, UserError } from '../../types.js'

export interface YtVideoInfo {
  id: string
  title: string
  durationSec: number | null
  thumbnail: string | null
  uploader: string
  webpageUrl: string
  isLive: boolean
}

export interface YtPlaylistInfo {
  title: string
  entries: YtVideoInfo[]
}

export interface ExecFileOptions {
  timeout: number
  maxBuffer: number
  windowsHide: boolean
  encoding: 'utf8'
  signal?: AbortSignal
}

export interface ExecFileResult {
  stdout: string
  stderr: string
}

export type ExecFileFn = (file: string, args: string[], options: ExecFileOptions) => Promise<ExecFileResult>

export interface StreamProcessLike {
  stdout: Readable
  stderr: Readable | null
  kill(signal?: NodeJS.Signals): boolean
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
}

export type SpawnFn = (
  file: string,
  args: string[],
  options: { windowsHide: boolean; stdio: ['ignore', 'pipe', 'pipe'] },
) => StreamProcessLike

export interface YtDlpOptions {
  binaryPath?: string
  cookiesFile?: string
  timeoutMs?: number
  /** Injectable process runner used by tests. */
  exec?: ExecFileFn
  /** Injectable spawn used by tests. */
  spawn?: SpawnFn
}

const MAX_BUFFER = 64 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 60_000

const defaultExec: ExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        const enriched = error as Error & {
          stderr?: string
          stdout?: string
          killed?: boolean
          signal?: NodeJS.Signals | null
          code?: string | number
        }
        enriched.stderr = typeof stderr === 'string' ? stderr : ''
        enriched.stdout = typeof stdout === 'string' ? stdout : ''
        reject(enriched)
        return
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) })
    })
  })

const defaultSpawn: SpawnFn = (file, args, options) => {
  const child = spawn(file, args, { windowsHide: options.windowsHide, stdio: options.stdio })
  return child as unknown as StreamProcessLike
}

/**
 * Finds the yt-dlp executable: explicit option/env first, then a binary downloaded by
 * `npm run setup:tools` into `.tools/`, then `yt-dlp` on PATH.
 */
export function resolveYtDlpBinary(explicitPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = explicitPath?.trim() || env.YTDLP_PATH?.trim()
  if (fromEnv) return fromEnv
  const exe = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(process.cwd(), '.tools', exe),
    // src/music/sources and dist/music/sources are both three levels below the project root.
    path.resolve(moduleDir, '..', '..', '..', '.tools', exe),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return 'yt-dlp'
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '')
}

/** True once yt-dlp has printed a complete `ERROR:` line to stderr (it prints this just before exiting). */
export function stderrReportsError(rawStderr: string): boolean {
  return /(?:^|\n)ERROR:[^\n]*\n/i.test(stripAnsi(rawStderr))
}

/** Maps yt-dlp stderr to a short, user-presentable explanation. */
export function youtubeErrorFromStderr(rawStderr: string): UserError {
  const stderr = stripAnsi(rawStderr)
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const errorLine = [...lines].reverse().find((line) => /^ERROR:/i.test(line)) ?? lines.at(-1) ?? ''
  const cleaned = errorLine.replace(/^ERROR:\s*/i, '').replace(/\s+/g, ' ').trim()

  let friendly: string
  if (/sign in to confirm (you.?re|you are) not a bot|not a bot/i.test(cleaned)) {
    friendly =
      'YouTube wants to verify this request isn’t from a bot. Try again in a moment, or set YTDLP_COOKIES_FILE to a cookies.txt exported from a signed-in browser.'
  } else if (/confirm your age|age[- ]restricted|inappropriate for some users/i.test(cleaned)) {
    friendly =
      'That video is age-restricted. Set YTDLP_COOKIES_FILE to a cookies.txt from a signed-in browser, or pick another video.'
  } else if (/private video/i.test(cleaned)) {
    friendly = 'That YouTube video is private.'
  } else if (/members[- ]only|join this channel/i.test(cleaned)) {
    friendly = 'That video is only available to channel members.'
  } else if (/not available in your country|has not made this video available in your country|blocked it in your country|geo.?restrict/i.test(cleaned)) {
    friendly = 'That video is region-locked and can’t be played from this server.'
  } else if (/video unavailable|this video is unavailable|has been removed|removed by the uploader|account.*terminated|no longer available/i.test(cleaned)) {
    friendly = 'That YouTube video is unavailable.'
  } else if (/unsupported url/i.test(cleaned)) {
    friendly = 'That link isn’t supported by yt-dlp.'
  } else if (/playlist type is unviewable|unviewable playlist/i.test(cleaned)) {
    friendly =
      'YouTube won’t open that playlist. Auto-generated mixes, Watch Later, and some system playlists can only be viewed on YouTube — paste the individual video link instead.'
  } else if (/no video formats found|requested format is not available/i.test(cleaned)) {
    friendly = 'YouTube didn’t offer a playable audio format for that video.'
  } else if (cleaned) {
    const detail = cleaned.replace(/^\[[^\]]+\]\s*[^:]*:\s*/, '').slice(0, 220)
    friendly = `YouTube error: ${detail}`
  } else {
    friendly = 'YouTube request failed.'
  }
  return new UserError(friendly)
}

function translateError(error: unknown, binaryPath: string): Error {
  if (error instanceof UserError || error instanceof ToolError) return error
  const err = error as NodeJS.ErrnoException & {
    killed?: boolean
    signal?: NodeJS.Signals | null
    stderr?: string
    name?: string
  }
  if (err.name === 'AbortError') return new UserError('The request was cancelled.')
  if (err.code === 'ENOENT') {
    return new ToolError(
      `yt-dlp was not found (${binaryPath}). Run "npm run setup:tools" to download it, or set YTDLP_PATH.`,
    )
  }
  if (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT') {
    return new UserError('YouTube took too long to respond. Try again in a few seconds.')
  }
  if (typeof err.stderr === 'string' && err.stderr.trim()) {
    return youtubeErrorFromStderr(err.stderr)
  }
  return new UserError('Could not reach YouTube. Check the bot’s internet connection and try again.')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function asPositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function watchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`
}

function pickThumbnail(raw: Record<string, unknown>): string | null {
  const direct = asString(raw.thumbnail)
  if (direct && /^https?:\/\//i.test(direct)) return direct
  const list = raw.thumbnails
  if (Array.isArray(list)) {
    for (const item of list) {
      if (isRecord(item)) {
        const url = asString(item.url)
        if (url && /^https?:\/\//i.test(url)) return url
      }
    }
  }
  return null
}

function entryVideoId(raw: Record<string, unknown>): string | null {
  const id = asString(raw.id)
  if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) return id
  const url = asString(raw.webpage_url) ?? asString(raw.url)
  if (url) {
    try {
      const parsed = new URL(url)
      const v = parsed.searchParams.get('v')
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v
      const short = /youtu\.be\/([A-Za-z0-9_-]{11})/.exec(url)?.[1]
      if (short) return short
    } catch {
      // Ignore malformed URLs from yt-dlp.
    }
  }
  return null
}

/** Normalizes one raw yt-dlp video/entry object. Returns null for entries without a YouTube id. */
export function normalizeVideoEntry(value: unknown): YtVideoInfo | null {
  if (!isRecord(value)) return null
  const id = entryVideoId(value)
  if (!id) return null
  const title = asString(value.title) ?? 'Untitled'
  const uploader = asString(value.uploader) ?? asString(value.channel) ?? asString(value.creator) ?? ''
  const rawUrl = asString(value.webpage_url)
  const webpageUrl = rawUrl && /^https?:\/\//i.test(rawUrl) ? rawUrl : watchUrl(id)
  const liveStatus = asString(value.live_status)
  const isLive = value.is_live === true || liveStatus === 'is_live' || liveStatus === 'is_upcoming'
  return {
    id,
    title,
    durationSec: asPositiveNumber(value.duration),
    thumbnail: pickThumbnail(value),
    uploader,
    webpageUrl,
    isLive,
  }
}

/** Normalizes a `--dump-single-json` response for one video. */
export function parseVideoInfo(value: unknown): YtVideoInfo {
  const info = normalizeVideoEntry(value)
  if (!info) throw new UserError('YouTube did not return usable video information.')
  return info
}

/** Normalizes a flat playlist JSON response, dropping live entries and honoring the item limit. */
export function parsePlaylistInfo(value: unknown, limit: number): YtPlaylistInfo {
  if (!isRecord(value)) throw new UserError('YouTube returned an unexpected playlist response.')
  const rawEntries = Array.isArray(value.entries) ? value.entries : []
  const entries: YtVideoInfo[] = []
  for (const raw of rawEntries) {
    const entry = normalizeVideoEntry(raw)
    if (!entry || entry.isLive) continue
    entries.push(entry)
    if (entries.length >= limit) break
  }
  const title = asString(value.title) ?? 'YouTube playlist'
  return { title, entries }
}

/** Normalizes a flat `ytsearch` JSON response, skipping live streams and upcoming premieres. */
export function parseSearchEntries(value: unknown): YtVideoInfo[] {
  if (!isRecord(value)) return []
  const rawEntries = Array.isArray(value.entries) ? value.entries : []
  const entries: YtVideoInfo[] = []
  for (const raw of rawEntries) {
    const entry = normalizeVideoEntry(raw)
    if (entry && !entry.isLive) entries.push(entry)
  }
  return entries
}

/**
 * Thin wrapper around the yt-dlp CLI: metadata (single video, flat playlist, search) and audio streaming.
 */
export class YtDlp {
  readonly binaryPath: string
  readonly cookiesFile: string | null
  private readonly timeoutMs: number
  private readonly exec: ExecFileFn
  private readonly spawnFn: SpawnFn

  constructor(options: YtDlpOptions = {}) {
    this.binaryPath = resolveYtDlpBinary(options.binaryPath)
    const cookies = options.cookiesFile?.trim() || process.env.YTDLP_COOKIES_FILE?.trim() || ''
    this.cookiesFile = cookies || null
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.exec = options.exec ?? defaultExec
    this.spawnFn = options.spawn ?? defaultSpawn
  }

  private cookieArgs(): string[] {
    return this.cookiesFile ? ['--cookies', this.cookiesFile] : []
  }

  /**
   * Lets yt-dlp solve YouTube's JavaScript player challenges with the Node.js runtime that is
   * already running the bot. Without a JS runtime, yt-dlp falls back to clients/formats whose
   * media URLs are frequently rejected with HTTP 403, which breaks streaming mid-request.
   */
  private runtimeArgs(): string[] {
    return ['--js-runtimes', `node:${process.execPath}`]
  }

  /**
   * Excludes the `tv_samsung` player client that yt-dlp may try first. It frequently lacks
   * audio formats or answers media requests with HTTP 403, so each request stalls while yt-dlp
   * falls back to other clients. Everything else in the default client pool stays enabled.
   */
  private clientArgs(): string[] {
    return ['--extractor-args', 'youtube:player_client=default,-tv_samsung']
  }

  private async runJson(args: string[], signal?: AbortSignal): Promise<unknown> {
    try {
      const result = await this.exec(this.binaryPath, args, {
        timeout: this.timeoutMs,
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
        signal,
      })
      const text = result.stdout.trim()
      if (!text) throw new UserError('YouTube returned no data.')
      try {
        return JSON.parse(text) as unknown
      } catch {
        throw new UserError('YouTube returned an unexpected response.')
      }
    } catch (error) {
      throw translateError(error, this.binaryPath)
    }
  }

  async getVideo(url: string, signal?: AbortSignal): Promise<YtVideoInfo> {
    const raw = await this.runJson(
      ['--dump-single-json', '--no-playlist', '--skip-download', '--no-warnings', ...this.runtimeArgs(), ...this.clientArgs(), ...this.cookieArgs(), url],
      signal,
    )
    const info = parseVideoInfo(raw)
    if (info.isLive) throw new UserError('Live streams and upcoming premieres aren’t supported.')
    return info
  }

  async getPlaylist(url: string, limit: number, signal?: AbortSignal): Promise<YtPlaylistInfo> {
    const safeLimit = Math.max(1, Math.floor(limit))
    const raw = await this.runJson(
      [
        '--dump-single-json',
        '--flat-playlist',
        '--skip-download',
        '--no-warnings',
        ...this.runtimeArgs(),
        ...this.clientArgs(),
        '--playlist-end',
        String(safeLimit),
        ...this.cookieArgs(),
        url,
      ],
      signal,
    )
    return parsePlaylistInfo(raw, safeLimit)
  }

  async search(query: string, limit = 1, signal?: AbortSignal): Promise<YtVideoInfo[]> {
    const trimmed = query.trim()
    if (!trimmed) throw new UserError('Type something to search for.')
    const safeLimit = Math.max(1, Math.min(10, Math.floor(limit)))
    const raw = await this.runJson(
      [
        '--dump-single-json',
        '--flat-playlist',
        '--skip-download',
        '--no-warnings',
        ...this.runtimeArgs(),
        ...this.clientArgs(),
        ...this.cookieArgs(),
        `ytsearch${safeLimit}:${trimmed}`,
      ],
      signal,
    )
    return parseSearchEntries(raw).slice(0, safeLimit)
  }

  /** Arguments used to stream best audio to stdout. Exported for tests via `ytDlpStreamArgs`. */
  streamArgs(url: string): string[] {
    return [
      '--no-playlist',
      '--no-warnings',
      '--no-progress',
      '-f',
      'bestaudio/best',
      ...this.runtimeArgs(),
      ...this.clientArgs(),
      ...this.cookieArgs(),
      '-o',
      '-',
      url,
    ]
  }

  /** Spawns yt-dlp to download best audio to stdout. */
  spawnStream(url: string): StreamProcessLike {
    return this.spawnFn(this.binaryPath, this.streamArgs(url), {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }
}
