import { METHOD_COLORS } from './methods'

export default function MethodLabel({ method, style }) {
    return <span className="mono" style={{ fontWeight: 700, fontSize: '0.75rem', color: METHOD_COLORS[method] ?? 'var(--text-muted)', ...style }}>{method}</span>
}
