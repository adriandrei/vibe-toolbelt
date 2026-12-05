import { useMemo, useState } from 'react'
import { Clock, Loader2, Workflow, X } from 'lucide-react'
import CodeBlock from '../ui/CodeBlock'
import CopyButton from '../ui/CopyButton'
import EmptyState from '../ui/EmptyState'
import SegmentedControl from '../ui/SegmentedControl'
import StatusBanner from '../ui/StatusBanner'
import { formatBytes } from '../../utils/download'
import { getStatusCategory } from '../../utils/httpStatus'
import { prettyJson } from '../../utils/realtime'
import NetworkFailure from './NetworkFailure'

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`

function formatDuration(ms) {
    if (ms < 1000) return `${Math.round(ms)} ms`
    return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
}

function StatusBadge({ status, text }) {
    const cat = getStatusCategory(status)
    const style = cat ? { color: cat.color, background: cat.bg, borderColor: cat.border } : { color: 'var(--danger)', background: 'var(--danger-bg)', borderColor: 'var(--danger-border)' }
    return <span className="badge mono" style={{ ...style, fontSize: '0.8rem' }}>{`${status} ${text}`.trim()}</span>
}

function ErrorList({ errors, onGoTo }) {
    return (
        <div className="api-rt-gql-errors">
            <h3 className="section-title api-rt-gql-errors-title">{plural(errors.length, 'error')}</h3>
            <ol className="api-rt-gql-error-list">
                {errors.map((error, i) => (
                    <li key={i} className="api-rt-gql-error">
                        <p className="api-rt-gql-message">{error.message}</p>
                        {(error.path || error.locations.length > 0 || error.extensions) && (
                            <dl className="api-rt-gql-meta">
                                {error.path && (
                                    <div>
                                        <dt>Path</dt>
                                        <dd className="mono">{error.path}</dd>
                                    </div>
                                )}
                                {error.locations.length > 0 && (
                                    <div>
                                        <dt>{error.locations.length === 1 ? 'Location' : 'Locations'}</dt>
                                        <dd>
                                            {error.locations.map((loc, j) => (
                                                <button
                                                    key={j}
                                                    type="button"
                                                    className="btn btn-sm btn-ghost api-rt-gql-location"
                                                    onClick={() => onGoTo(loc.line, loc.column)}
                                                    title="Show this place in the query"
                                                >
                                                    line {loc.line}, column {loc.column}
                                                </button>
                                            ))}
                                        </dd>
                                    </div>
                                )}
                                {error.extensions && (
                                    <div>
                                        <dt>Extensions</dt>
                                        <dd><pre className="mono api-rt-gql-extensions">{JSON.stringify(error.extensions, null, 2)}</pre></dd>
                                    </div>
                                )}
                            </dl>
                        )}
                    </li>
                ))}
            </ol>
        </div>
    )
}

/**
 * The result of a GraphQL request: status, time and size as on the HTTP
 * side, then the errors (message, path, locations that show the place in the
 * query, extensions) and the data, re-indented without changing any value.
 * Raw shows the whole body, Headers the response headers.
 */
export default function GraphqlResponse({ run, onGoTo, onCancel }) {
    const [view, setView] = useState('result')
    const response = run.phase === 'done' ? run.response : null
    const prettyData = useMemo(() => (response?.dataText ? prettyJson(response.dataText) : ''), [response])
    const prettyExtensions = useMemo(() => (response?.extensionsText ? prettyJson(response.extensionsText) : ''), [response])

    if (run.phase === 'loading') {
        return (
            <div className="api-rt-waiting" role="status">
                <Loader2 size={28} className="spin" aria-hidden="true" />
                Waiting for the response…
                <button type="button" className="btn btn-sm btn-secondary" onClick={onCancel}><X size={14} aria-hidden="true" /> Cancel</button>
            </div>
        )
    }
    if (run.phase === 'failed' && run.failure) {
        if (run.failure.kind === 'network') return <NetworkFailure failure={run.failure} />
        if (run.failure.kind === 'cancelled') return <StatusBanner tone="info" title="Request cancelled">No response was received.</StatusBanner>
        return <StatusBanner tone="danger" title="The browser refused to send this request">{run.failure.message}</StatusBanner>
    }
    if (!response) {
        return (
            <EmptyState icon={Workflow} title="No response yet">
                Run a query to see its data and errors. Load schema lists the types and fields you can ask for.
            </EmptyState>
        )
    }

    const headerText = response.headers.map(([k, v]) => `${k}: ${v}`).join('\n')
    return (
        <div className="api-rt-stack">
            <div className="api-rt-line api-rt-spread">
                <div className="api-rt-status" role="status">
                    <StatusBadge status={response.status} text={response.statusText} />{' '}
                    <span><Clock size={12} aria-hidden="true" style={{ verticalAlign: '-1px' }} /> {formatDuration(response.time)}</span>{' '}
                    <span>{formatBytes(response.size)}</span>
                </div>
                <SegmentedControl
                    ariaLabel="Response view"
                    size="sm"
                    value={view}
                    onChange={setView}
                    options={[
                        { value: 'result', label: 'Result' },
                        { value: 'raw', label: 'Raw' },
                        { value: 'headers', label: `Headers (${response.headers.length})` },
                    ]}
                />
            </div>

            {view === 'result' && (
                <>
                    {response.errors.length > 0 && <ErrorList errors={response.errors} onGoTo={onGoTo} />}
                    {response.dataText !== null && (
                        <div className="api-rt-stack">
                            <div className="api-rt-line api-rt-spread">
                                <h3 className="section-title">Data</h3>
                                <CopyButton text={prettyData} label="Copy data" />
                            </div>
                            <div className="api-rt-scroll" tabIndex={0} role="region" aria-label="Response data">
                                <CodeBlock code={prettyData} language="json" showCopy={false} />
                            </div>
                        </div>
                    )}
                    {!response.json && (
                        <StatusBanner tone="warning" title="The response isn’t a JSON object">
                            It’s {response.contentType ? <span className="mono">{response.contentType}</span> : 'sent without a Content-Type'}
                            {response.parseError ? `, and doesn’t parse: ${response.parseError}` : ''}. GraphQL servers answer with JSON; Raw shows what came back.
                        </StatusBanner>
                    )}
                    {response.json && response.dataText === null && response.errors.length === 0 && (
                        <p className="field-hint" style={{ marginTop: 0 }}>The response has neither data nor errors. Raw shows what came back.</p>
                    )}
                    {response.extensionsText !== null && (
                        <div className="api-rt-stack">
                            <h3 className="section-title">Extensions</h3>
                            <CodeBlock code={prettyExtensions} language="json" showCopy={false} />
                        </div>
                    )}
                </>
            )}

            {view === 'raw' && (
                response.text ? (
                    <div className="api-rt-stack">
                        <div className="api-rt-line api-rt-spread">
                            <h3 className="section-title">Body</h3>
                            <CopyButton text={response.text} label="Copy body" />
                        </div>
                        <div className="api-rt-scroll" tabIndex={0} role="region" aria-label="Response body">
                            <CodeBlock code={response.prettyText ?? response.text} language={response.prettyText ? 'json' : 'text'} showCopy={false} />
                        </div>
                    </div>
                ) : <p className="field-hint" style={{ marginTop: 0 }}>The response had no body.</p>
            )}

            {view === 'headers' && (
                <div className="api-rt-stack">
                    <div className="api-rt-line api-rt-spread">
                        <h3 className="section-title">Response headers</h3>
                        <CopyButton text={headerText} label="Copy headers" />
                    </div>
                    {response.headers.length === 0 ? (
                        <p className="field-hint" style={{ marginTop: 0 }}>No headers are visible to this page.</p>
                    ) : (
                        <dl className="code-well api-rt-headers">
                            {response.headers.map(([k, v], i) => (
                                <div key={`${k}-${i}`}>
                                    <dt className="mono">{k}</dt>
                                    <dd className="mono">{v}</dd>
                                </div>
                            ))}
                        </dl>
                    )}
                </div>
            )}
        </div>
    )
}
