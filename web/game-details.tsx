import { useRef, useState } from 'react'
import { errorText, post, readableDate, RequestError, useResource } from './api'
import type { GameEngagement, PublicGameVersion, User } from './api'
import { Cover, ErrorPanel, Icon, Link, Loading } from './ui'

const counts = new Intl.NumberFormat('zh-CN')

function Engagement({ game, user }: { game: PublicGameVersion, user?: User | null }) {
  const initial = { likeCount: game.likeCount, liked: game.liked, favorited: game.favorited }
  const [updated, setUpdated] = useState<GameEngagement>()
  const [saving, setSaving] = useState<'like' | 'favorite'>()
  const [error, setError] = useState('')
  const busy = useRef(false)
  const state = updated ?? initial
  const loginHref = '/login?next=' + encodeURIComponent(`/games/${game.id}`)

  async function toggle(kind: 'like' | 'favorite') {
    if (!user || busy.current) return
    busy.current = true
    setSaving(kind)
    setError('')
    try {
      setUpdated(await post<GameEngagement>(`/games/${encodeURIComponent(game.id)}/${kind}`, {
        enabled: kind === 'like' ? !state.liked : !state.favorited,
      }))
    } catch (failure) {
      setError(failure instanceof RequestError && failure.status === 401
        ? '登录已过期，请刷新页面后重新登录。' : errorText(failure))
    } finally {
      busy.current = false
      setSaving(undefined)
    }
  }

  return <>
    <dl className="detail-counts">
      <div><dt>游玩次数</dt><dd>{counts.format(game.playCount ?? 0)}</dd></div>
      <div><dt>点赞</dt><dd aria-live="polite">{counts.format(state.likeCount ?? 0)}</dd></div>
    </dl>
    <div className="detail-actions">
      <Link className="button button-primary" href={`/play/${encodeURIComponent(game.id)}`}><Icon name="play" />立即游玩</Link>
      {user ? <>
        <button className="button button-quiet" type="button" aria-pressed={state.liked} disabled={!!saving} onClick={() => void toggle('like')}>{saving === 'like' ? '保存中…' : '点赞'}</button>
        <button className="button button-quiet" type="button" aria-pressed={state.favorited} disabled={!!saving} onClick={() => void toggle('favorite')}>{saving === 'favorite' ? '保存中…' : '收藏'}</button>
      </> : <Link className="button button-quiet" href={loginHref}>登录后点赞或收藏</Link>}
    </div>
    {error && <ErrorPanel message={error} />}
  </>
}

export function GameDetails({ id, user }: { id: string, user?: User | null }) {
  const { data: game, error, reload } = useResource<PublicGameVersion>(`/games/${encodeURIComponent(id)}`)
  return <div className="page-wrap game-details-page">
    <Link href="/" className="back-link"><Icon name="back" size={16} />返回发现页</Link>
    {error && <ErrorPanel message={error} retry={reload} />}
    {!error && !game && <Loading>正在读取游戏详情…</Loading>}
    {game && <article className="game-details" aria-labelledby="game-details-title" data-enter>
      <div className="game-details-copy">
        <div className="intro-heading">
          <div><h1 id="game-details-title">{game.title}</h1><p>{game.description}</p></div>
        </div>
        <div className="game-details-meta">
          <span><Icon name="user" size={16} />{game.author}</span>
          {game.publishedAt && <time dateTime={game.publishedAt}>{readableDate(game.publishedAt)}</time>}
        </div>
        {game.tags.length > 0 && <div className="tags">{game.tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}</div>}
        <Engagement key={`${game.versionId}-${user?.id ?? 'guest'}`} game={game} user={user} />
      </div>
      <div className="game-details-media" data-moment="cover-reveal"><Cover src={game.coverUrl} priority /></div>
      {game.instructions && <section className="game-details-instructions" aria-labelledby="detail-instructions-heading">
        <h2 id="detail-instructions-heading"><Icon name="keyboard" />玩法说明</h2>
        <p>{game.instructions}</p>
      </section>}
    </article>}
  </div>
}
