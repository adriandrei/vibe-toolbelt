// Geometry and drawing for the Screenshot Redactor (src/pages/Redact.jsx).
//
// An area is { id, x, y, w, h, style, color } in image pixels, always whole
// numbers inside the image, so that no edge pixel is only partly covered.
import { releaseCanvas, scaleRegion } from './image'

export const AREA_STYLES = [
    { value: 'cover', label: 'Cover' },
    { value: 'pixelate', label: 'Pixelate' },
    { value: 'blur', label: 'Blur' },
]

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

/** The whole-pixel rectangle between two points, inside a W×H image. */
export function rectBetween(a, b, W, H) {
    const left = clamp(Math.floor(Math.min(a.x, b.x)), 0, W - 1)
    const top = clamp(Math.floor(Math.min(a.y, b.y)), 0, H - 1)
    const right = clamp(Math.ceil(Math.max(a.x, b.x)), left + 1, W)
    const bottom = clamp(Math.ceil(Math.max(a.y, b.y)), top + 1, H)
    return { x: left, y: top, w: right - left, h: bottom - top }
}

/** The rectangle moved by dx, dy without leaving the image. */
export function moveRect(rect, dx, dy, W, H) {
    return { ...rect, x: clamp(Math.round(rect.x + dx), 0, W - rect.w), y: clamp(Math.round(rect.y + dy), 0, H - rect.h) }
}

/** The rectangle with one corner ('nw', 'ne', 'sw', 'se') moved by dx, dy. */
export function resizeRect(rect, corner, dx, dy, W, H) {
    const west = corner.includes('w')
    const north = corner.includes('n')
    const fixed = { x: west ? rect.x + rect.w : rect.x, y: north ? rect.y + rect.h : rect.y }
    const moved = { x: (west ? rect.x : rect.x + rect.w) + dx, y: (north ? rect.y : rect.y + rect.h) + dy }
    return { ...rect, ...rectBetween(fixed, moved, W, H) }
}

/**
 * Block size for pixelating or blurring an area. Small blocks can be matched
 * against known fonts to recover text, so blocks are at least 10 px, and an
 * area around a line of text gets only two rows of them.
 */
export function blockSize({ w, h }, W, H) {
    const largest = Math.max(16, Math.max(W, H) * 0.025)
    return Math.max(10, Math.round(Math.min(Math.min(w, h) / 2, largest)))
}

/** Draws one area onto the canvas that holds the image. */
export function drawArea(ctx, area) {
    const { x, y, w, h, style, color } = area
    const { canvas } = ctx
    ctx.save()
    if (style === 'cover') {
        // Clear first: a translucent colour must not let anything through
        ctx.clearRect(x, y, w, h)
        ctx.fillStyle = '#000'
        ctx.fillRect(x, y, w, h)
        ctx.fillStyle = color || '#000'
        ctx.fillRect(x, y, w, h)
        ctx.restore()
        return
    }
    // All that's left of the area is one averaged pixel per block. The original
    // is cleared, so transparent images don't keep it underneath.
    const block = blockSize(area, canvas.width, canvas.height)
    const small = scaleRegion({ image: canvas, vector: false }, x, y, w, h, Math.ceil(w / block), Math.ceil(h / block))
    ctx.clearRect(x, y, w, h)
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(small, 0, 0, small.width, small.height, x, y, w, h)
    if (style === 'blur') {
        ctx.beginPath()
        ctx.rect(x, y, w, h)
        ctx.clip()
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(small, 0, 0, small.width, small.height, x, y, w, h)
    }
    ctx.restore()
    releaseCanvas(small)
}

/** The image with every area applied, on `canvas`. */
export function drawRedacted(canvas, source, areas) {
    if (canvas.width !== source.width || canvas.height !== source.height) {
        canvas.width = source.width
        canvas.height = source.height
    }
    const ctx = canvas.getContext('2d')
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(source, 0, 0)
    for (const area of areas) drawArea(ctx, area)
}

// Undo history: { past, areas, future }
export const EMPTY_HISTORY = { past: [], areas: [], future: [] }
const HISTORY_LIMIT = 200

export function commit(history, areas) {
    return { past: [...history.past, history.areas].slice(-HISTORY_LIMIT), areas, future: [] }
}

export function undo(history) {
    if (!history.past.length) return history
    return { past: history.past.slice(0, -1), areas: history.past.at(-1), future: [history.areas, ...history.future] }
}

export function redo(history) {
    if (!history.future.length) return history
    return { past: [...history.past, history.areas], areas: history.future[0], future: history.future.slice(1) }
}
