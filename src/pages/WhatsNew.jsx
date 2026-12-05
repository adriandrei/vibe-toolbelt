import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { Sparkles } from 'lucide-react'
import PageHeader from '../components/ui/PageHeader'
import { useDocumentTitle } from '../hooks/useDocumentTitle'
import { useWhatsNew } from '../hooks/useWhatsNew'
import { CHANGELOG } from '../config/changelog'
import { getTool, isNewTool } from '../config/tools'

const formatDate = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })

function Item({ item }) {
    const tool = item.tool ? getTool(item.tool) : null
    if (!tool) return <li>{item.text}</li>
    return (
        <li>
            <Link to={tool.path} className="whats-new-tool">{tool.label}</Link>
            {isNewTool(tool) && <span className="badge badge-primary badge-new">New</span>}
            {': '}
            {item.text}
        </li>
    )
}

export default function WhatsNew() {
    useDocumentTitle('What’s new')
    const { markSeen } = useWhatsNew()

    // Opening this page counts as having seen everything on it
    useEffect(() => {
        markSeen()
    }, [markSeen])

    return (
        <div className="page page-narrow">
            <PageHeader icon={Sparkles} title="What’s new" subtitle="New tools and improvements, newest first." />
            {CHANGELOG.map((entry) => (
                <section key={entry.date} className="card whats-new-entry" aria-labelledby={`whats-new-${entry.date}`}>
                    <h2 id={`whats-new-${entry.date}`} className="whats-new-title">{entry.title}</h2>
                    <time className="whats-new-date" dateTime={entry.date}>{formatDate(entry.date)}</time>
                    <ul className="whats-new-list">
                        {entry.items.map((item, i) => <Item key={i} item={item} />)}
                    </ul>
                </section>
            ))}
        </div>
    )
}
