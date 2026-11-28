/**
 * Pip, the app's mascot and logo: a file with a folded corner and a face.
 * Colours come from the theme (see .pip in styles.css).
 */
export type PipMood = 'wave' | 'look' | 'happy' | 'sad'

const BODY = 'M20 6H55L76 27V84Q76 91 69 91H20Q13 91 13 84V13Q13 6 20 6Z'
const FOLD = 'M55 6V20Q55 27 62 27H76'

export function Pip({ mood = 'wave', size = 104, label }: { mood?: PipMood; size?: number; label?: string }) {
  return (
    <svg
      className={`pip pip--${mood}`}
      width={size}
      height={Math.round((size * 96) / 90)}
      viewBox="0 0 90 96"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <path className="pip__limb pip__arm" d={mood === 'wave' ? 'M77 52L86 40' : 'M77 57L84 65'} />
      <path className="pip__limb" d="M13 57L6 65" />
      <path className="pip__body" d={BODY} />
      <path className="pip__fold" d={FOLD} />
      {mood === 'happy' ? (
        <path className="pip__line" d="M29 49q5-6 10 0M50 49q5-6 10 0" />
      ) : (
        <g className="pip__eyes">
          <g className="pip__blink">
            <ellipse cx="34" cy="47" rx="4.2" ry="5.6" />
            <ellipse cx="55" cy="47" rx="4.2" ry="5.6" />
          </g>
        </g>
      )}
      {mood !== 'sad' && (
        <>
          <circle className="pip__cheek" cx="26" cy="59" r="4.5" />
          <circle className="pip__cheek" cx="63" cy="59" r="4.5" />
        </>
      )}
      <path className="pip__line" d={mood === 'sad' ? 'M37 65Q44.5 58 52 65' : 'M37 59Q44.5 67 52 59'} />
    </svg>
  )
}

/** Pip's face alone, bold enough for the app bar and small icons. */
export function PipMark({ className = 'pip-mark' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 90 96" aria-hidden="true">
      <path className="pip-mark__body" d={BODY} />
      <path className="pip-mark__fold" d={FOLD} />
      <ellipse className="pip-mark__eye" cx="34" cy="49" rx="6" ry="8" />
      <ellipse className="pip-mark__eye" cx="55" cy="49" rx="6" ry="8" />
      <path className="pip-mark__smile" d="M36 65Q44.5 74 53 65" />
    </svg>
  )
}
