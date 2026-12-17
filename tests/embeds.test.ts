import { describe, expect, it } from 'vitest'
import {
  COLORS,
  errorEmbed,
  helpEmbed,
  loopLabel,
  noticeEmbed,
  nowPlayingEmbed,
  QUEUE_PAGE_SIZE,
  queueEmbed,
  queuedTrackEmbed,
  sourceLabel,
  summaryEmbed,
  trackLine,
} from '../src/music/embeds.js'
import { MusicQueue } from '../src/music/queue.js'
import { makeTrack } from './helpers.js'

function json(embed: { toJSON(): unknown }): Record<string, unknown> {
  return embed.toJSON() as Record<string, unknown>
}

function fields(embed: { toJSON(): unknown }): Array<{ name: string; value: string; inline?: boolean }> {
  return (json(embed).fields ?? []) as Array<{ name: string; value: string; inline?: boolean }>
}

describe('embed labels and constants', () => {
  it('exposes palette values and page size', () => {
    expect(COLORS).toEqual({
      primary: 0x6366f1,
      success: 0x10b981,
      danger: 0xed4245,
      warning: 0xf59e0b,
      neutral: 0x64748b,
    })
    expect(QUEUE_PAGE_SIZE).toBe(10)
  })

  it('labels sources and loop modes', () => {
    expect(sourceLabel({ source: 'spotify' })).toBe('Spotify (played via YouTube)')
    expect(sourceLabel({ source: 'search' })).toBe('YouTube search')
    expect(sourceLabel({ source: 'youtube' })).toBe('YouTube')
    expect(loopLabel('off')).toBe('Off')
    expect(loopLabel('track')).toBe('Track')
    expect(loopLabel('queue')).toBe('Queue')
  })

  it('builds a track line with link, escaped artist, and optional duration', () => {
    const track = makeTrack(1, {
      title: 'My Song',
      artist: 'A_B',
      durationSec: 125,
      displayUrl: 'https://open.spotify.com/track/abc',
    })
    expect(trackLine(track)).toBe('[My Song](https://open.spotify.com/track/abc) — A\\_B `2:05`')
    expect(trackLine(track, '1. ')).toBe('1. [My Song](https://open.spotify.com/track/abc) — A\\_B `2:05`')
    const unknown = makeTrack(2, { title: 'T', artist: '', durationSec: null, displayUrl: 'not-a-url' })
    expect(trackLine(unknown)).toBe('T')
  })

  it('escapes brackets in titles and parens in display URLs', () => {
    const track = makeTrack(1, {
      title: '[Live] **Song**',
      durationSec: 60,
      displayUrl: 'https://example.com/watch?v=(abc)',
    })
    expect(trackLine(track)).toBe('[Live \\*\\*Song\\*\\*](https://example.com/watch?v=%28abc%29) — Artist 1 `1:00`')
  })
})

describe('summaryEmbed', () => {
  it('builds an embed with all optional pieces', () => {
    const embed = summaryEmbed(COLORS.success, {
      author: 'Added to queue',
      title: 'My Title',
      titleUrl: 'https://example.com/title',
      description: 'Some description',
      fields: [
        { name: 'A', value: '1', inline: true },
        { name: 'B', value: '', inline: false },
      ],
      thumbnail: 'https://example.com/thumb.jpg',
      footer: 'Footer text',
    })
    const data = json(embed)
    expect(data.color).toBe(COLORS.success)
    expect(data.author).toEqual({ name: 'Added to queue' })
    expect(data.title).toBe('My Title')
    expect(data.url).toBe('https://example.com/title')
    expect(data.description).toBe('Some description')
    expect(data.thumbnail).toEqual({ url: 'https://example.com/thumb.jpg' })
    expect(data.footer).toEqual({ text: 'Footer text' })
    expect(data.fields).toEqual([
      { name: 'A', value: '1', inline: true },
      { name: 'B', value: '—', inline: false },
    ])
  })

  it('omits empty optional parts and unsafe URLs', () => {
    const data = json(
      summaryEmbed(COLORS.primary, {
        title: 'Only title',
        titleUrl: 'javascript:alert(1)',
        thumbnail: 'not-a-url',
      }),
    )
    expect(data.title).toBe('Only title')
    expect(data.url).toBeUndefined()
    expect(data.thumbnail).toBeUndefined()
    expect(data.author).toBeUndefined()
    expect(data.description).toBeUndefined()
    expect(data.fields).toBeUndefined()
    expect(data.footer).toBeUndefined()
  })

  it('caps fields at 25 and truncates long values', () => {
    const manyFields = Array.from({ length: 30 }, (_, index) => ({
      name: `Field ${index}`,
      value: 'x'.repeat(1500),
    }))
    const embed = summaryEmbed(COLORS.neutral, {
      title: 't'.repeat(400),
      author: 'a'.repeat(400),
      footer: 'f'.repeat(3000),
      description: 'd'.repeat(5000),
      fields: manyFields,
    })
    const data = json(embed)
    expect((data.fields as unknown[]).length).toBe(25)
    expect((data.title as string).length).toBe(256)
    expect((data.author as { name: string }).name.length).toBe(256)
    expect((data.footer as { text: string }).text.length).toBe(2048)
    expect((data.description as string).length).toBe(4096)
    expect(((data.fields as Array<{ value: string }>)[0]!).value.length).toBe(1024)
  })
})

describe('nowPlayingEmbed', () => {
  it('renders a playing track with progress and metadata', () => {
    const track = makeTrack(1, {
      title: 'Never Gonna Give You Up',
      artist: 'Rick Astley',
      durationSec: 213,
      source: 'spotify',
      thumbnail: 'https://i.scdn.co/image/cover',
      displayUrl: 'https://open.spotify.com/track/abc',
      requestedByTag: 'requester#0001',
    })
    const data = json(
      nowPlayingEmbed(track, { queueLength: 2, loop: 'queue', paused: false, positionMs: 30_000 }),
    )
    expect(data.color).toBe(COLORS.success)
    expect(data.author).toEqual({ name: 'Now playing' })
    expect(data.title).toBe('Never Gonna Give You Up')
    expect(data.url).toBe('https://open.spotify.com/track/abc')
    expect(data.thumbnail).toEqual({ url: 'https://i.scdn.co/image/cover' })
    expect(data.footer).toEqual({ text: 'Requested by requester#0001' })
    expect(data.description).toContain('Rick Astley')
    expect(data.description).toContain('0:30 / 3:33')
    expect(data.description).toContain('━')
    expect(fields(nowPlayingEmbed(track, { queueLength: 2, loop: 'queue' }))).toEqual([
      { name: 'Source', value: 'Spotify (played via YouTube)', inline: true },
      { name: 'Up next', value: '2 tracks in queue', inline: true },
      { name: 'Loop', value: 'Queue', inline: true },
    ])
  })

  it('renders paused state, singular queue count, and unknown duration', () => {
    const track = makeTrack(1, {
      title: 'Mystery',
      artist: '',
      durationSec: null,
      source: 'youtube',
      thumbnail: null,
      displayUrl: 'https://www.youtube.com/watch?v=abc',
      requestedByTag: 'someone#1234',
    })
    const embed = nowPlayingEmbed(track, { queueLength: 1, loop: 'off', paused: true, positionMs: 5000 })
    const data = json(embed)
    expect(data.author).toEqual({ name: 'Paused' })
    expect(data.color).toBe(COLORS.primary)
    expect(data.description).toContain('Unknown artist')
    expect(data.description).toContain('--:-- / --:--')
    expect(data.thumbnail).toBeUndefined()
    expect(fields(embed)[1]).toEqual({ name: 'Up next', value: '1 track in queue', inline: true })
    expect(labels(embed)).toMatchObject({ Source: 'YouTube', Loop: 'Off' })
  })

  it('clamps progress beyond the track duration', () => {
    const track = makeTrack(1, { title: 'Short', durationSec: 10 })
    const data = json(nowPlayingEmbed(track, { queueLength: 0, loop: 'track', positionMs: 60_000 }))
    expect(data.description).toContain('0:10 / 0:10')
    expect(data.description).not.toContain('1:00 / 0:10')
  })

  it('omits invalid thumbnail and title URLs', () => {
    const track = makeTrack(1, {
      thumbnail: 'ftp://bad/thumb.jpg',
      displayUrl: 'javascript:alert(1)',
    })
    const data = json(nowPlayingEmbed(track, { queueLength: 0, loop: 'off' }))
    expect(data.thumbnail).toBeUndefined()
    expect(data.url).toBeUndefined()
  })
})

function labels(embed: { toJSON(): unknown }): Record<string, string> {
  return Object.fromEntries(fields(embed).map((field) => [field.name, field.value]))
}

describe('queuedTrackEmbed', () => {
  it('shows the position, duration, source, and requester', () => {
    const track = makeTrack(1, {
      title: 'Queued Song',
      artist: 'Band',
      durationSec: 200,
      source: 'search',
      thumbnail: 'https://img/thumb.jpg',
      displayUrl: 'https://www.youtube.com/watch?v=abc',
      requestedByTag: 'asker#9999',
    })
    const embed = queuedTrackEmbed(track, 3)
    const data = json(embed)
    expect(data.color).toBe(COLORS.success)
    expect(data.author).toEqual({ name: 'Added to queue' })
    expect(data.title).toBe('Queued Song')
    expect(data.url).toBe('https://www.youtube.com/watch?v=abc')
    expect(data.footer).toEqual({ text: 'Requested by asker#9999' })
    expect(data.thumbnail).toEqual({ url: 'https://img/thumb.jpg' })
    expect(data.description).toBe('Band\n\nPosition **#3** · Duration `3:20` · YouTube search')
  })

  it('escapes artist markdown and shows unknown duration', () => {
    const data = json(queuedTrackEmbed(makeTrack(1, { artist: '*loud*', durationSec: null }), 1))
    expect(data.description).toContain('\\*loud\\*')
    expect(data.description).toContain('Duration `--:--`')
    expect(data.description).toContain('YouTube')
  })
})

describe('queueEmbed', () => {
  function filledQueue(upcomingCount: number): MusicQueue {
    const queue = new MusicQueue({ maxSize: 100 })
    queue.add(
      Array.from({ length: upcomingCount + 1 }, (_, index) =>
        makeTrack(index + 1, { title: `Track ${index + 1}`, durationSec: 60 }),
      ),
    )
    queue.advance('ended')
    return queue
  }

  it('renders an empty queue', () => {
    const queue = new MusicQueue({ maxSize: 10 })
    const { embed, page, totalPages } = queueEmbed(queue)
    expect(page).toBe(1)
    expect(totalPages).toBe(1)
    const data = json(embed)
    expect(data.color).toBe(COLORS.primary)
    expect(data.author).toEqual({ name: 'Queue' })
    expect(data.description).toContain('Now playing:** nothing')
    expect(data.description).toContain('The upcoming queue is empty. Use `/play` to add something.')
    expect(fields(embed)).toEqual([
      { name: 'Upcoming', value: '0 tracks', inline: true },
      { name: 'Duration', value: '0:00', inline: true },
      { name: 'Loop', value: 'Off', inline: true },
    ])
    expect(data.footer).toEqual({ text: 'Page 1/1' })
  })

  it('paginates upcoming tracks ten per page, numbering from the queue position', () => {
    const queue = filledQueue(13)
    const first = queueEmbed(queue, 1)
    expect(first.page).toBe(1)
    expect(first.totalPages).toBe(2)
    const firstData = json(first.embed)
    const firstDescription = firstData.description as string
    expect(firstDescription).toContain('**Now playing:** [Track 1]')
    expect(firstDescription).toContain('1. [Track 2]')
    expect(firstDescription).toContain('10. [Track 11]')
    expect(firstDescription).not.toContain('11. [Track 12]')
    expect(firstData.footer).toEqual({ text: 'Page 1/2 · Requested by tester#0001' })
    expect(fields(first.embed)).toEqual([
      { name: 'Upcoming', value: '13 tracks', inline: true },
      { name: 'Duration', value: '13:00', inline: true },
      { name: 'Loop', value: 'Off', inline: true },
    ])

    const second = queueEmbed(queue, 2)
    expect(second.page).toBe(2)
    const secondDescription = json(second.embed).description as string
    expect(secondDescription).toContain('11. [Track 12]')
    expect(secondDescription).toContain('13. [Track 14]')
    expect(secondDescription).not.toContain('1. [Track 2]')
    expect(json(second.embed).footer).toEqual({ text: 'Page 2/2 · Requested by tester#0001' })
  })

  it('clamps page numbers and handles invalid pages', () => {
    const queue = filledQueue(5)
    expect(queueEmbed(queue, 99).page).toBe(1)
    expect(queueEmbed(queue, 0).page).toBe(1)
    expect(queueEmbed(queue, -3).page).toBe(1)
    expect(queueEmbed(queue, Number.NaN).page).toBe(1)
    expect(queueEmbed(queue, 1, { pageSize: 2 }).totalPages).toBe(3)
    expect(queueEmbed(queue, 3, { pageSize: 2 }).page).toBe(3)
  })

  it('treats fractional pages by flooring and shows loop mode and tildes for unknown duration', () => {
    const queue = filledQueue(3)
    queue.loop = 'track'
    const item = queue.upcomingTracks[0]!
    ;(item as { durationSec: number | null }).durationSec = null
    const { embed, page } = queueEmbed(queue, 1.9)
    expect(page).toBe(1)
    expect(fields(embed)[1]).toEqual({ name: 'Duration', value: '~2:00', inline: true })
    expect(fields(embed)[2]).toEqual({ name: 'Loop', value: 'Track', inline: true })
  })

  it('truncates descriptions longer than Discord allows', () => {
    const queue = new MusicQueue({ maxSize: 100 })
    queue.add(
      Array.from({ length: 30 }, (_, index) =>
        makeTrack(index + 1, { title: 'A very long track title '.repeat(4) }),
      ),
    )
    const { embed } = queueEmbed(queue, 1, { pageSize: 50 })
    expect((json(embed).description as string).length).toBeLessThanOrEqual(4096)
  })
})

describe('helpEmbed, errorEmbed, and noticeEmbed', () => {
  it('renders the help embed with every command', () => {
    const data = json(helpEmbed())
    expect(data.color).toBe(COLORS.primary)
    expect(data.title).toBe('Commands')
    const description = data.description as string
    for (const command of [
      '/play',
      '/skip',
      '/stop',
      '/pause',
      '/resume',
      '/queue',
      '/nowplaying',
      '/remove',
      '/shuffle',
      '/loop',
      '/volume',
      '/help',
    ]) {
      expect(description).toContain(command)
    }
    expect((data.fields as Array<{ value: string }>)[0]!.value).toMatch(/Spotify links are matched to YouTube audio/)
  })

  it('escapes markdown in error embeds and truncates', () => {
    const embed = errorEmbed('**bad** _thing_ `code`')
    const data = json(embed)
    expect(data.color).toBe(COLORS.danger)
    expect(data.title).toBeUndefined()
    expect(data.description).toBe('\\*\\*bad\\*\\* \\_thing\\_ \\`code\\`')

    const long = errorEmbed('x'.repeat(2000))
    expect((json(long).description as string).length).toBe(1000)
  })

  it('keeps markdown in notice embeds', () => {
    const embed = noticeEmbed('Queue finished. Use `/play` — **ready**', COLORS.warning)
    const data = json(embed)
    expect(data.color).toBe(COLORS.warning)
    expect(data.description).toBe('Queue finished. Use `/play` — **ready**')
    expect(json(noticeEmbed('plain')).color).toBe(COLORS.primary)
    expect((json(noticeEmbed('y'.repeat(2000))).description as string).length).toBe(1000)
  })
})
