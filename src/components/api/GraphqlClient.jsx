import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { BookOpen, Loader2, Play, Radio, Sparkles, Square } from 'lucide-react'
import EmptyState from '../ui/EmptyState'
import Field from '../ui/Field'
import SegmentedControl from '../ui/SegmentedControl'
import StatusBanner from '../ui/StatusBanner'
import { usePane } from '../../contexts/pane'
import { useLocalStorage } from '../../hooks/useLocalStorage'
import {
    GRAPHQL_WS_PROTOCOL, INTROSPECTION_QUERY, chooseOperation, connectionInitMessage, findOperations, graphqlBody, graphqlWsCloseText,
    insertField, jsonMemberText, offsetOf, operationLabel, readGraphqlResponse, readVariables, schemaFromIntrospection, subscribeMessage,
} from '../../utils/graphql'
import { getStatusText } from '../../utils/httpStatus'
import { isMacPlatform } from '../../utils/palette'
import { formatCode } from '../../utils/prettierFormat'
import {
    buildHeaders, describeCloseCode, displayUrl, headerNotes, isMixedContent, preflightHeaders, toHttpUrl, toWebSocketUrl, urlForStorage,
} from '../../utils/realtime'
import EnvironmentPicker from './EnvironmentPicker'
import GraphqlResponse from './GraphqlResponse'
import HeaderRows from './HeaderRows'
import MessageLog from './MessageLog'
import SchemaExplorer from './SchemaExplorer'
import { binaryEntry, eventEntry, systemEntry, textEntry, useMessageLog } from './useMessageLog'

const SEND_SHORTCUT = isMacPlatform ? '⌘ Enter' : 'Ctrl + Enter'
const SETUP_ERROR = /Failed to execute|Invalid (name|value)|is not a valid|includes credentials/i
const ACCEPT = 'application/graphql-response+json, application/json'
const QUERY_PLACEHOLDER = 'query GetUser($id: ID!) {\n  user(id: $id) {\n    name\n  }\n}'
const VARIABLES_PLACEHOLDER = '{\n  "id": "1"\n}'
const PAYLOAD_PLACEHOLDER = '{\n  "token": "{{token}}"\n}'
const SUBSCRIPTION_ID = '1'
const LIVE_PHASES = new Set(['connecting', 'initialising', 'subscribed', 'closing'])
const SUBSCRIPTION_STATUS = {
    connecting: { label: 'Connecting…', badge: 'badge-info' },
    initialising: { label: 'Waiting for connection_ack', badge: 'badge-info' },
    subscribed: { label: 'Subscribed', badge: 'badge-success' },
    closing: { label: 'Closing…', badge: 'badge-warning' },
}
// Timing, called from requests rather than during render
const now = () => performance.now()

// POSTs a GraphQL request and reads the whole response
async function postGraphql(prepared, body, signal) {
    const started = now()
    const res = await fetch(prepared.url, {
        method: 'POST',
        headers: prepared.headers,
        body,
        signal,
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'follow',
    })
    const buffer = await res.arrayBuffer()
    const time = now() - started
    const contentType = res.headers.get('content-type') || ''
    const text = new TextDecoder().decode(buffer)
    return {
        status: res.status,
        statusText: res.statusText || getStatusText(res.status),
        time,
        size: buffer.byteLength,
        contentType,
        headers: [...res.headers.entries()],
        text,
        ...readGraphqlResponse(text, contentType),
    }
}

// Why a request got no response
function failureOf(error, prepared) {
    if (error?.name === 'AbortError') return { kind: 'cancelled' }
    if (error instanceof TypeError && SETUP_ERROR.test(error.message)) return { kind: 'setup', message: error.message }
    return {
        kind: 'network',
        origin: window.location.origin,
        offline: navigator.onLine === false,
        mixed: isMixedContent(window.location.protocol, prepared.url),
        method: 'POST',
        preflight: preflightHeaders(prepared.sent),
    }
}

function ProblemBanner({ problem, envName, onUseSuggestion, onManageEnvs }) {
    switch (problem.kind) {
        case 'invalid-url':
            return (
                <StatusBanner
                    tone="danger"
                    title="Can’t send: the endpoint URL isn’t valid"
                    action={problem.suggestion && (
                        <button type="button" className="btn btn-sm btn-secondary" onClick={() => onUseSuggestion(problem.suggestion)}>
                            Use {problem.suggestion.split('://')[0]}://
                        </button>
                    )}
                >
                    {problem.message}
                </StatusBanner>
            )
        case 'unresolved':
            return (
                <StatusBanner tone="danger" title="Can’t send: the URL uses undefined variables" action={<button type="button" className="btn btn-sm btn-secondary" onClick={onManageEnvs}>Environments</button>}>
                    {problem.names.map(n => `{{${n}}}`).join(', ')} {problem.names.length === 1 ? 'isn’t' : 'aren’t'} defined in the “{envName}” environment.
                </StatusBanner>
            )
        case 'header':
            return <StatusBanner tone="danger" title="Can’t send: check the headers">{problem.message}</StatusBanner>
        case 'variables':
            return <StatusBanner tone="danger" title="Can’t send: check the variables">{problem.message}</StatusBanner>
        case 'payload':
            return <StatusBanner tone="danger" title="Can’t subscribe: check the connection payload">{problem.message}</StatusBanner>
        case 'refused':
            return <StatusBanner tone="danger" title="The browser refused to open the WebSocket">{problem.message}</StatusBanner>
        default:
            return <StatusBanner tone="danger" title="Can’t send this query">{problem.message}</StatusBanner>
    }
}

// A subscription's status, how it ended, and its messages
function SubscriptionView({ run, log }) {
    const closed = run.phase === 'closed'
    const status = closed
        ? run.byUser ? { label: 'Stopped', badge: '' }
            : run.completed ? { label: 'Complete', badge: '' }
                : run.acked ? { label: 'Closed', badge: 'badge-warning' } : { label: 'Couldn’t subscribe', badge: 'badge-danger' }
        : SUBSCRIPTION_STATUS[run.phase]
    const meaning = closed ? graphqlWsCloseText(run.code) : null
    return (
        <div className="api-rt-stack">
            <div className="api-rt-status" role="status">
                <span className={`badge ${status.badge}`}>
                    {!closed && run.phase !== 'subscribed' && <Loader2 size={12} className="spin" aria-hidden="true" />}
                    {status.label}
                </span>
                {closed && <>{' '}<span className="mono">{run.code} {meaning ? '' : describeCloseCode(run.code).name}</span></>}
                {closed && run.reason && <>{' '}<span className="api-rt-reason">“{run.reason}”</span></>}
            </div>
            {closed && meaning && <p className="field-hint" style={{ marginTop: 0 }}>{run.code}: {meaning}</p>}
            {closed && !run.acked && !run.byUser && (
                <StatusBanner tone="danger" title="Couldn’t subscribe">
                    <p>The connection ended before the server acknowledged it. Likely causes:</p>
                    <ul className="api-rt-causes">
                        <li><strong>No graphql-transport-ws server at this URL:</strong> the endpoint has to accept WebSocket connections with that subprotocol. Older servers speak subscriptions-transport-ws, which this tab doesn’t.</li>
                        <li><strong>The server refused the connection</strong>, for example for missing credentials: browsers can’t send headers with a WebSocket, so put them in the connection payload (Subscriptions tab).</li>
                        <li><strong>Mixed content, a blocked port, an extension or a proxy</strong> stopped the WebSocket. The browser’s developer console shows the exact reason.</li>
                    </ul>
                </StatusBanner>
            )}
            <MessageLog
                plain
                title="Subscription"
                noun="message"
                entries={log.entries}
                dropped={log.dropped}
                announcement={log.announcement}
                onClear={log.clear}
                directionFilter
                empty={(
                    <EmptyState icon={Radio} title="No messages yet">
                        The protocol messages and each result appear here as they arrive.
                    </EmptyState>
                )}
            />
        </div>
    )
}

/**
 * GraphQL client: queries and mutations POSTed as JSON { query, variables,
 * operationName }, with the operations found in the document to choose from,
 * validated variables, headers and {{variables}} from the environment.
 * Subscriptions run over a WebSocket with the graphql-transport-ws protocol.
 * Load schema runs the introspection query for the explorer, and Prettify
 * formats the query with Prettier (loaded on first use). Only the endpoint is
 * kept, in localStorage, with its secrets removed.
 */
export default function GraphqlClient({ hidden, envs, activeEnvId, onSelectEnv, onManageEnvs, resolveVars, onLiveChange }) {
    const { size } = usePane()
    const compact = size === 'sm'
    const urlId = useId()
    const queryId = useId()
    const variablesId = useId()
    const payloadId = useId()
    const operationId = useId()

    const [storedUrl, setStoredUrl] = useLocalStorage('api-graphql-url', '')
    const [url, setUrl] = useState(() => (typeof storedUrl === 'string' ? storedUrl : ''))
    const [query, setQuery] = useState('')
    const [variables, setVariables] = useState('')
    const [headers, setHeaders] = useState([])
    const [connectionPayload, setConnectionPayload] = useState('')
    const [chosen, setChosen] = useState(null)
    const [section, setSection] = useState('variables')
    const [view, setView] = useState('response')
    const [problem, setProblem] = useState(null)
    const [notes, setNotes] = useState([])
    const [run, setRun] = useState({ phase: 'idle' })
    const [schemaState, setSchemaState] = useState({ phase: 'idle' })
    const [formatting, setFormatting] = useState({ busy: false, error: null })
    const [said, setSaid] = useState('')
    const queryRef = useRef(null)
    const runAbortRef = useRef(null)
    const schemaAbortRef = useRef(null)
    const socketRef = useRef(null) // { ws, acked, completed, byUser } of a subscription
    const liveRef = useRef(onLiveChange)
    const log = useMessageLog()

    useEffect(() => {
        liveRef.current = onLiveChange
    })

    // Leaving the page cancels what is still loading and ends a subscription
    useEffect(() => () => {
        runAbortRef.current?.abort()
        schemaAbortRef.current?.abort()
        const session = socketRef.current
        socketRef.current = null
        if (session) {
            session.ws.onclose = null
            session.ws.close(1000)
        }
    }, [])

    const envName = envs.find(e => e.id === activeEnvId)?.name ?? ''
    const operations = useMemo(() => findOperations(query), [query])
    const namedOps = operations.filter(op => op.name)
    const selectedName = operations.length > 1
        ? (namedOps.some(op => op.name === chosen) ? chosen : namedOps[0]?.name ?? null)
        : null
    const loading = run.phase === 'loading'
    const subscribed = run.kind === 'subscription' && LIVE_PHASES.has(run.phase)

    // URL and headers as they'll be sent, or the problem that stops it
    const prepare = () => {
        const urlVars = new Set()
        const target = toHttpUrl(resolveVars(url.trim(), urlVars))
        if (urlVars.size) return { problem: { kind: 'unresolved', names: [...urlVars] } }
        if (target.error) return { problem: { kind: 'invalid-url', message: target.error, suggestion: target.suggestion } }
        const built = buildHeaders(headers, resolveVars)
        if (built.error) return { problem: { kind: 'header', message: built.error } }
        const sent = [...built.list]
        if (!built.headers.has('content-type')) {
            built.headers.set('Content-Type', 'application/json')
            sent.push({ key: 'Content-Type', value: 'application/json' })
        }
        if (!built.headers.has('accept')) built.headers.set('Accept', ACCEPT)
        return { url: target.url, headers: built.headers, sent, built }
    }

    // A subscription: connection_init, then subscribe once acknowledged, then
    // next / error messages until complete (graphql-transport-ws)
    const subscribe = (body, unresolved) => {
        const urlVars = new Set()
        const target = toWebSocketUrl(resolveVars(url.trim(), urlVars))
        if (urlVars.size) return setProblem({ kind: 'unresolved', names: [...urlVars] })
        if (target.error) return setProblem({ kind: 'invalid-url', message: target.error, suggestion: target.suggestion })
        const payloadVars = new Set()
        const init = connectionInitMessage(resolveVars(connectionPayload, payloadVars))
        if (init.error) return setProblem({ kind: 'payload', message: init.error })

        let ws
        try {
            ws = new WebSocket(target.url, GRAPHQL_WS_PROTOCOL)
        } catch (error) {
            return setProblem({ kind: 'refused', message: error?.message || String(error) })
        }
        ws.binaryType = 'arraybuffer'
        const session = { ws, acked: false, completed: false, byUser: false }
        socketRef.current = session
        const nextNotes = []
        if (headers.some(h => h.key.trim())) nextNotes.push('The headers weren’t sent: browsers can’t add headers to a WebSocket. Servers usually read credentials from the connection payload (Subscriptions tab).')
        const undefinedVars = [...new Set([...unresolved, ...payloadVars])]
        if (undefinedVars.length) nextNotes.push(`Sent with undefined variables left as written: ${undefinedVars.map(n => `{{${n}}}`).join(', ')}.`)
        setProblem(null)
        setNotes(nextNotes)
        setStoredUrl(urlForStorage(url))
        setView('response')
        setRun({ kind: 'subscription', phase: 'connecting' })
        liveRef.current?.(true)
        log.push(systemEntry(`Connecting to ${displayUrl(target.url)} with the ${GRAPHQL_WS_PROTOCOL} subprotocol`))

        const sendText = (text) => {
            ws.send(text)
            log.push(textEntry('out', text))
        }
        ws.onopen = () => {
            if (socketRef.current !== session) return
            sendText(init.text)
            setRun(r => ({ ...r, phase: 'initialising' }))
        }
        ws.onmessage = (event) => {
            if (socketRef.current !== session) return
            if (typeof event.data !== 'string') {
                log.push(binaryEntry('in', event.data))
                log.push(systemEntry('graphql-transport-ws messages are text, so this binary one was ignored', 'warning'))
                return
            }
            const raw = event.data
            let message = null
            try {
                message = JSON.parse(raw)
            } catch {
                // reported below
            }
            switch (message?.type) {
                case 'connection_ack':
                    session.acked = true
                    log.push(textEntry('in', raw))
                    sendText(subscribeMessage(SUBSCRIPTION_ID, body))
                    setRun(r => ({ ...r, phase: 'subscribed' }))
                    break
                case 'ping':
                    log.push(textEntry('in', raw))
                    sendText('{"type":"pong"}')
                    break
                case 'pong':
                    log.push(textEntry('in', raw))
                    break
                case 'next':
                case 'error':
                    log.push(eventEntry({ type: message.type, data: jsonMemberText(raw, 'payload') ?? 'null', lastEventId: '' }))
                    break
                case 'complete':
                    session.completed = true
                    log.push(textEntry('in', raw))
                    log.push(systemEntry('The server completed the subscription'))
                    ws.close(1000)
                    break
                default:
                    log.push(textEntry('in', raw))
                    log.push(systemEntry('That isn’t a graphql-transport-ws message', 'warning'))
            }
        }
        ws.onclose = (event) => {
            if (socketRef.current !== session) return
            socketRef.current = null
            liveRef.current?.(false)
            const { acked, completed, byUser } = session
            const name = graphqlWsCloseText(event.code) ? '' : ` ${describeCloseCode(event.code).name}`
            log.push(systemEntry(`Closed with ${event.code}${name}${event.reason ? `: “${event.reason}”` : ''}`, !acked && !byUser ? 'danger' : 'info'))
            setRun({ kind: 'subscription', phase: 'closed', code: event.code, reason: event.reason, acked, completed, byUser })
        }
    }

    const stopSubscription = () => {
        const session = socketRef.current
        if (!session) return
        session.byUser = true
        const { ws } = session
        if (ws.readyState === WebSocket.OPEN) {
            if (session.acked && !session.completed) {
                const text = `{"id":"${SUBSCRIPTION_ID}","type":"complete"}`
                ws.send(text)
                log.push(textEntry('out', text))
            }
            ws.close(1000)
        } else {
            ws.close()
        }
        setRun(r => ({ ...r, phase: 'closing' }))
    }

    const send = async () => {
        if (loading || subscribed) return
        if (!query.trim()) return setProblem({ kind: 'query', message: 'Write a query first, such as { __typename }.' })
        const choice = chooseOperation(operations, selectedName)
        if (choice.error) return setProblem({ kind: 'operation', message: choice.error })
        const textVars = new Set()
        const filledQuery = resolveVars(query, textVars)
        const vars = readVariables(resolveVars(variables, textVars))
        if (vars.error) return setProblem({ kind: 'variables', message: vars.error })
        const body = graphqlBody(filledQuery, vars.json, choice.operationName)
        if (choice.operation.type === 'subscription') return subscribe(body, [...textVars])

        const prepared = prepare()
        if (prepared.problem) return setProblem(prepared.problem)
        setProblem(null)
        setNotes(headerNotes({ dropped: prepared.built.dropped, unresolved: [...new Set([...prepared.built.unresolved, ...textVars])] }))
        setStoredUrl(urlForStorage(url))
        setView('response')
        const controller = new AbortController()
        runAbortRef.current?.abort()
        runAbortRef.current = controller
        setRun({ phase: 'loading' })
        try {
            const response = await postGraphql(prepared, body, controller.signal)
            if (runAbortRef.current === controller) setRun({ phase: 'done', response })
        } catch (error) {
            if (runAbortRef.current === controller) setRun({ phase: 'failed', failure: failureOf(error, prepared) })
        } finally {
            if (runAbortRef.current === controller) runAbortRef.current = null
        }
    }

    const cancel = () => runAbortRef.current?.abort()

    const loadSchema = async () => {
        setView('schema')
        const prepared = prepare()
        if (prepared.problem) return setProblem(prepared.problem)
        setProblem(null)
        setStoredUrl(urlForStorage(url))
        const controller = new AbortController()
        schemaAbortRef.current?.abort()
        schemaAbortRef.current = controller
        setSchemaState({ phase: 'loading' })
        try {
            const response = await postGraphql(prepared, graphqlBody(INTROSPECTION_QUERY, 'null', 'IntrospectionQuery'), controller.signal)
            if (schemaAbortRef.current !== controller) return
            if (!response.json) {
                setSchemaState({ phase: 'failed', message: `The server answered ${response.status} ${response.statusText}`.trim() + `, without a JSON object${response.contentType ? ` (${response.contentType})` : ''}.` })
                return
            }
            const result = schemaFromIntrospection(response.json)
            if (result.error) {
                setSchemaState({
                    phase: 'failed',
                    message: response.errors.length ? 'The server answered the introspection query with errors, so it may not allow introspection:' : result.error,
                    errors: response.errors,
                })
                return
            }
            setSchemaState({ phase: 'done', schema: result.schema, typesByName: new Map(result.schema.types.map(t => [t.name, t])) })
        } catch (error) {
            if (schemaAbortRef.current !== controller) return
            const failure = failureOf(error, prepared)
            setSchemaState(failure.kind === 'network'
                ? { phase: 'failed', failure }
                : { phase: 'failed', message: failure.kind === 'cancelled' ? 'Loading the schema was cancelled.' : failure.message })
        } finally {
            if (schemaAbortRef.current === controller) schemaAbortRef.current = null
        }
    }

    // Inserts at the caret and keeps the caret after the insertion, without
    // taking focus from the explorer, so several fields can be added in a row
    const insert = (field, parentName) => {
        if (schemaState.phase !== 'done') return
        const editor = queryRef.current
        const start = editor ? editor.selectionStart : query.length
        const end = editor ? editor.selectionEnd : query.length
        const result = insertField(query, start, end, field, parentName, schemaState.schema, schemaState.typesByName)
        setQuery(result.text)
        setFormatting({ busy: false, error: null })
        setSaid(prev => (prev === `Added ${field.name} to the query.` ? `Added ${field.name} to the query again.` : `Added ${field.name} to the query.`))
        requestAnimationFrame(() => queryRef.current?.setSelectionRange(result.selection[0], result.selection[1]))
    }

    const goTo = (line, column) => {
        const editor = queryRef.current
        if (!editor) return
        const offset = offsetOf(query, line, column)
        editor.focus()
        editor.setSelectionRange(offset, offset)
    }

    const prettify = async () => {
        if (!query.trim() || formatting.busy) return
        setFormatting({ busy: true, error: null })
        const source = query
        const result = await formatCode(source, 'graphql')
        if (result.error) {
            setFormatting({ busy: false, error: result.error })
            return
        }
        // Keep edits made while Prettier was loading
        setQuery(current => (current === source ? result.output.replace(/\n$/, '') : current))
        setFormatting({ busy: false, error: null })
    }

    // ------------------------------------------------------ derived UI ---
    const missingVars = useMemo(() => {
        const names = new Set()
        resolveVars(url, names)
        headers.forEach(h => {
            resolveVars(h.key, names)
            resolveVars(h.value, names)
        })
        resolveVars(query, names)
        resolveVars(variables, names)
        resolveVars(connectionPayload, names)
        return [...names]
    }, [url, headers, query, variables, connectionPayload, resolveVars])
    const variablesError = useMemo(() => {
        const filled = resolveVars(variables)
        // Undefined {{variables}} can't be checked
        return filled.includes('{{') ? null : readVariables(filled).error ?? null
    }, [variables, resolveVars])
    const payloadError = useMemo(() => {
        const filled = resolveVars(connectionPayload)
        return filled.includes('{{') ? null : connectionInitMessage(filled).error ?? null
    }, [connectionPayload, resolveVars])
    const preview = useMemo(() => toHttpUrl(resolveVars(url.trim())), [url, resolveVars])
    const mixedWarning = Boolean(preview.url) && isMixedContent(window.location.protocol, preview.url)
    const headerCount = headers.filter(h => h.key.trim()).length
    const formatError = formatting.error
        ? formatting.error.kind === 'load'
            ? formatting.error.message
            : `Can’t prettify: ${formatting.error.message}${formatting.error.line ? ` (line ${formatting.error.line}, column ${formatting.error.column})` : ''}.`
        : null
    const setDot = <><span aria-hidden="true" className="api-rt-dot" /><span className="sr-only">(set)</span></>

    const onPanelKeyDown = (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.target.closest?.('[role="dialog"]')) {
            event.preventDefault()
            send()
        }
    }

    return (
        <section className="api-rt-panel" aria-label="GraphQL client" hidden={hidden} onKeyDown={onPanelKeyDown}>
            <form
                className="card card-compact api-rt-stack"
                aria-label="GraphQL request"
                onSubmit={event => {
                    event.preventDefault()
                    send()
                }}
            >
                <div className="api-rt-line">
                    <label htmlFor={urlId} className="sr-only">GraphQL endpoint</label>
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
                        readOnly={subscribed}
                        placeholder="https://example.com/graphql or {{graphql_url}}"
                        spellCheck={false}
                        autoComplete="off"
                    />
                    {/* Separate keys, so a Cancel or Stop click can't turn into a submit */}
                    {loading ? (
                        <button key="cancel" type="button" className="btn btn-danger" onClick={cancel} style={{ flex: compact ? '1 1 100%' : '0 0 auto' }}>
                            <Square size={16} aria-hidden="true" /> Cancel
                        </button>
                    ) : subscribed ? (
                        <button key="stop" type="button" className="btn btn-danger" onClick={stopSubscription} disabled={run.phase === 'closing'} style={{ flex: compact ? '1 1 100%' : '0 0 auto' }}>
                            <Square size={16} aria-hidden="true" /> Stop
                        </button>
                    ) : (
                        <button key="run" type="submit" className="btn btn-primary" title={`Run (${SEND_SHORTCUT})`} style={{ flex: compact ? '1 1 100%' : '0 0 auto' }}>
                            <Play size={16} aria-hidden="true" /> Run
                        </button>
                    )}
                </div>

                <div className="api-rt-line api-rt-spread">
                    <EnvironmentPicker envs={envs} activeId={activeEnvId} onSelect={onSelectEnv} onManage={onManageEnvs} compact={compact} />
                    <div className="api-rt-line" style={{ gap: 'var(--space-xs)' }}>
                        <button type="button" className="btn btn-sm btn-ghost" onClick={loadSchema} disabled={schemaState.phase === 'loading'}>
                            {schemaState.phase === 'loading' ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <BookOpen size={14} aria-hidden="true" />} Load schema
                        </button>
                        <button type="button" className="btn btn-sm btn-ghost" onClick={prettify} disabled={!query.trim() || formatting.busy}>
                            {formatting.busy ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <Sparkles size={14} aria-hidden="true" />} Prettify
                        </button>
                    </div>
                </div>

                {problem && (
                    <ProblemBanner
                        problem={problem}
                        envName={envName}
                        onUseSuggestion={value => {
                            setUrl(value)
                            setProblem(null)
                        }}
                        onManageEnvs={onManageEnvs}
                    />
                )}
                {notes.length > 0 && run.phase !== 'idle' && (
                    <StatusBanner tone="warning" title={notes.length === 1 ? 'Note' : 'Notes'}>
                        <ul className="api-rt-causes">{notes.map(n => <li key={n}>{n}</li>)}</ul>
                    </StatusBanner>
                )}
                {missingVars.length > 0 && !problem && (
                    <StatusBanner tone="warning" title="Undefined variables" action={<button type="button" className="btn btn-sm btn-secondary" onClick={onManageEnvs}>Environments</button>}>
                        {missingVars.map(n => `{{${n}}}`).join(', ')} {missingVars.length === 1 ? 'isn’t' : 'aren’t'} set in “{envName}”.
                    </StatusBanner>
                )}
                {mixedWarning && !problem && (
                    <StatusBanner tone="warning" title="This http:// request will probably be blocked">
                        The page is served over https://, and browsers block plain http:// requests from it (mixed content). Use https:// if the server supports it.
                    </StatusBanner>
                )}
            </form>

            <div className="split-pane">
                <section className="card card-compact api-rt-stack" aria-label="Query, variables and headers">
                    {operations.length > 1 && (
                        <Field label="Operation" hint="The document has several operations: this one runs.">
                            <select id={operationId} value={selectedName ?? ''} onChange={e => setChosen(e.target.value)} className="api-rt-compact-input">
                                {operations.map((op, i) => (
                                    <option key={`${op.start}-${i}`} value={op.name ?? ''} disabled={!op.name}>{operationLabel(op)}</option>
                                ))}
                            </select>
                        </Field>
                    )}
                    <Field
                        label="Query"
                        error={formatError}
                        hint={`Queries, mutations and subscriptions; {{variables}} are filled in. ${SEND_SHORTCUT} runs it.`}
                    >
                        <textarea
                            id={queryId}
                            ref={queryRef}
                            value={query}
                            onChange={e => {
                                setQuery(e.target.value)
                                if (formatting.error) setFormatting({ busy: false, error: null })
                                if (problem?.kind === 'query' || problem?.kind === 'operation') setProblem(null)
                            }}
                            placeholder={QUERY_PLACEHOLDER}
                            spellCheck={false}
                            rows={14}
                            style={{ fontSize: '0.85rem' }}
                        />
                    </Field>
                    <span className="sr-only" aria-live="polite">{said}</span>

                    <SegmentedControl
                        ariaLabel="GraphQL request"
                        size="sm"
                        value={section}
                        onChange={setSection}
                        options={[
                            { value: 'variables', label: <>Variables{variables.trim() !== '' && setDot}</> },
                            { value: 'headers', label: `Headers${headerCount ? ` (${headerCount})` : ''}` },
                            { value: 'subscription', label: <>Subscriptions{connectionPayload.trim() !== '' && setDot}</> },
                        ]}
                    />
                    {section === 'variables' && (
                        <Field
                            label="Variables (JSON)"
                            error={variablesError}
                            hint="A JSON object, such as {&quot;id&quot;: &quot;1&quot;}, sent as written. {{variables}} from the environment are filled in first."
                        >
                            <textarea
                                id={variablesId}
                                value={variables}
                                onChange={e => {
                                    setVariables(e.target.value)
                                    if (problem?.kind === 'variables') setProblem(null)
                                }}
                                placeholder={VARIABLES_PLACEHOLDER}
                                spellCheck={false}
                                rows={6}
                                style={{ fontSize: '0.85rem' }}
                            />
                        </Field>
                    )}
                    {section === 'headers' && (
                        <>
                            <HeaderRows rows={headers} onChange={setHeaders} />
                            <p className="field-hint" style={{ marginTop: 0 }}>
                                Content-Type: application/json and Accept: application/graphql-response+json are added unless you set them. Values can use {'{{variables}}'}.
                                A cross-origin server answers a CORS preflight first, because of the JSON Content-Type.
                            </p>
                        </>
                    )}
                    {section === 'subscription' && (
                        <>
                            <Field
                                label="Connection payload (JSON, optional)"
                                error={payloadError}
                                hint="Sent in connection_init when a subscription starts. Browsers can’t send headers with a WebSocket, so servers usually read credentials here."
                            >
                                <textarea
                                    id={payloadId}
                                    value={connectionPayload}
                                    onChange={e => {
                                        setConnectionPayload(e.target.value)
                                        if (problem?.kind === 'payload') setProblem(null)
                                    }}
                                    placeholder={PAYLOAD_PLACEHOLDER}
                                    spellCheck={false}
                                    rows={5}
                                    style={{ fontSize: '0.85rem' }}
                                />
                            </Field>
                            <p className="field-hint" style={{ marginTop: 0 }}>
                                Subscriptions run over a WebSocket at the same URL (https:// becomes wss://) with the graphql-transport-ws protocol:
                                connection_init, then subscribe, then a next message for each result until complete. Stop ends it.
                            </p>
                        </>
                    )}
                </section>

                <section className="card card-compact api-rt-stack" aria-label="Response and schema">
                    <SegmentedControl
                        ariaLabel="Show"
                        size="sm"
                        value={view}
                        onChange={setView}
                        options={[
                            { value: 'response', label: 'Response' },
                            { value: 'schema', label: schemaState.phase === 'done' ? `Schema (${schemaState.schema.types.length})` : 'Schema' },
                        ]}
                    />
                    {view === 'response' && (run.kind === 'subscription'
                        ? <SubscriptionView run={run} log={log} />
                        : <GraphqlResponse run={run} onGoTo={goTo} onCancel={cancel} />)}
                    {view === 'schema' && <SchemaExplorer state={schemaState} onInsert={insert} />}
                </section>
            </div>
        </section>
    )
}
