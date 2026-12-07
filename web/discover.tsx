import { useState } from 'react'
import { readableDate, useResource } from './api'
import type { GameCard } from './api'
import { Cover, ErrorPanel, Icon, Link, Loading } from './ui'

function GameTile({ game }: { game: GameCard }) {
  return <article className="game-tile">
    <Link className="game-link" href={`/play/${game.id}`} aria-label={`游玩 ${game.title}`}>
      <Cover src={game.coverUrl} />
      <div className="game-tile-body">
        <div className="tile-title"><h3>{game.title}</h3><span className="tile-arrow"><Icon name="rise" size={18} /></span></div>
        <p>{game.description}</p>
        <div className="tags">{game.tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}</div>
        <div className="tile-meta"><span><Icon name="user" size={14} />{game.author}</span>{game.publishedAt && <time dateTime={game.publishedAt}>{readableDate(game.publishedAt)}</time>}</div>
      </div>
    </Link>
  </article>
}

export function Discover() {
  const { data, error, reload } = useResource<{ games: GameCard[] }>('/games')
  const [selectedTag, setSelectedTag] = useState('')
  const games = data?.games ?? []
  const featured = games.find((game) => game.protocolVersion === 2 && game.tags.includes('竞技场'))
    ?? games.find((game) => game.protocolVersion === 2) ?? games.find((game) => game.tags.includes('原创机制')) ?? games[0]
  const tags = [...new Set(games.flatMap((game) => game.tags))].slice(0, 6)
  const filtered = selectedTag ? games.filter((game) => game.tags.includes(selectedTag)) : games

  return <div className="page-wrap discover">
    <section className="discover-intro" aria-labelledby="discover-title" data-enter>
      <div className="intro-heading">
        <div><h1 id="discover-title">发现游戏<span>.</span></h1><p>玩社区创作的游戏，或用 AI 做出你自己的玩法。</p></div>
        {data && <span className="library-count"><span className="status-dot" /> {games.length} 款公开游戏</span>}
      </div>
      {error && <ErrorPanel message={error} retry={reload} />}
      {!data && !error && <Loading>正在读取街机目录…</Loading>}
      {featured && <article className="feature" data-moment="cover-reveal">
        <Cover src={featured.coverUrl} priority />
        <div className="feature-copy">
          <span className="feature-label"><Icon name="spark" size={15} />精选游戏</span>
          <h2>{featured.title}</h2>
          <p>{featured.description}</p>
          <div className="feature-actions">
            <Link className="button button-primary" href={`/play/${featured.id}`}><Icon name="play" size={18} />立即游玩</Link>
            <span className="feature-mode"><Icon name="keyboard" size={18} />{featured.protocolVersion === 2 ? '键鼠操作' : '键盘操作'}</span>
          </div>
        </div>
      </article>}
      {data && !featured && <div className="notice"><Icon name="joystick" />还没有公开游戏。<Link className="text-link" href="/create">创作游戏 <Icon name="arrow" size={16} /></Link></div>}
    </section>

    {featured && <section className="catalog" aria-labelledby="catalog-title">
      <div className="catalog-heading">
        <h2 id="catalog-title"><Icon name="grid" size={19} />游戏大厅</h2>
        {tags.length > 0 && <div className="tag-filters" aria-label="按标签筛选">
          <button type="button" aria-pressed={!selectedTag} onClick={() => setSelectedTag('')}>全部</button>
          {tags.map((tag) => <button type="button" key={tag} aria-pressed={selectedTag === tag} onClick={() => setSelectedTag(tag)}>{tag}</button>)}
        </div>}
      </div>
      <div className="game-grid">{filtered.map((game) => <GameTile key={game.id} game={game} />)}</div>
    </section>}
  </div>
}
