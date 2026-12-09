import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { api, errorText, post, useResource } from './api'
import type { GameVersion, Mode, PublicationResult, Session, User } from './api'
import { Create } from './create'
import { Discover } from './discover'
import { GameDetails } from './game-details'
import { GameHistory, gameHistoryPath } from './game-history'
import { ModerationQueue, ReviewPanel } from './moderation'
import { Player } from './player/Player'
import type { PlayerStatus } from './player/Player'
import { PreviewRevisions } from './preview-revisions'
import { RemixCredit } from './remix-credit'
import { Brand, ErrorPanel, Icon, Link, Loading, RouteContext, useNavigate } from './ui'
import './styles.css'

function currentLocation() {
  return { path: window.location.pathname, search: window.location.search }
}

function Redirect({ to }: { to: string }) {
  const navigate = useNavigate()
  useEffect(() => navigate(to, true), [navigate, to])
  return <div className="page-wrap page-state"><Loading>正在跳转…</Loading></div>
}

function Auth({ register, next, onAuth }: { register: boolean, next: string, onAuth: () => void }) {
  const navigate = useNavigate()
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const target = next === '/create' ? '' : `?next=${encodeURIComponent(next)}`

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    setSending(true)
    setError('')
    try {
      await post(register ? '/register' : '/login', {
        email: String(fields.get('email')).trim(), password: String(fields.get('password')),
        ...(register ? { name: String(fields.get('name')).trim() || undefined } : {}),
      })
      onAuth()
      navigate(next, true)
    } catch (error) {
      setError(errorText(error))
    } finally {
      setSending(false)
    }
  }

  return <div className="page-wrap auth-page">
    <section className="auth-frame" data-enter>
      <div className="auth-visual" aria-hidden="true" data-moment="arcade-grid">
        <div className="auth-circuit" /><span className="auth-glyph"><Icon name="joystick" size={100} /></span>
        <span className="auth-visual-word">LOOP<br />ROOM<span>.</span></span>
      </div>
      <div className="auth-content">
        <h1>{register ? '创建账号' : '登录回路街机'}<span>.</span></h1>
        <p>{register ? '用邮箱注册，开始创作你的游戏。' : '登录后继续创作或管理你的游戏。'}</p>
        <form onSubmit={submit}>
          {register && <label>作者名 <small>选填</small><input name="name" autoComplete="nickname" maxLength={60} /></label>}
          <label>邮箱<input name="email" type="email" required autoComplete="email" maxLength={254} /></label>
          <label>密码 {register && <small>至少 8 个字符</small>}<input name="password" type="password" required minLength={register ? 8 : undefined} maxLength={128} autoComplete={register ? 'new-password' : 'current-password'} /></label>
          {error && <ErrorPanel message={error} />}
          <button type="submit" className="button button-primary" disabled={sending}>{sending ? '请稍候…' : register ? '创建账号' : '登录'}<Icon name="arrow" /></button>
        </form>
        <p className="auth-switch">{register ? '已有账号？' : '还没有账号？'} <Link href={`${register ? '/login' : '/register'}${target}`} className="text-link">{register ? '登录' : '注册账号'}</Link></p>
      </div>
    </section>
  </div>
}

function PlayContent({ game, preview, review, justPublished, mode, reload }: {
  game: GameVersion
  preview: boolean
  review: boolean
  justPublished: boolean
  mode: Mode
  reload: () => void
}) {
  const navigate = useNavigate()
  const [playerStatus, setPlayerStatus] = useState<PlayerStatus>('loading')
  const [confirmed, setConfirmed] = useState(false)
  const [allowRemix, setAllowRemix] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [publicationResult, setPublicationResult] = useState<PublicationResult>()
  const [error, setError] = useState('')
  const publishHeading = useRef<HTMLHeadingElement>(null)
  const publishedLink = useRef<HTMLDivElement>(null)
  const { title, author, description, instructions, tags, manifestUrl, manifestSha256, versionId, id, publishedAt } = game
  const canPublish = playerStatus === 'ready'
  const moderation = game.moderation ?? publicationResult
  const awaitingReview = moderation?.status === 'pending_review'
  const rejected = moderation?.status === 'rejected'
  const canRepublish = moderation?.status === 'approved'

  useEffect(() => {
    if (!preview || !awaitingReview) return
    const timer = window.setInterval(reload, 8000)
    return () => window.clearInterval(timer)
  }, [preview, awaitingReview, reload])

  function focusPublish() {
    const target = publishHeading.current ?? publishedLink.current
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'center' })
  }

  async function publish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!confirmed || !canPublish || publishing) return
    setError('')
    setPublishing(true)
    try {
      const result = await post<PublicationResult>(`/versions/${encodeURIComponent(versionId)}/publish`, { confirmed: true, allowRemix, republish: canRepublish })
      if (result.status === 'approved') {
        navigate(`/play/${encodeURIComponent(result.gameId)}?published=1`, true)
      } else {
        setPublicationResult(result)
        reload()
      }
    } catch (error) {
      setError(errorText(error))
    } finally {
      setPublishing(false)
    }
  }

  return <>
    {justPublished && <div className="notice published-notice" role="status"><Icon name="check" />游戏已发布，访客现在可以游玩。</div>}
    <div className="intro-heading play-heading" data-enter>
      <div><h1>{title}<span>.</span></h1><p><Icon name="user" size={16} />{author}</p></div>
      {preview && <span className={`mode-badge ${publishedAt ? 'live' : 'offline'}`}>
        <span className="status-dot" />{publishedAt ? '已发布版本' : awaitingReview ? '审核中' : rejected ? '已拒绝发布' : '私有草稿'}
      </span>}
    </div>
    <div className="play-layout">
      <section className="player-area" aria-label="游戏画面" data-moment="game-frame">
        <Player manifestUrl={manifestUrl} manifestSha256={manifestSha256} versionId={versionId}
          preview={preview || review} reportPlay={!review} onStatusChange={setPlayerStatus} />
      </section>
      <aside className="play-side">
        {preview && <PreviewRevisions versionId={versionId} mode={mode} focusPublish={focusPublish} />}
        {review && game.moderation && <ReviewPanel review={game.moderation} versionId={versionId} reload={reload} />}
        <section className="panel instructions" aria-labelledby="instructions-title">
          <div className="panel-heading"><h2 id="instructions-title"><Icon name="keyboard" />玩法说明</h2></div>
          <div className="panel-content"><p>{description}</p>{instructions && <p className="instruction-text">{instructions}</p>}
            {game.remixSource && <RemixCredit source={game.remixSource} />}
            <div className="tags">{tags.map((tag) => <span className="tag" key={tag}>{tag}</span>)}</div>
          </div>
        </section>
        {preview && publishedAt && <div className="published-link" ref={publishedLink} tabIndex={-1}>
          <Link className="button button-outline" href={`/play/${encodeURIComponent(id)}`}>打开公开游戏<Icon name="rise" /></Link>
        </div>}
        {preview && !publishedAt && (awaitingReview || rejected) && <section className="panel publish-panel" aria-labelledby="publish-title">
          <div className="panel-heading"><h2 id="publish-title" ref={publishHeading} tabIndex={-1}>
            <Icon name={awaitingReview ? 'clock' : 'alert'} />{awaitingReview ? '发布审核中' : '发布审核未通过'}
          </h2></div>
          <div className="panel-content">
            <p role="status">{moderation?.reason}</p>
            {game.publishedVersionId && <Link className="button button-outline" href={`/play/${encodeURIComponent(id)}`}>
              打开当前公开版本<Icon name="rise" />
            </Link>}
            {awaitingReview && <button type="button" className="button button-quiet" onClick={reload}>刷新审核状态</button>}
          </div>
        </section>}
        {preview && !publishedAt && !awaitingReview && !rejected && <form className="panel publish-panel" onSubmit={publish} aria-labelledby="publish-title">
          <div className="panel-heading"><h2 id="publish-title" ref={publishHeading} tabIndex={-1}><Icon name="globe" />发布游戏</h2></div>
          <div className="panel-content">
            <label className="confirm"><input type="checkbox" checked={confirmed} disabled={!canPublish || publishing} onChange={(event) => setConfirmed(event.currentTarget.checked)} />我已试玩，并确认公开此版本、封面和随版本打包的全部图片。</label>
            <label className="confirm"><input type="checkbox" checked={allowRemix} disabled={!canPublish || publishing} onChange={(event) => setAllowRemix(event.currentTarget.checked)} />允许其他玩家 Remix 此版本及随版本公开的素材。</label>
            {canRepublish && <p>此版本曾通过审核。</p>}
            {error && <ErrorPanel message={error} />}
            <button className="button button-primary" disabled={!confirmed || !canPublish || publishing} type="submit">
              {publishing ? '正在处理…' : canRepublish ? '重新发布此版本' : '提交发布审核'}<Icon name="arrow" />
            </button>
          </div>
        </form>}
        <details className="artifact-details play-details"><summary>游戏版本</summary><dl>
          <dt>游戏</dt><dd>{id}</dd><dt>版本</dt><dd>{versionId}</dd>
          <dt>Manifest</dt><dd><a className="text-link" href={manifestUrl} target="_blank" rel="noreferrer">{manifestUrl}</a></dd>
        </dl></details>
      </aside>
    </div>
  </>
}

function Play({ id, preview = false, review = false, published = false, mode = 'offline', returnToHistory = false }: {
  id: string
  preview?: boolean
  review?: boolean
  published?: boolean
  mode?: Mode
  returnToHistory?: boolean
}) {
  const { data, error, reload } = useResource<GameVersion>(`/${preview || review ? 'versions' : 'games'}/${encodeURIComponent(id)}`, preview)
  const reviewing = review || data?.reviewOnly === true
  const historyBack = !reviewing && preview && returnToHistory && data ? gameHistoryPath(data.id, 'versions') : undefined
  const back = reviewing ? '/moderation' : preview && data
    ? `/create?game=${encodeURIComponent(data.id)}` : preview ? '/create' : `/games/${encodeURIComponent(id)}`
  const backLabel = reviewing ? '返回复核队列' : historyBack ? '返回版本目录' : preview ? '返回创作台' : '返回游戏详情'
  const feedback = review && data && !data.reviewOnly ? '该版本当前无需你复核。' : error
  return <div className="page-wrap play-page">
    <Link href={historyBack ?? back} className="back-link"><Icon name="back" size={16} />{backLabel}</Link>
    {feedback && <ErrorPanel message={feedback} retry={error ? reload : undefined} />}
    {!error && !data && <Loading>正在读取游戏信息…</Loading>}
    {data && (!review || data.reviewOnly) && <PlayContent key={data.versionId} game={data} preview={preview && !reviewing}
      review={reviewing} justPublished={!preview && !reviewing && published} mode={mode} reload={reload} />}
  </div>
}

const historyRoute = /^\/create\/games\/([A-Za-z0-9_-]+)\/history\/?$/
const moderationRoute = /^\/moderation(?:\/([A-Za-z0-9_-]+))?\/?$/

function Header({ user, path, signedOut, checkingSession, canReviewContent }: {
  user?: User | null
  path: string
  signedOut: () => void
  checkingSession: boolean
  canReviewContent?: boolean
}) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const inCreate = path === '/create' || historyRoute.test(path) || path.startsWith('/preview/')
  const inDiscover = path === '/' || path.startsWith('/play/') || path.startsWith('/games/')

  async function logout() {
    setBusy(true)
    setError('')
    try {
      await post('/logout')
      signedOut()
    } catch (error) {
      setError(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  return <header className="site-header">
    <div className="page-wrap header-inner">
      <Brand />
      <nav className="primary-nav" aria-label="主导航">
        <Link href="/" aria-current={inDiscover ? 'page' : undefined}><Icon name="grid" size={16} />发现</Link>
        <Link href="/create" aria-current={inCreate ? 'page' : undefined}><Icon name="spark" size={16} />创作</Link>
        {user && canReviewContent && <Link href="/moderation" aria-current={path === '/moderation' || path.startsWith('/moderation/') ? 'page' : undefined}>
          <Icon name="check" size={16} />内容审核
        </Link>}
      </nav>
      <div className="session-actions">
        {user ? <><span className="header-user" title={user.name}><span className="user-avatar">{[...user.name][0]?.toUpperCase() || 'U'}</span><span>{user.name}</span></span><button className="button button-quiet logout" onClick={logout} disabled={busy}><Icon name="logout" size={17} /><span>退出</span></button></> :
          !checkingSession && <><Link className="header-login" href="/login">登录</Link><Link className="button button-outline header-register" href="/register">注册<Icon name="rise" size={15} /></Link></>}
      </div>
    </div>
    {error && <div className="page-wrap header-error"><ErrorPanel message={error} /></div>}
  </header>
}

function validNext(value: string | null): string {
  if (!value) return '/create'
  let url: URL
  try {
    url = new URL(value, location.origin)
  } catch {
    return '/create'
  }
  const supportedPath = url.pathname === '/' || url.pathname === '/create' || historyRoute.test(url.pathname)
    || /^\/games\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) || /^\/preview\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)
    || moderationRoute.test(url.pathname)
  if (url.origin === location.origin && supportedPath) return `${url.pathname}${url.search}`
  return '/create'
}

function App() {
  const [location, setLocation] = useState(currentLocation)
  const [session, setSession] = useState<Session>()
  const [sessionError, setSessionError] = useState('')
  const [sessionRevision, setSessionRevision] = useState(0)
  const main = useRef<HTMLElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    api<Session>('/session', { signal: controller.signal }).then(setSession, (error) => {
      if (!controller.signal.aborted) setSessionError(errorText(error))
    })
    return () => controller.abort()
  }, [sessionRevision])

  useEffect(() => {
    const handlePop = () => setLocation(currentLocation())
    window.addEventListener('popstate', handlePop)
    return () => window.removeEventListener('popstate', handlePop)
  }, [])

  const navigate = useCallback((href: string, replace = false) => {
    const old = currentLocation()
    if (href === `${old.path}${old.search}`) return
    if (replace) window.history.replaceState(null, '', href)
    else window.history.pushState(null, '', href)
    setLocation(currentLocation())
    window.scrollTo({ top: 0, behavior: 'instant' })
    main.current?.focus({ preventScroll: true })
  }, [])

  const { path, search } = location
  const params = new URLSearchParams(search)
  const play = path.match(/^\/(play|preview)\/([A-Za-z0-9_-]+)\/?$/)
  const details = path.match(/^\/games\/([A-Za-z0-9_-]+)\/?$/)
  const history = path.match(historyRoute)
  const review = path.match(moderationRoute)
  const protectedRoute = path === '/create' || Boolean(history || review) || play?.[1] === 'preview'
  const login = path === '/login' || path === '/register'
  const pageTitle = review ? '内容审核' : history ? '作品历史' : path === '/create' ? '游戏创作台'
    : path === '/login' ? '登录' : path === '/register' ? '注册'
    : play?.[1] === 'preview' ? '试玩草稿' : play ? '游玩' : details ? '游戏详情' : '发现游戏'
  useEffect(() => { document.title = `${pageTitle} · 回路街机` }, [pageTitle])

  let page: ReactNode
  if (path === '/') page = <Discover query={params.get('q')?.trim().slice(0, 120) ?? ''} favorites={params.get('favorites') === '1'} user={session?.user} />
  else if (details) page = <GameDetails id={details[1]} user={session?.user} key={details[1]} />
  else if (login || protectedRoute) {
    const next = validNext(params.get('next'))
    if (!session) page = <div className="page-wrap page-state">{sessionError ? <ErrorPanel message={sessionError} retry={() => { setSessionError(''); setSessionRevision((value) => value + 1) }} /> : <Loading>正在读取登录状态…</Loading>}</div>
    else if (protectedRoute && !session.user) page = <Redirect to={`/login?next=${encodeURIComponent(`${path}${search}`)}`} />
    else if (login && session.user) page = <Redirect to={next} />
    else if (login) page = <Auth key={path} register={path === '/register'} next={next} onAuth={() => {
      setSession(undefined)
      setSessionRevision((value) => value + 1)
    }} />
    else if (history) page = <GameHistory gameId={history[1]} query={params} />
    else if (review) {
      if (!session.canReviewContent) page = <div className="page-wrap page-state"><ErrorPanel message="此账号没有内容复核权限。" /></div>
      else page = review[1] ? <Play id={review[1]} review key={path} /> : <ModerationQueue />
    } else if (play) page = <Play id={play[2]} preview mode={session.mode} key={path} returnToHistory={params.get('from') === 'history'} />
    else page = <Create mode={session.mode} gameId={params.get('game') ?? ''} />
  } else if (play) page = <Play id={play[2]} preview={false} published={params.get('published') === '1'} key={path} />
  else page = <div className="page-wrap page-state"><h1>页面未找到</h1><Link className="button button-primary" href="/"><Icon name="back" />返回发现页</Link></div>

  return <RouteContext.Provider value={navigate}>
    <a href="#main-content" className="skip-link" onClick={(event) => { event.preventDefault(); main.current?.focus() }}>跳到主要内容</a>
    <Header user={session?.user} path={path} canReviewContent={session?.canReviewContent}
      checkingSession={!session && !sessionError} signedOut={() => {
      setSession((current) => current && { ...current, user: null, canReviewContent: false })
      navigate('/')
    }} />
    <main id="main-content" tabIndex={-1} ref={main}>{page}</main>
    <footer className="site-footer"><div className="page-wrap footer-inner"><span className="footer-brand">LOOPROOM<span>.</span></span><span>回路街机</span></div></footer>
  </RouteContext.Provider>
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<App />)
