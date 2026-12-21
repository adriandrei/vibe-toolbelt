import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { ChevronDown, Forward, Workflow } from 'lucide-react'
import { usePipeline } from '../contexts/PipelineContext'
import { usePane } from '../contexts/pane'
import { FALLBACK_ICON, getTool } from '../config/tools'
import { sendTargets } from '../utils/sendTargets'
import { openInTool } from '../utils/smartNav'
import './SendMenu.css'

const GAP = 6
const MARGIN = 8

function Menu({ id, anchor, text, from, onClose }) {
    const navigate = useNavigate()
    const { sendText } = usePipeline()
    const ref = useRef(null)
    const [position, setPosition] = useState(null)
    const { label, targets } = useMemo(() => sendTargets(text, { from }), [text, from])

    // Below the button, or above it when there's more room there. Fixed to the
    // window, so that cards and scrolling panels don't cut it off.
    const place = useCallback(() => {
        const button = anchor.getBoundingClientRect()
        if (button.bottom < 0 || button.top > window.innerHeight) {
            onClose()
            return
        }
        const menu = { width: ref.current.offsetWidth, height: ref.current.scrollHeight + 2 }
        const below = window.innerHeight - button.bottom - GAP - MARGIN
        const above = button.top - GAP - MARGIN
        const up = menu.height > below && above > below
        setPosition({
            left: Math.max(MARGIN, Math.min(button.right - menu.width, window.innerWidth - menu.width - MARGIN)),
            top: up ? Math.max(MARGIN, button.top - GAP - menu.height) : Math.max(MARGIN, button.bottom + GAP),
            maxHeight: Math.max(120, up ? above : below),
        })
    }, [anchor, onClose])
    useLayoutEffect(place, [place])

    // Once it's placed: until then it's hidden, and can't take the focus
    const placed = position !== null
    useEffect(() => {
        if (placed) ref.current.querySelector('[role="menuitem"]')?.focus({ preventScroll: true })
    }, [placed])

    useEffect(() => {
        const outside = (event) => {
            if (!ref.current?.contains(event.target) && !anchor.contains(event.target)) onClose()
        }
        // Stays with its button when the page scrolls
        const moved = (event) => {
            if (event.type === 'resize' || !ref.current?.contains(event.target)) place()
        }
        document.addEventListener('pointerdown', outside)
        window.addEventListener('scroll', moved, true)
        window.addEventListener('resize', moved)
        return () => {
            document.removeEventListener('pointerdown', outside)
            window.removeEventListener('scroll', moved, true)
            window.removeEventListener('resize', moved)
        }
    }, [anchor, onClose, place])

    const onKeyDown = (event) => {
        const items = [...ref.current.querySelectorAll('[role="menuitem"]')]
        const index = items.indexOf(document.activeElement)
        const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: -1 }[event.key]
        if (next !== undefined) {
            event.preventDefault()
            items.at(next % items.length)?.focus()
        } else if (event.key === 'Escape' || event.key === 'Tab') {
            event.preventDefault()
            event.stopPropagation()
            onClose()
            anchor.focus()
        }
    }

    const choose = (action) => {
        onClose()
        anchor.focus()
        action()
    }

    return createPortal(
        <div
            ref={ref}
            id={id}
            role="menu"
            tabIndex={-1}
            aria-label="Send to"
            className="send-menu"
            style={position ?? { visibility: 'hidden' }}
            onKeyDown={onKeyDown}
        >
            {targets.length > 0
                ? <div className="send-menu-title" role="presentation">{label ? `Open this ${label.replace(/\s*\(.*\)$/, '')} in` : 'Open this in'}</div>
                : <div className="send-menu-title" role="presentation">Too long to open directly</div>}
            {targets.map(({ tool: path, mode }) => {
                const tool = getTool(path)
                const Icon = tool.icon || FALLBACK_ICON
                return (
                    <button key={path} type="button" role="menuitem" tabIndex={-1} className="send-menu-item" onClick={() => choose(() => openInTool(navigate, path, { input: text, ...(mode ? { mode } : {}) }))}>
                        <Icon size={16} aria-hidden="true" /> {tool.title}
                    </button>
                )
            })}
            <div className="send-menu-line" role="separator" />
            <button type="button" role="menuitem" tabIndex={-1} className="send-menu-item" onClick={() => choose(() => sendText(text, { source: from }))}>
                <Workflow size={16} aria-hidden="true" />
                <span>Keep in the pipeline<span className="send-menu-hint">for any tool’s “Use pipeline” button</span></span>
            </button>
        </div>,
        document.body
    )
}

/**
 * "Send to…" button for a tool's output: a menu of the tools that fit the text
 * (utils/sendTargets.js), and the pipeline for all others.
 */
export default function SendMenu({ text, disabled = false, label = 'Send to…', style, className = '' }) {
    const { path } = usePane()
    const menuId = useId()
    const [anchor, setAnchor] = useState(null)
    const isDisabled = disabled || typeof text !== 'string' || text === ''
    const open = anchor !== null && !isDisabled
    const close = useCallback(() => setAnchor(null), [])

    return (
        <>
            <button
                type="button"
                className={`btn btn-sm btn-ghost ${className}`}
                aria-haspopup="menu"
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                onClick={(event) => setAnchor(open ? null : event.currentTarget)}
                disabled={isDisabled}
                title="Open this result in another tool"
                style={style}
            >
                <Forward size={14} aria-hidden="true" /> {label} <ChevronDown size={12} aria-hidden="true" />
            </button>
            {open && <Menu id={menuId} anchor={anchor} text={text} from={path} onClose={close} />}
        </>
    )
}
