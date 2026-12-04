// A sound, and where the device can a short vibration, when something is
// offered to this device and when a transfer is done, unless it's turned off
// (This device → Receiving). The sound is made with Web Audio (two or three
// soft notes): no sound file, which the page's rules wouldn't load anyway.
// A phone's browser plays it only once the page has been touched; an iPhone
// doesn't vibrate, and keeps quiet when its ringer switch is off.

export type Chime = 'offer' | 'done'

const KEY = 'yourfile.sounds'

/** Whether the chime sounds (it does unless turned off). */
export function loadSounds(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off'
  } catch {
    return true
  }
}

export function saveSounds(on: boolean): void {
  try {
    if (on) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, 'off')
  } catch {
    // It lasts until the page closes.
  }
}

/** Whether this device vibrates as well (Android's browsers; not an iPhone or a computer). */
export function canVibrate(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function' && matchMedia('(pointer: coarse)').matches
}

// The notes, in Hz: rising for something offered, a little chord for done.
const NOTES: Record<Chime, number[]> = { offer: [784, 1175], done: [1047, 1319, 1568] }
const VIBRATIONS: Record<Chime, number[]> = { offer: [180, 90, 180], done: [90] }
// At most one of each kind in this long, so many at once sound once.
const QUIET_MS = 1500

let context: AudioContext | null = null
const last = new Map<Chime, number>()

/**
 * Lets the sound play later: a browser starts Web Audio only from something
 * the person did. Called on the page's first touches, keys and clicks.
 */
export function wakeSounds(): void {
  try {
    context ??= new AudioContext()
    if (context.state === 'suspended') void context.resume().catch(() => {})
  } catch {
    context = null
  }
}

export function chime(kind: Chime): void {
  const now = Date.now()
  if (now - (last.get(kind) ?? -Infinity) < QUIET_MS) return
  last.set(kind, now)
  if (!loadSounds()) return
  try {
    if (canVibrate()) navigator.vibrate(VIBRATIONS[kind])
  } catch {
    // Not now, then.
  }
  try {
    play(kind)
  } catch {
    // Quietly, then.
  }
}

function play(kind: Chime): void {
  if (!context || context.state !== 'running') return
  const start = context.currentTime + 0.02
  NOTES[kind].forEach((frequency, i) => {
    const at = start + i * 0.11
    const tone = context!.createOscillator()
    const loud = context!.createGain()
    tone.type = 'sine'
    tone.frequency.value = frequency
    // Soft in, then fading: a bell rather than a beep.
    loud.gain.setValueAtTime(0.0001, at)
    loud.gain.exponentialRampToValueAtTime(0.18, at + 0.015)
    loud.gain.exponentialRampToValueAtTime(0.0001, at + 0.32)
    tone.connect(loud).connect(context!.destination)
    tone.start(at)
    tone.stop(at + 0.34)
  })
}
