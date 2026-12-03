import type { ReactNode } from 'react'
import type { IconName } from '../../src/components/Icon'

/** A help page: its address, how the topics show it, and what it says. */
export interface HelpPage {
  /** Its address: /help/<lang>/<id>/. */
  id: string
  icon: IconName
  /** Its tile's colour in the topics, as the app's shortcut tiles. */
  tile: 'lime' | 'mint' | 'peach' | 'grey'
  title: () => string
  /** One or two sentences: under its title, in the topics and in link previews. */
  summary: () => string
  body: () => ReactNode
}
