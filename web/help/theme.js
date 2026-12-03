// Before a help page draws: the theme picked in the app (This device,
// Appearance), else the device's own (help.css and the app's stylesheet
// follow it by themselves). The same key as src/lib/theme.ts.
try {
  const theme = localStorage.getItem('yourfile.theme')
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme
} catch {
  // Storage turned off: the device's theme.
}
