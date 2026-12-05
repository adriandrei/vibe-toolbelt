import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
    Check, Code2, Copy, Database, Download, Eraser, FileUp, KeyRound, Loader2, Pencil, Play, RotateCcw, Sparkles,
    Square, Table2, TableProperties, Trash2, X,
} from 'lucide-react'
import ToolHeader from '../components/ui/ToolHeader'
import FileDropZone from '../components/ui/FileDropZone'
import StatusBanner from '../components/ui/StatusBanner'
import EmptyState from '../components/ui/EmptyState'
import Modal from '../components/ui/Modal'
import CopyButton from '../components/ui/CopyButton'
import ShareButton from '../components/ui/ShareButton'
import { useToast } from '../components/ToastProvider'
import { useLocalStorage } from '../hooks/useLocalStorage'
import { useSmartInput } from '../hooks/useSmartInput'
import { useIncomingFiles } from '../hooks/useIncomingFiles'
import { useSharedState } from '../hooks/useSharedState'
import { useLeaveGuard } from '../hooks/useLeaveGuard'
import { useRegisterAIContext } from '../hooks/useRegisterAIContext'
import { createWorkerClient } from '../utils/workerClient'
import { copyText } from '../utils/clipboard'
import { downloadBlob, formatBytes, splitFilename } from '../utils/download'
import { isMacPlatform } from '../utils/palette'
import { EXPORT_FORMATS, formatResult, valueText } from '../utils/sqlExport'
import { identForQuery, validateTableName } from '../utils/sqlNames'
import { MAX_SAVED_QUERY, lineOfOffset, sampleQueries, skipTrivia, validQuery } from '../utils/sqlQuery'
import './SqlPlayground.css'

// localStorage: the query text only, never data
const QUERY_KEY = 'sql-query'
const CELL_CHARS = 200 // longer values are cut short in the table
const PAGE_ROWS = 1000
const ACCEPT = '.csv,.tsv,.tab,.psv,.txt,.json,.jsonl,.ndjson,.geojson,.sqlite,.sqlite3,.db,.db3,.s3db,.sl3'
const RUN_SHORTCUT = isMacPlatform ? '⌘ Enter' : 'Ctrl + Enter'

const DELIMITER_OPTIONS = [
    { value: 'auto', label: 'Detect' },
    { value: ',', label: 'Comma' },
    { value: ';', label: 'Semicolon' },
    { value: '\t', label: 'Tab' },
    { value: '|', label: 'Pipe' },
]
const HEADER_OPTIONS = [
    { value: 'auto', label: 'Detect' },
    { value: 'yes', label: 'First row' },
    { value: 'no', label: 'None' },
]
const DELIMITER_WORDS = { ',': 'comma-separated', '\t': 'tab-separated', ';': 'semicolon-separated', '|': 'pipe-separated' }
const NUMERIC_TYPE = /^(?:INTEGER|REAL)(?:\/(?:INTEGER|REAL))*$/

const SAMPLE_CUSTOMERS = `id,name,city,signup_date
1,Ada Lovelace,London,2024-01-15
2,Alan Turing,Manchester,2024-02-03
3,Grace Hopper,New York,2024-02-20
4,Katherine Johnson,Hampton,2024-03-08
5,Linus Torvalds,Helsinki,2024-03-21
6,Margaret Hamilton,Boston,2024-04-02
`
const SAMPLE_ORDERS = JSON.stringify([
    { id: 101, customer_id: 1, total: 42.5, items: ['notebook', 'pen'], shipping: { city: 'London', express: true } },
    { id: 102, customer_id: 3, total: 18, items: ['compiler manual'], shipping: { city: 'New York', express: false } },
    { id: 103, customer_id: 1, total: 7.25, items: ['ink'], shipping: { city: 'London', express: false } },
    { id: 104, customer_id: 2, total: 120, items: ['enigma kit', 'paper', 'pencils'], shipping: { city: 'Manchester', express: true } },
    { id: 105, customer_id: 5, total: 64.9, items: ['keyboard'], shipping: { city: 'Helsinki', express: false } },
    { id: 106, customer_id: 3, total: 33.3, items: ['tape', 'bug jar'] },
], null, 2)
const SAMPLE_QUERY = `-- Customers by money spent
SELECT c.name, COUNT(o.id) AS orders, ROUND(SUM(o.total), 2) AS spent
FROM customers AS c
LEFT JOIN orders AS o ON o.customer_id = c.id
GROUP BY c.id
ORDER BY spent DESC;
`

const plural = (n, word, many = `${word}s`) => `${Number(n).toLocaleString()} ${n === 1 ? word : many}`

// Milliseconds on a monotonic clock (only read in event handlers and timers)
const clock = () => performance.now()

function formatMs(ms) {
    if (!Number.isFinite(ms)) return ''
    if (ms < 1) return 'under 1 ms'
    if (ms < 1000) return `${Math.round(ms)} ms`
    return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
}

const qualified = (table) => (table.schema === 'main' ? table.name : `${table.schema}.${table.name}`)
const forQuery = (table) => (table.schema === 'main' ? identForQuery(table.name) : `${identForQuery(table.schema)}.${identForQuery(table.name)}`)
const isCut = (value) => value !== null && typeof value === 'object' && !(value instanceof Uint8Array)

// ------------------------------------------------------------- the engine ---

/**
 * The database worker. Requests wait until it's open; when it's stopped
 * (Stop, or it crashed), the next request starts a new one with the last
 * snapshot of the database, so the tables come back.
 */
function useSqlEngine() {
    const [client] = useState(() => createWorkerClient(() => new Worker(new URL('../workers/sql.worker.js', import.meta.url), { type: 'module' })))
    const snapshotRef = useRef(null)
    const readyRef = useRef(null)
    const [engine, setEngine] = useState({ status: 'loading', version: '', error: '' })
    const [schema, setSchema] = useState([])

    const ensureOpen = () => {
        if (readyRef.current) return readyRef.current
        const promise = client.request('open', { bytes: snapshotRef.current })
        readyRef.current = promise
        promise.then(
            (result) => {
                if (readyRef.current !== promise) return
                setEngine({ status: 'ready', version: result.version, error: '' })
                setSchema(result.schema)
            },
            (error) => {
                if (readyRef.current === promise) readyRef.current = null
                if (!error?.cancelled) setEngine({ status: 'error', version: '', error: error?.message || 'SQLite couldn’t be started.' })
            },
        )
        return promise
    }

    const call = async (type, payload, options) => {
        await ensureOpen()
        try {
            return await client.request(type, payload, options)
        } catch (error) {
            if (error?.cancelled || error?.workerFailed) readyRef.current = null
            throw error
        }
    }

    // Stops whatever runs: the worker is replaced and the last snapshot restored
    const stop = () => {
        client.cancel()
        readyRef.current = null
        return ensureOpen()
    }

    const retry = () => {
        client.terminate()
        readyRef.current = null
        setEngine({ status: 'loading', version: '', error: '' })
        ensureOpen().catch(() => {})
    }

    // A result that changed the database brings the new snapshot (null while a transaction is open)
    const keep = (result) => {
        if (result?.snapshot) snapshotRef.current = result.snapshot
    }

    const restore = async (bytes) => {
        const result = await call('open', { bytes })
        snapshotRef.current = bytes
        setSchema(result.schema)
        return result
    }

    useEffect(() => {
        ensureOpen().catch(() => {})
        return () => {
            client.terminate()
            readyRef.current = null
        }
        // Once per mount: the client lives as long as the page
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [client])

    return { engine, schema, setSchema, call, stop, retry, keep, restore, snapshotRef }
}

// ---------------------------------------------------------------- results ---

function Cell({ value, onExpand }) {
    if (value === null || value === undefined) return <span className="sqlp-null">NULL</span>
    if (value instanceof Uint8Array || value?.kind === 'blob') {
        const size = value instanceof Uint8Array ? value.length : value.size
        return (
            <button type="button" className="sqlp-cell-btn" onClick={onExpand} aria-label={`BLOB · ${formatBytes(size)}, show it as hex`}>
                BLOB · {formatBytes(size)}
            </button>
        )
    }
    const cut = isCut(value)
    const text = cut ? value.head : typeof value === 'string' ? value : String(value)
    const length = cut ? value.length : text.length
    if (!cut && text.length <= CELL_CHARS) return text
    return (
        <>
            {text.slice(0, CELL_CHARS)}
            <button type="button" className="sqlp-cell-btn sqlp-cell-more" onClick={onExpand} aria-label={`Show the whole value (${length.toLocaleString()} characters)`}>
                …
            </button>
        </>
    )
}

function ResultBlock({ statement, title, busy, onShowMore, onExpand, onExport }) {
    const titleId = useId()
    const formatId = useId()
    const [format, setFormat] = useState('csv')
    const shown = statement.rows.length
    const more = Math.min(PAGE_ROWS, statement.kept - shown)
    // Numbers line up on the right in columns that hold only numbers (and NULLs)
    const numeric = statement.types.map((type) => NUMERIC_TYPE.test(type))
    const meta = [
        statement.total === shown ? plural(statement.total, 'row') : `${shown.toLocaleString()} of ${plural(statement.total, 'row')}`,
        formatMs(statement.ms),
    ].join(' · ')

    return (
        <section className="sqlp-result" aria-labelledby={titleId}>
            <div className="sqlp-result-head">
                <div className="sqlp-result-heading">
                    <h3 id={titleId} className="sqlp-result-title">{title}</h3>
                    <span className="sqlp-result-meta">{meta}</span>
                </div>
                <div className="sqlp-result-tools">
                    <label htmlFor={formatId} className="sr-only">Export format for {title.toLowerCase()}</label>
                    <select id={formatId} className="sqlp-select" value={format} onChange={(e) => setFormat(e.target.value)}>
                        {Object.entries(EXPORT_FORMATS).map(([value, spec]) => <option key={value} value={value}>{spec.label}</option>)}
                    </select>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => onExport(statement, format, 'copy')} disabled={busy}>
                        <Copy size={14} aria-hidden="true" /> Copy
                    </button>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => onExport(statement, format, 'download')} disabled={busy}>
                        <Download size={14} aria-hidden="true" /> Download
                    </button>
                </div>
            </div>
            <code className="sqlp-result-sql">{statement.label}</code>
            <div className="sqlp-table-wrap" tabIndex={0} role="region" aria-label={`${title}: rows`}>
                <table className="sqlp-table">
                    <thead>
                        <tr>
                            <th scope="col" className="sqlp-rownum"><span aria-hidden="true">#</span><span className="sr-only">Row</span></th>
                            {statement.columns.map((column, i) => (
                                <th key={i} scope="col" className={numeric[i] ? 'is-num' : undefined}>
                                    <span className="sqlp-col-name">{column || <span className="sqlp-dim">(no name)</span>}</span>
                                    {statement.types[i] && <span className="sqlp-col-type">{statement.types[i]}</span>}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {statement.rows.map((row, r) => (
                            <tr key={r}>
                                <th scope="row" className="sqlp-rownum">{(r + 1).toLocaleString()}</th>
                                {row.map((value, c) => (
                                    <td key={c} className={numeric[c] ? 'is-num' : undefined}>
                                        <Cell value={value} onExpand={() => onExpand(statement, r, c, value)} />
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {statement.total === 0 && <p className="sqlp-note">No rows.</p>}
            {shown < statement.total && (
                <div className="sqlp-more">
                    {more > 0 ? (
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => onShowMore(statement.index)} disabled={busy}>
                            Show {more.toLocaleString()} more
                        </button>
                    ) : (
                        <span className="sqlp-note">
                            The first {statement.kept.toLocaleString()} rows can be browsed here. Copy and Download include all {statement.total.toLocaleString()}.
                        </span>
                    )}
                </div>
            )}
        </section>
    )
}

// ----------------------------------------------------------------- tables ---

function TableItem({ table, open, busy, renaming, onRenameStart, onRenameChange, onRenameCommit, onRenameCancel, onDrop, onInsert }) {
    const inputId = useId()
    const isRenaming = renaming && renaming.schema === table.schema && renaming.name === table.name
    const name = qualified(table)
    const kind = table.type === 'view' ? 'view' : table.type === 'virtual' ? 'virtual table' : 'table'
    return (
        <li className="sqlp-table-item">
            {isRenaming ? (
                <form className="sqlp-rename" onSubmit={onRenameCommit}>
                    <label htmlFor={inputId} className="sr-only">New name for {name}</label>
                    <input
                        id={inputId}
                        value={renaming.value}
                        onChange={(e) => onRenameChange(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                                e.preventDefault()
                                onRenameCancel()
                            }
                        }}
                        aria-invalid={renaming.error ? true : undefined}
                        aria-describedby={renaming.error ? `${inputId}-error` : undefined}
                        spellCheck={false}
                        autoComplete="off"
                        // Focus moves here when renaming starts
                        autoFocus
                    />
                    <button type="submit" className="icon-btn icon-btn-sm" aria-label={`Save the new name for ${name}`} title="Save" disabled={busy}>
                        <Check size={14} aria-hidden="true" />
                    </button>
                    <button type="button" className="icon-btn icon-btn-sm" aria-label="Cancel renaming" title="Cancel" onClick={onRenameCancel}>
                        <X size={14} aria-hidden="true" />
                    </button>
                    {renaming.error && <div id={`${inputId}-error`} className="field-error sqlp-rename-error">{renaming.error}</div>}
                </form>
            ) : (
                <div className="sqlp-table-head">
                    <button type="button" className="sqlp-name" onClick={() => onInsert(forQuery(table))} aria-label={`Insert ${name} into the query`} title="Insert into the query">
                        {table.type === 'view' ? <TableProperties size={14} aria-hidden="true" /> : <Table2 size={14} aria-hidden="true" />}
                        <span className="sqlp-name-text">{name}</span>
                    </button>
                    <span className="sqlp-count">
                        {table.rows !== null ? plural(table.rows, 'row') : kind}
                    </span>
                    {table.type === 'table' && (
                        <button type="button" className="icon-btn icon-btn-sm" onClick={() => onRenameStart(table)} aria-label={`Rename ${name}`} title="Rename" disabled={busy}>
                            <Pencil size={14} aria-hidden="true" />
                        </button>
                    )}
                    <button type="button" className="icon-btn icon-btn-sm" onClick={() => onDrop(table)} aria-label={`Drop ${kind} ${name}`} title={`Drop ${kind}`} disabled={busy}>
                        <Trash2 size={14} aria-hidden="true" />
                    </button>
                </div>
            )}
            {table.error ? (
                <p className="sqlp-table-error">{table.error}</p>
            ) : (
                <details className="sqlp-columns" open={open}>
                    <summary>{plural(table.columns.length, 'column')}</summary>
                    <ul>
                        {table.columns.map((column) => (
                            <li key={column.name}>
                                <button type="button" className="sqlp-col" onClick={() => onInsert(identForQuery(column.name))} aria-label={`Insert ${column.name} into the query`} title="Insert into the query">
                                    {column.name}
                                </button>
                                {column.pk && <KeyRound size={12} className="sqlp-pk" aria-label="primary key" role="img" />}
                                <span className="sqlp-type">
                                    {[column.type, column.json && 'JSON', column.generated && 'generated'].filter(Boolean).join(' · ')}
                                </span>
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </li>
    )
}

function importSummary(result, label) {
    const lines = []
    let tone = 'success'
    let title
    if (result.format === 'sqlite') {
        const counts = `${plural(result.tables.length, 'table')}${result.views.length ? ` and ${plural(result.views.length, 'view')}` : ''}`
        const names = [...result.tables, ...result.views]
        if (result.mode === 'opened') {
            title = `Opened “${label}”`
            lines.push(names.length ? `${counts}: ${names.join(', ')}.` : 'It has no tables yet.')
        } else {
            title = `Added ${counts} from “${label}”`
            if (names.length) lines.push(`${names.join(', ')}.`)
            for (const r of result.renamed) lines.push(`${r.from} is called ${r.to} here, because that name was taken.`)
            if (result.skipped.length) {
                tone = 'warning'
                lines.push(`Not copied: ${result.skipped.join('; ')}.`)
            }
        }
    } else {
        title = `Loaded “${label}” as ${result.table}`
        const shape = result.format === 'csv'
            ? `${DELIMITER_WORDS[result.delimiter] || 'delimited'}, ${result.header ? 'with a header row' : 'no header row'}`
            : result.format === 'jsonl' ? 'JSON Lines' : 'JSON'
        lines.push(`${plural(result.rows, 'row')} and ${plural(result.columns.length, 'column')} (${shape}).`)
        if (result.notes.length) {
            tone = 'warning'
            lines.push(...result.notes)
        }
        if (result.format === 'csv') lines.push('Wrong delimiter or header? Change them under “Paste data and options”, then load the file again.')
    }
    return { tone, title, lines }
}

// ------------------------------------------------------------------- page ---

export default function SqlPlayground() {
    const toast = useToast()
    const editorId = useId()
    const editorHintId = useId()
    const tablesTitleId = useId()
    const resultsTitleId = useId()
    const pasteId = useId()
    const pasteNameId = useId()
    const delimiterId = useId()
    const headerId = useId()
    const textareaRef = useRef(null)
    const queueRef = useRef([])
    const pumpingRef = useRef(false)
    const dragDepth = useRef(0)
    const dbNameRef = useRef('sql-playground')
    // Counts clicks on Cancel (loading). Stopping the worker for any other reason
    // (Stop on a query, the page remounting in development) loads the file again.
    const cancelSeqRef = useRef(0)
    const mountedRef = useRef(false)
    const noteSeqRef = useRef(0)

    const { engine, schema, setSchema, call, stop: stopEngine, retry, keep, restore, snapshotRef } = useSqlEngine()

    const [saved, setSaved] = useLocalStorage(QUERY_KEY, '')
    const [query, setQueryState] = useState(() => validQuery(saved) ?? '')
    const [hasSelection, setHasSelection] = useState(false)
    const [task, setTask] = useState(null) // { kind: 'run' | 'export' | 'edit', … }
    // Imports have their own state: files can arrive (Smart Drop) while a query runs
    const [importTask, setImportTask] = useState(null)
    const [now, setNow] = useState(0)
    const [run, setRun] = useState(null)
    const [importNotes, setImportNotes] = useState([]) // one per file of the last batch
    const [options, setOptions] = useState({ delimiter: 'auto', header: 'auto' })
    const [paste, setPaste] = useState('')
    const [pasteName, setPasteName] = useState('')
    const [renaming, setRenaming] = useState(null)
    const [expanded, setExpanded] = useState(null)
    const [dragging, setDragging] = useState(false)

    const ready = engine.status === 'ready'
    const importing = importTask !== null
    const busy = task !== null || importing
    const running = task?.kind === 'run'
    const tables = useMemo(() => schema.filter((t) => t.schema === 'main'), [schema])
    const samples = useMemo(() => sampleQueries(tables), [tables])
    const hasSql = skipTrivia(query) < query.length

    const setQuery = (next) => {
        setQueryState(next)
        setHasSelection(false)
        if (next.length <= MAX_SAVED_QUERY) setSaved(next)
    }

    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
        }
    }, [])

    // "Run selection" while text is selected in the editor. Native events: React's
    // onSelect misses selections made by code (setSelectionRange)
    useEffect(() => {
        const el = textareaRef.current
        if (!el) return undefined
        const sync = () => setHasSelection(el.selectionEnd > el.selectionStart)
        el.addEventListener('select', sync)
        el.addEventListener('keyup', sync)
        el.addEventListener('mouseup', sync)
        document.addEventListener('selectionchange', sync)
        return () => {
            el.removeEventListener('select', sync)
            el.removeEventListener('keyup', sync)
            el.removeEventListener('mouseup', sync)
            document.removeEventListener('selectionchange', sync)
        }
    }, [])

    // A live clock while a query runs
    useEffect(() => {
        if (!running) return undefined
        const timer = setInterval(() => setNow(clock()), 200)
        return () => clearInterval(timer)
    }, [running])

    useLeaveGuard(running || importing, 'A query or an import is still running. Leave anyway?')

    // ----- loading data

    const addNote = (note) => {
        const id = ++noteSeqRef.current
        setImportNotes((list) => [...list, { ...note, id }])
    }

    const importOne = async (item, attempt = 0) => {
        const label = item.file ? item.file.name : item.label || 'pasted data'
        const cancelSeq = cancelSeqRef.current
        setImportTask({ label, phase: 'reading', done: 0, total: 0, rows: 0 })
        const onProgress = (p) => setImportTask((t) => (t ? { ...t, ...p } : t))
        const importOptions = {
            delimiter: item.auto ? 'auto' : options.delimiter,
            header: item.auto || options.header === 'auto' ? 'auto' : options.header === 'yes',
        }
        try {
            const result = item.file
                ? await call('importFile', { file: item.file, options: importOptions }, { onProgress })
                : await call('importText', { text: item.text, options: { ...importOptions, name: item.name } }, { onProgress })
            keep(result)
            setSchema(result.schema)
            if (result.format === 'sqlite' && result.mode === 'opened') dbNameRef.current = splitFilename(label).base || 'sql-playground'
            addNote(importSummary(result, label))
            return true
        } catch (error) {
            if (error?.cancelled) {
                // Not the user's Cancel: the worker was stopped for something else
                // (Stop on the query it waited for, or a remount), so load it again
                if (cancelSeqRef.current === cancelSeq && mountedRef.current && attempt < 2) return importOne(item, attempt + 1)
                addNote({ tone: 'info', title: `Stopped loading “${label}”`, lines: ['The tables are as they were before.'] })
                return false
            }
            addNote({ tone: 'danger', title: `Couldn’t load “${label}”`, lines: [error?.message || 'Something went wrong.'] })
            return true
        }
    }

    const pump = async () => {
        if (pumpingRef.current) return
        pumpingRef.current = true
        // A new batch: its notes replace the last one's
        setImportNotes([])
        try {
            while (queueRef.current.length) {
                const item = queueRef.current.shift()
                if (!(await importOne(item))) queueRef.current = []
            }
        } finally {
            pumpingRef.current = false
            setImportTask(null)
        }
    }

    const enqueue = (items) => {
        if (!items.length) return
        queueRef.current.push(...items)
        pump()
    }

    const loadFiles = (files) => enqueue(Array.from(files || [], (file) => ({ file })))

    const loadPaste = () => {
        if (!paste.trim()) return
        enqueue([{ text: paste, name: pasteName.trim() || undefined, label: pasteName.trim() || 'pasted data' }])
        setPaste('')
        setPasteName('')
    }

    const loadSample = () => {
        enqueue([
            { text: SAMPLE_CUSTOMERS, name: 'customers', label: 'sample customers', auto: true },
            { text: SAMPLE_ORDERS, name: 'orders', label: 'sample orders', auto: true },
        ])
        if (!query.trim()) setQuery(SAMPLE_QUERY)
    }

    useIncomingFiles('/sql', (files) => loadFiles(files))
    useSmartInput({ input: () => {} }, {
        onInject: (values) => {
            if (typeof values.input === 'string') enqueue([{ text: values.input, label: 'pasted data' }])
        },
    })
    useSharedState((data) => {
        const shared = validQuery(data?.query)
        if (shared === null || !shared.trim()) throw new Error('There’s no query in it.')
        setQuery(shared)
    })

    // ----- running

    // `base`: where `sql` starts in the editor's text (`editorText`), for error positions
    const runSql = async (sql, base = 0, editorText = query) => {
        if (!ready || busy) return
        if (skipTrivia(sql) >= sql.length) {
            setRun({ empty: true })
            return
        }
        const started = clock()
        setNow(started)
        setRun(null)
        setTask({ kind: 'run', started, statement: 1, rows: 0 })
        try {
            const result = await call('run', { sql }, {
                onProgress: (p) => setTask((t) => (t?.kind === 'run' ? { ...t, statement: p.statement, rows: p.rows } : t)),
            })
            keep(result)
            if (result.schema) setSchema(result.schema)
            const error = result.error
                ? { ...result.error, start: base + result.error.start, end: base + result.error.end, line: lineOfOffset(editorText, base + result.error.start) }
                : null
            setRun({ ...result, error, editorText })
        } catch (error) {
            if (error?.cancelled) setRun({ stopped: true, ms: clock() - started })
            else setRun({ failed: error?.message || 'The query couldn’t be run.' })
        } finally {
            setTask(null)
        }
    }

    const runEditor = () => {
        const el = textareaRef.current
        const start = el ? el.selectionStart : 0
        const end = el ? el.selectionEnd : 0
        const selected = query.slice(start, end)
        if (end > start && skipTrivia(selected) < selected.length) runSql(selected, start)
        else runSql(query, 0)
    }

    // Stop: ends the query (a file waiting behind it is loaded afterwards)
    const stop = () => {
        stopEngine().catch(() => {})
    }

    // Cancel: stops loading files, including the ones waiting their turn
    const cancelImports = () => {
        cancelSeqRef.current += 1
        queueRef.current = []
        stopEngine().catch(() => {})
    }

    const onEditorKeyDown = (event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault()
            runEditor()
        }
    }

    const insertText = (text) => {
        const el = textareaRef.current
        if (!el) return
        const before = query.slice(0, el.selectionStart)
        const piece = /[\w)"\]]$/.test(before) ? ` ${text}` : text
        el.focus()
        // execCommand keeps the browser's undo history; fall back to setting the value
        if (!document.execCommand?.('insertText', false, piece)) {
            const start = el.selectionStart
            setQuery(`${query.slice(0, start)}${piece}${query.slice(el.selectionEnd)}`)
            requestAnimationFrame(() => el.setSelectionRange(start + piece.length, start + piece.length))
        }
    }

    const runSample = (sql) => {
        setQuery(sql)
        runSql(sql, 0, sql)
    }

    const showErrorInEditor = () => {
        const el = textareaRef.current
        const error = run?.error
        if (!el || !error) return
        el.focus()
        el.setSelectionRange(error.start, Math.max(error.start, error.end))
        const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || 20
        el.scrollTop = Math.max(0, (error.line - 3) * lineHeight)
        setHasSelection(error.end > error.start)
    }

    // ----- results

    const showMore = async (index) => {
        const current = run
        const statement = current?.statements?.find((s) => s.index === index)
        if (!statement) return
        try {
            const page = await call('rows', { runId: current.id, index, offset: statement.rows.length, limit: PAGE_ROWS })
            setRun((r) => (r?.id !== current.id ? r : {
                ...r,
                statements: r.statements.map((s) => (s.index === index ? { ...s, rows: [...s.rows, ...page.rows], lossless: s.lossless && page.lossless } : s)),
            }))
        } catch (error) {
            if (!error?.cancelled) toast.error(error?.message || 'Couldn’t load more rows.')
        }
    }

    const expand = async (statement, row, column, value) => {
        const title = statement.columns[column] || `column ${column + 1}`
        if (value instanceof Uint8Array || isCut(value)) {
            setExpanded({ title, loading: true })
            try {
                const { value: full } = await call('value', { runId: run.id, index: statement.index, row, column })
                setExpanded({ title, text: valueText(full), blob: full instanceof Uint8Array ? full.length : null })
            } catch (error) {
                setExpanded({ title, error: error?.cancelled ? 'Stopped.' : error?.message || 'Couldn’t read the value.' })
            }
            return
        }
        setExpanded({ title, text: String(value), blob: null })
    }

    const exportResult = async (statement, format, action) => {
        const spec = EXPORT_FORMATS[format]
        const withRows = run.statements.filter((s) => s.columns)
        const name = `query-result${withRows.length > 1 ? `-${statement.index}` : ''}.${spec.extension}`
        const rowsText = plural(statement.total, 'row')
        // Everything is here: no round trip, so copying keeps the click's permission
        if (statement.lossless && statement.rows.length === statement.total) {
            const text = formatResult(format, statement.columns, statement.rows, statement.types)
            if (action === 'copy') {
                if (await copyText(text)) toast.success(`Copied ${rowsText} as ${spec.label}.`)
                else toast.error('Copy failed: the browser blocked clipboard access.')
            } else {
                downloadBlob(new Blob([text], { type: spec.mime }), name)
            }
            return
        }
        setTask({ kind: 'export', label: name })
        try {
            const out = await call('exportResult', { runId: run.id, index: statement.index, format })
            if (out.partial) {
                toast.warning(`Exported the first ${plural(out.rows, 'row')} of ${statement.total.toLocaleString()}. The rest couldn’t be read again: the statement changes data, or later statements changed it. Run it on its own to export every row.`, 8000)
            }
            if (action === 'copy') {
                if (await copyText(await out.blob.text())) toast.success(`Copied ${plural(out.rows, 'row')} as ${spec.label}.`)
                else toast.error('Copy failed: the browser blocked clipboard access. Try Download instead.')
            } else {
                downloadBlob(out.blob, name)
            }
        } catch (error) {
            if (!error?.cancelled) toast.error(`Couldn’t export the result: ${error?.message || 'unknown error'}`)
        } finally {
            setTask(null)
        }
    }

    // ----- tables

    const downloadDatabase = async () => {
        setTask({ kind: 'export', label: 'database' })
        try {
            const { bytes } = await call('exportDatabase')
            downloadBlob(new Blob([bytes], { type: 'application/vnd.sqlite3' }), `${dbNameRef.current}.sqlite`)
        } catch (error) {
            if (!error?.cancelled) toast.error(error?.message || 'Couldn’t export the database.')
        } finally {
            setTask(null)
        }
    }

    const undo = (bytes, what) => async () => {
        try {
            await restore(bytes)
            toast.success(`Restored ${what}.`)
        } catch (error) {
            toast.error(`Couldn’t undo: ${error?.message || 'unknown error'}`)
        }
    }

    const dropTable = async (table) => {
        const before = run?.inTransaction ? null : snapshotRef.current
        const name = qualified(table)
        setTask({ kind: 'edit' })
        try {
            const result = await call('drop', { schema: table.schema, name: table.name, type: table.type })
            keep(result)
            setSchema(result.schema)
            toast.success(`Dropped ${name}.`, 6000, before ? { label: 'Undo', onClick: undo(before, name) } : undefined)
        } catch (error) {
            if (!error?.cancelled) toast.error(`Couldn’t drop ${name}: ${error?.message || 'unknown error'}`)
        } finally {
            setTask(null)
        }
    }

    const clearAll = async () => {
        const before = run?.inTransaction ? null : snapshotRef.current
        setTask({ kind: 'edit' })
        try {
            const result = await call('clear')
            snapshotRef.current = null
            setSchema(result.schema)
            setRun(null)
            setImportNotes([])
            dbNameRef.current = 'sql-playground'
            toast.success('Removed all tables.', 6000, before ? { label: 'Undo', onClick: undo(before, 'the tables') } : undefined)
        } catch (error) {
            if (!error?.cancelled) toast.error(error?.message || 'Couldn’t remove the tables.')
        } finally {
            setTask(null)
        }
    }

    const commitRename = async (event) => {
        event.preventDefault()
        const current = renaming
        if (!current) return
        const next = current.value.trim()
        if (next === current.name) {
            setRenaming(null)
            return
        }
        const others = schema.filter((t) => !(t.schema === current.schema && t.name === current.name)).map((t) => t.name)
        const problem = validateTableName(next, others)
        if (problem) {
            setRenaming({ ...current, error: problem })
            return
        }
        setTask({ kind: 'edit' })
        try {
            const result = await call('rename', { schema: current.schema, from: current.name, to: next })
            keep(result)
            setSchema(result.schema)
            setRenaming(null)
            toast.success(`Renamed ${current.name} to ${next}.`)
        } catch (error) {
            if (!error?.cancelled) setRenaming({ ...current, error: error?.message || 'Couldn’t rename it.' })
        } finally {
            setTask(null)
        }
    }

    // Files dropped anywhere on the page load as tables (the drop zone handles its own)
    const dropProps = {
        'data-drop-target': true,
        onDragEnter: (event) => {
            if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return
            dragDepth.current += 1
            setDragging(true)
        },
        onDragLeave: (event) => {
            if (!Array.from(event.dataTransfer?.types || []).includes('Files')) return
            dragDepth.current = Math.max(0, dragDepth.current - 1)
            if (!dragDepth.current) setDragging(false)
        },
        onDragOver: (event) => {
            if (Array.from(event.dataTransfer?.types || []).includes('Files')) event.preventDefault()
        },
        onDrop: (event) => {
            dragDepth.current = 0
            setDragging(false)
            if (!event.dataTransfer?.files?.length) return
            event.preventDefault()
            if (event.target instanceof Element && event.target.closest('.drop-zone')) return
            loadFiles(event.dataTransfer.files)
        },
    }

    // ----- assistant

    const statementsWithRows = run?.statements?.filter((s) => s.columns) || []
    useRegisterAIContext({
        tool: 'SQL Playground (SQLite)',
        getContext: () => {
            const tablesText = tables.map((t) => `${t.name}(${t.columns.map((c) => `${c.name} ${c.type}`.trim()).join(', ')})`).join('\n')
            const first = statementsWithRows[0]
            const output = run?.error
                ? `Error: ${run.error.message}`
                : first ? formatResult('markdown', first.columns, first.rows.slice(0, 20).filter((r) => !r.some(isCut)), first.types) : ''
            return { input: `Tables:\n${tablesText || '(none)'}\n\nQuery:\n${query}`, output }
        },
        suggestedPrompts: ['Explain this query', 'Why does my query fail?', 'Suggest useful queries for these tables'],
    })

    // ----- view

    const elapsed = running ? Math.max(0, now - task.started) : 0
    const errorTitle = run?.error
        ? `Error in statement ${run.error.statement.toLocaleString()}${run.error.line ? `, line ${run.error.line.toLocaleString()}` : ''}`
        : ''
    const editorUnchanged = run?.editorText === query
    // "Result" when the query was one statement that ran; otherwise each says which statement it is
    const single = Boolean(run && !run.error && run.completed === 1 && statementsWithRows.length === 1)
    const resultTitles = new Map(statementsWithRows.map((s) => [s.index, single ? 'Result' : `Statement ${s.index.toLocaleString()}`]))
    let summary = ''
    if (run?.statements) {
        const ran = run.completed
        summary = run.error
            ? `${ran ? `${plural(ran, 'statement')} ran before the error` : 'Nothing ran'} · ${formatMs(run.ms)}`
            : `${plural(ran, 'statement')} ran in ${formatMs(run.ms)}`
    }
    const progressPercent = importTask?.total ? Math.min(100, Math.round((importTask.done / importTask.total) * 100)) : null
    const phaseLabel = { reading: 'Reading', parsing: 'Reading', scanning: 'Checking', importing: 'Loading' }[importTask?.phase] || 'Loading'

    return (
        <div className="page page-wide sqlp">
            <ToolHeader actions={<ShareButton getState={() => ({ query })} disabled={!query.trim()} label="Share query" />} />

            <div className={`sqlp-layout ${dragging ? 'is-dragging' : ''}`} {...dropProps}>
                <section className="card card-compact sqlp-panel sqlp-tables" aria-labelledby={tablesTitleId}>
                    <div className="sqlp-panel-head">
                        <h2 id={tablesTitleId} className="section-title"><Database size={16} aria-hidden="true" /> Tables</h2>
                        <div className="sqlp-panel-actions">
                            <button type="button" className="icon-btn icon-btn-sm" onClick={downloadDatabase} disabled={!ready || busy || !tables.length} aria-label="Download the database as an SQLite file" title="Download .sqlite">
                                <Download size={16} aria-hidden="true" />
                            </button>
                            <button type="button" className="icon-btn icon-btn-sm" onClick={clearAll} disabled={!ready || busy || !schema.length} aria-label="Remove all tables" title="Remove all tables">
                                <Eraser size={16} aria-hidden="true" />
                            </button>
                        </div>
                    </div>

                    <FileDropZone
                        compact
                        multiple
                        allowPaste
                        accept={ACCEPT}
                        onFiles={loadFiles}
                        className="sqlp-drop"
                    >
                        <FileUp size={20} aria-hidden="true" className="sqlp-drop-icon" />
                        <span className="sqlp-drop-text">
                            <span className="sqlp-drop-label">Add CSV, JSON or SQLite files</span>
                            <span className="sqlp-drop-hint">Drop them here or click to browse</span>
                        </span>
                    </FileDropZone>

                    <details className="sqlp-details">
                        <summary>Paste data and options</summary>
                        <div className="sqlp-details-body">
                            <div>
                                <label htmlFor={pasteId} className="field-label">CSV, TSV or JSON</label>
                                <textarea
                                    id={pasteId}
                                    className="sqlp-paste"
                                    value={paste}
                                    onChange={(e) => setPaste(e.target.value)}
                                    rows={4}
                                    spellCheck={false}
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    placeholder={'id,name\n1,Ada'}
                                />
                            </div>
                            <div className="sqlp-paste-row">
                                <div className="sqlp-paste-name">
                                    <label htmlFor={pasteNameId} className="field-label">Table name</label>
                                    <input id={pasteNameId} value={pasteName} onChange={(e) => setPasteName(e.target.value)} placeholder="pasted" spellCheck={false} autoComplete="off" />
                                </div>
                                <button type="button" className="btn btn-secondary btn-sm" onClick={loadPaste} disabled={!paste.trim()}>
                                    Load pasted data
                                </button>
                            </div>
                            <div className="sqlp-options">
                                <div>
                                    <label htmlFor={delimiterId} className="field-label">CSV delimiter</label>
                                    <select id={delimiterId} className="sqlp-select" value={options.delimiter} onChange={(e) => setOptions((o) => ({ ...o, delimiter: e.target.value }))}>
                                        {DELIMITER_OPTIONS.map((o) => <option key={o.label} value={o.value}>{o.label}</option>)}
                                    </select>
                                </div>
                                <div>
                                    <label htmlFor={headerId} className="field-label">Header row</label>
                                    <select id={headerId} className="sqlp-select" value={options.header} onChange={(e) => setOptions((o) => ({ ...o, header: e.target.value }))}>
                                        {HEADER_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                                    </select>
                                </div>
                            </div>
                            <p className="field-hint" style={{ marginTop: 0 }}>Used for the next CSV files you load. Types are detected: whole numbers become INTEGER, decimals REAL, the rest TEXT (codes like 007 stay text). Empty values are NULL.</p>
                        </div>
                    </details>

                    {importing && (
                        <div className="sqlp-progress" aria-live="polite">
                            <div className="sqlp-progress-text" role="status">
                                <Loader2 size={16} className="spin" aria-hidden="true" />
                                {running ? (
                                    <span><strong>{importTask.label}</strong> loads when the query has finished.</span>
                                ) : (
                                    <span>
                                        {phaseLabel} <strong>{importTask.label}</strong>
                                        {progressPercent !== null && ` · ${progressPercent}%`}
                                        {importTask.rows > 0 && ` · ${plural(importTask.rows, 'row')}`}
                                    </span>
                                )}
                            </div>
                            {!running && progressPercent !== null && <progress className="sqlp-progress-bar" value={progressPercent} max={100} aria-label={`${phaseLabel} ${importTask.label}`} />}
                            {!running && (
                                <button type="button" className="btn btn-secondary btn-sm" onClick={cancelImports}>
                                    <Square size={14} aria-hidden="true" /> Cancel
                                </button>
                            )}
                        </div>
                    )}

                    {importNotes.map((note) => (
                        <StatusBanner
                            key={note.id}
                            tone={note.tone}
                            title={note.title}
                            action={(
                                <button
                                    type="button"
                                    className="icon-btn icon-btn-sm"
                                    onClick={() => setImportNotes((list) => list.filter((n) => n.id !== note.id))}
                                    aria-label="Dismiss this message"
                                >
                                    <X size={14} aria-hidden="true" />
                                </button>
                            )}
                        >
                            {note.lines.map((line, i) => <div key={i}>{line}</div>)}
                        </StatusBanner>
                    ))}

                    {engine.status === 'error' && (
                        <StatusBanner
                            tone="danger"
                            title="SQLite couldn’t start"
                            action={(
                                <button type="button" className="btn btn-secondary btn-sm" onClick={retry}>
                                    <RotateCcw size={14} aria-hidden="true" /> Try again
                                </button>
                            )}
                        >
                            {engine.error}
                        </StatusBanner>
                    )}

                    {schema.length > 0 ? (
                        <ul className="sqlp-table-list" aria-label="Tables and views">
                            {schema.map((table, i) => (
                                <TableItem
                                    key={`${table.schema}.${table.name}`}
                                    table={table}
                                    open={schema.length <= 4 || i === 0}
                                    busy={busy}
                                    renaming={renaming}
                                    onRenameStart={(t) => setRenaming({ schema: t.schema, name: t.name, value: t.name, error: '' })}
                                    onRenameChange={(value) => setRenaming((r) => (r ? { ...r, value, error: '' } : r))}
                                    onRenameCommit={commitRename}
                                    onRenameCancel={() => setRenaming(null)}
                                    onDrop={dropTable}
                                    onInsert={insertText}
                                />
                            ))}
                        </ul>
                    ) : (
                        <EmptyState icon={Table2} title="No tables yet" className="sqlp-empty">
                            Load CSV, JSON or SQLite files, paste data, or{' '}
                            <button type="button" className="btn btn-outline btn-sm" onClick={loadSample} disabled={!ready || busy}>
                                <Sparkles size={14} aria-hidden="true" /> load sample data
                            </button>
                        </EmptyState>
                    )}

                    <p className="field-hint sqlp-privacy">Files are read on this device and kept only in this tab’s memory. Download the database to keep your tables.</p>
                </section>

                <div className="sqlp-main">
                    <section className="card card-compact sqlp-panel" aria-label="Query editor">
                        <div className="sqlp-panel-head">
                            <label htmlFor={editorId} className="section-title"><Code2 size={16} aria-hidden="true" /> Query</label>
                            <span className="sqlp-engine" role="status">
                                {engine.status === 'loading' && <><Loader2 size={14} className="spin" aria-hidden="true" /> Loading SQLite…</>}
                                {engine.status === 'ready' && `SQLite ${engine.version}`}
                            </span>
                        </div>
                        <textarea
                            id={editorId}
                            ref={textareaRef}
                            className="sqlp-editor"
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            onKeyDown={onEditorKeyDown}
                            rows={9}
                            spellCheck={false}
                            autoCapitalize="off"
                            autoComplete="off"
                            autoCorrect="off"
                            aria-describedby={editorHintId}
                            placeholder={'SELECT *\nFROM my_table\nLIMIT 100;'}
                        />
                        <div className="sqlp-toolbar">
                            <button type="button" className="btn btn-primary" onClick={runEditor} disabled={!ready || busy || !hasSql}>
                                <Play size={16} aria-hidden="true" /> {hasSelection ? 'Run selection' : 'Run'}
                            </button>
                            <button type="button" className="btn btn-secondary" onClick={stop} disabled={!running}>
                                <Square size={16} aria-hidden="true" /> Stop
                            </button>
                            <span id={editorHintId} className="field-hint sqlp-shortcut">
                                Runs every statement in order, or only the selected text.
                                <span className="sqlp-kbd-hint"> Shortcut: <span className="kbd">{RUN_SHORTCUT}</span></span>
                            </span>
                        </div>
                        {samples.length > 0 && (
                            <div className="sqlp-samples" role="group" aria-label="Sample queries">
                                <span className="sqlp-samples-label">Try:</span>
                                {samples.map((sample) => (
                                    <button key={sample.label} type="button" className="chip" onClick={() => runSample(sample.sql)} disabled={!ready || busy}>
                                        {sample.label}
                                    </button>
                                ))}
                            </div>
                        )}
                        {run?.error && (
                            <StatusBanner
                                tone="danger"
                                title={errorTitle}
                                action={editorUnchanged && (
                                    <button type="button" className="btn btn-secondary btn-sm" onClick={showErrorInEditor}>
                                        Show in editor
                                    </button>
                                )}
                            >
                                <div className="sqlp-error-message">{run.error.message}</div>
                                {run.error.hint && <div>{run.error.hint}</div>}
                            </StatusBanner>
                        )}
                        {run?.failed && <StatusBanner tone="danger" title="The query couldn’t be run">{run.failed}</StatusBanner>}
                    </section>

                    <section className="card card-compact sqlp-panel sqlp-results" aria-labelledby={resultsTitleId} aria-busy={running || undefined}>
                        <div className="sqlp-panel-head">
                            <h2 id={resultsTitleId} className="section-title"><TableProperties size={16} aria-hidden="true" /> Results</h2>
                            {summary && <span className="sqlp-summary">{summary}</span>}
                        </div>

                        <div className="sr-only" role="status">{running ? 'Running the query' : summary}</div>

                        {running && (
                            <div className="sqlp-running">
                                <Loader2 size={16} className="spin" aria-hidden="true" />
                                <span>
                                    Running{task.statement > 1 ? ` statement ${task.statement.toLocaleString()}` : ''}…
                                    {task.rows > 0 && ` ${plural(task.rows, 'row')} so far`} · {formatMs(elapsed)}
                                </span>
                            </div>
                        )}

                        {run?.stopped && (
                            <StatusBanner tone="info" title="Stopped">
                                The query was stopped after {formatMs(run.ms)}. The database is back to how it was before it ran.
                            </StatusBanner>
                        )}
                        {run?.empty && <StatusBanner tone="info">There’s nothing to run: the query is empty.</StatusBanner>}
                        {run?.inTransaction && (
                            <StatusBanner tone="warning" title="A transaction is open">
                                Run COMMIT to keep the changes or ROLLBACK to undo them. Until then, Stop and Download use the database as it was before BEGIN.
                            </StatusBanner>
                        )}

                        {run?.statements?.map((statement) => (statement.columns ? (
                            <ResultBlock
                                key={`${run.id}-${statement.index}`}
                                statement={statement}
                                title={resultTitles.get(statement.index)}
                                busy={busy}
                                onShowMore={showMore}
                                onExpand={expand}
                                onExport={exportResult}
                            />
                        ) : (
                            <div key={`${run.id}-${statement.index}`} className="sqlp-done">
                                <Check size={14} aria-hidden="true" className="sqlp-done-icon" />
                                <code className="sqlp-done-sql">{statement.label}</code>
                                <span className="sqlp-done-meta">{statement.changes ? `${plural(statement.changes, 'row')} changed` : 'done'}</span>
                            </div>
                        )))}
                        {run?.others?.count > 0 && (
                            <p className="sqlp-note">
                                {plural(run.others.count, 'more statement')} ran{run.others.changes ? `, changing ${plural(run.others.changes, 'row')}` : ''}. Only the first results are listed.
                            </p>
                        )}
                        {run?.statements && !run.statements.length && !run.error && (
                            <p className="sqlp-note">The query had no statements to run.</p>
                        )}

                        {!run && !running && (
                            <EmptyState icon={TableProperties} title="No results yet">
                                {tables.length ? 'Run a query to see its rows here.' : 'Load some data, then run a query to see its rows here.'}
                            </EmptyState>
                        )}
                    </section>
                </div>
            </div>

            <Modal
                open={Boolean(expanded)}
                onClose={() => setExpanded(null)}
                title={expanded ? `Value of ${expanded.title}` : ''}
                size="lg"
                footer={expanded?.text !== undefined && <CopyButton text={expanded.text} label="Copy value" variant="secondary" />}
            >
                {expanded?.loading && (
                    <p className="sqlp-running" role="status"><Loader2 size={16} className="spin" aria-hidden="true" /> Reading the value…</p>
                )}
                {expanded?.error && <StatusBanner tone="danger">{expanded.error}</StatusBanner>}
                {expanded?.text !== undefined && (
                    <>
                        <p className="field-hint" style={{ marginTop: 0 }}>
                            {expanded.blob !== null ? `BLOB, ${formatBytes(expanded.blob)}, as hexadecimal.` : `${plural(expanded.text.length, 'character')}.`}
                        </p>
                        <pre className="code-well sqlp-value" data-user-content>{expanded.text}</pre>
                    </>
                )}
            </Modal>
        </div>
    )
}
