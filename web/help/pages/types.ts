import type { ReactNode } from 'react'
import type { TopicIconName } from '../icons'

/**
 * Where the topics list a page: what most people come for first, as tiles
 * ("send"), then the rest as rows ("devices", "more").
 */
export type HelpGroup = 'send' | 'devices' | 'more'

/** A help page: its address, how the topics show it, and what it says. */
export interface HelpPage {
  /** Its address: /help/<lang>/<id>/. */
  id: string
  group: HelpGroup
  icon: TopicIconName
  /** Its colour in the topics, as the app's shortcut tiles. */
  tile: 'lime' | 'mint' | 'peach' | 'grey'
  title: () => string
  /** One or two sentences: under its title, in the topics and in link previews. */
  summary: () => string
  body: () => ReactNode
}
