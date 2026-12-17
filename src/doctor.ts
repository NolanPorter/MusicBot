import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { extractClientIdFromToken, loadDotEnv, normalizeDiscordToken } from './config.js'
import { SpotifyClient } from './music/sources/spotify.js'
import { resolveYtDlpBinary } from './music/sources/youtube.js'

// ffmpeg-static is CommonJS and exports the binary path (or null) directly.
const require = createRequire(import.meta.url)
const ffmpegStatic = require('ffmpeg-static') as string | null

type CheckStatus = 'ok' | 'warn' | 'fail'

interface CheckResult {
  status: CheckStatus
  name: string
  detail: string
  hint?: string
}

interface CommandOutput {
  stdout: string
  stderr: string
}

function runCommand(file: string, args: string[], timeoutMs = 20_000): Promise<CommandOutput> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const enriched = error as NodeJS.ErrnoException & {
            killed?: boolean
            signal?: NodeJS.Signals | null
            stderr?: string
            stdout?: string
          }
          enriched.stdout = String(stdout ?? '')
          enriched.stderr = String(stderr ?? '')
          reject(enriched)
          return
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })
}

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  )
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    const stderr = (error as Error & { stderr?: string }).stderr
    const line = stderr ? firstLine(stderr) : ''
    return line ? `${error.message.trim()} — ${line}` : error.message.trim()
  }
  return String(error)
}

function checkNode(): CheckResult {
  const major = Number(process.versions.node.split('.')[0] ?? '0')
  if (major >= 22) {
    return {
      status: 'ok',
      name: 'Node.js',
      detail: `${process.version} on ${process.platform}/${process.arch}`,
    }
  }
  return {
    status: 'fail',
    name: 'Node.js',
    detail: `${process.version} is too old. Node.js 22 or newer is required.`,
    hint: 'Install Node.js 22 LTS or newer from https://nodejs.org and reinstall dependencies.',
  }
}

function checkDiscord(env: NodeJS.ProcessEnv): CheckResult {
  const token = normalizeDiscordToken(env.DISCORD_TOKEN)
  if (!token) {
    return {
      status: 'fail',
      name: 'Discord credentials',
      detail: 'DISCORD_TOKEN is not set.',
      hint: 'Copy .env.example to .env and paste your bot token from the Discord Developer Portal (Bot → Reset Token).',
    }
  }
  const rawClientId = env.DISCORD_CLIENT_ID?.trim() ?? ''
  const derived = extractClientIdFromToken(token)
  const clientId = rawClientId || derived
  if (!clientId) {
    return {
      status: 'fail',
      name: 'Discord credentials',
      detail: 'DISCORD_CLIENT_ID is missing and it could not be derived from DISCORD_TOKEN.',
      hint: 'Copy the Application ID from the Discord Developer Portal into DISCORD_CLIENT_ID.',
    }
  }
  if (!/^\d{17,20}$/.test(clientId)) {
    return {
      status: 'fail',
      name: 'Discord credentials',
      detail: `DISCORD_CLIENT_ID is not a numeric application ID ("${clientId}").`,
      hint: 'Copy the Application ID from the Discord Developer Portal (General Information).',
    }
  }
  const guildId = env.DISCORD_GUILD_ID?.trim() ?? ''
  if (guildId && !/^\d{17,20}$/.test(guildId)) {
    return {
      status: 'warn',
      name: 'Discord credentials',
      detail: `Token and application ID look present, but DISCORD_GUILD_ID ("${guildId}") is not a numeric server ID.`,
      hint: 'Leave DISCORD_GUILD_ID blank for global commands, or paste the server ID (right-click the server → Copy Server ID).',
    }
  }
  return {
    status: 'ok',
    name: 'Discord credentials',
    detail: `Token and application ID ${clientId} look present${guildId ? ` (guild commands for ${guildId})` : ' (global commands)'}. Sign-in itself is not tested here.`,
  }
}

async function checkYtDlp(env: NodeJS.ProcessEnv): Promise<CheckResult> {
  const binary = resolveYtDlpBinary(env.YTDLP_PATH?.trim() || undefined, env)
  try {
    // The bot passes --js-runtimes so yt-dlp can solve YouTube's JS challenges; make sure this
    // binary understands the flag (older yt-dlp releases reject it).
    const { stdout } = await runCommand(binary, ['--js-runtimes', `node:${process.execPath}`, '--version'])
    const version = firstLine(stdout) || 'unknown version'
    return {
      status: 'ok',
      name: 'yt-dlp',
      detail: `${version} at ${binary} (JavaScript challenges solved with Node ${process.version})`,
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { killed?: boolean; stderr?: string }
    if (err.code === 'ENOENT') {
      return {
        status: 'fail',
        name: 'yt-dlp',
        detail: `Not found (${binary}).`,
        hint: 'Run "npm run setup:tools" to download yt-dlp into .tools/, or set YTDLP_PATH to an existing yt-dlp executable.',
      }
    }
    if (err.killed) {
      return {
        status: 'fail',
        name: 'yt-dlp',
        detail: `Timed out while running ${binary} --version.`,
        hint: 'Check that the binary at YTDLP_PATH (or .tools/) is a working yt-dlp for this OS.',
      }
    }
    if (/js-runtimes|no such option/i.test(err.stderr ?? '')) {
      return {
        status: 'fail',
        name: 'yt-dlp',
        detail: `${binary} is too old: it does not support --js-runtimes, which the bot needs for reliable YouTube audio.`,
        hint: 'Run "npm run setup:tools -- --force" to download the current yt-dlp release.',
      }
    }
    return {
      status: 'fail',
      name: 'yt-dlp',
      detail: `Failed to run ${binary}: ${errorText(error)}`,
      hint: 'Replace it by running "npm run setup:tools" (or "npm run setup:tools -- --force").',
    }
  }
}

function checkCookies(env: NodeJS.ProcessEnv): CheckResult | null {
  const file = env.YTDLP_COOKIES_FILE?.trim()
  if (!file) return null
  if (existsSync(file)) {
    return { status: 'ok', name: 'yt-dlp cookies', detail: `Cookie file found at ${file}.` }
  }
  return {
    status: 'warn',
    name: 'yt-dlp cookies',
    detail: `YTDLP_COOKIES_FILE points to "${file}", which does not exist.`,
    hint: 'Fix the path or remove YTDLP_COOKIES_FILE from .env.',
  }
}

async function checkFfmpeg(): Promise<CheckResult> {
  const binary = ffmpegStatic || 'ffmpeg'
  const where = ffmpegStatic ? 'bundled ffmpeg-static' : 'ffmpeg on PATH'
  try {
    const version = await runCommand(binary, ['-hide_banner', '-version'])
    const encoders = await runCommand(binary, ['-hide_banner', '-encoders'])
    const hasLibopus = /\blibopus\b/.test(encoders.stdout)
    const line = firstLine(version.stdout)
    if (hasLibopus) {
      return { status: 'ok', name: 'FFmpeg', detail: `${line || 'ffmpeg'} (${where}, libopus available)` }
    }
    return {
      status: 'warn',
      name: 'FFmpeg',
      detail: `${line || 'ffmpeg'} (${where}) has no libopus encoder. Playback will fall back to opusscript with higher CPU use.`,
      hint: 'The bundled ffmpeg-static normally includes libopus; run "npm install" again to restore it.',
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { killed?: boolean }
    return {
      status: 'fail',
      name: 'FFmpeg',
      detail:
        err.code === 'ENOENT'
          ? `FFmpeg was not found (${binary}).`
          : `FFmpeg failed to run (${binary}): ${errorText(error)}`,
      hint: 'Run "npm install" so ffmpeg-static downloads its binary, or install FFmpeg with libopus on your PATH.',
    }
  }
}

async function checkSpotify(env: NodeJS.ProcessEnv): Promise<CheckResult> {
  const clientId = env.SPOTIFY_CLIENT_ID?.trim() ?? ''
  const clientSecret = env.SPOTIFY_CLIENT_SECRET?.trim() ?? ''
  const refreshToken = env.SPOTIFY_REFRESH_TOKEN?.trim() ?? ''
  if (!clientId && !clientSecret) {
    return {
      status: 'warn',
      name: 'Spotify (optional)',
      detail: 'SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET are not set. Spotify track links are matched by public title only; Spotify albums and playlists are unavailable.',
      hint: 'See "Spotify setup" in README.md to enable Spotify metadata and album/playlist matching.',
    }
  }
  if (!clientId || !clientSecret) {
    return {
      status: 'warn',
      name: 'Spotify (optional)',
      detail: 'Incomplete credentials: set both SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET (or remove both).',
      hint: 'Copy the Client ID and Client Secret from your app in the Spotify Developer Dashboard.',
    }
  }
  const marketRaw = env.SPOTIFY_MARKET?.trim() ?? ''
  const market = /^[A-Za-z]{2}$/.test(marketRaw) ? marketRaw.toUpperCase() : undefined
  const client = new SpotifyClient({
    clientId,
    clientSecret,
    refreshToken: refreshToken || undefined,
    market,
  })
  try {
    // A well-known public track; this exercises token exchange and one catalog request.
    const track = await client.fetchTrack('4cOdK2wGLETKBW3PvgPWqT')
    const mode = refreshToken
      ? 'user-authorized token (playlist contents available for owned/collaborative playlists)'
      : 'Client Credentials (catalog metadata only; playlist contents need SPOTIFY_REFRESH_TOKEN)'
    return {
      status: 'ok',
      name: 'Spotify (optional)',
      detail: `Reachable with ${mode}. Test lookup returned "${track.title}".`,
    }
  } catch (error) {
    return {
      status: 'warn',
      name: 'Spotify (optional)',
      detail: `Credentials are set, but the test request failed: ${error instanceof Error ? error.message : String(error)}`,
      hint: refreshToken
        ? 'If the refresh token was rejected, run "npm run spotify:auth" again (see README).'
        : 'Double-check SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env.',
    }
  }
}

export async function runDoctor(env: NodeJS.ProcessEnv = process.env): Promise<CheckResult[]> {
  const results: CheckResult[] = [checkNode(), checkDiscord(env), await checkYtDlp(env)]
  const cookies = checkCookies(env)
  if (cookies) results.push(cookies)
  results.push(await checkFfmpeg(), await checkSpotify(env))
  return results
}

function printResults(results: CheckResult[]): number {
  console.log('\nDiscord Music Bot — setup doctor\n')
  const markers: Record<CheckStatus, string> = { ok: '[ OK ]', warn: '[WARN]', fail: '[FAIL]' }
  for (const result of results) {
    console.log(`${markers[result.status]} ${result.name}: ${result.detail}`)
    if (result.hint) console.log(`       → ${result.hint}`)
  }
  const failed = results.filter((result) => result.status === 'fail').length
  const warned = results.filter((result) => result.status === 'warn').length
  const passed = results.length - failed - warned
  console.log(`\n${passed} passed, ${warned} warning${warned === 1 ? '' : 's'}, ${failed} failed.`)
  if (failed > 0) {
    console.log('Fix the failed checks above, then run "npm run doctor" again.')
  } else if (warned > 0) {
    console.log('Core checks passed. Warnings are optional or may limit some features.')
  } else {
    console.log('Everything looks good. Run "npm run deploy" and then "npm run dev".')
  }
  return failed > 0 ? 1 : 0
}

async function main(): Promise<void> {
  let results: CheckResult[]
  try {
    loadDotEnv()
    results = await runDoctor(process.env)
  } catch (error) {
    // A broken .env file is reported as a failed check instead of crashing the doctor.
    results = [
      {
        status: 'fail',
        name: '.env file',
        detail: error instanceof Error ? error.message : String(error),
        hint: 'Fix or recreate .env from .env.example.',
      },
    ]
  }
  process.exitCode = printResults(results)
}

void main()
