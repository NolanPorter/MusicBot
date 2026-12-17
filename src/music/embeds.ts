import { EmbedBuilder } from 'discord.js'
import type { LoopMode, Track } from '../types.js'
import { escapeMarkdown, formatDuration, formatDurationMs, formatTotalDuration, markdownLink, progressBar, safeText, truncate } from '../utils/format.js'
import type { MusicQueue } from './queue.js'

export const COLORS = {
  primary: 0x6366f1,
  success: 0x10b981,
  danger: 0xed4245,
  warning: 0xf59e0b,
  neutral: 0x64748b,
} as const

export const QUEUE_PAGE_SIZE = 10

export function sourceLabel(track: Pick<Track, 'source'>): string {
  switch (track.source) {
    case 'spotify':
      return 'Spotify (played via YouTube)'
    case 'search':
      return 'YouTube search'
    default:
      return 'YouTube'
  }
}

export function loopLabel(mode: LoopMode): string {
  switch (mode) {
    case 'track':
      return 'Track'
    case 'queue':
      return 'Queue'
    default:
      return 'Off'
  }
}

function setThumbnailSafe(embed: EmbedBuilder, url: string | null | undefined): EmbedBuilder {
  if (url && /^https?:\/\//i.test(url)) embed.setThumbnail(url)
  return embed
}

export function trackLine(track: Track, prefix = ''): string {
  const duration = track.durationSec !== null ? ` \`${formatDuration(track.durationSec)}\`` : ''
  const artist = track.artist ? ` — ${safeText(track.artist, 40)}` : ''
  return `${prefix}${markdownLink(truncate(track.title, 70), track.displayUrl)}${artist}${duration}`
}

export interface EmbedSummary {
  author?: string
  title: string
  titleUrl?: string | null
  description?: string
  fields?: { name: string; value: string; inline?: boolean }[]
  thumbnail?: string | null
  footer?: string
}

/** Builds a standard embed from a plain summary, keeping every field inside Discord's limits. */
export function summaryEmbed(color: number, summary: EmbedSummary): EmbedBuilder {
  const embed = new EmbedBuilder().setColor(color)
  if (summary.author) embed.setAuthor({ name: truncate(summary.author, 256) })
  const title = truncate(summary.title, 256)
  if (summary.titleUrl && /^https?:\/\//i.test(summary.titleUrl)) embed.setTitle(title).setURL(summary.titleUrl)
  else embed.setTitle(title)
  if (summary.description) embed.setDescription(truncate(summary.description, 4096))
  if (summary.fields && summary.fields.length > 0) {
    embed.addFields(
      summary.fields.slice(0, 25).map((field) => ({
        name: truncate(field.name, 256),
        value: truncate(field.value, 1024) || '—',
        inline: field.inline ?? true,
      })),
    )
  }
  setThumbnailSafe(embed, summary.thumbnail)
  if (summary.footer) embed.setFooter({ text: truncate(summary.footer, 2048) })
  return embed
}

export interface NowPlayingInfo {
  queueLength: number
  loop: LoopMode
  paused?: boolean
  /** Elapsed playback time in milliseconds, when known. */
  positionMs?: number
}

export function nowPlayingEmbed(track: Track, info: NowPlayingInfo): EmbedBuilder {
  const totalMs = track.durationSec !== null ? track.durationSec * 1000 : null
  const positionMs = info.positionMs ?? 0
  const bar = progressBar(positionMs, totalMs)
  const times = totalMs !== null
    ? `\`${formatDurationMs(Math.min(positionMs, totalMs))} / ${formatDuration(track.durationSec)}\``
    : '`--:-- / --:--`'

  const embed = new EmbedBuilder()
    .setColor(track.source === 'spotify' ? COLORS.success : COLORS.primary)
    .setAuthor({ name: info.paused ? 'Paused' : 'Now playing' })
    .setTitle(truncate(track.title, 256))
    .setDescription(`${safeText(track.artist || 'Unknown artist', 100)}\n\n${bar} ${times}`)
    .addFields(
      { name: 'Source', value: sourceLabel(track), inline: true },
      { name: 'Up next', value: `${info.queueLength} track${info.queueLength === 1 ? '' : 's'} in queue`, inline: true },
      { name: 'Loop', value: loopLabel(info.loop), inline: true },
    )
    .setFooter({ text: `Requested by ${truncate(track.requestedByTag, 80)}` })
  if (/^https?:\/\//i.test(track.displayUrl)) embed.setURL(track.displayUrl)
  setThumbnailSafe(embed, track.thumbnail)
  return embed
}

export function queuedTrackEmbed(track: Track, position: number): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(COLORS.success)
    .setAuthor({ name: 'Added to queue' })
    .setTitle(truncate(track.title, 256))
    .setDescription(`${safeText(track.artist || 'Unknown artist', 100)}\n\nPosition **#${position}** · Duration \`${formatDuration(track.durationSec)}\` · ${sourceLabel(track)}`)
    .setFooter({ text: `Requested by ${truncate(track.requestedByTag, 80)}` })
  if (/^https?:\/\//i.test(track.displayUrl)) embed.setURL(track.displayUrl)
  setThumbnailSafe(embed, track.thumbnail)
  return embed
}

export interface QueuePage {
  embed: EmbedBuilder
  page: number
  totalPages: number
}

/** Builds one page of the upcoming queue. `page` is 1-based and clamped to the valid range. */
export function queueEmbed(queue: MusicQueue, requestedPage = 1, options: { pageSize?: number } = {}): QueuePage {
  const pageSize = Math.max(1, options.pageSize ?? QUEUE_PAGE_SIZE)
  const upcoming = queue.upcomingTracks
  const totalPages = Math.max(1, Math.ceil(upcoming.length / pageSize))
  const page = Math.min(totalPages, Math.max(1, Math.floor(Number.isFinite(requestedPage) ? requestedPage : 1)))
  const start = (page - 1) * pageSize
  const slice = upcoming.slice(start, start + pageSize)

  const lines: string[] = []
  lines.push(queue.current ? `**Now playing:** ${trackLine(queue.current)}` : '**Now playing:** nothing')
  lines.push('')
  if (slice.length === 0 && start === 0) {
    lines.push('The upcoming queue is empty. Use `/play` to add something.')
  } else {
    lines.push('**Up next**')
    slice.forEach((track, offset) => {
      lines.push(`${start + offset + 1}. ${trackLine(track)}`)
    })
  }

  const embed = new EmbedBuilder()
    .setColor(COLORS.primary)
    .setAuthor({ name: 'Queue' })
    .setDescription(truncate(lines.join('\n'), 4096))
    .addFields(
      { name: 'Upcoming', value: `${upcoming.length} track${upcoming.length === 1 ? '' : 's'}`, inline: true },
      { name: 'Duration', value: formatTotalDuration(upcoming), inline: true },
      { name: 'Loop', value: loopLabel(queue.loop), inline: true },
    )
    .setFooter({ text: `Page ${page}/${totalPages}${queue.current ? ` · Requested by ${truncate(queue.current.requestedByTag, 60)}` : ''}` })

  return { embed, page, totalPages }
}

export function helpEmbed(): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLORS.primary)
    .setAuthor({ name: 'Music bot' })
    .setTitle('Commands')
    .setDescription(
      [
        'Queue up YouTube videos, YouTube playlists, and Spotify tracks, albums, or playlists — playback happens in your voice channel.',
        '',
        '**/play** `input` — YouTube link, playlist, Spotify link, or search text',
        '**/skip** — Skip the current track',
        '**/stop** — Stop, clear the queue, and leave the voice channel',
        '**/pause** / **/resume** — Pause or resume playback',
        '**/queue** `[page]` — Show what is playing and what is up next',
        '**/nowplaying** — Show details and progress for the current track',
        '**/remove** `position` — Remove an upcoming track by its queue number',
        '**/shuffle** — Shuffle the upcoming queue',
        '**/loop** `mode` — Loop off, the current track, or the whole queue',
        '**/volume** `percent` — Set volume (0–100)',
        '**/help** — Show this help',
      ].join('\n'),
    )
    .addFields({
      name: 'Good to know',
      value: [
        '• Spotify links are matched to YouTube audio, since Spotify doesn’t allow bots to stream its catalog directly.',
        '• Spotify albums and playlists need API credentials in the bot’s `.env`; track links also work without them.',
        '• Queue and playback state live in memory and reset when the bot restarts.',
      ].join('\n'),
    })
}

export function errorEmbed(message: string): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLORS.danger)
    .setDescription(truncate(escapeMarkdown(message), 1000))
}

/** A simple notice embed. `message` is treated as trusted, pre-escaped copy and may use Discord markdown. */
export function noticeEmbed(message: string, color: number = COLORS.primary): EmbedBuilder {
  return new EmbedBuilder().setColor(color).setDescription(truncate(message, 1000))
}
