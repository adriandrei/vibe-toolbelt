// Placeholder shown before there's anything to display.
export default function EmptyState({ icon: Icon, title, children, className = '', style }) {
    return (
        <div className={`empty-state ${className}`} style={style}>
            {Icon && <span className="empty-state-icon" aria-hidden="true"><Icon size={22} /></span>}
            {title && <div className="empty-state-title">{title}</div>}
            {children && <div className="empty-state-body">{children}</div>}
        </div>
    )
}
