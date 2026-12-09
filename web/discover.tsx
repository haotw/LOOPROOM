import { useState } from 'react'
import type { FormEvent } from 'react'
import { readableDate, useResource } from './api'
import type { GameCard, User } from './api'
import { Cover, ErrorPanel, Icon, Link, Loading, useNavigate } from './ui'

const formats = new Intl.NumberFormat('zh-CN')

function browseHref(query: string, favorites: boolean) {
  const params = new URLSearchParams()
  if (query) params.set('q', query)
  if (favorites) params.set('favorites', '1')
  return query || favorites ? '/?' + params.toString() : '/'
}

function GameTile({ game }: { game: GameCard }) {
  return <article className="game-tile">
    <Link className="game-link" href={`/games/${encodeURIComponent(game.id)}`} aria-label={`查看 ${game.title} 的详情`}>
      <Cover src={game.coverUrl} />
      <div className="game-tile-body">
        <div className="tile-title"><h3>{game.title}</h3><span className="tile-arrow"><Icon name="rise" size={18} /></span></div>
        <p>{game.description}</p>
        <div className="tags">{game.tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}</div>
        <div className="tile-meta"><span><Icon name="user" size={14} />{game.author}</span>{game.publishedAt && <time dateTime={game.publishedAt}>{readableDate(game.publishedAt)}</time>}</div>
        <span className="tile-play-count">{formats.format(game.playCount ?? 0)} 次游玩</span>
      </div>
    </Link>
  </article>
}

export function Discover({ query, favorites, user }: { query: string, favorites: boolean, user?: User | null }) {
  const navigate = useNavigate()
  const browse = browseHref(query, favorites && !!user)
  const { data, error, reload } = useResource<{ games: GameCard[] }>('/games' + browse.slice(1))
  const [selectedTag, setSelectedTag] = useState('')
  const games = data?.games ?? []
  const featured = !query && !favorites
    ? games.find((game) => game.protocolVersion === 2 && game.tags.includes('竞技场'))
      ?? games.find((game) => game.protocolVersion === 2) ?? games.find((game) => game.tags.includes('原创机制')) ?? games[0]
    : undefined
  const tags = [...new Set(games.flatMap((game) => game.tags))].slice(0, 6)
  const activeTag = tags.includes(selectedTag) ? selectedTag : ''
  const filtered = activeTag ? games.filter((game) => game.tags.includes(activeTag)) : games
  const favoritesHref = browseHref(query, true)

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const searchText = String(new FormData(event.currentTarget).get('q') ?? '').trim()
    setSelectedTag('')
    navigate(browseHref(searchText, favorites))
  }

  return <div className="page-wrap discover">
    <section className="discover-intro" aria-labelledby="discover-title" data-enter>
      <div className="intro-heading">
        <div><h1 id="discover-title">{favorites ? '我的收藏' : '发现游戏'}<span>.</span></h1>{!query && !favorites && <p>玩社区创作的游戏，或用 AI 做出你自己的玩法。</p>}</div>
        {data && (!favorites || user) && <span className="library-count"><span className="status-dot" /> {filtered.length} 款{query || favorites || activeTag ? '游戏' : '公开游戏'}</span>}
      </div>
      {featured && <article className="feature" data-moment="cover-reveal">
        <Cover src={featured.coverUrl} priority />
        <div className="feature-copy">
          <span className="feature-label"><Icon name="spark" size={15} />精选游戏</span>
          <h2><Link href={`/games/${encodeURIComponent(featured.id)}`}>{featured.title}</Link></h2>
          <p>{featured.description}</p>
          <div className="feature-actions">
            <Link className="button button-primary" href={`/play/${encodeURIComponent(featured.id)}`}><Icon name="play" size={18} />立即游玩</Link>
            <span className="feature-mode"><Icon name="keyboard" size={18} />{featured.protocolVersion === 2 ? '键鼠操作' : '键盘操作'}</span>
          </div>
        </div>
      </article>}
    </section>

    <section className={featured ? 'catalog' : 'catalog catalog-compact'} aria-labelledby="catalog-title">
      <div className="catalog-heading">
        <h2 id="catalog-title"><Icon name="grid" size={19} />{query ? '搜索结果' : '游戏大厅'}</h2>
        <nav className="catalog-views" aria-label="游戏列表">
          <Link className="button button-quiet" aria-current={!favorites ? 'page' : undefined} href={browseHref(query, false)}>公开游戏</Link>
          <Link className="button button-quiet" aria-current={favorites ? 'page' : undefined} href={user ? favoritesHref : `/login?next=${encodeURIComponent(favoritesHref)}`}>我的收藏</Link>
        </nav>
      </div>
      {(!favorites || user) && <div className="catalog-tools">
        <form className="catalog-search" key={query} role="search" aria-label="搜索游戏" onSubmit={search}>
          <label className="sr-only" htmlFor="game-search">搜索游戏标题、简介、作者或标签</label>
          <input type="search" id="game-search" name="q" placeholder="搜索游戏标题、作者或标签" defaultValue={query} maxLength={120} />
          <button className="button button-primary" type="submit">搜索游戏</button>
          {query && <Link className="button button-quiet" href={browseHref('', favorites)} onClick={() => setSelectedTag('')}>清除搜索</Link>}
        </form>
        {tags.length > 0 && <div className="tag-filters" aria-label="按标签筛选">
          <button type="button" aria-pressed={!activeTag} onClick={() => setSelectedTag('')}>全部标签</button>
          {tags.map((tag) => <button type="button" key={tag} aria-pressed={activeTag === tag} onClick={() => setSelectedTag(tag)}>{tag}</button>)}
        </div>}
      </div>}
      {favorites && !user
        ? <div className="notice"><p>登录后可查看已收藏的游戏。</p><Link className="button button-outline" href={`/login?next=${encodeURIComponent(favoritesHref)}`}>登录账号</Link></div>
        : <>
          {error && <ErrorPanel message={error} retry={reload} />}
          {!data && !error && <Loading>正在读取街机目录…</Loading>}
          {data && filtered.length === 0 && <div className="notice" role="status"><Icon name="joystick" /><p>{query ? `没有找到与「${query}」匹配的游戏。` : favorites ? '你还没有收藏游戏。' : '还没有公开游戏。'}</p></div>}
          {filtered.length > 0 && <div className="game-grid">{filtered.map((game) => <GameTile key={game.id} game={game} />)}</div>}
        </>}
    </section>
  </div>
}
