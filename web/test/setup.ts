// The transfer code runs in a browser, where timers hang off window.
;(globalThis as { window?: unknown }).window ??= globalThis
