import { Icon, type IconName } from '../src/components/Icon'

/** Icons only the help's topics use, drawn as the app's are: on a 24-unit grid, in the text's colour. */
const PATHS = {
  laptop: (
    <>
      <rect x="5" y="5" width="14" height="10" rx="1.5" />
      <path d="M2.5 19h19" />
    </>
  ),
  server: (
    <>
      <rect x="4" y="4" width="16" height="7" rx="1.5" />
      <rect x="4" y="13" width="16" height="7" rx="1.5" />
      <path d="M7.5 7.5h.01M7.5 16.5h.01" />
    </>
  ),
  relay: (
    <>
      <circle cx="4.5" cy="12" r="2" />
      <circle cx="19.5" cy="12" r="2" />
      <rect x="9" y="8.5" width="6" height="7" rx="1.5" />
      <path d="M6.5 12H9M15 12h2.5" />
    </>
  ),
  lifebuoy: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="3.5" />
      <path d="m6 6 3.5 3.5M18 6l-3.5 3.5M6 18l3.5-3.5M18 18l-3.5-3.5" />
    </>
  ),
  question: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.6M12 16.6v.2" />
    </>
  ),
} as const

export type TopicIconName = IconName | keyof typeof PATHS

/** A topic's icon: one of the app's, or one of the help's own. */
export function TopicIcon({ name }: { name: TopicIconName }) {
  if (name in PATHS) {
    return (
      <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
        {PATHS[name as keyof typeof PATHS]}
      </svg>
    )
  }
  return <Icon name={name as IconName} />
}
