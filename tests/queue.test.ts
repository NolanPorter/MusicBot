import { describe, expect, it } from 'vitest'
import { MusicQueue } from '../src/music/queue.js'
import { makeTrack } from './helpers.js'

const A = makeTrack(1)
const B = makeTrack(2)
const C = makeTrack(3)
const D = makeTrack(4)
const E = makeTrack(5)

function queueWith(...tracks: ReturnType<typeof makeTrack>[]): MusicQueue {
  const queue = new MusicQueue({ maxSize: 10 })
  queue.add(tracks)
  return queue
}

describe('MusicQueue construction', () => {
  it('validates maxSize', () => {
    expect(() => new MusicQueue({ maxSize: 0 })).toThrow(RangeError)
    expect(() => new MusicQueue({ maxSize: -1 })).toThrow(RangeError)
    expect(() => new MusicQueue({ maxSize: 2.5 })).toThrow(RangeError)
    expect(() => new MusicQueue({ maxSize: Number.NaN })).toThrow(RangeError)
    expect(new MusicQueue({ maxSize: 1 }).maxSize).toBe(1)
  })

  it('starts empty with loop off', () => {
    const queue = new MusicQueue({ maxSize: 5 })
    expect(queue.isEmpty).toBe(true)
    expect(queue.size).toBe(0)
    expect(queue.current).toBeNull()
    expect(queue.loop).toBe('off')
    expect(queue.remainingCapacity).toBe(5)
    expect(queue.upcomingTracks).toEqual([])
  })
})

describe('MusicQueue.add', () => {
  it('appends tracks and reports what did not fit', () => {
    const queue = new MusicQueue({ maxSize: 3 })
    expect(queue.add([A, B])).toEqual({ added: [A, B], dropped: [] })
    expect(queue.remainingCapacity).toBe(1)

    const result = queue.add([C, D, E])
    expect(result.added).toEqual([C])
    expect(result.dropped).toEqual([D, E])
    expect(queue.size).toBe(3)
    expect(queue.upcomingTracks).toEqual([A, B, C])
  })

  it('drops everything when the queue is already full', () => {
    const queue = new MusicQueue({ maxSize: 1 })
    queue.add([A])
    expect(queue.add([B])).toEqual({ added: [], dropped: [B] })
    expect(queue.upcomingTracks).toEqual([A])
  })

  it('counts only upcoming tracks against capacity, not the current track', () => {
    const queue = new MusicQueue({ maxSize: 2 })
    queue.add([A, B])
    expect(queue.advance('ended')).toBe(A)
    expect(queue.size).toBe(1)
    expect(queue.remainingCapacity).toBe(1)
    expect(queue.add([C, D])).toEqual({ added: [C], dropped: [D] })
    expect(queue.current).toBe(A)
    expect(queue.upcomingTracks).toEqual([B, C])
  })

  it('accepts an empty addition', () => {
    const queue = new MusicQueue({ maxSize: 2 })
    expect(queue.add([])).toEqual({ added: [], dropped: [] })
    expect(queue.isEmpty).toBe(true)
  })
})

describe('MusicQueue.advance with loop off', () => {
  it('moves through the queue and ends with null', () => {
    const queue = queueWith(A, B)
    expect(queue.advance('ended')).toBe(A)
    expect(queue.current).toBe(A)
    expect(queue.upcomingTracks).toEqual([B])

    expect(queue.advance('ended')).toBe(B)
    expect(queue.current).toBe(B)
    expect(queue.upcomingTracks).toEqual([])

    expect(queue.advance('ended')).toBeNull()
    expect(queue.current).toBeNull()
    expect(queue.isEmpty).toBe(true)
  })

  it('treats skipped and error like ended when looping is off', () => {
    const skipped = queueWith(A, B)
    skipped.advance('ended')
    expect(skipped.advance('skipped')).toBe(B)
    expect(skipped.upcomingTracks).toEqual([])

    const failed = queueWith(A, B)
    failed.advance('ended')
    expect(failed.advance('error')).toBe(B)
    expect(failed.upcomingTracks).toEqual([])
  })
})

describe('MusicQueue.advance with loop=track', () => {
  it('repeats the current track on natural end without touching the upcoming queue', () => {
    const queue = queueWith(A, B)
    queue.loop = 'track'
    expect(queue.advance('ended')).toBe(A)
    expect(queue.advance('ended')).toBe(A)
    expect(queue.current).toBe(A)
    expect(queue.upcomingTracks).toEqual([B])
    expect(queue.add([C]).added).toEqual([C])
    expect(queue.size).toBe(2)
  })

  it('repeats the track forever when nothing else is queued', () => {
    const queue = queueWith(A)
    queue.loop = 'track'
    queue.advance('ended')
    expect(queue.advance('ended')).toBe(A)
    expect(queue.advance('ended')).toBe(A)
    expect(queue.upcomingTracks).toEqual([])
  })

  it('still moves on when skipped', () => {
    const queue = queueWith(A, B)
    queue.loop = 'track'
    queue.advance('ended')
    expect(queue.advance('skipped')).toBe(B)
    expect(queue.current).toBe(B)
    expect(queue.upcomingTracks).toEqual([])
  })

  it('still ends when skipped and nothing else is queued', () => {
    const queue = queueWith(A)
    queue.loop = 'track'
    queue.advance('ended')
    expect(queue.advance('skipped')).toBeNull()
    expect(queue.current).toBeNull()
  })

  it('drops the track on error and moves to the next one', () => {
    const queue = queueWith(A, B)
    queue.loop = 'track'
    queue.advance('ended')
    expect(queue.advance('error')).toBe(B)
    expect(queue.current).toBe(B)
    expect(queue.upcomingTracks).toEqual([])
  })
})

describe('MusicQueue.advance with loop=queue', () => {
  it('requeues the finished track at the back', () => {
    const queue = queueWith(A, B, C)
    queue.loop = 'queue'
    expect(queue.advance('ended')).toBe(A)
    expect(queue.upcomingTracks).toEqual([B, C])

    expect(queue.advance('ended')).toBe(B)
    expect(queue.upcomingTracks).toEqual([C, A])

    expect(queue.advance('ended')).toBe(C)
    expect(queue.upcomingTracks).toEqual([A, B])

    expect(queue.advance('ended')).toBe(A)
    expect(queue.upcomingTracks).toEqual([B, C])
  })

  it('repeats a single track forever', () => {
    const queue = queueWith(A)
    queue.loop = 'queue'
    expect(queue.advance('ended')).toBe(A)
    expect(queue.advance('ended')).toBe(A)
    expect(queue.advance('skipped')).toBe(A)
    expect(queue.upcomingTracks).toEqual([])
  })

  it('requeues the track when it is skipped', () => {
    const queue = queueWith(A, B)
    queue.loop = 'queue'
    queue.advance('ended')
    expect(queue.advance('skipped')).toBe(B)
    expect(queue.upcomingTracks).toEqual([A])
  })

  it('never requeues a track that failed to play', () => {
    const queue = queueWith(A, B)
    queue.loop = 'queue'
    queue.advance('ended')
    expect(queue.advance('error')).toBe(B)
    expect(queue.upcomingTracks).toEqual([])
  })

  it('requeues even when the queue is at max size because the popped track frees a slot', () => {
    const queue = new MusicQueue({ maxSize: 2 })
    queue.add([A, B])
    queue.loop = 'queue'
    expect(queue.advance('ended')).toBe(A)
    expect(queue.size).toBe(1)
    expect(queue.advance('ended')).toBe(B)
    expect(queue.upcomingTracks).toEqual([A])
    expect(queue.size).toBe(1)
    expect(queue.advance('ended')).toBe(A)
    expect(queue.upcomingTracks).toEqual([B])
  })
})

describe('MusicQueue.remove', () => {
  it('removes upcoming tracks by 1-based position', () => {
    const queue = queueWith(A, B, C)
    expect(queue.remove(2)).toBe(B)
    expect(queue.upcomingTracks).toEqual([A, C])
    expect(queue.remove(1)).toBe(A)
    expect(queue.remove(1)).toBe(C)
    expect(queue.size).toBe(0)
  })

  it('returns null for out-of-range or invalid positions', () => {
    const queue = queueWith(A, B)
    expect(queue.remove(0)).toBeNull()
    expect(queue.remove(3)).toBeNull()
    expect(queue.remove(-1)).toBeNull()
    expect(queue.remove(1.5)).toBeNull()
    expect(queue.remove(Number.NaN)).toBeNull()
    expect(queue.upcomingTracks).toEqual([A, B])
  })

  it('cannot remove the current track', () => {
    const queue = queueWith(A, B)
    queue.advance('ended')
    expect(queue.remove(1)).toBe(B)
    expect(queue.current).toBe(A)
    expect(queue.remove(1)).toBeNull()
  })
})

describe('MusicQueue.shuffle', () => {
  it('uses the injected random source for a deterministic Fisher–Yates shuffle', () => {
    const queue = queueWith(A, B, C, D)
    const alwaysFirst = new MusicQueue({ maxSize: 10, random: () => 0 })
    alwaysFirst.add([A, B, C, D])
    alwaysFirst.shuffle()
    // i=3,j=0 -> [D,B,C,A]; i=2,j=0 -> [C,B,D,A]; i=1,j=0 -> [B,C,D,A]
    expect(alwaysFirst.upcomingTracks).toEqual([B, C, D, A])
    expect(alwaysFirst.upcomingTracks).toHaveLength(4)
    expect(queue.upcomingTracks).toEqual([A, B, C, D])
  })

  it('leaves order unchanged when random returns close to 1', () => {
    const queue = new MusicQueue({ maxSize: 10, random: () => 0.999999 })
    queue.add([A, B, C, D])
    queue.shuffle()
    expect(queue.upcomingTracks).toEqual([A, B, C, D])
  })

  it('never moves the current track and keeps all upcoming tracks', () => {
    const queue = queueWith(A, B, C, D)
    queue.advance('ended')
    let seed = 42
    const random = (): number => {
      seed = (seed * 1664525 + 1013904223) % 4294967296
      return seed / 4294967296
    }
    const shuffled = new MusicQueue({ maxSize: 10, random })
    shuffled.add([B, C, D])
    shuffled.shuffle()
    expect(shuffled.upcomingTracks.map((t) => t.id).sort()).toEqual([B.id, C.id, D.id].sort())
    expect(shuffled.upcomingTracks).not.toEqual([B, C, D])
    expect(queue.current).toBe(A)
  })

  it('handles 0 or 1 upcoming tracks', () => {
    const empty = new MusicQueue({ maxSize: 5 })
    expect(() => empty.shuffle()).not.toThrow()
    const single = queueWith(A)
    single.shuffle()
    expect(single.upcomingTracks).toEqual([A])
  })
})

describe('MusicQueue.clearUpcoming / reset', () => {
  it('clears only upcoming tracks', () => {
    const queue = queueWith(A, B, C)
    queue.advance('ended')
    expect(queue.clearUpcoming()).toEqual([B, C])
    expect(queue.upcomingTracks).toEqual([])
    expect(queue.current).toBe(A)
  })

  it('resets everything including loop mode', () => {
    const queue = queueWith(A, B)
    queue.advance('ended')
    queue.loop = 'queue'
    queue.reset()
    expect(queue.current).toBeNull()
    expect(queue.upcomingTracks).toEqual([])
    expect(queue.loop).toBe('off')
    expect(queue.isEmpty).toBe(true)
  })
})
