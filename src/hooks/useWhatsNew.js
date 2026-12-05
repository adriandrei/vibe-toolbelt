import { useCallback } from 'react'
import { useLocalStorage } from './useLocalStorage'
import { CHANGELOG, LATEST_CHANGE } from '../config/changelog'

// The newest changelog date this browser has seen (src/config/changelog.js).
export const WHATS_NEW_SEEN_KEY = 'pt-whats-new-seen'

// Decided once, when the app starts (the layout imports this module), before
// this visit stores anything: a first-time visitor has nothing to catch up on,
// so the newest entry counts as seen. Someone who already has data from an
// earlier visit, but no "seen" date yet, gets the newest entry as new.
const STARTED_AS_RETURNING = (() => {
    try {
        if (window.localStorage.getItem(WHATS_NEW_SEEN_KEY) !== null) return null
        const returning = window.localStorage.length > 0
        if (!returning) window.localStorage.setItem(WHATS_NEW_SEEN_KEY, JSON.stringify(LATEST_CHANGE))
        return returning
    } catch {
        return false // storage blocked: don't nag
    }
})()

/**
 * The changelog entries this browser hasn't seen yet, newest first, and a
 * function that marks everything as seen.
 */
export function useWhatsNew() {
    const [seen, setSeen] = useLocalStorage(WHATS_NEW_SEEN_KEY, null)
    let unseen
    if (typeof seen === 'string') unseen = CHANGELOG.filter(entry => entry.date > seen)
    else unseen = STARTED_AS_RETURNING ? CHANGELOG.slice(0, 1) : []
    const markSeen = useCallback(() => setSeen(LATEST_CHANGE), [setSeen])
    return { unseen, markSeen }
}
