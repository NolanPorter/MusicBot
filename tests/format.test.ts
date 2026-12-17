import { describe, expect, it } from 'vitest'
import {
  escapeMarkdown,
  formatDuration,
  formatDurationMs,
  formatTotalDuration,
  markdownLink,
  progressBar,
  safeText,
  sumDurations,
  truncate,
} from '../src/utils/format.js'

describe('formatDuration', () => {
  it('formats seconds as m:ss and h:mm:ss', () => {
    expect(formatDuration(0)).toBe('0:00')
    expect(formatDuration(5)).toBe('0:05')
    expect(formatDuration(65)).toBe('1:05')
    expect(formatDuration(599)).toBe('9:59')
    expect(formatDuration(600)).toBe('10:00')
    expect(formatDuration(3600)).toBe('1:00:00')
    expect(formatDuration(3661)).toBe('1:01:01')
    expect(formatDuration(36_000)).toBe('10:00:00')
  })

  it('floors fractional seconds', () => {
    expect(formatDuration(59.99)).toBe('0:59')
    expect(formatDuration(3600.9)).toBe('1:00:00')
  })

  it('renders unknown or invalid durations as --:--', () => {
    expect(formatDuration(null)).toBe('--:--')
    expect(formatDuration(undefined)).toBe('--:--')
    expect(formatDuration(Number.NaN)).toBe('--:--')
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('--:--')
    expect(formatDuration(-1)).toBe('--:--')
  })
})

describe('formatDurationMs', () => {
  it('converts milliseconds to a duration string', () => {
    expect(formatDurationMs(1500)).toBe('0:01')
    expect(formatDurationMs(61_000)).toBe('1:01')
    expect(formatDurationMs(null)).toBe('--:--')
    expect(formatDurationMs(undefined)).toBe('--:--')
  })
})

describe('sumDurations / formatTotalDuration', () => {
  it('adds known durations and flags unknown ones', () => {
    expect(sumDurations([{ durationSec: 60 }, { durationSec: 90 }])).toEqual({ seconds: 150, hasUnknown: false })
    expect(sumDurations([{ durationSec: 60 }, { durationSec: null }, { durationSec: Number.NaN }])).toEqual({
      seconds: 60,
      hasUnknown: true,
    })
    expect(sumDurations([])).toEqual({ seconds: 0, hasUnknown: false })
  })

  it('prefixes a tilde when any duration is unknown', () => {
    expect(formatTotalDuration([{ durationSec: 60 }, { durationSec: 60 }])).toBe('2:00')
    expect(formatTotalDuration([{ durationSec: 60 }, { durationSec: null }])).toBe('~1:00')
    expect(formatTotalDuration([])).toBe('0:00')
  })
})

describe('progressBar', () => {
  it('places the knob according to progress', () => {
    expect(progressBar(0, 100, 10)).toBe('🔘─────────')
    expect(progressBar(50, 100, 10)).toBe('━━━━━🔘────')
    expect(progressBar(100, 100, 10)).toBe('━━━━━━━━━🔘')
    expect(progressBar(14, 14)).toBe('━━━━━━━━━━━━━🔘')
  })

  it('clamps out-of-range progress', () => {
    expect(progressBar(-50, 100, 10)).toBe('🔘─────────')
    expect(progressBar(250, 100, 10)).toBe('━━━━━━━━━🔘')
    expect(progressBar(50, 0, 10)).toBe('🔘─────────')
  })

  it('renders an empty bar for unknown or invalid totals', () => {
    expect(progressBar(10, null, 8)).toBe('🔘───────')
    expect(progressBar(10, undefined, 8)).toBe('🔘───────')
    expect(progressBar(10, Number.NaN, 8)).toBe('🔘───────')
    expect(progressBar(10, -5, 8)).toBe('🔘───────')
  })
})

describe('escapeMarkdown', () => {
  it('escapes Discord markdown characters', () => {
    expect(escapeMarkdown('**bold**')).toBe('\\*\\*bold\\*\\*')
    expect(escapeMarkdown('_italic_')).toBe('\\_italic\\_')
    expect(escapeMarkdown('`code`')).toBe('\\`code\\`')
    expect(escapeMarkdown('~~strike~~')).toBe('\\~\\~strike\\~\\~')
    expect(escapeMarkdown('||spoiler||')).toBe('\\|\\|spoiler\\|\\|')
    expect(escapeMarkdown('> quote')).toBe('\\> quote')
    expect(escapeMarkdown('back\\slash')).toBe('back\\\\slash')
  })

  it('collapses newlines to spaces', () => {
    expect(escapeMarkdown('line1\nline2\r\nline3')).toBe('line1 line2 line3')
  })
})

describe('truncate', () => {
  it('returns short text unchanged', () => {
    expect(truncate('hello', 5)).toBe('hello')
    expect(truncate('hello', 50)).toBe('hello')
  })

  it('adds an ellipsis and respects the max length', () => {
    expect(truncate('hello world', 8)).toBe('hello w…')
    expect(truncate('hello world', 8)).toHaveLength(8)
    expect(truncate('abcdef', 5)).toBe('abcd…')
  })

  it('handles tiny or zero limits', () => {
    expect(truncate('hello', 0)).toBe('')
    expect(truncate('hello', -3)).toBe('')
    expect(truncate('hello', 1)).toBe('…')
  })
})

describe('safeText', () => {
  it('escapes markdown before truncating', () => {
    expect(safeText('**hello**', 100)).toBe('\\*\\*hello\\*\\*')
    const result = safeText('*a very long title*', 10)
    expect(result.length).toBeLessThanOrEqual(10)
    expect(result.endsWith('…')).toBe(true)
  })
})

describe('markdownLink', () => {
  it('builds a masked link with escaped label and safe URL', () => {
    expect(markdownLink('Never Gonna Give You Up', 'https://example.com/watch?v=abc')).toBe(
      '[Never Gonna Give You Up](https://example.com/watch?v=abc)',
    )
  })

  it('falls back to plain text without a usable URL', () => {
    expect(markdownLink('Title', null)).toBe('Title')
    expect(markdownLink('Title', 'javascript:alert(1)')).toBe('Title')
    expect(markdownLink('Title', '')).toBe('Title')
  })

  it('encodes parentheses and spaces in URLs and strips brackets from labels', () => {
    expect(markdownLink('[live] song', 'https://example.com/a (b)')).toBe(
      '[live song](https://example.com/a%20%28b%29)',
    )
  })

  it('escapes markdown in labels', () => {
    expect(markdownLink('*hi*', 'https://example.com')).toBe('[\\*hi\\*](https://example.com)')
  })
})
