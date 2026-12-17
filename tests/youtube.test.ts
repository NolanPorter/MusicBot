import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  normalizeVideoEntry,
  parsePlaylistInfo,
  parseSearchEntries,
  parseVideoInfo,
  resolveYtDlpBinary,
  stderrReportsError,
  watchUrl,
  YtDlp,
  youtubeErrorFromStderr,
  type ExecFileFn,
  type ExecFileOptions,
  type ExecFileResult,
  type SpawnFn,
  type StreamProcessLike,
} from '../src/music/sources/youtube.js'
import { ToolError, UserError } from '../src/types.js'

const originalCookies = process.env.YTDLP_COOKIES_FILE
const originalPath = process.env.YTDLP_PATH
/** yt-dlp's JS challenge solver is pointed at the Node binary running the tests. */
const RUNTIME_ARGS = ['--js-runtimes', `node:${process.execPath}`]
const CLIENT_ARGS = ['--extractor-args', 'youtube:player_client=default,-tv_samsung']

beforeEach(() => {
  delete process.env.YTDLP_COOKIES_FILE
  delete process.env.YTDLP_PATH
})

afterEach(() => {
  if (originalCookies === undefined) delete process.env.YTDLP_COOKIES_FILE
  else process.env.YTDLP_COOKIES_FILE = originalCookies
  if (originalPath === undefined) delete process.env.YTDLP_PATH
  else process.env.YTDLP_PATH = originalPath
})

interface ExecCall {
  file: string
  args: string[]
  options: ExecFileOptions
}

function fakeExec(
  responder: (file: string, args: string[], options: ExecFileOptions) => Promise<ExecFileResult> | ExecFileResult,
): { exec: ExecFileFn; calls: ExecCall[] } {
  const calls: ExecCall[] = []
  const exec: ExecFileFn = async (file, args, options) => {
    calls.push({ file, args, options })
    return responder(file, args, options)
  }
  return { exec, calls }
}

function jsonResult(payload: unknown): ExecFileResult {
  return { stdout: JSON.stringify(payload), stderr: '' }
}

function fakeError(overrides: Record<string, unknown>): Error {
  const error = new Error('command failed') as Error & Record<string, unknown>
  Object.assign(error, overrides)
  return error
}

function rawVideo(id = 'dQw4w9WgXcQ', extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    title: 'A Test Video',
    duration: 212,
    thumbnail: 'https://i.ytimg.com/vi/test/hqdefault.jpg',
    uploader: 'Test Uploader',
    webpage_url: `https://www.youtube.com/watch?v=${id}`,
    ...extra,
  }
}

describe('normalizeVideoEntry', () => {
  it('normalizes a full video object', () => {
    const info = normalizeVideoEntry(rawVideo())
    expect(info).toEqual({
      id: 'dQw4w9WgXcQ',
      title: 'A Test Video',
      durationSec: 212,
      thumbnail: 'https://i.ytimg.com/vi/test/hqdefault.jpg',
      uploader: 'Test Uploader',
      webpageUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      isLive: false,
    })
  })

  it('extracts ids from url fields when id is missing or not a video id', () => {
    expect(normalizeVideoEntry({ title: 'Short', url: 'https://youtu.be/abcdefghijk' })).toMatchObject({
      id: 'abcdefghijk',
      webpageUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
    })
    expect(
      normalizeVideoEntry({ id: 'abcdefghijk', webpage_url: 'https://www.youtube.com/watch?v=zzzzzzzzzzz' }),
    ).toMatchObject({ id: 'abcdefghijk', webpageUrl: 'https://www.youtube.com/watch?v=zzzzzzzzzzz' })
    expect(normalizeVideoEntry({ title: 'No id', url: 'https://example.com/whatever' })).toBeNull()
    expect(normalizeVideoEntry(null)).toBeNull()
    expect(normalizeVideoEntry('string')).toBeNull()
  })

  it('falls back for missing title/uploader/thumbnail/url', () => {
    const info = normalizeVideoEntry({
      id: 'abcdefghijk',
      uploader: '',
      channel: 'Channel Name',
      duration: -5,
      thumbnail: 'not-a-url',
    })
    expect(info).toEqual({
      id: 'abcdefghijk',
      title: 'Untitled',
      durationSec: null,
      thumbnail: null,
      uploader: 'Channel Name',
      webpageUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
      isLive: false,
    })
  })

  it('uses the first http thumbnail from thumbnails[]', () => {
    const info = normalizeVideoEntry(
      rawVideo('abcdefghijk', {
        thumbnail: undefined,
        thumbnails: [{ url: 'data:bad' }, { url: 'https://i.ytimg.com/vi/a/hq.jpg' }],
      }),
    )
    expect(info?.thumbnail).toBe('https://i.ytimg.com/vi/a/hq.jpg')
  })

  it('detects live and upcoming entries', () => {
    expect(normalizeVideoEntry(rawVideo('abcdefghijk', { is_live: true }))?.isLive).toBe(true)
    expect(normalizeVideoEntry(rawVideo('abcdefghijk', { live_status: 'is_live' }))?.isLive).toBe(true)
    expect(normalizeVideoEntry(rawVideo('abcdefghijk', { live_status: 'is_upcoming' }))?.isLive).toBe(true)
    expect(normalizeVideoEntry(rawVideo('abcdefghijk', { live_status: 'was_live', is_live: false }))?.isLive).toBe(false)
    expect(normalizeVideoEntry(rawVideo('abcdefghijk', { live_status: 'not_live' }))?.isLive).toBe(false)
  })

  it('keeps a zero duration as 0', () => {
    expect(normalizeVideoEntry(rawVideo('abcdefghijk', { duration: 0 }))?.durationSec).toBe(0)
  })
})

describe('parseVideoInfo / parsePlaylistInfo / parseSearchEntries', () => {
  it('throws a UserError for unusable single-video payloads', () => {
    expect(() => parseVideoInfo(null)).toThrow(UserError)
    expect(() => parseVideoInfo({ title: 'no id' })).toThrow(UserError)
    expect(() => parseVideoInfo({ id: 'bad id!' })).toThrow(/unexpected|usable/i)
  })

  it('parses playlists, skipping live/unusable entries and honoring the limit', () => {
    const parsed = parsePlaylistInfo(
      {
        title: 'My Playlist',
        entries: [
          rawVideo('aaaaaaaaaaa'),
          null,
          rawVideo('bbbbbbbbbbb', { is_live: true }),
          rawVideo('ccccccccccc'),
          rawVideo('ddddddddddd'),
        ],
      },
      2,
    )
    expect(parsed.title).toBe('My Playlist')
    expect(parsed.entries.map((entry) => entry.id)).toEqual(['aaaaaaaaaaa', 'ccccccccccc'])
  })

  it('falls back to a generic playlist title and handles missing entries', () => {
    expect(parsePlaylistInfo({}, 5)).toEqual({ title: 'YouTube playlist', entries: [] })
    expect(() => parsePlaylistInfo('nope', 5)).toThrow(UserError)
  })

  it('parses search entries and drops live results', () => {
    const entries = parseSearchEntries({
      entries: [
        { id: 'aaaaaaaaaaa', title: 'One', duration: 100, url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' },
        { id: 'bbbbbbbbbbb', title: 'Live', is_live: true },
        { id: 'ccccccccccc', title: 'Two', duration: 200, url: 'https://www.youtube.com/watch?v=ccccccccccc' },
      ],
    })
    expect(entries.map((entry) => entry.title)).toEqual(['One', 'Two'])
    expect(parseSearchEntries(null)).toEqual([])
    expect(parseSearchEntries({ entries: 'nope' })).toEqual([])
  })
})

describe('youtubeErrorFromStderr', () => {
  const cases: Array<[string, RegExp]> = [
    ["ERROR: Sign in to confirm you're not a bot. Use --cookies", /verify this request/i],
    ['ERROR: Sign in to confirm you’re not a bot.', /YTDLP_COOKIES_FILE/],
    ['ERROR: Sign in to confirm your age. This video may be inappropriate for some users.', /age-restricted/i],
    ['ERROR: Private video. Sign in if you have been granted access', /private/i],
    ['ERROR: Join this channel to get access to members-only content', /channel members/i],
    ['ERROR: The uploader has not made this video available in your country', /region-locked/i],
    ['ERROR: Video unavailable', /unavailable/i],
    ['ERROR: Unsupported URL: https://example.com', /isn’t supported by yt-dlp/i],
    ['ERROR: YouTube said: This playlist type is unviewable.', /won’t open that playlist/i],
    ['ERROR: No video formats found', /didn’t offer a playable audio format/i],
  ]

  it.each(cases)('maps "%s"', (stderr, expected) => {
    const error = youtubeErrorFromStderr(stderr)
    expect(error).toBeInstanceOf(UserError)
    expect(error.message).toMatch(expected)
  })

  it('strips ANSI escapes and picks the last ERROR line', () => {
    const error = youtubeErrorFromStderr(
      '\u001b[0;31mERROR:\u001b[0m [youtube] first: Old problem\nWARNING: something\nERROR: [youtube] abc: \u001b[0;31mSign in to confirm you\u2019re not a bot\u001b[0m. Use cookies\n',
    )
    expect(error.message).toMatch(/verify this request/i)
    expect(error.message).not.toContain('\u001b')
  })

  it('condenses generic errors', () => {
    const error = youtubeErrorFromStderr('ERROR: [youtube] abc: Something odd happened here')
    expect(error.message).toBe('YouTube error: Something odd happened here')
    expect(youtubeErrorFromStderr('').message).toBe('YouTube request failed.')
    expect(youtubeErrorFromStderr('   \n  ').message).toBe('YouTube request failed.')
  })

  it('detects complete ERROR lines without firing on warnings or partial lines', () => {
    expect(stderrReportsError('ERROR: [youtube] abc: Video unavailable\n')).toBe(true)
    expect(stderrReportsError('WARNING: something\nERROR: [youtube] abc: Video unavailable\r\n')).toBe(true)
    expect(stderrReportsError('\u001b[0;31mERROR:\u001b[0m [youtube] abc: Video unavailable\n')).toBe(true)
    expect(stderrReportsError('WARNING: ERROR: not at line start\n')).toBe(false)
    expect(stderrReportsError('ERROR: [youtube] abc: Video unavail')).toBe(false)
    expect(stderrReportsError('')).toBe(false)
  })
})

describe('YtDlp metadata commands', () => {
  it('getVideo runs yt-dlp with the right flags and normalizes the result', async () => {
    const { exec, calls } = fakeExec(() => jsonResult(rawVideo()))
    const ytdlp = new YtDlp({ binaryPath: '/fake/yt-dlp', exec })
    const info = await ytdlp.getVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    expect(info.title).toBe('A Test Video')
    expect(info.durationSec).toBe(212)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.file).toBe('/fake/yt-dlp')
    expect(calls[0]!.args).toEqual([
      '--dump-single-json',
      '--no-playlist',
      '--skip-download',
      '--no-warnings',
      ...RUNTIME_ARGS,
      ...CLIENT_ARGS,
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ])
    expect(calls[0]!.options).toMatchObject({ timeout: 60_000, encoding: 'utf8', windowsHide: true })
  })

  it('passes --cookies when a cookies file is configured', async () => {
    const { exec, calls } = fakeExec(() => jsonResult(rawVideo()))
    const ytdlp = new YtDlp({ binaryPath: '/fake/yt-dlp', cookiesFile: 'C:\\secret\\cookies.txt', exec })
    await ytdlp.getVideo('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    expect(calls[0]!.args).toEqual([
      '--dump-single-json',
      '--no-playlist',
      '--skip-download',
      '--no-warnings',
      ...RUNTIME_ARGS,
      ...CLIENT_ARGS,
      '--cookies',
      'C:\\secret\\cookies.txt',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ])
  })

  it('rejects live streams and upcoming premieres', async () => {
    const live = fakeExec(() => jsonResult(rawVideo('dQw4w9WgXcQ', { is_live: true })))
    await expect(new YtDlp({ binaryPath: 'yt-dlp', exec: live.exec }).getVideo('https://youtu.be/dQw4w9WgXcQ')).rejects.toThrow(
      /Live streams/i,
    )
    const upcoming = fakeExec(() => jsonResult(rawVideo('dQw4w9WgXcQ', { live_status: 'is_upcoming' })))
    await expect(
      new YtDlp({ binaryPath: 'yt-dlp', exec: upcoming.exec }).getVideo('https://youtu.be/dQw4w9WgXcQ'),
    ).rejects.toThrow(UserError)
  })

  it('getPlaylist uses flat-playlist mode with the requested limit', async () => {
    const { exec, calls } = fakeExec(() =>
      jsonResult({
        title: 'Mix',
        entries: [rawVideo('aaaaaaaaaaa'), rawVideo('bbbbbbbbbbb'), rawVideo('ccccccccccc')],
      }),
    )
    const ytdlp = new YtDlp({ binaryPath: 'yt-dlp', exec })
    const playlist = await ytdlp.getPlaylist('https://www.youtube.com/playlist?list=PL1234567890abcdef', 2)
    expect(playlist.title).toBe('Mix')
    expect(playlist.entries.map((entry) => entry.id)).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb'])
    expect(calls[0]!.args).toEqual([
      '--dump-single-json',
      '--flat-playlist',
      '--skip-download',
      '--no-warnings',
      ...RUNTIME_ARGS,
      ...CLIENT_ARGS,
      '--playlist-end',
      '2',
      'https://www.youtube.com/playlist?list=PL1234567890abcdef',
    ])
  })

  it('search builds a ytsearch query and clamps the limit to 1..10', async () => {
    const entries = [
      { id: 'aaaaaaaaaaa', title: 'Result', duration: 100, url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' },
    ]
    const { exec, calls } = fakeExec(() => jsonResult({ entries }))
    const ytdlp = new YtDlp({ binaryPath: 'yt-dlp', exec })
    const results = await ytdlp.search('  never gonna give you up  ', 1)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ id: 'aaaaaaaaaaa', title: 'Result', webpageUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' })
    expect(calls[0]!.args).toEqual([
      '--dump-single-json',
      '--flat-playlist',
      '--skip-download',
      '--no-warnings',
      ...RUNTIME_ARGS,
      ...CLIENT_ARGS,
      'ytsearch1:never gonna give you up',
    ])

    await ytdlp.search('lofi', 99)
    expect(calls[1]!.args.at(-1)).toBe('ytsearch10:lofi')
    await ytdlp.search('lofi', 0)
    expect(calls[2]!.args.at(-1)).toBe('ytsearch1:lofi')
    await expect(ytdlp.search('   ', 1)).rejects.toThrow(/Type something to search for/)
  })

  it('translates ENOENT into a ToolError that mentions setup:tools', async () => {
    const { exec } = fakeExec(() => {
      throw fakeError({ code: 'ENOENT' })
    })
    const ytdlp = new YtDlp({ binaryPath: '/missing/yt-dlp', exec })
    const failure = await ytdlp.getVideo('https://youtu.be/dQw4w9WgXcQ').catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ToolError)
    expect((failure as Error).message).toContain('npm run setup:tools')
    expect((failure as Error).message).toContain('/missing/yt-dlp')
  })

  it('translates timeouts, aborts, stderr failures, and unexpected errors', async () => {
    let mode: 'killed' | 'abort' | 'stderr' | 'generic' | 'badjson' = 'killed'
    const { exec } = fakeExec(() => {
      switch (mode) {
        case 'killed':
          throw fakeError({ killed: true, signal: 'SIGTERM' })
        case 'abort':
          throw fakeError({ name: 'AbortError' })
        case 'stderr':
          throw fakeError({ code: 1, stderr: 'ERROR: Private video. Sign in if you have been granted access' })
        case 'badjson':
          return { stdout: 'not json at all', stderr: '' }
        default:
          throw new Error('socket hang up')
      }
    })
    const ytdlp = new YtDlp({ binaryPath: 'yt-dlp', exec })
    const url = 'https://youtu.be/dQw4w9WgXcQ'

    await expect(ytdlp.getVideo(url)).rejects.toThrow(/took too long/i)
    mode = 'abort'
    await expect(ytdlp.getVideo(url)).rejects.toThrow(/cancelled/i)
    mode = 'stderr'
    await expect(ytdlp.getVideo(url)).rejects.toThrow(/private/i)
    mode = 'badjson'
    await expect(ytdlp.getVideo(url)).rejects.toThrow(/unexpected response/i)
    mode = 'generic'
    await expect(ytdlp.getVideo(url)).rejects.toThrow(/Could not reach YouTube/i)
  })

  it('rejects when yt-dlp prints nothing', async () => {
    const { exec } = fakeExec(() => ({ stdout: '   ', stderr: '' }))
    const ytdlp = new YtDlp({ binaryPath: 'yt-dlp', exec })
    await expect(ytdlp.getVideo('https://youtu.be/dQw4w9WgXcQ')).rejects.toThrow(/returned no data/i)
  })

  it('forwards an AbortSignal to exec', async () => {
    const { exec, calls } = fakeExec(() => jsonResult(rawVideo()))
    const ytdlp = new YtDlp({ binaryPath: 'yt-dlp', exec })
    const controller = new AbortController()
    await ytdlp.getVideo('https://youtu.be/dQw4w9WgXcQ', controller.signal)
    expect(calls[0]!.options.signal).toBe(controller.signal)
  })
})

describe('YtDlp streaming helpers', () => {
  it('builds stream arguments for stdout audio extraction', () => {
    const ytdlp = new YtDlp({ binaryPath: '/fake/yt-dlp', cookiesFile: '/fake/cookies.txt', exec: fakeExec(() => jsonResult({})).exec })
    expect(ytdlp.streamArgs('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toEqual([
      '--no-playlist',
      '--no-warnings',
      '--no-progress',
      '-f',
      'bestaudio/best',
      ...RUNTIME_ARGS,
      ...CLIENT_ARGS,
      '--cookies',
      '/fake/cookies.txt',
      '-o',
      '-',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ])
  })

  it('omits --cookies when no cookies file is configured', () => {
    const ytdlp = new YtDlp({ binaryPath: '/fake/yt-dlp', exec: fakeExec(() => jsonResult({})).exec })
    const args = ytdlp.streamArgs('https://youtu.be/dQw4w9WgXcQ')
    expect(args).not.toContain('--cookies')
    expect(args.join(' ')).toContain(`--js-runtimes node:${process.execPath}`)
    expect(args.join(' ')).toContain('--extractor-args youtube:player_client=default,-tv_samsung')
  })

  it('spawns the binary with stdio piped for stdout and stderr', () => {
    const fakeChild = { stdout: null, stderr: null, kill: () => true, on: () => fakeChild } as unknown as StreamProcessLike
    const spawnCalls: Array<{ file: string; args: string[]; options: unknown }> = []
    const spawn: SpawnFn = (file, args, options) => {
      spawnCalls.push({ file, args, options })
      return fakeChild
    }
    const ytdlp = new YtDlp({ binaryPath: '/fake/yt-dlp', exec: fakeExec(() => jsonResult({})).exec, spawn })
    const process = ytdlp.spawnStream('https://youtu.be/dQw4w9WgXcQ')
    expect(process).toBe(fakeChild)
    expect(spawnCalls).toEqual([
      {
        file: '/fake/yt-dlp',
        args: ytdlp.streamArgs('https://youtu.be/dQw4w9WgXcQ'),
        options: { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      },
    ])
  })
})

describe('resolveYtDlpBinary', () => {
  it('prefers an explicit path, then YTDLP_PATH', () => {
    expect(resolveYtDlpBinary('/explicit/yt-dlp', { YTDLP_PATH: '/env/yt-dlp' })).toBe('/explicit/yt-dlp')
    expect(resolveYtDlpBinary('/explicit/yt-dlp', {})).toBe('/explicit/yt-dlp')
    expect(resolveYtDlpBinary(undefined, { YTDLP_PATH: '/env/yt-dlp' })).toBe('/env/yt-dlp')
    expect(resolveYtDlpBinary('   ', { YTDLP_PATH: ' /env/yt-dlp ' })).toBe('/env/yt-dlp')
  })

  it('falls back to a path (absolute or bare command) when nothing is set', () => {
    const resolved = resolveYtDlpBinary(undefined, {})
    expect(resolved === 'yt-dlp' || resolved.endsWith(process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')).toBe(true)
  })
})

describe('watchUrl', () => {
  it('builds a canonical watch URL', () => {
    expect(watchUrl('dQw4w9WgXcQ')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  })
})
