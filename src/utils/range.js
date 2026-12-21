/**
 * Style that fills a range input's track up to its thumb (see global.css).
 *
 *   <input type="range" min={0} max={50} value={v} style={rangeFill(v, 0, 50)} />
 */
export function rangeFill(value, min = 0, max = 100) {
    const fraction = max > min ? (Number(value) - min) / (max - min) : 0
    return { '--range-fill': Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0 }
}
