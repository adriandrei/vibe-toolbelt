/**
 * Standard page heading: icon tile, h1 and subtitle on the left, actions on the
 * right. In a narrow pane the actions wrap below the title.
 */
export default function PageHeader({ icon: Icon, title, subtitle, actions, className = '' }) {
    return (
        <header className={`page-header ${className}`}>
            {Icon && <span className="icon-tile icon-tile-lg" aria-hidden="true"><Icon size={22} /></span>}
            <div className="page-header-text">
                <h1 className="page-title">{title}</h1>
                {subtitle && <p className="page-subtitle">{subtitle}</p>}
            </div>
            {actions && <div className="page-header-actions">{actions}</div>}
        </header>
    )
}
