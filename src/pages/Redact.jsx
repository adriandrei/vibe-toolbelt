import { useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { Copy, Download, EyeOff, ImagePlus, Loader2, Plus, Redo2, Sparkles, Trash2, Undo2, X } from 'lucide-react'
import ToolHeader from '../components/ui/ToolHeader'
import ColorField from '../components/ui/ColorField'
import FileDropZone from '../components/ui/FileDropZone'
import Modal from '../components/ui/Modal'
import SegmentedControl from '../components/ui/SegmentedControl'
import StatusBanner from '../components/ui/StatusBanner'
import { useToast } from '../components/ToastProvider'
import { usePane } from '../contexts/pane'
import { useIncomingFiles } from '../hooks/useIncomingFiles'
import { useLeaveGuard } from '../hooks/useLeaveGuard'
import { downloadBlob, splitFilename } from '../utils/download'
import { FORMATS, createCanvas, encodeCanvas, getEncoderSupport, loadImage, releaseCanvas } from '../utils/image'
import { isMacPlatform } from '../utils/palette'
import { AREA_STYLES, EMPTY_HISTORY, commit, drawRedacted, moveRect, rectBetween, redo, resizeRect, undo } from '../utils/redactImage'
import './Redact.css'

const ACCEPT = 'image/*,.heic,.heif'
const CORNERS = ['nw', 'ne', 'sw', 'se']
const OUTPUTS = ['image/png', 'image/jpeg', 'image/webp']
const MIN_DRAG = 4 // screen pixels; anything shorter is a click
const UNDO_KEYS = isMacPlatform ? '⌘Z' : 'Ctrl+Z'

const canCopyImages = () => typeof window !== 'undefined' && window.isSecureContext && typeof window.ClipboardItem === 'function' && !!navigator.clipboard?.write
const styleLabel = (style) => AREA_STYLES.find(s => s.value === style)?.label ?? style
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`

// Built-in example: a settings page with made-up personal data
const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540" font-family="Arial, Helvetica, sans-serif">
<rect width="960" height="540" fill="#f4f5f7"/><rect width="960" height="56" fill="#1f2937"/>
<text x="28" y="36" font-size="20" font-weight="700" fill="#fff">Acme Console</text><circle cx="920" cy="28" r="16" fill="#9ca3af"/>
<rect x="40" y="92" width="880" height="408" rx="12" fill="#fff" stroke="#e5e7eb"/>
<text x="72" y="142" font-size="24" font-weight="700" fill="#111827">Account settings</text>
<g font-size="17"><g fill="#6b7280"><text x="72" y="204">Name</text><text x="72" y="260">Email</text><text x="72" y="316">Card</text><text x="72" y="372">API key</text><text x="72" y="428">Plan</text></g>
<g fill="#111827"><text x="260" y="204">Jordan Example</text><text x="260" y="260">jordan@example.com</text><text x="260" y="316">4242 4242 4242 4242</text><text x="260" y="372" font-family="monospace">acme-example-key-0000-1111-2222</text><text x="260" y="428">Team, 12 seats</text></g></g>
</svg>`

function reducer(history, action) {
    switch (action.type) {
        case 'commit': return commit(history, action.areas)
        case 'undo': return undo(history)
        case 'redo': return redo(history)
        default: return EMPTY_HISTORY
    }
}

export default function Redact() {
    const toast = useToast()
    const { size: paneSize, kind } = usePane()
    const formatId = useId()
    const [doc, setDoc] = useState(null) // { name, width, height, canvas }
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState(null)
    const [pending, setPending] = useState(null) // a new image waiting for "Replace?"
    const [history, dispatch] = useReducer(reducer, EMPTY_HISTORY)
    const [draft, setDraft] = useState(null) // areas while a drag is going on
    const [selected, setSelected] = useState(null)
    const [style, setStyle] = useState('cover')
    const [color, setColor] = useState('#000000')
    const [zoom, setZoom] = useState('fit')
    const [type, setType] = useState('image/png')
    const [support, setSupport] = useState(null)
    const [busy, setBusy] = useState(false)
    const [savedAreas, setSavedAreas] = useState(null) // the areas last copied or downloaded

    const rootRef = useRef(null)
    const canvasRef = useRef(null)
    const areaRefs = useRef(new Map())
    const gesture = useRef(null)
    const loadId = useRef(0)
    const nextId = useRef(1)

    const areas = history.areas
    const shown = draft ?? areas
    const current = areas.find(a => a.id === selected) ?? null
    const unsaved = areas.length > 0 && savedAreas !== areas

    useLeaveGuard(unsaved, 'The redacted image hasn’t been copied or downloaded. Leave anyway?')

    useEffect(() => {
        let active = true
        getEncoderSupport().then(result => active && setSupport(result))
        return () => { active = false }
    }, [])

    // ------------------------------------------------------------ opening ---
    const open = async (file) => {
        const id = ++loadId.current
        setPending(null)
        setLoading(true)
        setError(null)
        try {
            const loaded = await loadImage(file)
            let canvas
            try {
                canvas = createCanvas(loaded.width, loaded.height)
                canvas.getContext('2d').drawImage(loaded.image, 0, 0, canvas.width, canvas.height)
            } finally {
                loaded.close()
            }
            if (loadId.current !== id) {
                releaseCanvas(canvas)
                return
            }
            setDoc({ name: file.name || 'screenshot.png', width: canvas.width, height: canvas.height, canvas })
            dispatch({ type: 'reset' })
            setSelected(null)
            setSavedAreas(null)
        } catch (err) {
            if (loadId.current === id) setError(err.message || 'The image couldn’t be opened.')
        } finally {
            if (loadId.current === id) setLoading(false)
        }
    }

    // Opening another image never throws away areas without asking
    const request = (file) => {
        if (unsaved) setPending(file)
        else open(file)
    }
    useIncomingFiles('/redact', ([file]) => request(file))

    const close = () => {
        loadId.current++
        setDoc(null)
        setPending(null)
        setError(null)
        dispatch({ type: 'reset' })
        setSelected(null)
    }

    // The full-size copy of the original is freed as soon as it isn't used
    useEffect(() => () => releaseCanvas(doc?.canvas), [doc])

    useLayoutEffect(() => {
        if (doc && canvasRef.current && doc.canvas.width) drawRedacted(canvasRef.current, doc.canvas, shown)
    }, [doc, shown])

    // ------------------------------------------------------------- areas ---
    const setAreas = useCallback((next) => dispatch({ type: 'commit', areas: next }), [])
    const change = (id, changes) => setAreas(areas.map(a => (a.id === id ? { ...a, ...changes } : a)))
    const focusArea = (id) => requestAnimationFrame(() => areaRefs.current.get(id)?.focus({ preventScroll: true }))

    const remove = (id) => {
        const index = areas.findIndex(a => a.id === id)
        const next = areas.filter(a => a.id !== id)
        setAreas(next)
        const neighbour = next[Math.min(index, next.length - 1)]
        setSelected(neighbour?.id ?? null)
        if (neighbour) focusArea(neighbour.id)
    }

    // For the keyboard: a new area in the middle, to move and resize with the arrow keys
    const addArea = () => {
        const { width: W, height: H } = doc
        const id = nextId.current++
        const rect = rectBetween({ x: Math.round(W * 0.35), y: Math.round(H * 0.45) }, { x: Math.round(W * 0.65), y: Math.round(H * 0.55) }, W, H)
        setAreas([...areas, { id, ...rect, style, color }])
        setSelected(id)
        focusArea(id)
    }

    const pick = (changes) => {
        if (changes.style) setStyle(changes.style)
        if (changes.color) setColor(changes.color)
        if (current) change(current.id, changes)
    }

    const toImage = (event) => {
        const rect = canvasRef.current.getBoundingClientRect()
        return { x: ((event.clientX - rect.left) * doc.width) / rect.width, y: ((event.clientY - rect.top) * doc.height) / rect.height }
    }

    const startDrag = (event, mode, area = null, corner = null) => {
        if (event.button !== 0 || gesture.current) return
        event.preventDefault()
        event.stopPropagation()
        event.currentTarget.setPointerCapture(event.pointerId)
        gesture.current = { mode, corner, area, pointer: event.pointerId, from: toImage(event), clientX: event.clientX, clientY: event.clientY, id: area?.id ?? nextId.current, areas: null }
        setSelected(area?.id ?? null)
        if (area) focusArea(area.id)
    }

    const drag = (event) => {
        const g = gesture.current
        if (!g || g.pointer !== event.pointerId) return
        if (!g.areas && Math.hypot(event.clientX - g.clientX, event.clientY - g.clientY) < MIN_DRAG) return
        const to = toImage(event)
        const { width: W, height: H } = doc
        const dx = to.x - g.from.x
        const dy = to.y - g.from.y
        if (g.mode === 'new') g.areas = [...areas, { id: g.id, ...rectBetween(g.from, to, W, H), style, color }]
        else {
            const next = g.mode === 'move' ? moveRect(g.area, dx, dy, W, H) : resizeRect(g.area, g.corner, dx, dy, W, H)
            g.areas = areas.map(a => (a.id === g.id ? next : a))
        }
        setDraft(g.areas)
    }

    const endDrag = (event, cancelled = false) => {
        const g = gesture.current
        if (!g || g.pointer !== event.pointerId) return
        gesture.current = null
        setDraft(null)
        if (!g.areas || cancelled) return
        if (g.mode === 'new') nextId.current++
        setAreas(g.areas)
        setSelected(g.id)
        focusArea(g.id)
    }
    const dragHandlers = { onPointerMove: drag, onPointerUp: endDrag, onPointerCancel: (event) => endDrag(event, true) }

    const onAreaKeyDown = (event, area) => {
        if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault()
            remove(area.id)
            return
        }
        const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key]
        if (!direction || event.ctrlKey || event.metaKey) return
        event.preventDefault()
        const step = event.altKey ? 1 : Math.max(1, Math.round(Math.max(doc.width, doc.height) / 200))
        const [dx, dy] = direction.map(d => d * step)
        change(area.id, event.shiftKey ? resizeRect(area, 'se', Math.max(dx, 1 - area.w), Math.max(dy, 1 - area.h), doc.width, doc.height) : moveRect(area, dx, dy, doc.width, doc.height))
    }

    // Undo and redo work wherever the focus is, except in text fields
    useEffect(() => {
        if (!doc) return undefined
        const onKeyDown = (event) => {
            if (!(event.ctrlKey || event.metaKey) || event.altKey) return
            const key = event.key.toLowerCase()
            if (key !== 'z' && key !== 'y') return
            const target = event.target
            if (target.closest?.('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return
            if (!rootRef.current?.contains(target) && !(kind === 'main' && target === document.body)) return
            event.preventDefault()
            dispatch({ type: key === 'y' || event.shiftKey ? 'redo' : 'undo' })
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [doc, kind])

    // ------------------------------------------------------------- output ---
    // The canvas on screen holds the full-size redacted image and nothing else
    const render = async (as) => {
        if (!canvasRef.current) throw new Error('The image isn’t ready yet.')
        return encodeCanvas(canvasRef.current, { type: as })
    }

    const copyImage = async () => {
        const current = areas
        try {
            // Safari needs the ClipboardItem right away, holding a promise
            await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': render('image/png') })])
            setSavedAreas(current)
            toast.success('Redacted image copied')
        } catch (err) {
            toast.error(`Couldn’t copy the image: ${err.message || 'the browser blocked clipboard access'}`)
        }
    }

    const download = async () => {
        const current = areas
        setBusy(true)
        try {
            downloadBlob(await render(type), `${splitFilename(doc.name).base || 'screenshot'}-redacted.${FORMATS[type].ext}`)
            setSavedAreas(current)
        } catch (err) {
            toast.error(err.message)
        } finally {
            setBusy(false)
        }
    }

    const activeStyle = current?.style ?? style
    const activeColor = current?.color ?? color
    const canCopy = canCopyImages()
    const position = (area) => ({
        left: `${(area.x / doc.width) * 100}%`, top: `${(area.y / doc.height) * 100}%`,
        width: `${(area.w / doc.width) * 100}%`, height: `${(area.h / doc.height) * 100}%`,
    })

    return (
        <div className="page page-wide" ref={rootRef}>
            <ToolHeader />

            {error && (
                <StatusBanner tone="danger" title="Can’t open this image">{error}</StatusBanner>
            )}

            {!doc ? (
                <div className="card redact-open">
                    <FileDropZone
                        accept={ACCEPT}
                        allowPaste
                        maxSizeMB={100}
                        disabled={loading}
                        onFiles={([file]) => request(file)}
                        icon={loading ? Loader2 : ImagePlus}
                        label={loading ? 'Opening…' : 'Paste a screenshot, drop an image or click to browse'}
                        hint="PNG, JPEG, WebP, HEIC… The image never leaves your device."
                    />
                    <button type="button" className="btn btn-ghost btn-sm" disabled={loading} onClick={() => open(new File([SAMPLE_SVG], 'sample.svg', { type: 'image/svg+xml' }))}>
                        <Sparkles size={14} aria-hidden="true" /> Try a sample screenshot
                    </button>
                </div>
            ) : (
                <div className={`redact-layout ${paneSize === 'lg' ? 'is-wide' : ''}`}>
                    <section className="card card-compact redact-editor" aria-label="Image">
                        <div className="redact-bar">
                            <span className="redact-name" title={doc.name}>{doc.name}</span>
                            <span className="redact-size">{doc.width} × {doc.height} px</span>
                            <SegmentedControl ariaLabel="Zoom" size="sm" value={zoom} onChange={setZoom} options={[{ value: 'fit', label: 'Fit' }, { value: 'actual', label: '100%' }]} />
                            <FileDropZone accept={ACCEPT} allowPaste compact maxSizeMB={100} onFiles={([file]) => request(file)} ariaLabel="Replace image" className="redact-replace">
                                <span>{loading ? 'Opening…' : 'Replace…'}</span>
                            </FileDropZone>
                            <button type="button" className="icon-btn icon-btn-sm" onClick={() => (unsaved ? setPending('close') : close())} aria-label="Close image" title="Close image">
                                <X size={16} aria-hidden="true" />
                            </button>
                        </div>

                        <div className="redact-viewport checkerboard" data-user-content>
                            <div className="redact-stage" onPointerDown={(event) => startDrag(event, 'new')} {...dragHandlers}>
                                <canvas
                                    ref={canvasRef}
                                    role="img"
                                    aria-label={`${doc.name} with ${plural(areas.length, 'area')} hidden`}
                                    className={zoom === 'fit' ? 'is-fit' : undefined}
                                    style={zoom === 'fit' ? undefined : { width: doc.width / (window.devicePixelRatio || 1) }}
                                />
                                {shown.map((area, index) => (
                                    <div key={area.id} className={`redact-area ${area.id === selected ? 'is-selected' : ''}`} style={position(area)}>
                                        <button
                                            ref={(node) => {
                                                if (node) areaRefs.current.set(area.id, node)
                                                else areaRefs.current.delete(area.id)
                                            }}
                                            type="button"
                                            className="redact-area-body"
                                            aria-label={`Area ${index + 1}: ${styleLabel(area.style)}, ${area.w} by ${area.h} pixels`}
                                            onFocus={() => setSelected(area.id)}
                                            onKeyDown={(event) => onAreaKeyDown(event, area)}
                                            onPointerDown={(event) => startDrag(event, 'move', area)}
                                            {...dragHandlers}
                                        />
                                        {area.id === selected && CORNERS.map(corner => (
                                            <span
                                                key={corner}
                                                aria-hidden="true"
                                                className={`redact-handle is-${corner}`}
                                                onPointerDown={(event) => startDrag(event, 'resize', area, corner)}
                                                {...dragHandlers}
                                            />
                                        ))}
                                    </div>
                                ))}
                            </div>
                        </div>

                        <p className="field-hint redact-hint">
                            {areas.length === 0
                                ? 'Drag over anything you want to hide.'
                                : <>Drag to add, move or resize. With an area selected: arrow keys move it, <span className="kbd">Shift</span> resizes, <span className="kbd">Delete</span> removes.</>}
                        </p>
                    </section>

                    <div className="redact-side">
                        <section className="card card-compact redact-panel" aria-label="Areas">
                            <div>
                                <span className="field-label">{current ? `Area ${areas.indexOf(current) + 1}` : 'New areas'}</span>
                                <SegmentedControl ariaLabel="How to hide" block value={activeStyle} onChange={value => pick({ style: value })} options={AREA_STYLES} />
                            </div>
                            {activeStyle === 'cover'
                                ? <ColorField label="Colour" value={activeColor} onChange={value => pick({ color: value })} />
                                : (
                                    <StatusBanner tone="warning">
                                        Hidden text can sometimes be guessed from its {activeStyle === 'blur' ? 'blur' : 'pixels'}. Use Cover for passwords, keys and names.
                                    </StatusBanner>
                                )}
                            <div className="redact-actions">
                                <button type="button" className="btn btn-sm btn-secondary" onClick={() => dispatch({ type: 'undo' })} disabled={!history.past.length} title={`Undo (${UNDO_KEYS})`}><Undo2 size={14} aria-hidden="true" /> Undo</button>
                                <button type="button" className="btn btn-sm btn-secondary" onClick={() => dispatch({ type: 'redo' })} disabled={!history.future.length}><Redo2 size={14} aria-hidden="true" /> Redo</button>
                                <button type="button" className="btn btn-sm btn-ghost" onClick={addArea}><Plus size={14} aria-hidden="true" /> Add area</button>
                                <button type="button" className="btn btn-sm btn-ghost" onClick={() => { setAreas([]); setSelected(null) }} disabled={!areas.length}>Clear all</button>
                            </div>
                            {areas.length > 0 && (
                                <ul className="redact-list" aria-label="Hidden areas">
                                    {areas.map((area, index) => (
                                        <li key={area.id} className={area.id === selected ? 'is-selected' : undefined}>
                                            <button type="button" className="redact-list-item" aria-pressed={area.id === selected} onClick={() => { setSelected(area.id); focusArea(area.id) }}>
                                                <span>{index + 1}. {styleLabel(area.style)}</span>
                                                <span className="mono redact-size">{area.w} × {area.h}</span>
                                            </button>
                                            <button type="button" className="icon-btn icon-btn-sm" aria-label={`Remove area ${index + 1}`} onClick={() => remove(area.id)}>
                                                <Trash2 size={14} aria-hidden="true" />
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </section>

                        <section className="card card-compact redact-panel" aria-label="Save">
                            {canCopy && (
                                <button type="button" className="btn btn-primary btn-block" onClick={copyImage} disabled={!areas.length}>
                                    <Copy size={16} aria-hidden="true" /> Copy image
                                </button>
                            )}
                            <div className="redact-download">
                                <label htmlFor={formatId} className="sr-only">File format</label>
                                <select id={formatId} value={type} onChange={e => setType(e.target.value)}>
                                    {OUTPUTS.filter(t => !support || support[t]).map(t => <option key={t} value={t}>{FORMATS[t].label}</option>)}
                                </select>
                                <button type="button" className={`btn ${canCopy ? 'btn-secondary' : 'btn-primary'}`} onClick={download} disabled={!areas.length || busy}>
                                    <Download size={16} aria-hidden="true" /> Download
                                </button>
                            </div>
                            <p className="field-hint redact-hint">
                                <EyeOff size={13} aria-hidden="true" />
                                <span>Hidden parts are removed from the saved image, not just covered up, and so is its metadata, such as the location.</span>
                            </p>
                        </section>
                    </div>
                </div>
            )}

            <Modal
                open={pending !== null}
                onClose={() => setPending(null)}
                title={pending === 'close' ? 'Close this image?' : 'Replace this image?'}
                size="sm"
                footer={(
                    <>
                        <button type="button" className="btn btn-ghost" onClick={() => setPending(null)}>Keep it</button>
                        <button type="button" className="btn btn-danger" onClick={() => (pending === 'close' ? close() : open(pending))}>{pending === 'close' ? 'Close' : 'Replace'}</button>
                    </>
                )}
            >
                <p style={{ color: 'var(--text-muted)' }}>{plural(areas.length, 'hidden area')} will be lost: this version hasn’t been copied or downloaded.</p>
            </Modal>
        </div>
    )
}
