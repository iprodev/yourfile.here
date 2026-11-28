/** The soft, blurred colour behind every screen. Purely decorative. */
export function Aura() {
  return (
    <div className="aura" aria-hidden="true">
      <span className="aura__blob aura__blob--1" />
      <span className="aura__blob aura__blob--2" />
      <span className="aura__blob aura__blob--3" />
      <span className="aura__streak" />
      <span className="aura__grain" />
    </div>
  )
}
