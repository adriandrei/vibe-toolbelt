import { useDeferredValue, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BookOpen, Loader2, Search } from 'lucide-react'
import EmptyState from '../ui/EmptyState'
import StatusBanner from '../ui/StatusBanner'
import { searchSchema } from '../../utils/graphql'
import NetworkFailure from './NetworkFailure'

const KINDS = { OBJECT: 'type', INTERFACE: 'interface', UNION: 'union', ENUM: 'enum', INPUT_OBJECT: 'input', SCALAR: 'scalar' }
const ROOT_LABELS = { query: 'query root', mutation: 'mutation root', subscription: 'subscription root' }
const SHOW_LIMIT = 300
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`
const withDefault = (value) => (value.defaultValue !== null && value.defaultValue !== undefined ? ` = ${value.defaultValue}` : '')

function TypeLink({ type, name, onShowType }) {
    if (!name) return <span className="mono">{type}</span>
    return (
        <button type="button" className="api-rt-type-link mono" onClick={() => onShowType(name)} title={`Show the ${name} type`}>
            {type}
        </button>
    )
}

function FieldItem({ field, insertable, parentName, onInsert, onShowType }) {
    const describedArgs = (field.args ?? []).filter(a => a.description)
    return (
        <li className="api-rt-field">
            <div className="api-rt-field-sig">
                {/* Inline, so it reads as GraphQL does: name(args): Type */}
                <span className="mono api-rt-sig">
                    {insertable ? (
                        <button type="button" className="api-rt-field-name mono" onClick={() => onInsert(field, parentName)} aria-label={`Insert ${field.name} into the query`} title="Insert into the query">
                            {field.name}
                        </button>
                    ) : (
                        <span className="api-rt-field-name">{field.name}</span>
                    )}
                    {field.args?.length > 0 && <span className="api-rt-args">({field.args.map(a => `${a.name}: ${a.type}${withDefault(a)}`).join(', ')})</span>}
                    <span className="api-rt-args">: </span>
                    <TypeLink type={field.type} name={field.namedType} onShowType={onShowType} />
                    {withDefault(field) && <span className="api-rt-args">{withDefault(field)}</span>}
                </span>
                {field.deprecated && <span className="badge badge-warning">Deprecated</span>}
            </div>
            {field.description && <p className="api-rt-desc">{field.description}</p>}
            {field.deprecated && field.deprecationReason && <p className="api-rt-desc">Deprecated: {field.deprecationReason}</p>}
            {describedArgs.length > 0 && (
                <ul className="api-rt-arg-list">
                    {describedArgs.map(a => <li key={a.name}><span className="mono">{a.name}</span>: {a.description}</li>)}
                </ul>
            )}
        </li>
    )
}

function TypeDetails({ type, only, onInsert, onShowType }) {
    const keep = (item) => !only || only.has(item.name)
    const links = (names) => names.map((name, i) => (
        <span key={name}>{i > 0 && ', '}<TypeLink type={name} name={name} onShowType={onShowType} /></span>
    ))
    return (
        <div className="api-rt-type-body">
            {type.description && <p className="api-rt-desc">{type.description}</p>}
            {type.kind === 'SCALAR' && !type.description && <p className="api-rt-desc">A single value, such as text or a number.</p>}
            {type.interfaces.length > 0 && <p className="api-rt-desc">Implements {links(type.interfaces)}</p>}
            {type.kind === 'INTERFACE' && type.possibleTypes.length > 0 && <p className="api-rt-desc">Implemented by {links(type.possibleTypes)}</p>}
            {type.kind === 'UNION' && <p className="api-rt-desc">One of {links(type.possibleTypes)}. Select their fields with <span className="mono">... on {type.possibleTypes[0] ?? 'Type'}</span>.</p>}
            {type.fields.length > 0 && (
                <ul className="api-rt-fields">
                    {type.fields.filter(keep).map(field => (
                        <FieldItem key={field.name} field={field} insertable parentName={type.name} onInsert={onInsert} onShowType={onShowType} />
                    ))}
                </ul>
            )}
            {type.inputFields.length > 0 && (
                <ul className="api-rt-fields">
                    {type.inputFields.filter(keep).map(field => (
                        <FieldItem key={field.name} field={field} parentName={type.name} onShowType={onShowType} />
                    ))}
                </ul>
            )}
            {type.enumValues.length > 0 && (
                <ul className="api-rt-fields">
                    {type.enumValues.filter(keep).map(value => (
                        <li key={value.name} className="api-rt-field">
                            <div className="api-rt-field-sig">
                                <span className="api-rt-field-name mono">{value.name}</span>
                                {value.deprecated && <span className="badge badge-warning">Deprecated</span>}
                            </div>
                            {value.description && <p className="api-rt-desc">{value.description}</p>}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    )
}

/**
 * The schema from Load schema: types (root types first), their fields with
 * arguments, types and descriptions, enum values and input fields, with a
 * search. Clicking a field inserts it into the query; clicking a type shows it.
 */
export default function SchemaExplorer({ state, onInsert }) {
    const searchId = useId()
    const [search, setSearch] = useState('')
    const [open, setOpen] = useState(() => new Set()) // types opened while browsing
    const [closed, setClosed] = useState(() => new Set()) // matches closed while searching
    const listRef = useRef(null)
    const focusRef = useRef(null) // a type to bring into view once it's rendered
    const deferred = useDeferredValue(search)
    const schema = state.phase === 'done' ? state.schema : null
    const results = useMemo(() => (schema ? searchSchema(schema, deferred) : []), [schema, deferred])
    const searching = deferred.trim() !== ''

    useLayoutEffect(() => {
        const name = focusRef.current
        if (!name || !listRef.current) return
        const head = listRef.current.querySelector(`[data-type="${CSS.escape(name)}"]`)
        if (!head) return
        focusRef.current = null
        head.scrollIntoView({ block: 'nearest' })
        head.focus()
    })

    const toggle = (name) => {
        const update = (prev) => {
            const next = new Set(prev)
            if (next.has(name)) next.delete(name)
            else next.add(name)
            return next
        }
        if (searching) setClosed(update)
        else setOpen(update)
    }

    const showType = (name) => {
        setSearch('')
        setClosed(new Set())
        setOpen(prev => new Set(prev).add(name))
        focusRef.current = name
    }

    if (state.phase === 'idle') {
        return (
            <EmptyState icon={BookOpen} title="No schema loaded">
                Load schema asks the endpoint for its types and fields with the standard introspection query. Then click a field to add it to the query.
            </EmptyState>
        )
    }
    if (state.phase === 'loading') {
        return (
            <div className="api-rt-waiting" role="status">
                <Loader2 size={28} className="spin" aria-hidden="true" />
                Loading the schema…
            </div>
        )
    }
    if (state.phase === 'failed') {
        if (state.failure?.kind === 'network') return <NetworkFailure failure={state.failure} />
        return (
            <StatusBanner tone="danger" title="Couldn’t load the schema">
                <p>{state.message}</p>
                {state.errors?.length > 0 && (
                    <ul className="api-rt-causes">{state.errors.slice(0, 5).map((e, i) => <li key={i}>{e.message}</li>)}</ul>
                )}
            </StatusBanner>
        )
    }

    const { roots } = schema
    const rootOf = (name) => Object.keys(ROOT_LABELS).find(op => roots[op] === name)
    return (
        <div className="api-rt-stack">
            <div className="api-rt-line api-rt-spread">
                <div className="api-rt-filter api-rt-schema-search">
                    <Search size={14} aria-hidden="true" />
                    <label htmlFor={searchId} className="sr-only">Search the schema</label>
                    <input
                        id={searchId}
                        type="search"
                        value={search}
                        onChange={e => {
                            setSearch(e.target.value)
                            setClosed(new Set())
                        }}
                        placeholder="Search types and fields"
                        spellCheck={false}
                        autoComplete="off"
                    />
                </div>
                <span className="field-hint" style={{ marginTop: 0 }}>{plural(schema.types.length, 'type')}</span>
            </div>
            <p className="field-hint" style={{ marginTop: 0 }}>Click a field to add it to the query at the caret; click a type to see it.</p>
            {results.length === 0 ? (
                <p className="api-rt-no-match">{`Nothing in the schema matches “${deferred.trim()}”.`}</p>
            ) : (
                <ul ref={listRef} className="api-rt-types" aria-label="Types">
                    {results.slice(0, SHOW_LIMIT).map(({ type, fields }) => {
                        const expanded = searching ? !closed.has(type.name) : open.has(type.name)
                        const root = rootOf(type.name)
                        const count = type.fields.length ? plural(type.fields.length, 'field')
                            : type.inputFields.length ? plural(type.inputFields.length, 'field')
                                : type.enumValues.length ? plural(type.enumValues.length, 'value')
                                    : type.possibleTypes.length ? plural(type.possibleTypes.length, 'type') : ''
                        return (
                            <li key={type.name} className="api-rt-type">
                                <button type="button" className="api-rt-type-head" aria-expanded={expanded} data-type={type.name} onClick={() => toggle(type.name)}>
                                    <span className="badge">{KINDS[type.kind] ?? type.kind.toLowerCase()}</span>
                                    <span className="mono api-rt-type-name">{type.name}</span>
                                    {root && <span className="badge api-rt-named-type">{ROOT_LABELS[root]}</span>}
                                    {count && <span className="api-rt-meta">{count}</span>}
                                </button>
                                {expanded && <TypeDetails type={type} only={fields} onInsert={onInsert} onShowType={showType} />}
                            </li>
                        )
                    })}
                </ul>
            )}
            {results.length > SHOW_LIMIT && (
                <p className="field-hint" style={{ marginTop: 0 }}>Showing {SHOW_LIMIT} of {results.length.toLocaleString()} types. Search to find the others.</p>
            )}
        </div>
    )
}
