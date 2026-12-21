import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArrowLeft, FileUp, Import, Loader2 } from 'lucide-react'
import Field from '../ui/Field'
import FileDropZone from '../ui/FileDropZone'
import Modal from '../ui/Modal'
import StatusBanner from '../ui/StatusBanner'
import MethodLabel from './MethodLabel'
import { looksLikeApiDescription } from '../../utils/apiDescription'
import './importDialog.css'

const FILTER_FROM = 9 // requests; shorter lists need no filter
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`

// Loaded on demand: most visits never import anything
const read = async (text, options) => (await import('../../utils/apiImport')).readApiDescription(text, options)

// Checkbox for a folder: checked, unchecked, or in between
function GroupCheckbox({ total, checked, ...props }) {
    const ref = useRef(null)
    useEffect(() => {
        ref.current.indeterminate = checked > 0 && checked < total
    }, [checked, total])
    return <input ref={ref} type="checkbox" checked={checked === total} {...props} />
}

function RequestList({ requests, chosen, setChosen }) {
    const filterId = useId()
    const [filter, setFilter] = useState('')
    const query = filter.trim().toLowerCase()

    const folders = useMemo(() => {
        const map = new Map()
        requests.forEach((item, index) => {
            if (query && !`${item.request.method} ${item.name} ${item.folder} ${item.request.url}`.toLowerCase().includes(query)) return
            if (!map.has(item.folder)) map.set(item.folder, [])
            map.get(item.folder).push({ ...item, index })
        })
        return [...map]
    }, [requests, query])

    const toggle = (indexes, on) => setChosen((prev) => {
        const next = new Set(prev)
        indexes.forEach(i => (on ? next.add(i) : next.delete(i)))
        return next
    })
    const visible = folders.flatMap(([, items]) => items.map(i => i.index))
    const visibleChosen = visible.filter(i => chosen.has(i)).length

    return (
        <div className="api-import-list-box">
            <div className="api-import-list-head">
                <label className="api-import-check">
                    <GroupCheckbox total={visible.length || 1} checked={visibleChosen} disabled={!visible.length} onChange={e => toggle(visible, e.target.checked)} />
                    {query ? 'All that match' : 'All requests'}
                </label>
                {requests.length >= FILTER_FROM && (
                    <>
                        <label htmlFor={filterId} className="sr-only">Filter requests</label>
                        <input id={filterId} type="search" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Filter…" autoComplete="off" />
                    </>
                )}
            </div>
            <div className="api-import-list" tabIndex={0} role="group" aria-label="Requests to import">
                {folders.map(([folder, items]) => (
                    <div key={folder} role="group" aria-label={folder || 'No folder'}>
                        {folder && (
                            <label className="api-import-check api-import-folder">
                                <GroupCheckbox total={items.length} checked={items.filter(i => chosen.has(i.index)).length} onChange={e => toggle(items.map(i => i.index), e.target.checked)} />
                                {folder}
                            </label>
                        )}
                        {items.map(item => (
                            <label key={item.index} className={`api-import-check api-import-row ${folder ? 'is-nested' : ''}`}>
                                <input type="checkbox" checked={chosen.has(item.index)} onChange={e => toggle([item.index], e.target.checked)} />
                                <MethodLabel method={item.request.method} style={{ minWidth: '3.4rem' }} />
                                <span className="api-import-name">{item.name}</span>
                            </label>
                        ))}
                    </div>
                ))}
                {!folders.length && <p className="field-hint" style={{ margin: 0, padding: 'var(--space-sm)' }}>No request matches “{filter}”.</p>}
            </div>
        </div>
    )
}

/**
 * Imports a cURL command, or requests and variables from an OpenAPI or Swagger
 * description or a Postman collection or environment.
 *
 *   onImportCurl(text)                         → { ok, error }
 *   onImportApi(result, requests, { replace }) → { ok, error }
 *
 * `countInGroup(name)` tells how many saved requests an earlier import of the
 * same API left. `initialText` (Smart Drop, "Send to…") is read straight away.
 */
export default function ImportDialog({ initialText = '', onImportCurl, onImportApi, countInGroup, onClose }) {
    const fieldId = useId()
    const inputRef = useRef(null)
    const [text, setText] = useState('')
    const [error, setError] = useState(null)
    const [busy, setBusy] = useState(false)
    const [api, setApi] = useState(null) // { source, result }
    const [chosen, setChosen] = useState(() => new Set())
    const [optional, setOptional] = useState(false)
    const [replace, setReplace] = useState(true)
    const runRef = useRef(0)

    const openApi = async (source, { includeOptional = false, keepChoice = false } = {}) => {
        const run = ++runRef.current
        setBusy(true)
        setError(null)
        setOptional(includeOptional) // right away: the checkbox mustn't wait for the file
        try {
            const result = await read(source, { includeOptional })
            if (runRef.current !== run) return
            setApi({ source, result })
            if (!keepChoice) setChosen(new Set(result.requests.keys()))
        } catch (err) {
            if (runRef.current === run) setError(err.name === 'ApiImportError' ? err.message : `The file couldn’t be read: ${err.message}`)
        } finally {
            if (runRef.current === run) setBusy(false)
        }
    }

    // A description handed over by another tool opens in its preview
    const initialRef = useRef(initialText)
    const openRef = useRef(openApi)
    useEffect(() => {
        if (initialRef.current) openRef.current(initialRef.current)
        const run = runRef
        return () => { run.current++ }
    }, [])

    const submit = () => {
        const trimmed = text.trim()
        if (!trimmed || busy) return
        if (/^\s*\{/.test(trimmed) || looksLikeApiDescription(trimmed)) {
            openApi(trimmed)
            return
        }
        const result = onImportCurl(trimmed)
        if (result.ok) onClose()
        else setError(result.error)
    }

    const openFile = async (file) => {
        try {
            await openApi(await file.text())
        } catch {
            setError(`Couldn’t read ${file.name}.`)
        }
    }

    const result = api?.result
    const selected = result ? result.requests.filter((_, i) => chosen.has(i)) : []
    const earlier = result ? countInGroup(result.name) : 0
    const onlyVariables = result && !result.requests.length

    const save = () => {
        const outcome = onImportApi(result, selected, { replace: replace && earlier > 0 })
        if (outcome.ok) onClose()
        else setError(outcome.error)
    }

    if (result) {
        const names = result.variables.map(v => v.key)
        return (
            <Modal
                open
                onClose={onClose}
                title={`Import “${result.name}”`}
                size="lg"
                footer={(
                    <>
                        <button type="button" className="btn btn-ghost" style={{ marginRight: 'auto' }} onClick={() => { setApi(null); setError(null) }}><ArrowLeft size={16} aria-hidden="true" /> Back</button>
                        <button type="button" className="btn btn-primary" onClick={save} disabled={busy || (!onlyVariables && !selected.length)}>
                            <Import size={16} aria-hidden="true" /> {onlyVariables ? 'Import environment' : `Import ${plural(selected.length, 'request')}`}
                        </button>
                    </>
                )}
            >
                <div className="api-import">
                    <p className="field-hint" style={{ margin: 0 }}>
                        <span className="badge">{result.format}</span>{' '}
                        {onlyVariables ? plural(names.length, 'variable') : plural(result.requests.length, 'request')}
                    </p>
                    {error && <StatusBanner tone="danger" title="Couldn’t import">{error}</StatusBanner>}
                    {result.warnings.length > 0 && (
                        <StatusBanner tone="warning" title="Good to know">
                            <ul className="api-import-warnings">{result.warnings.map(w => <li key={w}>{w}</li>)}</ul>
                        </StatusBanner>
                    )}
                    {!onlyVariables && <RequestList requests={result.requests} chosen={chosen} setChosen={setChosen} />}
                    {result.hasOptional && (
                        <label className="api-import-check">
                            <input type="checkbox" checked={optional} onChange={e => openApi(api.source, { includeOptional: e.target.checked, keepChoice: true })} />
                            Include optional parameters
                        </label>
                    )}
                    {earlier > 0 && !onlyVariables && (
                        <label className="api-import-check">
                            <input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)} />
                            Replace the {plural(earlier, 'request')} saved under “{result.name}”
                        </label>
                    )}
                    {names.length > 0 && (
                        <p className="field-hint" style={{ margin: 0 }}>
                            The environment “{result.name}” gets {names.slice(0, 5).map((name, i) => <span key={name}>{i > 0 && ', '}<code className="mono">{name}</code></span>)}{names.length > 5 && ` and ${names.length - 5} more`}, and is selected. Values you already filled in are kept.
                        </p>
                    )}
                </div>
            </Modal>
        )
    }

    return (
        <Modal
            open
            onClose={onClose}
            title="Import"
            size="md"
            initialFocusRef={inputRef}
            footer={(
                <>
                    <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
                    <button type="button" className="btn btn-primary" onClick={submit} disabled={!text.trim() || busy}>
                        {busy ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <Import size={16} aria-hidden="true" />} Import
                    </button>
                </>
            )}
        >
            <div className="api-import">
                <FileDropZone
                    compact
                    accept=".json,.yaml,.yml,application/json"
                    maxSizeMB={20}
                    disabled={busy}
                    icon={FileUp}
                    label="Open an OpenAPI, Swagger or Postman file"
                    hint="JSON or YAML. Adds its requests to your saved ones."
                    onFiles={([file]) => openFile(file)}
                />
                <Field label="Or paste a cURL command or the file’s text" hint="A cURL command replaces the current request. Bash and Windows cmd syntax both work, e.g. “Copy as cURL” in your browser’s developer tools.">
                    <textarea
                        id={fieldId}
                        ref={inputRef}
                        value={text}
                        onChange={e => { setText(e.target.value); setError(null) }}
                        onKeyDown={e => {
                            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                e.preventDefault()
                                e.stopPropagation()
                                submit()
                            }
                        }}
                        placeholder={"curl 'https://api.example.com/items' \\\n  -H 'Authorization: Bearer …' \\\n  --data-raw '{\"name\":\"Ada\"}'"}
                        spellCheck={false}
                        rows={7}
                        style={{ fontSize: '0.85rem' }}
                    />
                </Field>
                {error && <StatusBanner tone="danger" title="Can’t import this">{error}</StatusBanner>}
            </div>
        </Modal>
    )
}
