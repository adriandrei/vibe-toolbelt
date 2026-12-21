import { useEffect, useRef, useState } from 'react'
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom'
import { ChevronDown, ChevronRight, Moon, Pin, Search, Star, Sun, X } from 'lucide-react'
import BrandMark from './BrandMark'
import { useFavorites } from '../hooks/useFavorites'
import { useLocalStorage } from '../hooks/useLocalStorage'
import { useTheme } from './ThemeProvider'
import { usePipeline } from '../contexts/PipelineContext'
import { ALL_TOOLS, SETTINGS_TOOL, TOOL_CATEGORIES, isNewTool, searchTools } from '../config/tools'
import { BRAND } from '../config/brand'
import { useWhatsNew } from '../hooks/useWhatsNew'

function NavItem({ item, onNavigate, isFav, onToggleFav, showPin }) {
    const { setPinnedToolRoute, pinnedToolRoute } = usePipeline()
    const isPinned = pinnedToolRoute === item.path

    return (
        <div className="nav-item-wrapper">
            <NavLink to={item.path} end onClick={onNavigate} className="sidebar-link">
                <item.icon size={16} aria-hidden="true" />
                <span className="sidebar-link-label">{item.label}</span>
                {isNewTool(item) && <span className="badge badge-primary badge-new">New</span>}
            </NavLink>

            <div className="nav-item-actions">
                {showPin && item.path !== '/' && (
                    <button
                        type="button"
                        className={`fav-btn icon-btn icon-btn-sm ${isPinned ? 'active' : ''}`}
                        title={isPinned ? 'Unpin from split view' : 'Pin to split view'}
                        aria-label={isPinned ? `Unpin ${item.label}` : `Pin ${item.label} to split view`}
                        aria-pressed={isPinned}
                        onClick={() => setPinnedToolRoute(isPinned ? null : item.path)}
                        style={{ color: isPinned ? 'var(--primary-text)' : undefined }}
                    >
                        <Pin size={14} fill={isPinned ? 'currentColor' : 'none'} aria-hidden="true" />
                    </button>
                )}
                <button
                    type="button"
                    className={`fav-btn icon-btn icon-btn-sm ${isFav ? 'active' : ''}`}
                    aria-label={isFav ? `Remove ${item.label} from favorites` : `Add ${item.label} to favorites`}
                    aria-pressed={isFav}
                    title={isFav ? 'Remove from favorites' : 'Add to favorites'}
                    onClick={() => onToggleFav(item.path)}
                    style={{ color: isFav ? 'var(--warning)' : undefined }}
                >
                    <Star size={14} fill={isFav ? 'currentColor' : 'none'} aria-hidden="true" />
                </button>
            </div>
        </div>
    )
}

function CategoryGroup({ category, collapsed, onToggle, children }) {
    const listId = `nav-${category.id}`
    return (
        <div className="sidebar-group">
            <button type="button" className="sidebar-heading" aria-expanded={!collapsed} aria-controls={listId} onClick={onToggle}>
                {category.name}
                {collapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
            </button>
            {!collapsed && <div id={listId}>{children}</div>}
        </div>
    )
}

function ThemeToggle() {
    const { theme, toggle } = useTheme()
    const isDark = theme === 'dark'
    return (
        <button
            type="button"
            onClick={toggle}
            className="btn btn-secondary btn-sm"
            aria-label={`Switch to ${isDark ? 'light' : 'dark'} mode`}
            style={{ flex: 1 }}
        >
            {isDark ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
            {isDark ? 'Light mode' : 'Dark mode'}
        </button>
    )
}

export default function Sidebar({ isOpen, isDesktop, onClose, onOpenSearch }) {
    const [query, setQuery] = useState('')
    const [activeIndex, setActiveIndex] = useState(0)
    const { favorites, toggleFavorite } = useFavorites()
    const [collapsed, setCollapsed] = useLocalStorage('pt-sidebar-collapsed', [])
    const { unseen } = useWhatsNew()
    const navigate = useNavigate()
    const { pathname } = useLocation()
    const searchRef = useRef(null)
    const navRef = useRef(null)

    // Keep the current tool in view: a page opened from a link, the palette or a
    // redirect can be far down the list. Scrolls the list only, never the page.
    useEffect(() => {
        const nav = navRef.current
        const link = nav?.querySelector('[aria-current="page"]')
        if (!link) return
        const box = nav.getBoundingClientRect()
        const row = link.getBoundingClientRect()
        if (row.top < box.top || row.bottom > box.bottom) nav.scrollTop += row.top - box.top - (box.height - row.height) / 2
    }, [pathname])

    const searchResults = query.trim() ? searchTools(query) : null
    const favItems = favorites.map(path => ALL_TOOLS.find(t => t.path === path)).filter(Boolean)
    const collapsedList = Array.isArray(collapsed) ? collapsed : []

    const afterNavigate = () => {
        if (!isDesktop) onClose()
    }

    const goTo = (path) => {
        setQuery('')
        navigate(path)
        afterNavigate()
    }

    const renderItem = (item) => (
        <NavItem
            key={item.path}
            item={item}
            onNavigate={afterNavigate}
            isFav={favorites.includes(item.path)}
            onToggleFav={toggleFavorite}
            showPin={isDesktop}
        />
    )

    return (
        <>
            {!isDesktop && (
                <div
                    aria-hidden="true"
                    onClick={onClose}
                    style={{
                        position: 'fixed',
                        inset: 0,
                        background: 'var(--overlay)',
                        opacity: isOpen ? 1 : 0,
                        pointerEvents: isOpen ? 'auto' : 'none',
                        transition: 'opacity 0.3s',
                        zIndex: 45,
                    }}
                />
            )}

            <aside
                className="sidebar-fixed"
                aria-label="Tools"
                // Off-screen on small screens: keep it out of the tab order
                inert={!isOpen}
                onKeyDown={(e) => {
                    if (e.key === 'Escape' && !isDesktop) onClose()
                }}
                style={{
                    position: 'fixed',
                    top: 0,
                    left: 0,
                    bottom: 0,
                    width: 'var(--sidebar-width)',
                    maxWidth: '85vw',
                    zIndex: 50,
                    borderRight: '1px solid var(--border)',
                    transform: isOpen ? 'translateX(0)' : 'translateX(-100%)',
                    transition: 'transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                    display: 'flex',
                    flexDirection: 'column',
                    background: 'var(--bg-panel)',
                }}
            >
                <div className="sidebar-top">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <Link to="/" onClick={() => { setQuery(''); afterNavigate() }} className="brand">
                            <BrandMark />
                            {BRAND.name}
                        </Link>
                        {!isDesktop && (
                            <button type="button" className="icon-btn" aria-label="Close menu" onClick={onClose}>
                                <X size={20} aria-hidden="true" />
                            </button>
                        )}
                    </div>

                    <div style={{ position: 'relative' }}>
                        <Search size={16} aria-hidden="true" style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-dim)', pointerEvents: 'none' }} />
                        <input
                            ref={searchRef}
                            type="search"
                            placeholder="Search tools…"
                            aria-label="Search tools"
                            value={query}
                            onChange={e => {
                                setQuery(e.target.value)
                                setActiveIndex(0)
                            }}
                            onKeyDown={e => {
                                if (!searchResults?.length) return
                                if (e.key === 'ArrowDown') {
                                    e.preventDefault()
                                    setActiveIndex(i => Math.min(i + 1, searchResults.length - 1))
                                } else if (e.key === 'ArrowUp') {
                                    e.preventDefault()
                                    setActiveIndex(i => Math.max(i - 1, 0))
                                } else if (e.key === 'Enter') {
                                    e.preventDefault()
                                    goTo(searchResults[Math.min(activeIndex, searchResults.length - 1)].path)
                                } else if (e.key === 'Escape') {
                                    setQuery('')
                                }
                            }}
                            autoComplete="off"
                            style={{ padding: '7px 34px', fontSize: '0.875rem' }}
                        />
                        {query && (
                            <button
                                type="button"
                                className="icon-btn icon-btn-sm"
                                onClick={() => { setQuery(''); searchRef.current?.focus() }}
                                aria-label="Clear search"
                                style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)' }}
                            >
                                <X size={14} aria-hidden="true" />
                            </button>
                        )}
                    </div>
                </div>

                <nav ref={navRef} aria-label="Tool categories" className="sidebar-nav">
                    {searchResults ? (
                        <>
                            <div className="sidebar-heading" aria-live="polite">
                                {searchResults.length ? `${searchResults.length} result${searchResults.length === 1 ? '' : 's'}` : 'No tools found'}
                            </div>
                            {searchResults.length === 0 && (
                                <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenSearch}>
                                    Try the command palette
                                </button>
                            )}
                            {searchResults.map((item, i) => (
                                <div key={item.path} style={{ outline: i === activeIndex ? '1px solid var(--primary-border)' : 'none', borderRadius: 'var(--radius-md)' }}>
                                    {renderItem(item)}
                                </div>
                            ))}
                        </>
                    ) : (
                        <>
                            {favItems.length > 0 && (
                                <div className="sidebar-group">
                                    <div className="sidebar-heading">Favorites</div>
                                    {favItems.map(renderItem)}
                                </div>
                            )}
                            {TOOL_CATEGORIES.map(category => (
                                <CategoryGroup
                                    key={category.id}
                                    category={category}
                                    collapsed={collapsedList.includes(category.id)}
                                    onToggle={() => setCollapsed(prev => {
                                        const list = Array.isArray(prev) ? prev : []
                                        return list.includes(category.id) ? list.filter(id => id !== category.id) : [...list, category.id]
                                    })}
                                >
                                    {category.items.map(renderItem)}
                                </CategoryGroup>
                            ))}
                        </>
                    )}
                </nav>

                <div style={{ padding: 'var(--space-md)', borderTop: '1px solid var(--border)', display: 'flex', flexWrap: 'wrap', gap: 'var(--space-sm)' }}>
                    <ThemeToggle />
                    <NavLink
                        to={SETTINGS_TOOL.path}
                        onClick={afterNavigate}
                        className="btn btn-secondary btn-sm"
                        aria-label="Settings"
                        title="Settings: appearance and AI"
                    >
                        <SETTINGS_TOOL.icon size={14} aria-hidden="true" />
                        <span>Settings</span>
                    </NavLink>
                    <div style={{ width: '100%', display: 'flex', justifyContent: 'center', gap: 'var(--space-md)', fontSize: '0.75rem' }}>
                        <Link to="/whats-new" onClick={afterNavigate} className="whats-new-link" style={{ color: 'var(--text-dim)' }}>
                            What’s new
                            {unseen.length > 0 && <span className="whats-new-dot"><span className="sr-only"> (updates you haven’t seen)</span></span>}
                        </Link>
                        <Link to="/privacy" onClick={afterNavigate} style={{ color: 'var(--text-dim)' }}>Privacy</Link>
                        <Link to="/terms" onClick={afterNavigate} style={{ color: 'var(--text-dim)' }}>Terms</Link>
                    </div>
                </div>
            </aside>
        </>
    )
}
