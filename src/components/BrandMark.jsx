import { Wand2 } from 'lucide-react'

/** The app's logo: the same tile as the favicon and the installed icon, in the current accent colour. */
export default function BrandMark({ size = 28 }) {
    return (
        <span className="brand-mark" style={{ '--brand-mark-size': `${size}px` }} aria-hidden="true">
            <Wand2 size={Math.round(size * 0.6)} strokeWidth={2.25} />
        </span>
    )
}
