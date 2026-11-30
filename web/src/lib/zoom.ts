/**
 * The app doesn't zoom, like an installed app: the viewport (index.html)
 * stops it in Chrome on Android and focus zoom on iPhones, and touch-action
 * on the page (styles.css) pinch and double-tap zoom where it's honoured.
 * This covers the rest: Safari's pinch on iPhones and Macs (gesture events)
 * and a pinch on a laptop's touchpad (a wheel event with Ctrl held, which
 * Ctrl and the mouse wheel also make). Ctrl and + still zoom in desktop
 * browsers, for whoever needs larger text.
 */
export function noZoom(): void {
  const stop = (event: Event) => event.preventDefault()
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(type, stop, { passive: false })
  }
  window.addEventListener(
    'wheel',
    (event) => {
      if (event.ctrlKey) event.preventDefault()
    },
    { passive: false },
  )
}
