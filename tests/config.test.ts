import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ConfigError,
  extractClientIdFromToken,
  loadConfig,
  loadDotEnv,
  normalizeDiscordToken,
  readInteger,
} from '../src/config.js'

const CLIENT_ID = '123456789012345678'
const GUILD_ID = '987654321098765432'
const FAKE_TOKEN = `${Buffer.from(CLIENT_ID).toString('base64url')}.fake-signature-part`

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { DISCORD_TOKEN: FAKE_TOKEN, ...overrides }
}

describe('extractClientIdFromToken', () => {
  it('decodes the application id from the token prefix', () => {
    expect(extractClientIdFromToken(FAKE_TOKEN)).toBe(CLIENT_ID)
    expect(extractClientIdFromToken(`Bot ${FAKE_TOKEN}`)).toBe(CLIENT_ID)
  })

  it('returns null when the prefix is not an id', () => {
    expect(extractClientIdFromToken('')).toBeNull()
    expect(extractClientIdFromToken('not-a-real-token')).toBeNull()
    expect(extractClientIdFromToken(`${Buffer.from('hello').toString('base64url')}.x.y`)).toBeNull()
    expect(extractClientIdFromToken(`${Buffer.from('123').toString('base64url')}.x.y`)).toBeNull()
  })
})

describe('normalizeDiscordToken', () => {
  it('trims and removes an accidental Bot prefix', () => {
    expect(normalizeDiscordToken('  abc.def.ghi  ')).toBe('abc.def.ghi')
    expect(normalizeDiscordToken('Bot abc.def.ghi')).toBe('abc.def.ghi')
    expect(normalizeDiscordToken('bot   abc.def.ghi')).toBe('abc.def.ghi')
    expect(normalizeDiscordToken(undefined)).toBe('')
    expect(normalizeDiscordToken('Bot ')).toBe('')
  })
})

describe('readInteger', () => {
  it('returns the fallback for missing or blank values', () => {
    expect(readInteger({}, 'X', 42, 0, 100)).toBe(42)
    expect(readInteger({ X: '   ' }, 'X', 42, 0, 100)).toBe(42)
  })

  it('parses in-range integers and allows the boundaries', () => {
    expect(readInteger({ X: '0' }, 'X', 42, 0, 100)).toBe(0)
    expect(readInteger({ X: '100' }, 'X', 42, 0, 100)).toBe(100)
    expect(readInteger({ X: ' 55 ' }, 'X', 42, 0, 100)).toBe(55)
  })

  it('rejects non-integers and out-of-range values with the variable name', () => {
    expect(() => readInteger({ X: 'abc' }, 'X', 42, 0, 100)).toThrow(ConfigError)
    expect(() => readInteger({ X: '1.5' }, 'X', 42, 0, 100)).toThrow(/X must be a whole number/)
    expect(() => readInteger({ X: '-1' }, 'X', 42, 0, 100)).toThrow(/X must be between 0 and 100/)
    expect(() => readInteger({ X: '101' }, 'X', 42, 0, 100)).toThrow(/X must be between 0 and 100/)
    expect(() => readInteger({ X: 'abc' }, 'X', 42, 0, 100)).toThrow(/\(got "abc"\)/)
  })
})

describe('loadConfig', () => {
  it('applies sensible defaults and derives the client id from the token', () => {
    const config = loadConfig(env())
    expect(config).toEqual({
      discordToken: FAKE_TOKEN,
      discordClientId: CLIENT_ID,
      discordGuildId: null,
      spotify: { clientId: '', clientSecret: '', refreshToken: '', market: undefined },
      ytdlpPath: null,
      ytdlpCookiesFile: null,
      maxQueueSize: 100,
      maxPlaylistItems: 50,
      idleDisconnectMs: 300_000,
      defaultVolume: 100,
      logLevel: 'info',
    })
  })

  it('reads explicit overrides and normalizes values', () => {
    const config = loadConfig(
      env({
        DISCORD_TOKEN: `Bot ${FAKE_TOKEN}`,
        DISCORD_CLIENT_ID: '111111111111111111',
        DISCORD_GUILD_ID: GUILD_ID,
        SPOTIFY_CLIENT_ID: ' sp-client ',
        SPOTIFY_CLIENT_SECRET: ' sp-secret ',
        SPOTIFY_REFRESH_TOKEN: ' sp-refresh ',
        SPOTIFY_MARKET: 'de',
        YTDLP_PATH: ' /opt/yt-dlp ',
        YTDLP_COOKIES_FILE: ' cookies.txt ',
        MAX_QUEUE_SIZE: '25',
        MAX_PLAYLIST_ITEMS: '10',
        IDLE_DISCONNECT_SECONDS: '0',
        DEFAULT_VOLUME: '80',
        LOG_LEVEL: 'DEBUG',
      }),
    )
    expect(config.discordToken).toBe(FAKE_TOKEN)
    expect(config.discordClientId).toBe('111111111111111111')
    expect(config.discordGuildId).toBe(GUILD_ID)
    expect(config.spotify).toEqual({
      clientId: 'sp-client',
      clientSecret: 'sp-secret',
      refreshToken: 'sp-refresh',
      market: 'DE',
    })
    expect(config.ytdlpPath).toBe('/opt/yt-dlp')
    expect(config.ytdlpCookiesFile).toBe('cookies.txt')
    expect(config.maxQueueSize).toBe(25)
    expect(config.maxPlaylistItems).toBe(10)
    expect(config.idleDisconnectMs).toBe(0)
    expect(config.defaultVolume).toBe(80)
    expect(config.logLevel).toBe('debug')
  })

  it('treats blank optional values as unset', () => {
    const config = loadConfig(
      env({
        DISCORD_CLIENT_ID: '  ',
        DISCORD_GUILD_ID: ' ',
        SPOTIFY_MARKET: '',
        YTDLP_PATH: ' ',
        YTDLP_COOKIES_FILE: '',
        LOG_LEVEL: '',
      }),
    )
    expect(config.discordClientId).toBe(CLIENT_ID)
    expect(config.discordGuildId).toBeNull()
    expect(config.spotify.market).toBeUndefined()
    expect(config.ytdlpPath).toBeNull()
    expect(config.ytdlpCookiesFile).toBeNull()
    expect(config.logLevel).toBe('info')
  })

  it('reports missing Discord credentials together', () => {
    let thrown: unknown
    try {
      loadConfig({})
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ConfigError)
    const message = (thrown as Error).message
    expect(message).toContain('DISCORD_TOKEN is missing')
    expect(message).toContain('DISCORD_CLIENT_ID is missing')
  })

  it('reports an underivable client id when only an opaque token is present', () => {
    expect(() => loadConfig({ DISCORD_TOKEN: 'opaque-token' })).toThrow(/DISCORD_CLIENT_ID is missing/)
  })

  it('rejects malformed ids and numeric settings', () => {
    try {
      loadConfig(
        env({
          DISCORD_CLIENT_ID: 'abc',
          DISCORD_GUILD_ID: 'not-a-guild',
          MAX_QUEUE_SIZE: '0',
          MAX_PLAYLIST_ITEMS: '201',
          IDLE_DISCONNECT_SECONDS: '-5',
          DEFAULT_VOLUME: '101',
          LOG_LEVEL: 'verbose',
          SPOTIFY_MARKET: 'USA',
        }),
      )
      expect.unreachable('loadConfig should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      const message = (error as Error).message
      expect(message).toContain('DISCORD_CLIENT_ID must be a numeric Discord application ID')
      expect(message).toMatch(/DISCORD_GUILD_ID must be a numeric Discord server ID/)
      expect(message).toContain('MAX_QUEUE_SIZE must be between 1 and 1000')
      expect(message).toContain('MAX_PLAYLIST_ITEMS must be between 1 and 200')
      expect(message).toContain('IDLE_DISCONNECT_SECONDS must be between 0 and 86400')
      expect(message).toContain('DEFAULT_VOLUME must be between 0 and 100')
      expect(message).toContain('LOG_LEVEL must be one of')
      expect(message).toContain('SPOTIFY_MARKET must be a two-letter country code')
    }
  })

  it('rejects non-numeric values for numeric settings', () => {
    expect(() => loadConfig(env({ MAX_QUEUE_SIZE: 'lots' }))).toThrow(/MAX_QUEUE_SIZE must be a whole number/)
  })
})

describe('loadDotEnv', () => {
  const dirs: string[] = []
  const touched = ['DMU_TEST_A', 'DMU_TEST_B', 'DMU_TEST_C']

  afterEach(() => {
    for (const name of touched) delete process.env[name]
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('returns false when the file does not exist', () => {
    expect(loadDotEnv(path.join(tmpdir(), `definitely-missing-${Date.now()}`, '.env'))).toBe(false)
  })

  it('loads variables without overriding ones that are already set', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'dmb-env-'))
    dirs.push(dir)
    const file = path.join(dir, '.env')
    writeFileSync(file, 'DMU_TEST_A=from-file\nDMU_TEST_B="quoted value"\n# comment\nDMU_TEST_C=another\n', 'utf8')
    process.env.DMU_TEST_A = 'already-set'
    expect(loadDotEnv(file)).toBe(true)
    expect(process.env.DMU_TEST_A).toBe('already-set')
    expect(process.env.DMU_TEST_B).toBe('quoted value')
    expect(process.env.DMU_TEST_C).toBe('another')
  })
})
