import { computer } from './computer'
import { faq } from './faq'
import { history } from './history'
import { homeServer } from './home-server'
import { install } from './install'
import { nearby } from './nearby'
import { offline } from './offline'
import { ownRelay } from './own-relay'
import { pair } from './pair'
import { privacy } from './privacy'
import { sendByLink } from './send-by-link'
import { troubleshooting } from './troubleshooting'
import type { HelpGroup, HelpPage } from './types'

export type { HelpGroup, HelpPage }

/** The help pages, in the order the topics list them and Next goes through them. */
export const PAGES: HelpPage[] = [
  sendByLink,
  nearby,
  pair,
  offline,
  install,
  computer,
  homeServer,
  history,
  ownRelay,
  privacy,
  troubleshooting,
  faq,
]
