import type { RemixSource } from './api'
import { Link } from './ui'

export function RemixCredit({ source }: { source: RemixSource }) {
  const title = `《${source.title}》`
  return <p className="remix-credit">
    Remix 自 {source.available === false
      ? title
      : <Link className="text-link" href={`/games/${encodeURIComponent(source.gameId)}`}>{title}</Link>}
    {' · 原作者 '}{source.author}
  </p>
}
