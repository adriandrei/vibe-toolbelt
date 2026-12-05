import { useEffect, useState, useSyncExternalStore } from 'react'
import { stringAtPath } from '../../utils/realtime'

// The "joined text" of a stream: the strings found at one JSON path in every
// event or line, joined, so that a streamed LLM answer reads as one text.
// The raw texts are kept (up to a limit, in memory only) so that the path can
// change after the stream has arrived; new ones are joined in batches.

const MAX_ITEMS = 100_000
const MAX_CHARS = 32 * 1024 * 1024
const FLUSH_MS = 100

function createJoinStore() {
    const listeners = new Set()
    let items = []
    let chars = 0
    let full = false
    let keys = null // null while not joining
    let text = ''
    let matched = 0
    let processed = 0
    let timer = null
    let snapshot = { text: '', matched: 0, total: 0, full: false }

    const refresh = () => {
        timer = null
        if (keys) {
            for (; processed < items.length; processed++) {
                const piece = stringAtPath(items[processed], keys)
                if (piece === undefined) continue
                text += piece
                matched++
            }
        }
        snapshot = { text, matched, total: items.length, full }
        listeners.forEach(listener => listener())
    }
    const restart = () => {
        clearTimeout(timer)
        text = ''
        matched = 0
        processed = 0
        refresh()
    }

    return {
        subscribe(listener) {
            listeners.add(listener)
            return () => listeners.delete(listener)
        },
        getSnapshot: () => snapshot,
        push(raw) {
            if (full) return
            if (items.length >= MAX_ITEMS || chars + raw.length > MAX_CHARS) full = true
            else {
                items.push(raw)
                chars += raw.length
            }
            timer ??= setTimeout(refresh, FLUSH_MS)
        },
        /** The path's keys (parseJsonPath), or null to stop joining. */
        setPath(nextKeys) {
            keys = nextKeys
            restart()
        },
        clear() {
            items = []
            chars = 0
            full = false
            restart()
        },
        stop() {
            clearTimeout(timer)
            timer = null
        },
    }
}

/** { text, matched, total, full, push(raw), setPath(keys), clear() } */
export function useJoinedText() {
    const [store] = useState(createJoinStore)
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    useEffect(() => () => store.stop(), [store])
    return { ...snapshot, push: store.push, setPath: store.setPath, clear: store.clear }
}
