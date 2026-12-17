import { existsSync } from 'node:fs'
import path from 'node:path'
import type { LogLevel } from './logger.js'

/** Invalid or missing configuration. The message is written for a human setting up the bot. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

export interface SpotifySettings {
  clientId: string
  clientSecret: string
  refreshToken: string
  market: string | undefined
}

export interface AppConfig {
  discordToken: string
  discordClientId: string
  discordGuildId: string | null
  spotify: SpotifySettings
  /** Explicit yt-dlp path; null means auto-detect (.tools/ first, then PATH). */
  ytdlpPath: string | null
  ytdlpCookiesFile: string | null
  /** Maximum number of upcoming tracks (the currently playing track is not counted). */
  maxQueueSize: number
  /** Maximum number of tracks taken from one playlist/album/search request. */
  maxPlaylistItems: number
  idleDisconnectMs: number
  defaultVolume: number
  logLevel: LogLevel
}

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error']
const SNOWFLAKE = /^\d{17,20}$/

/** Loads a .env file into process.env if it exists. Existing environment variables win. */
export function loadDotEnv(filePath: string = path.resolve(process.cwd(), '.env')): boolean {
  if (!existsSync(filePath)) return false
  try {
    process.loadEnvFile(filePath)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ConfigError(`Could not read ${filePath}: ${message}`)
  }
  return true
}

/** Strips whitespace and an accidental "Bot " prefix from a token copied out of the Developer Portal. */
export function normalizeDiscordToken(raw: string | undefined): string {
  return (raw ?? '')
    .trim()
    .replace(/^Bot(?:\s+|$)/i, '')
    .trim()
}

/**
 * Discord bot tokens begin with the base64url-encoded application (client) id. This lets
 * `npm run deploy` and the bot run without setting DISCORD_CLIENT_ID separately.
 */
export function extractClientIdFromToken(token: string): string | null {
  const prefix = normalizeDiscordToken(token).split('.')[0]
  if (!prefix) return null
  try {
    const decoded = Buffer.from(prefix, 'base64url').toString('utf8').trim()
    return SNOWFLAKE.test(decoded) ? decoded : null
  } catch {
    return null
  }
}

/** Parses an integer environment variable within [min, max], throwing ConfigError on bad input. */
export function readInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  if (!/^-?\d+$/.test(raw)) {
    throw new ConfigError(`${name} must be a whole number (got "${raw}").`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max} (got "${raw}").`)
  }
  return value
}

function readIntegerOrIssue(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
  issues: string[],
): number {
  try {
    return readInteger(env, name, fallback, min, max)
  } catch (error) {
    if (error instanceof ConfigError) {
      issues.push(error.message)
      return fallback
    }
    throw error
  }
}

/**
 * Reads and validates bot configuration from environment variables. Collects every problem it can
 * find and reports them together so setup mistakes are fixed in one pass.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const issues: string[] = []

  const discordToken = normalizeDiscordToken(env.DISCORD_TOKEN)
  if (!discordToken) {
    issues.push('DISCORD_TOKEN is missing. Copy .env.example to .env and paste your bot token from the Discord Developer Portal.')
  }

  const rawClientId = env.DISCORD_CLIENT_ID?.trim() ?? ''
  let discordClientId = rawClientId
  if (!discordClientId) {
    discordClientId = discordToken ? (extractClientIdFromToken(discordToken) ?? '') : ''
    if (!discordClientId) {
      issues.push('DISCORD_CLIENT_ID is missing (it could not be derived from DISCORD_TOKEN).')
    }
  } else if (!SNOWFLAKE.test(discordClientId)) {
    issues.push(`DISCORD_CLIENT_ID must be a numeric Discord application ID (got "${discordClientId}").`)
  }

  const rawGuildId = env.DISCORD_GUILD_ID?.trim() ?? ''
  if (rawGuildId && !SNOWFLAKE.test(rawGuildId)) {
    issues.push(`DISCORD_GUILD_ID must be a numeric Discord server ID (got "${rawGuildId}"). Leave it blank for global commands.`)
  }

  const maxQueueSize = readIntegerOrIssue(env, 'MAX_QUEUE_SIZE', 100, 1, 1000, issues)
  const maxPlaylistItems = readIntegerOrIssue(env, 'MAX_PLAYLIST_ITEMS', 50, 1, 200, issues)
  const idleDisconnectSeconds = readIntegerOrIssue(env, 'IDLE_DISCONNECT_SECONDS', 300, 0, 86_400, issues)
  const defaultVolume = readIntegerOrIssue(env, 'DEFAULT_VOLUME', 100, 0, 100, issues)

  const rawLogLevel = (env.LOG_LEVEL?.trim().toLowerCase() || 'info') as LogLevel
  if (!LOG_LEVELS.includes(rawLogLevel)) {
    issues.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')} (got "${env.LOG_LEVEL}").`)
  }

  const rawMarket = env.SPOTIFY_MARKET?.trim() ?? ''
  let market: string | undefined
  if (rawMarket) {
    if (/^[A-Za-z]{2}$/.test(rawMarket)) market = rawMarket.toUpperCase()
    else issues.push(`SPOTIFY_MARKET must be a two-letter country code like US or DE (got "${rawMarket}").`)
  }

  if (issues.length > 0) {
    throw new ConfigError(`Configuration problems:\n- ${issues.join('\n- ')}`)
  }

  return {
    discordToken,
    discordClientId,
    discordGuildId: rawGuildId || null,
    spotify: {
      clientId: env.SPOTIFY_CLIENT_ID?.trim() ?? '',
      clientSecret: env.SPOTIFY_CLIENT_SECRET?.trim() ?? '',
      refreshToken: env.SPOTIFY_REFRESH_TOKEN?.trim() ?? '',
      market,
    },
    ytdlpPath: env.YTDLP_PATH?.trim() || null,
    ytdlpCookiesFile: env.YTDLP_COOKIES_FILE?.trim() || null,
    maxQueueSize,
    maxPlaylistItems,
    idleDisconnectMs: idleDisconnectSeconds * 1000,
    defaultVolume,
    logLevel: LOG_LEVELS.includes(rawLogLevel) ? rawLogLevel : 'info',
  }
}
