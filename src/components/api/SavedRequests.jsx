import { useId, useState } from 'react'
import { ChevronRight, Trash2 } from 'lucide-react'
import MethodLabel from './MethodLabel'
import './importDialog.css'

const FILTER_FROM = 9
const COLLAPSE_FROM = 25 // requests; longer lists start with their groups closed
// [[key, items], …] in the order the keys first appear
function groupBy(items, keyOf) {
    const map = new Map()
    for (const item of items) {
        const key = keyOf(item)
        if (map.has(key)) map.get(key).push(item)
        else map.set(key, [item])
    }
    return [...map]
}
const requestOf = (item) => (item.request !== null && typeof item.request === 'object' ? item.request : item)

function Items({ items, loadedId, onLoad, onDelete }) {
    return (
        <ul className="auto-grid api-saved-grid">
            {items.map(item => {
                const { method, url } = requestOf(item)
                return (
                    <li key={item.id} className={`api-saved-item ${item.id === loadedId ? 'is-loaded' : ''}`}>
                        <button type="button" className="btn btn-sm btn-ghost api-saved-load" onClick={() => onLoad(item)} title={`Load “${item.name}”`}>
                            <MethodLabel method={method} style={{ minWidth: '3.2rem' }} />
                            <span className="api-saved-text">
                                <span className="api-saved-name">{item.name}</span>
                                <span className="mono api-saved-url">{url}</span>
                            </span>
                        </button>
                        <button type="button" className="icon-btn icon-btn-sm" aria-label={`Delete saved request “${item.name}”`} onClick={() => onDelete(item)}>
                            <Trash2 size={14} aria-hidden="true" />
                        </button>
                    </li>
                )
            })}
        </ul>
    )
}

function Group({ name, items, open, onToggle, onDeleteGroup, ...props }) {
    const id = useId()
    const folders = groupBy(items, item => item.folder ?? '')
    return (
        <div>
            <div className="api-saved-group-head">
                <button type="button" className="api-saved-toggle" aria-expanded={open} aria-controls={open ? id : undefined} onClick={onToggle}>
                    <ChevronRight size={16} aria-hidden="true" /> {name} <span className="badge">{items.length}</span>
                </button>
                <button type="button" className="icon-btn icon-btn-sm" aria-label={`Delete all requests of “${name}”`} onClick={() => onDeleteGroup(name)}>
                    <Trash2 size={14} aria-hidden="true" />
                </button>
            </div>
            {open && (
                <div id={id}>
                    {folders.map(([folder, list]) => (
                        <div key={folder}>
                            {folder && <h3 className="api-saved-folder">{folder}</h3>}
                            <Items items={list} {...props} />
                        </div>
                    ))}
                </div>
            )}
        </div>
    )
}

/**
 * The API Tester's saved requests: the ones saved one by one, then a group
 * per imported API (`group`), split by its folders or tags (`folder`).
 */
export default function SavedRequests({ items, loadedId, onLoad, onDelete, onDeleteGroup }) {
    const filterId = useId()
    const [filter, setFilter] = useState('')
    const [toggled, setToggled] = useState({}) // group name → open, once the user chose
    const query = filter.trim().toLowerCase()
    const matching = query
        ? items.filter(item => `${requestOf(item).method} ${item.name} ${item.group ?? ''} ${item.folder ?? ''} ${requestOf(item).url}`.toLowerCase().includes(query))
        : items
    const own = matching.filter(item => !item.group)
    const groups = groupBy(matching.filter(item => item.group), item => String(item.group))
    const isOpen = (name, list) => (query ? true : toggled[name] ?? (items.length < COLLAPSE_FROM || list.some(item => item.id === loadedId)))
    const props = { loadedId, onLoad, onDelete }

    return (
        <>
            {items.length >= FILTER_FROM && (
                <div>
                    <label htmlFor={filterId} className="sr-only">Filter saved requests</label>
                    <input id={filterId} type="search" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Filter saved requests…" autoComplete="off" />
                </div>
            )}
            <div className="api-saved">
                {own.length > 0 && <Items items={own} {...props} />}
                {groups.map(([name, list]) => (
                    <Group
                        key={name}
                        name={name}
                        items={list}
                        open={isOpen(name, list)}
                        onToggle={() => setToggled(prev => ({ ...prev, [name]: !isOpen(name, list) }))}
                        onDeleteGroup={onDeleteGroup}
                        {...props}
                    />
                ))}
                {!matching.length && <p className="field-hint" style={{ margin: 0 }}>No saved request matches “{filter}”.</p>}
            </div>
        </>
    )
}
