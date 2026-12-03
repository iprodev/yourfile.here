import { nearby } from './nearby'
import { sendByLink } from './send-by-link'
import type { HelpPage } from './types'

export type { HelpPage }

/** The help pages, in the order the topics list them and Next goes through them. */
export const PAGES: HelpPage[] = [sendByLink, nearby]
