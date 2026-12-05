import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Braces, Info, Loader2, Play, Radio, Square, TextQuote } from 'lucide-react'
import CopyButton from '../ui/CopyButton'
import EmptyState from '../ui/EmptyState'
import Field from '../ui/Field'
import SegmentedControl from '../ui/SegmentedControl'
import StatusBanner from '../ui/StatusBanner'
import { usePane } from '../../contexts/pane'
import { useLocalStorage } from '../../hooks/useLocalStorage'
import { useNow } from '../../utils/clock'
import { formatBytes } from '../../utils/download'
import { getStatusText } from '../../utils/httpStatus'
import { createNdjsonParser, streamFormatOf } from '../../utils/ndjson'
import { isMacPlatform } from '../../utils/palette'
import {
    buildHeaders, displayUrl, formatDelay, headerNotes, isJsonContainer, isMixedContent, parseJsonPath, preflightHeaders, prettyJson,
    toHttpUrl, urlForStorage,
} from '../../utils/realtime'
import { createEventStreamParser, lastEventIdHeader } from '../../utils/sse'
import EnvironmentPicker from './EnvironmentPicker'
import HeaderRows from './HeaderRows'
import MessageLog from './MessageLog'
import NetworkFailure from './NetworkFailure'
import { useJoinedText } from './useJoinedText'
import { commentEntry, eventEntry, lineEntry, systemEntry, useMessageLog } from './useMessageLog'

const DEFAULT_RETRY = 3000 // EventSource's usual reconnection time
const MAX_DELAY = 2_147_483_647 // the longest setTimeout delay
const PREVIEW_LIMIT = 64 * 1024 // bytes of an error response shown
const PREVIEW_WAIT = 3000 // ms to wait for them
const JSON_CHECK_LIMIT = 2_000_000
const SEND_SHORTCUT = isMacPlatform ? '⌘ Enter' : 'Ctrl + Enter'
const METHODS = ['GET', 'POST', 'PUT', 'PATCH']
const METHOD_COLORS = { GET: 'var(--success)', POST: 'var(--info)', PUT: 'var(--warning)', PATCH: 'var(--accent-text)' }
const BODY_TYPES = [
    { value: 'json', label: 'JSON', contentType: 'application/json' },
    { value: 'text', label: 'Text', contentType: 'text/plain;charset=UTF-8' },
]
const READ_AS = [
    { value: 'auto', label: 'Auto, from the Content-Type' },
    { value: 'sse', label: 'Event stream (text/event-stream)' },
    { value: 'ndjson', label: 'NDJSON / JSON Lines' },
]
const FORMAT_NAMES = { sse: 'an event stream', ndjson: 'NDJSON' }
// Where common streaming APIs put each piece of generated text
const JOIN_PRESETS = [
    { path: 'choices.0.delta.content', label: 'OpenAI-style chat completions (choices.0.delta.content)' },
    { path: 'delta', label: 'OpenAI Responses (delta)' },
    { path: 'delta.text', label: 'Anthropic Messages (delta.text)' },
    { path: 'candidates.0.content.parts.0.text', label: 'Gemini (candidates.0.content.parts.0.text)' },
    { path: 'message.content', label: 'Ollama chat (message.content)' },
    { path: 'response', label: 'Ollama generate (response)' },
]
const COMMENTS = new Set(['comment'])
const SETUP_ERROR = /Failed to execute|Invalid (name|value)|is not a valid|includes credentials|cannot have body/i
const STATUS = {
    idle: { label: 'Not connected', badge: '' },
    connecting: { label: 'Connecting…', badge: 'badge-info' },
    open: { label: 'Receiving', badge: 'badge-success' },
    waiting: { label: 'Waiting to reconnect', badge: 'badge-warning' },
    stopped: { label: 'Stopped', badge: '' },
    ended: { label: 'Stream ended', badge: '' },
    lost: { label: 'Connection lost', badge: 'badge-warning' },
    failed: { label: 'Failed', badge: 'badge-danger' },
}

// When a reconnection that starts in `ms` will happen (called from timers, not during render)
const timeIn = (ms) => Date.now() + ms

// The start of a response that isn't a readable stream (an error page or JSON
// error, usually): at most PREVIEW_LIMIT bytes, waiting at most PREVIEW_WAIT ms
async function readPreview(res) {
    if (!res.body) return { text: '', truncated: false }
    const reader = res.body.getReader()
    const timer = setTimeout(() => reader.cancel().catch(() => {}), PREVIEW_WAIT)
    const chunks = []
    let size = 0
    try {
        while (size <= PREVIEW_LIMIT) {
            const { value, done } = await reader.read()
            if (done) break
            chunks.push(value)
            size += value.length
        }
    } catch {
        // keep what arrived
    } finally {
        clearTimeout(timer)
        reader.cancel().catch(() => {})
    }
    const bytes = new Uint8Array(Math.min(size, PREVIEW_LIMIT))
    let offset = 0
    for (const chunk of chunks) {
        if (offset >= bytes.length) break
        const part = chunk.subarray(0, bytes.length - offset)
        bytes.set(part, offset)
        offset += part.length
    }
    return { text: new TextDecoder().decode(bytes), truncated: size > PREVIEW_LIMIT }
}

function Countdown({ at }) {
    const now = useNow()
    const seconds = Math.max(0, Math.ceil((at - now) / 1000))
    return <span aria-hidden="true">{seconds > 0 ? `in ${seconds} s` : 'now'}</span>
}

const eventSourceNote = ({ retry, lastEventId }) => (
    `EventSource would reconnect after ${formatDelay(retry)}${lastEventId ? ` and send Last-Event-ID: ${lastEventId}` : ''}. `
    + 'Tick “Reconnect automatically” to do the same. A server stops reconnections by answering 204 No Content.'
)

function BodyPreview({ body }) {
    if (!body.text) return <p>The response had no body.</p>
    return (
        <>
            <p>The response {body.truncated ? `started with (first ${formatBytes(PREVIEW_LIMIT)})` : 'was'}:</p>
            <pre className="code-well api-rt-body" tabIndex={0} role="region" aria-label="Response body">{body.text}</pre>
        </>
    )
}

function Outcome({ outcome }) {
    switch (outcome.kind) {
        case 'network':
            return <NetworkFailure failure={outcome} />
        case 'status': {
            const { status, eventSource } = outcome
            let note
            if (status === 204) note = eventSource ? '204 No Content is how a server tells clients to stop reconnecting.' : '204 No Content: there was nothing to read.'
            else note = eventSource ? 'An event stream needs a 200 response. EventSource would fail here too, and not reconnect.' : 'There’s no stream to read from an error response.'
            return (
                <StatusBanner tone="danger" title={`The server answered ${status} ${outcome.statusText}`.trim()}>
                    <p>
                        {note}
                        {(status === 401 || status === 403) && ' Check the Authorization header or the cookies.'}
                    </p>
                    {status !== 204 && <BodyPreview body={outcome.body} />}
                </StatusBanner>
            )
        }
        case 'content-type':
            return (
                <StatusBanner tone="danger" title="The response isn’t a stream this page can read">
                    <p>
                        It’s {outcome.contentType ? <span className="mono">{outcome.contentType}</span> : 'sent without a Content-Type'}, not text/event-stream or an NDJSON type.
                        If it streams one JSON value per line, set Read as to NDJSON / JSON Lines in Options and connect again.
                    </p>
                    <BodyPreview body={outcome.body} />
                </StatusBanner>
            )
        case 'setup':
            return <StatusBanner tone="danger" title="The browser refused to send this request">{outcome.message}</StatusBanner>
        case 'ended':
            return <StatusBanner tone="info" title="The server ended the stream">{outcome.reconnectable ? eventSourceNote(outcome) : 'The whole response has arrived.'}</StatusBanner>
        case 'lost':
            return <StatusBanner tone="warning" title="The connection was lost">{outcome.reconnectable ? eventSourceNote(outcome) : 'The response stopped before the server finished it.'}</StatusBanner>
        default:
            return null
    }
}

function JoinedText({ joined, path, pathError, onPathChange }) {
    const pathId = useId()
    const presetId = useId()
    return (
        <section className="card card-compact api-rt-stack" aria-label="Joined text">
            <div className="api-rt-line api-rt-spread">
                <h2 className="section-title"><TextQuote size={16} aria-hidden="true" /> Joined text</h2>
                <CopyButton text={joined.text} label="Copy text" />
            </div>
            <div className="api-rt-join-fields">
                <Field
                    label="JSON path"
                    error={pathError}
                    hint={`The text at this path in each event or line, joined: ${joined.matched.toLocaleString()} of ${joined.total.toLocaleString()} had some.`}
                >
                    <input id={pathId} type="text" value={path} onChange={e => onPathChange(e.target.value)} placeholder="choices.0.delta.content" spellCheck={false} autoComplete="off" className="mono api-rt-compact-input" />
                </Field>
                <Field label="Preset">
                    <select id={presetId} value="" onChange={e => e.target.value && onPathChange(e.target.value)} className="api-rt-compact-input">
                        <option value="">Choose an API…</option>
                        {JOIN_PRESETS.map(p => <option key={p.path} value={p.path}>{p.label}</option>)}
                    </select>
                </Field>
            </div>
            {joined.full && <p className="field-hint" style={{ marginTop: 0 }}>The page stopped keeping events for this text after 100,000 of them (or 32 MB); later ones aren’t joined.</p>}
            <pre className="code-well api-rt-joined" tabIndex={0} role="region" aria-label="Joined text content">
                {joined.text || <span className="api-rt-none">Nothing yet: no event or line has text at this path.</span>}
            </pre>
        </section>
    )
}

/**
 * Stream client: server-sent events and NDJSON / JSON Lines, read with
 * fetch() and a ReadableStream instead of EventSource, so that it can send
 * any method, headers and a body, as LLM APIs expect. The format comes from
 * the response's Content-Type, or is chosen by hand. Event streams are parsed
 * with the standard's rules (utils/sse.js), NDJSON line by line
 * (utils/ndjson.js). A GET event stream can reconnect like EventSource: after
 * the server's retry time, with Last-Event-ID, never after an HTTP error.
 */
export default function SseClient({ hidden, envs, activeEnvId, onSelectEnv, onManageEnvs, resolveVars, onLiveChange }) {
    const { size } = usePane()
    const compact = size === 'sm'
    const urlId = useId()
    const methodId = useId()
    const bodyId = useId()
    const readAsId = useId()
    const cookiesId = useId()
    const reconnectId = useId()
    const commentsId = useId()

    const [storedUrl, setStoredUrl] = useLocalStorage('api-sse-url', '')
    const [url, setUrl] = useState(() => (typeof storedUrl === 'string' ? storedUrl : ''))
    const [method, setMethod] = useState('GET')
    const [section, setSection] = useState('headers')
    const [headers, setHeaders] = useState([])
    const [bodyType, setBodyType] = useState('json')
    const [body, setBody] = useState('')
    const [readAs, setReadAs] = useState('auto')
    const [withCredentials, setWithCredentials] = useState(false)
    const [autoReconnect, setAutoReconnect] = useState(false)
    const [showComments, setShowComments] = useState(false)
    const [joinOn, setJoinOn] = useState(false)
    const [joinPath, setJoinPath] = useState(JOIN_PRESETS[0].path)
    const [conn, setConn] = useState({ phase: 'idle' })
    const [problem, setProblem] = useState(null)
    const [notes, setNotes] = useState([])
    const runRef = useRef(null)
    const liveRef = useRef(onLiveChange)
    const log = useMessageLog()
    const joined = useJoinedText()

    useEffect(() => {
        liveRef.current = onLiveChange
    })

    // Leaving the page stops the stream
    useEffect(() => () => {
        const run = runRef.current
        runRef.current = null
        run?.controller?.abort()
        clearTimeout(run?.timer)
    }, [])

    const envName = envs.find(e => e.id === activeEnvId)?.name ?? ''
    const running = conn.phase === 'connecting' || conn.phase === 'open' || conn.phase === 'waiting'
    const canReconnect = method === 'GET' && readAs !== 'ndjson'

    const finish = (run, outcome) => {
        if (runRef.current !== run) return
        runRef.current = null
        liveRef.current?.(false)
        setConn({ phase: 'closed', outcome })
        if (outcome.kind === 'network') log.push(systemEntry('No response: the request was blocked or the server couldn’t be reached', 'danger'))
        else if (outcome.kind === 'status') log.push(systemEntry(`The server answered ${outcome.status} ${outcome.statusText}`.trim(), 'danger'))
        else if (outcome.kind === 'content-type') log.push(systemEntry(`The response is ${outcome.contentType || 'without a Content-Type'}, not a stream this page can read`, 'danger'))
        else if (outcome.kind === 'setup') log.push(systemEntry('The browser refused to send the request', 'danger'))
    }

    const wait = (run) => {
        const delay = Math.min(run.retry, MAX_DELAY)
        run.timer = setTimeout(() => {
            run.timer = null
            if (runRef.current === run) openStream(run)
        }, delay)
        setConn({ phase: 'waiting', retryAt: timeIn(delay), lastEventId: run.lastEventId })
        log.push(systemEntry(`Reconnecting in ${formatDelay(delay)}`))
    }

    const openStream = async (run) => {
        const reconnecting = run.attempt > 0
        run.attempt++
        const controller = new AbortController()
        run.controller = controller
        const requestHeaders = new Headers(run.headers)
        const resumeFrom = reconnecting && run.lastEventId ? run.lastEventId : ''
        if (resumeFrom) requestHeaders.set('Last-Event-ID', lastEventIdHeader(resumeFrom))
        setConn({ phase: 'connecting', reconnecting })
        log.push(systemEntry(`${reconnecting ? 'Reconnecting to' : `${run.method === 'GET' ? 'Connecting to' : `Sending ${run.method} to`}`} ${displayUrl(run.url)}${resumeFrom ? ` with Last-Event-ID: ${resumeFrom}` : ''}`))

        let res
        try {
            res = await fetch(run.url, {
                method: run.method,
                headers: requestHeaders,
                body: run.body,
                signal: controller.signal,
                cache: 'no-store',
                credentials: run.credentials ? 'include' : 'same-origin',
                redirect: 'follow',
            })
        } catch (error) {
            if (runRef.current !== run) return
            if (error instanceof TypeError && SETUP_ERROR.test(error.message)) {
                finish(run, { kind: 'setup', message: error.message })
            } else if (reconnecting && run.reconnect) {
                // EventSource keeps retrying after network errors
                log.push(systemEntry('No response: the request was blocked or the server couldn’t be reached', 'danger'))
                wait(run)
            } else {
                finish(run, {
                    kind: 'network',
                    origin: window.location.origin,
                    offline: navigator.onLine === false,
                    mixed: isMixedContent(window.location.protocol, run.url),
                    credentials: run.credentials,
                    method: run.method,
                    preflight: preflightHeaders([...run.sent, ...(resumeFrom ? [{ key: 'Last-Event-ID', value: resumeFrom }] : [])]),
                })
            }
            return
        }
        if (runRef.current !== run) return

        const contentType = res.headers.get('content-type') || ''
        const statusText = res.statusText || getStatusText(res.status)
        const detected = streamFormatOf(contentType)
        const format = run.readAs === 'auto' ? detected : run.readAs
        const eventSource = run.method === 'GET' && format !== 'ndjson'
        const readable = res.status >= 200 && res.status < 300 && res.status !== 204 && res.status !== 205
        if (!readable || !format) {
            const preview = await readPreview(res)
            if (runRef.current !== run) return
            finish(run, readable
                ? { kind: 'content-type', contentType, body: preview }
                : { kind: 'status', status: res.status, statusText, contentType, body: preview, eventSource })
            return
        }

        const forced = run.readAs !== 'auto' && run.readAs !== detected
        setConn({ phase: 'open', contentType, format, forced, redirectedTo: res.redirected ? res.url : null })
        log.push(systemEntry(
            `Connected: ${res.status} ${statusText}, ${contentType || 'no Content-Type'}${forced ? `, read as ${FORMAT_NAMES[format]}` : ''}${res.redirected ? `, after a redirect to ${displayUrl(res.url)}` : ''}`,
            'success',
        ))
        if (format === 'sse' && run.method === 'GET' && res.status !== 200) {
            log.push(systemEntry(`EventSource only accepts 200 responses, not ${res.status}`, 'warning'))
        }

        let parser
        if (format === 'ndjson') {
            parser = createNdjsonParser({
                onLine: (line) => {
                    log.push(lineEntry(line))
                    joined.push(line.text)
                },
            })
        } else {
            parser = createEventStreamParser({
                lastEventId: run.lastEventId,
                onEvent: (event) => {
                    log.push(eventEntry(event))
                    joined.push(event.data)
                },
                onRetry: (ms) => {
                    run.retry = ms
                    log.push(systemEntry(`The server set the reconnection time to ${formatDelay(ms)} (retry: ${ms})`))
                },
                onComment: (text) => log.push(commentEntry(text)),
            })
        }
        let lost = false
        try {
            // A readable response always has a body; an empty one simply ends at once
            const reader = res.body?.getReader()
            while (reader) {
                const { value, done } = await reader.read()
                if (done || runRef.current !== run) break
                parser.feed(value)
            }
        } catch {
            lost = true
        }
        if (runRef.current !== run) return

        const ending = parser.end()
        if (format === 'sse') {
            run.lastEventId = parser.lastEventId
            if (ending.discarded) log.push(systemEntry('The stream ended in the middle of an event (no blank line after it), so that event was discarded, as EventSource does', 'warning'))
        }
        run.lastEnd = lost ? 'lost' : 'ended'
        log.push(systemEntry(lost ? 'The connection was lost' : 'The server ended the stream', lost ? 'warning' : 'info'))
        const reconnectable = eventSource && format === 'sse'
        if (run.reconnect && reconnectable) wait(run)
        else finish(run, { kind: run.lastEnd, retry: run.retry, lastEventId: run.lastEventId, reconnectable })
    }

    const start = () => {
        if (runRef.current) return
        const urlVars = new Set()
        const target = toHttpUrl(resolveVars(url.trim(), urlVars))
        if (urlVars.size) return setProblem({ kind: 'unresolved', names: [...urlVars] })
        if (target.error) return setProblem({ kind: 'invalid-url', message: target.error, suggestion: target.suggestion })

        const built = buildHeaders(headers, resolveVars)
        if (built.error) return setProblem({ kind: 'header', message: built.error })
        const requestHeaders = built.headers
        const sent = [...built.list]
        if (!requestHeaders.has('accept')) requestHeaders.set('Accept', readAs === 'ndjson' ? 'application/x-ndjson' : 'text/event-stream')
        let requestBody
        const bodyVars = new Set()
        if (method !== 'GET' && body !== '') {
            requestBody = resolveVars(body, bodyVars)
            if (!requestHeaders.has('content-type')) {
                const contentType = BODY_TYPES.find(t => t.value === bodyType).contentType
                requestHeaders.set('Content-Type', contentType)
                sent.push({ key: 'Content-Type', value: contentType })
            }
        }
        const nextNotes = headerNotes({ dropped: built.dropped, unresolved: [...new Set([...built.unresolved, ...bodyVars])] })
        if (method === 'GET' && body.trim()) nextNotes.push('GET requests can’t have a body in browsers, so the body wasn’t sent.')

        const run = {
            url: target.url,
            method,
            headers: requestHeaders,
            body: requestBody,
            sent,
            readAs,
            credentials: withCredentials,
            reconnect: autoReconnect && canReconnect,
            retry: DEFAULT_RETRY,
            lastEventId: '',
            lastEnd: 'ended',
            attempt: 0,
            controller: null,
            timer: null,
        }
        runRef.current = run
        setStoredUrl(urlForStorage(url))
        setProblem(null)
        setNotes(nextNotes)
        joined.clear()
        liveRef.current?.(true)
        openStream(run)
    }

    const stop = () => {
        const run = runRef.current
        if (!run) return
        runRef.current = null
        run.controller?.abort()
        clearTimeout(run.timer)
        liveRef.current?.(false)
        setConn({ phase: 'closed', outcome: { kind: 'stopped' } })
        log.push(systemEntry('Stopped'))
    }

    const changeReconnect = (checked) => {
        setAutoReconnect(checked)
        const run = runRef.current
        if (!run) return
        run.reconnect = checked && run.method === 'GET' && run.readAs !== 'ndjson'
        // Waiting to reconnect: stop waiting
        if (!checked && run.timer) {
            clearTimeout(run.timer)
            run.timer = null
            finish(run, { kind: run.lastEnd, retry: run.retry, lastEventId: run.lastEventId, reconnectable: true })
        }
    }

    const changeJoinPath = (text) => {
        setJoinPath(text)
        const parsed = parseJsonPath(text)
        if (joinOn && !parsed.error) joined.setPath(parsed.keys)
    }

    const toggleJoined = () => {
        const next = !joinOn
        setJoinOn(next)
        const parsed = parseJsonPath(joinPath)
        joined.setPath(next && !parsed.error ? parsed.keys : null)
    }

    const clearLog = () => {
        log.clear()
        joined.clear()
    }

    // ------------------------------------------------------ derived UI ---
    const missingVars = useMemo(() => {
        const names = new Set()
        resolveVars(url, names)
        headers.forEach(h => {
            resolveVars(h.key, names)
            resolveVars(h.value, names)
        })
        if (method !== 'GET') resolveVars(body, names)
        return [...names]
    }, [url, headers, body, method, resolveVars])
    const preview = useMemo(() => toHttpUrl(resolveVars(url.trim())), [url, resolveVars])
    const bodyJsonError = useMemo(() => {
        if (bodyType !== 'json' || method === 'GET' || !body.trim() || body.length > JSON_CHECK_LIMIT) return null
        const filled = resolveVars(body)
        try {
            JSON.parse(filled)
            return null
        } catch (error) {
            // Undefined {{variables}} can't be checked
            return filled.includes('{{') ? null : error.message
        }
    }, [body, bodyType, method, resolveVars])
    const joinPathError = joinOn ? parseJsonPath(joinPath).error ?? null : null
    const mixedWarning = Boolean(preview.url) && isMixedContent(window.location.protocol, preview.url)
    const commentCount = log.entries.filter(e => e.kind === 'comment').length
    const outcome = conn.phase === 'closed' ? conn.outcome : null
    const statusKey = !outcome ? conn.phase : ['stopped', 'ended', 'lost'].includes(outcome.kind) ? outcome.kind : 'failed'
    const status = STATUS[statusKey]
    const statusLabel = conn.phase === 'connecting' && conn.reconnecting ? 'Reconnecting…' : status.label
    const headerCount = headers.filter(h => h.key.trim()).length
    const contentTypeRow = headers.find(h => h.key.trim().toLowerCase() === 'content-type')
    const bodySet = method !== 'GET' && body.trim() !== ''
    const setDot = <><span aria-hidden="true" className="api-rt-dot" /><span className="sr-only">(set)</span></>

    const onPanelKeyDown = (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.target.closest?.('[role="dialog"]')) {
            event.preventDefault()
            if (!running) start()
        }
    }

    return (
        <section className="api-rt-panel" aria-label="Stream client" hidden={hidden} onKeyDown={onPanelKeyDown}>
            <form
                className="card card-compact api-rt-stack"
                aria-label="Stream connection"
                onSubmit={event => {
                    event.preventDefault()
                    if (!running) start()
                }}
            >
                <div className="api-rt-line">
                    <label htmlFor={methodId} className="sr-only">Stream method</label>
                    <select
                        id={methodId}
                        className="api-rt-method"
                        value={method}
                        onChange={e => setMethod(e.target.value)}
                        disabled={running}
                        style={{ color: METHOD_COLORS[method] }}
                    >
                        {METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                    </select>
                    <label htmlFor={urlId} className="sr-only">Stream URL</label>
                    <input
                        id={urlId}
                        type="text"
                        inputMode="url"
                        className="api-rt-url"
                        value={url}
                        onChange={e => {
                            setUrl(e.target.value)
                            setProblem(null)
                        }}
                        readOnly={running}
                        placeholder="https://example.com/events or {{stream_url}}"
                        spellCheck={false}
                        autoComplete="off"
                    />
                    {/* Separate keys, so a Stop click can't turn into a submit */}
                    {running ? (
                        <button key="stop" type="button" className="btn btn-danger" onClick={stop} style={{ flex: compact ? '1 1 100%' : '0 0 auto' }}>
                            <Square size={16} aria-hidden="true" /> Stop
                        </button>
                    ) : (
                        <button key="connect" type="submit" className="btn btn-primary" title={`Connect (${SEND_SHORTCUT})`} style={{ flex: compact ? '1 1 100%' : '0 0 auto' }}>
                            <Play size={16} aria-hidden="true" /> Connect
                        </button>
                    )}
                </div>

                <div className="api-rt-line api-rt-spread">
                    <EnvironmentPicker envs={envs} activeId={activeEnvId} onSelect={onSelectEnv} onManage={onManageEnvs} compact={compact} />
                    <div className="api-rt-status">
                        <span role="status">
                            <span className={`badge ${status.badge}`}>
                                {conn.phase === 'connecting' && <Loader2 size={12} className="spin" aria-hidden="true" />}
                                {statusLabel}
                            </span>
                        </span>
                        {conn.phase === 'waiting' && <Countdown at={conn.retryAt} />}
                        {conn.phase === 'open' && <span className="mono">{conn.contentType || 'no Content-Type'}</span>}
                        {conn.phase === 'open' && conn.forced && <span>read as {FORMAT_NAMES[conn.format]}</span>}
                    </div>
                </div>

                {conn.phase === 'open' && conn.redirectedTo && (
                    <p className="field-hint" style={{ marginTop: 0, overflowWrap: 'anywhere' }}>Redirected to <span className="mono">{conn.redirectedTo}</span></p>
                )}
                {problem?.kind === 'invalid-url' && (
                    <StatusBanner
                        tone="danger"
                        title="Can’t connect: the URL isn’t valid"
                        action={problem.suggestion && (
                            <button type="button" className="btn btn-sm btn-secondary" onClick={() => { setUrl(problem.suggestion); setProblem(null) }}>
                                Use {problem.suggestion.split('://')[0]}://
                            </button>
                        )}
                    >
                        {problem.message}
                    </StatusBanner>
                )}
                {problem?.kind === 'unresolved' && (
                    <StatusBanner tone="danger" title="Can’t connect: the URL uses undefined variables" action={<button type="button" className="btn btn-sm btn-secondary" onClick={onManageEnvs}>Environments</button>}>
                        {problem.names.map(n => `{{${n}}}`).join(', ')} {problem.names.length === 1 ? 'isn’t' : 'aren’t'} defined in the “{envName}” environment.
                    </StatusBanner>
                )}
                {problem?.kind === 'header' && <StatusBanner tone="danger" title="Can’t connect: check the headers">{problem.message}</StatusBanner>}
                {!problem && outcome && <Outcome outcome={outcome} />}
                {notes.length > 0 && conn.phase !== 'idle' && (
                    <StatusBanner tone="warning" title={notes.length === 1 ? 'Note' : 'Notes'}>
                        <ul className="api-rt-causes">{notes.map(n => <li key={n}>{n}</li>)}</ul>
                    </StatusBanner>
                )}
                {missingVars.length > 0 && !problem && (
                    <StatusBanner tone="warning" title="Undefined variables" action={<button type="button" className="btn btn-sm btn-secondary" onClick={onManageEnvs}>Environments</button>}>
                        {missingVars.map(n => `{{${n}}}`).join(', ')} {missingVars.length === 1 ? 'isn’t' : 'aren’t'} set in “{envName}”.
                    </StatusBanner>
                )}
                {mixedWarning && !running && !problem && (
                    <StatusBanner tone="warning" title="This http:// request will probably be blocked">
                        The page is served over https://, and browsers block plain http:// requests from it (mixed content). Use https:// if the server supports it.
                    </StatusBanner>
                )}
            </form>

            <div className="split-pane">
                <section className="card card-compact api-rt-stack" aria-label="Request headers, body and options">
                    <SegmentedControl
                        ariaLabel="Stream request"
                        size="sm"
                        value={section}
                        onChange={setSection}
                        options={[
                            { value: 'headers', label: `Headers${headerCount ? ` (${headerCount})` : ''}` },
                            { value: 'body', label: <>Body{bodySet && setDot}</> },
                            { value: 'options', label: 'Options' },
                        ]}
                    />

                    {section === 'headers' && (
                        <>
                            <HeaderRows rows={headers} onChange={setHeaders} />
                            <p className="field-hint" style={{ marginTop: 0 }}>
                                Accept: {readAs === 'ndjson' ? 'application/x-ndjson' : 'text/event-stream'} is added unless you set it. Values can use {'{{variables}}'}.
                                Headers such as Authorization make a cross-origin server answer a CORS preflight first (EventSource can’t send them at all).
                            </p>
                        </>
                    )}

                    {section === 'body' && (method === 'GET' ? (
                        <StatusBanner tone="info">GET requests can’t have a body. Choose POST, PUT or PATCH to send one, as LLM APIs expect.</StatusBanner>
                    ) : (
                        <>
                            <SegmentedControl ariaLabel="Body type" size="sm" value={bodyType} onChange={setBodyType} options={BODY_TYPES} />
                            <Field
                                label="Body"
                                hint={bodyJsonError
                                    ? `Not valid JSON (${bodyJsonError}). It’s sent as written.`
                                    : contentTypeRow
                                        ? `Sent with Content-Type: ${contentTypeRow.value} (from Headers). {{variables}} are filled in.`
                                        : `Sent with Content-Type: ${BODY_TYPES.find(t => t.value === bodyType).contentType}, unless you set one in Headers. {{variables}} are filled in.`}
                                labelAction={bodyType === 'json' && (
                                    <button type="button" className="btn btn-sm btn-ghost" onClick={() => setBody(prettyJson(body))} disabled={!isJsonContainer(body)}>
                                        <Braces size={14} aria-hidden="true" /> Format JSON
                                    </button>
                                )}
                            >
                                <textarea
                                    id={bodyId}
                                    value={body}
                                    onChange={e => setBody(e.target.value)}
                                    placeholder={bodyType === 'json' ? '{\n  "model": "…",\n  "stream": true,\n  "messages": [{ "role": "user", "content": "Hello" }]\n}' : 'Request body'}
                                    spellCheck={false}
                                    rows={10}
                                    style={{ fontSize: '0.85rem' }}
                                />
                            </Field>
                        </>
                    ))}

                    {section === 'options' && (
                        <div className="api-rt-stack" style={{ gap: 'var(--space-md)' }}>
                            <Field label="Read as" hint="Auto reads text/event-stream as server-sent events, and application/x-ndjson and the other JSON Lines types line by line.">
                                <select id={readAsId} value={readAs} onChange={e => setReadAs(e.target.value)} className="api-rt-compact-input">
                                    {READ_AS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                                </select>
                            </Field>
                            <div className="api-rt-check">
                                <input id={cookiesId} type="checkbox" checked={withCredentials} onChange={e => setWithCredentials(e.target.checked)} aria-describedby={`${cookiesId}-hint`} />
                                <div>
                                    <label htmlFor={cookiesId}>Send cookies</label>
                                    <p id={`${cookiesId}-hint`} className="field-hint">
                                        Sends the browser’s cookies for the site, like EventSource’s withCredentials. The server must allow it with Access-Control-Allow-Credentials.
                                    </p>
                                </div>
                            </div>
                            <div className="api-rt-check">
                                <input id={reconnectId} type="checkbox" checked={autoReconnect && canReconnect} onChange={e => changeReconnect(e.target.checked)} disabled={!canReconnect} aria-describedby={`${reconnectId}-hint`} />
                                <div>
                                    <label htmlFor={reconnectId}>Reconnect automatically</label>
                                    <p id={`${reconnectId}-hint`} className="field-hint">
                                        {canReconnect
                                            ? `Like EventSource: after the stream ends or drops, wait for the retry time (${formatDelay(DEFAULT_RETRY)} unless the server sets one), then reconnect with Last-Event-ID. Never after an HTTP error.`
                                            : 'Only for GET event streams, as EventSource does it.'}
                                    </p>
                                </div>
                            </div>
                        </div>
                    )}

                    {running && (
                        <p className="field-hint api-rt-note" style={{ marginTop: 0 }}>
                            <Info size={13} aria-hidden="true" />
                            <span>Changes here apply the next time you connect.</span>
                        </p>
                    )}
                </section>

                <div className="api-rt-column">
                    {joinOn && <JoinedText joined={joined} path={joinPath} pathError={joinPathError} onPathChange={changeJoinPath} />}
                    <MessageLog
                        title="Events"
                        noun="event"
                        entries={log.entries}
                        dropped={log.dropped}
                        announcement={log.announcement}
                        onClear={clearLog}
                        hiddenKinds={showComments ? undefined : COMMENTS}
                        toolbar={(
                            <>
                                <button type="button" className="btn btn-sm btn-ghost" aria-pressed={joinOn} onClick={toggleJoined}>
                                    <TextQuote size={14} aria-hidden="true" /> Joined text
                                </button>
                                <label htmlFor={commentsId} className="api-rt-inline-check">
                                    <input id={commentsId} type="checkbox" checked={showComments} onChange={e => setShowComments(e.target.checked)} />
                                    Show comments ({commentCount.toLocaleString()})
                                </label>
                            </>
                        )}
                        empty={(
                            <EmptyState icon={Radio} title="No events yet">
                                Connect to start receiving events or lines. Each one shows its type, id, data and the time it arrived.
                            </EmptyState>
                        )}
                    />
                </div>
            </div>
        </section>
    )
}
