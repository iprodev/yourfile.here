export type DeviceKind = 'desktop' | 'mobile' | 'tablet'

/** What a device runs, shown to others as its type. The server passes on only these. */
export type Platform = 'iphone' | 'ipad' | 'android' | 'mac' | 'windows' | 'linux' | 'chromeos'

export const PLATFORMS: Platform[] = ['iphone', 'ipad', 'android', 'mac', 'windows', 'linux', 'chromeos']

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

/** This device's platform, from what the browser says about itself; undefined if it's none of the known ones. */
export function devicePlatform(): Platform | undefined {
  const ua = navigator.userAgent
  if (/iPhone|iPod/.test(ua)) return 'iphone'
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ipad'
  const hint = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? ''
  if (/Android/i.test(hint) || /Android/.test(ua)) return 'android'
  if (/Chrome ?OS/i.test(hint) || /CrOS/.test(ua)) return 'chromeos'
  if (/macOS/i.test(hint) || /Macintosh|Mac OS X/.test(ua)) return 'mac'
  if (/Windows/i.test(hint) || /Windows/.test(ua)) return 'windows'
  if (/Linux/i.test(hint) || /Linux|X11/.test(ua)) return 'linux'
  return undefined
}

/** A device's type in words, e.g. "iPhone" or "Android tablet". Older versions send no platform: then the kind. */
export function deviceType(kind: DeviceKind, platform?: Platform): string {
  switch (platform) {
    case 'iphone':
      return 'iPhone'
    case 'ipad':
      return 'iPad'
    case 'android':
      return kind === 'tablet' ? 'Android tablet' : kind === 'mobile' ? 'Android phone' : 'Android'
    case 'mac':
      return 'Mac'
    case 'windows':
      return 'Windows PC'
    case 'linux':
      return 'Linux computer'
    case 'chromeos':
      return 'Chromebook'
  }
  return kind === 'mobile' ? 'Phone' : kind === 'tablet' ? 'Tablet' : 'Computer'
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
