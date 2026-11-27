export type DeviceKind = 'desktop' | 'mobile' | 'tablet'

export interface Pairing {
  key: string
  name: string
  pairedAt: number
}

const ADJECTIVES = [
  'Amber', 'Brave', 'Calm', 'Clever', 'Coral', 'Cosmic', 'Crimson', 'Dapper', 'Eager', 'Fuzzy',
  'Gentle', 'Golden', 'Happy', 'Hidden', 'Indigo', 'Jolly', 'Kind', 'Lucky', 'Mellow', 'Misty',
  'Nimble', 'Olive', 'Plucky', 'Quiet', 'Rapid', 'Rosy', 'Silver', 'Sleepy', 'Sunny', 'Swift',
  'Teal', 'Tidy', 'Velvet', 'Witty', 'Zesty',
]

const ANIMALS = [
  'Badger', 'Beaver', 'Bison', 'Crane', 'Dolphin', 'Falcon', 'Ferret', 'Finch', 'Fox', 'Gecko',
  'Heron', 'Ibex', 'Koala', 'Lark', 'Lemur', 'Lynx', 'Marten', 'Moose', 'Newt', 'Otter',
  'Owl', 'Panda', 'Puffin', 'Quail', 'Raven', 'Robin', 'Seal', 'Sparrow', 'Stork', 'Tapir',
  'Tiger', 'Walrus', 'Wombat', 'Yak', 'Zebra',
]

const NAME_KEY = 'yourfile.name'
const PAIRS_KEY = 'yourfile.pairings'

function pick<T>(list: T[]): T {
  return list[crypto.getRandomValues(new Uint32Array(1))[0] % list.length]
}

export function randomName(): string {
  return `${pick(ADJECTIVES)} ${pick(ANIMALS)}`
}

/** This device's display name, created once and remembered. */
export function loadName(): string {
  const saved = read(NAME_KEY)
  if (saved) return saved
  const name = randomName()
  write(NAME_KEY, name)
  return name
}

export function saveName(name: string): string {
  const clean = name.replace(/\s+/g, ' ').trim().slice(0, 40)
  if (clean) write(NAME_KEY, clean)
  return clean || loadName()
}

export function loadPairings(): Pairing[] {
  try {
    const list = JSON.parse(read(PAIRS_KEY) ?? '[]')
    return Array.isArray(list)
      ? list.filter((p) => typeof p?.key === 'string' && /^[0-9a-f]{64}$/.test(p.key) && typeof p.name === 'string')
      : []
  } catch {
    return []
  }
}

export function savePairings(list: Pairing[]): void {
  write(PAIRS_KEY, JSON.stringify(list))
}

export function deviceKind(): DeviceKind {
  const ua = navigator.userAgent
  const touchMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1
  if (/iPad|Tablet/i.test(ua) || touchMac || (/Android/i.test(ua) && !/Mobile/i.test(ua))) return 'tablet'
  if (/Mobi|iPhone|Android/i.test(ua)) return 'mobile'
  return 'desktop'
}

// Storage can be missing or throw (private modes, blocked cookies).
function read(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Not remembered this time; everything still works for this visit.
  }
}
