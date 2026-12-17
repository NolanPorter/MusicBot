import type { Track } from '../types.js'

/** Formats a number of seconds as `m:ss` or `h:mm:ss`. Unknown durations render as `--:--`. */
export function formatDuration(totalSeconds: number | null | undefined): string {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds) || totalSeconds < 0) {
    return '--:--'
  }
  const seconds = Math.floor(totalSeconds)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const secs = seconds % 60
  const two = (n: number): string => String(n).padStart(2, '0')
  if (hours > 0) return `${hours}:${two(minutes)}:${two(secs)}`
  return `${minutes}:${two(secs)}`
}

/** Formats milliseconds as a duration string. */
export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '--:--'
  return formatDuration(ms / 1000)
}

/** Total of all known track durations, plus whether any track had an unknown duration. */
export function sumDurations(tracks: readonly Pick<Track, 'durationSec'>[]): { seconds: number; hasUnknown: boolean } {
  let seconds = 0
  let hasUnknown = false
  for (const track of tracks) {
    if (track.durationSec === null || !Number.isFinite(track.durationSec)) hasUnknown = true
    else seconds += track.durationSec
  }
  return { seconds, hasUnknown }
}

/** Human readable total, e.g. `12:34` or `~12:34 (some durations unknown)`. */
export function formatTotalDuration(tracks: readonly Pick<Track, 'durationSec'>[]): string {
  const { seconds, hasUnknown } = sumDurations(tracks)
  const text = formatDuration(seconds)
  return hasUnknown ? `~${text}` : text
}

/** A simple text progress bar: `━━━━━━🔘────────`. */
export function progressBar(currentMs: number, totalMs: number | null | undefined, size = 14): string {
  if (totalMs === null || totalMs === undefined || !Number.isFinite(totalMs) || totalMs <= 0) {
    return '🔘' + '─'.repeat(Math.max(1, size - 1))
  }
  const ratio = Math.min(1, Math.max(0, currentMs / totalMs))
  const pos = Math.min(size - 1, Math.round(ratio * (size - 1)))
  return '━'.repeat(pos) + '🔘' + '─'.repeat(Math.max(0, size - 1 - pos))
}

/** Escapes Discord markdown characters so user/track text cannot style or break a message. */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/([\\*_~`|>])/g, '\\$1')
}

/** Truncates text, appending an ellipsis when it was shortened. */
export function truncate(text: string, maxLength: number): string {
  if (maxLength <= 0) return ''
  if (text.length <= maxLength) return text
  if (maxLength <= 1) return '…'.slice(0, maxLength)
  return text.slice(0, maxLength - 1).trimEnd() + '…'
}

/** Shortens text for embedding, escaping markdown first. */
export function safeText(text: string, maxLength = 100): string {
  return truncate(escapeMarkdown(text), maxLength)
}

/** Formats a link in Discord markdown, falling back to plain text when there is no URL. */
export function markdownLink(label: string, url: string | null | undefined): string {
  const text = safeText(label, 120)
  if (!url || !/^https?:\/\//i.test(url)) return text
  return `[${text.replace(/[[\]]/g, '')}](${url.replace(/[()\s]/g, (ch) => {
    if (ch === '(') return '%28'
    if (ch === ')') return '%29'
    return encodeURIComponent(ch)
  })})`
}
