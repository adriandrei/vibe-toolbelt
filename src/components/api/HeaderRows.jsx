import { useId } from 'react'
import { Plus, Trash2, TriangleAlert } from 'lucide-react'
import { isForbiddenHeader } from '../../utils/codeGenerator'

const COMMON_HEADERS = ['Accept', 'Authorization', 'Cache-Control', 'Content-Type', 'Last-Event-ID', 'X-API-Key', 'X-Request-ID']

let rowCounter = 0
const newRowId = () => `api-h${++rowCounter}`

/**
 * Editable header rows ({ id, key, value }) for the stream and GraphQL
 * clients, as on the HTTP side: a name (with common header suggestions), a
 * value and a remove button per row, and a note on headers browsers drop.
 */
export default function HeaderRows({ rows, onChange }) {
    const listId = useId()
    const update = (id, field, value) => onChange(rows.map(r => (r.id === id ? { ...r, [field]: value } : r)))
    return (
        <div className="api-rt-stack">
            <datalist id={listId}>
                {COMMON_HEADERS.map(h => <option key={h} value={h} />)}
            </datalist>
            {rows.length === 0 && <p className="field-hint" style={{ marginTop: 0 }}>No headers yet.</p>}
            {rows.map((row, i) => (
                <div key={row.id}>
                    <div className="api-rt-kv">
                        <input type="text" value={row.key} onChange={e => update(row.id, 'key', e.target.value)} placeholder="Header" aria-label={`Header ${i + 1} name`} list={listId} spellCheck={false} autoComplete="off" />
                        <input type="text" value={row.value} onChange={e => update(row.id, 'value', e.target.value)} placeholder="Value" aria-label={`Header ${i + 1} value`} spellCheck={false} autoComplete="off" />
                        <button type="button" className="icon-btn" onClick={() => onChange(rows.filter(r => r.id !== row.id))} aria-label={`Remove header ${i + 1}`}>
                            <Trash2 size={16} aria-hidden="true" />
                        </button>
                    </div>
                    {isForbiddenHeader(row.key) && (
                        <div className="field-hint api-rt-row-note">
                            <TriangleAlert size={12} aria-hidden="true" /> Browsers don’t let pages send this header.
                        </div>
                    )}
                </div>
            ))}
            <div>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => onChange([...rows, { id: newRowId(), key: '', value: '' }])} style={{ color: 'var(--primary-text)' }}>
                    <Plus size={14} aria-hidden="true" /> Add header
                </button>
            </div>
        </div>
    )
}
