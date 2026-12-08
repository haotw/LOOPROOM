import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { activeJob, api, errorText, post, RequestError, useResource } from './api'
import type { Asset, GameVersion, Job, JobStatus, MineGame, Mode } from './api'
import { ErrorPanel, Icon, Link, Loading, useNavigate } from './ui'

const maxAssets = 4
const acceptedImages = ['image/png', 'image/jpeg', 'image/webp']
const statusNames: Record<JobStatus, string> = { pending: '等待生成', running: '正在生成', succeeded: '草稿已就绪', failed: '生成失败' }
const stepNames: Record<string, string> = {
  queued: '等待 Worker 领取', planning: '玩法设计', coding: '游戏编程', validating: '验证游戏', repairing: '修复游戏',
  uploading: '打包与存储', ready: '生成结束',
}
type GameFormat = '3d' | '2d'

interface ImageInput { id: string, name: string }
interface NewJob { id: string, gameId: string, status: JobStatus }

function useJob(id: string, expectedStatus?: JobStatus) {
  const [result, setResult] = useState<{ id: string, job?: Job, error?: string }>({ id: '' })
  const [retry, setRetry] = useState(0)
  const pollController = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    pollController.current = controller
    let timer: number | undefined
    const read = async () => {
      try {
        const job = await api<Job>(`/jobs/${encodeURIComponent(id)}`, { signal: controller.signal })
        if (controller.signal.aborted) return
        setResult({ id, job })
        if (activeJob(job.status)) timer = window.setTimeout(read, 1000)
      } catch (error) {
        if (controller.signal.aborted) return
        setResult((current) => ({ id, job: current.id === id ? current.job : undefined, error: errorText(error) }))
        if (!(error instanceof RequestError && [401, 403, 404].includes(error.status))) timer = window.setTimeout(read, 2500)
      }
    }
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [id, retry])
  return {
    job: result.id === id ? result.job : undefined,
    error: result.id === id ? result.error : undefined,
    status: result.id === id ? result.job?.status ?? expectedStatus : expectedStatus,
    refresh: () => setRetry((value) => value + 1),
    resumePolling: (status: JobStatus) => {
      pollController.current?.abort()
      setResult((current) => ({
        id,
        job: current.id === id && current.job
          ? { ...current.job, status, step: status === 'pending' ? 'queued' : current.job.step, canRetry: false, error: null }
          : undefined,
      }))
      setRetry((value) => value + 1)
    },
  }
}

function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('无法读取图片。'))
    reader.onerror = () => reject(new Error('无法读取图片。'))
    reader.readAsDataURL(file)
  })
}

function ModeBadge({ mode }: { mode: Mode }) {
  return <span className={`mode-badge ${mode}`}><span className="status-dot" />{mode === 'live' ? '真实模型' : '离线演示'}</span>
}

function Activity({ job, status, mode, error, refresh, hasJob, previousVersionId, resume, resuming, resumeError, busy }: {
  job?: Job, status?: JobStatus, mode: Mode, error?: string, refresh: () => void, hasJob: boolean, previousVersionId?: string | null
  resume: () => void, resuming: boolean, resumeError: string, busy: boolean
}) {
  const title = status ? statusNames[status] : hasJob ? '正在读取任务' : '等待创意'
  return <section className="activity panel" aria-labelledby="activity-title" data-moment="agent-activity">
    <div className="panel-heading"><h2 id="activity-title"><Icon name="layers" />生成进度</h2><ModeBadge mode={job?.mode ?? mode} /></div>
    <div className="job-summary" role="status">
      <span className={`job-symbol ${status ?? ''}`}>
        {activeJob(status) ? <span className="spinner" /> : <Icon name={status === 'succeeded' ? 'check' : status === 'failed' ? 'alert' : 'clock'} />}
      </span>
      <div><strong>{title}</strong><p>{job ? stepNames[job.step] ?? job.step : hasJob ? '正在同步最新进度。' : '提交创意后，这里会显示生成步骤。'}</p></div>
    </div>
    {error && <ErrorPanel message={error} retry={refresh} />}
    {job?.error && <ErrorPanel message={job.error} />}
    {job?.canRetry && status === 'failed' && <div className="draft-link">
      <p>使用上次提交的创意和素材，从游戏编程继续。</p>
      <button className="button button-outline" type="button" onClick={resume} disabled={busy}>
        {resuming ? '正在继续…' : '继续生成'}
      </button>
      {resumeError && <ErrorPanel message={resumeError} />}
    </div>}
    {!!job?.logs.length && <ol className="agent-log" aria-label="Agent 日志" aria-live="polite">
      {job.logs.map((log, index) => <li key={`${log.at}-${index}`}>
        <span className={`log-dot ${log.status}`} />
        <div><strong>{log.role}</strong><p>{log.summary}</p></div>
      </li>)}
    </ol>}
    {job?.status === 'succeeded' && job.versionId && <DraftLink versionId={job.versionId} jobId={job.id} />}
    {previousVersionId && !job?.versionId && <div className="draft-link">
      <Link className="button button-outline" href={`/preview/${previousVersionId}`}><Icon name="play" size={16} />试玩上一版</Link>
    </div>}
  </section>
}

function DraftLink({ versionId, jobId }: { versionId: string, jobId: string }) {
  const { data } = useResource<GameVersion>(`/versions/${encodeURIComponent(versionId)}`)
  return <div className="draft-link">
    {data && <strong>{data.title}</strong>}
    <Link className="button button-primary" href={`/preview/${versionId}`}><Icon name="play" size={16} />试玩草稿<Icon name="arrow" size={17} /></Link>
    <details className="artifact-details"><summary>产物信息</summary><dl>
      <dt>任务</dt><dd>{jobId}</dd>
      <dt>版本</dt><dd>{versionId}</dd>
      {data?.manifestUrl && <><dt>Manifest</dt><dd><a className="text-link" href={data.manifestUrl} target="_blank" rel="noreferrer">{data.manifestUrl}</a></dd></>}
      {data?.manifestSha256 && <><dt>SHA-256</dt><dd>{data.manifestSha256}</dd></>}
    </dl></details>
  </div>
}

function Workspace({ game, mode, remember, reloadGames }: {
  game?: MineGame, mode: Mode, remember: (game: MineGame) => void, reloadGames: () => void,
}) {
  const navigate = useNavigate()
  const input = useRef<HTMLInputElement>(null)
  const requestId = useRef<string>('')
  const requestInProgress = useRef(false)
  const [prompt, setPrompt] = useState(game?.prompt ?? '')
  const [format, setFormat] = useState<GameFormat>(game?.protocolVersion === 1 ? '2d' : '3d')
  const [images, setImages] = useState<ImageInput[]>(() => (game?.assetIds ?? []).map((id) => ({ id, name: `已上传图片 ${id.slice(0, 6)}` })))
  const [jobId, setJobId] = useState(game?.latestJobId ?? '')
  const [expectedStatus, setExpectedStatus] = useState<JobStatus>()
  const [uploading, setUploading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [resuming, setResuming] = useState(false)
  const [uploadError, setUploadError] = useState('')
  const [submitError, setSubmitError] = useState('')
  const [resumeError, setResumeError] = useState('')
  const { job, status, error, refresh, resumePolling } = useJob(jobId, expectedStatus)
  const busy = submitting || resuming || activeJob(status) || (!!jobId && !status && !error)

  useEffect(() => {
    if (job?.status === 'succeeded') reloadGames()
  }, [job?.id, job?.status, reloadGames])

  async function upload(files: File[]) {
    const remaining = maxAssets - images.length
    if (!files.length) return
    setUploading(true)
    setUploadError(files.length > remaining ? `最多添加 ${maxAssets} 张图片。` : '')
    for (const file of files.slice(0, remaining)) {
      if (!acceptedImages.includes(file.type) || file.size > 4 * 1024 * 1024) {
        setUploadError(`${file.name} 需要是 4 MB 以内的 PNG、JPEG 或 WebP 图片。`)
        continue
      }
      try {
        const src = await readImage(file)
        const asset = await post<Asset>('/assets', { name: file.name, data: src.slice(src.indexOf(',') + 1), mime: file.type })
        requestId.current = ''
        setImages((current) => [...current, { id: asset.id, name: asset.name || file.name }])
      } catch (error) {
        setUploadError(errorText(error))
      }
    }
    setUploading(false)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (requestInProgress.current || busy || uploading || !prompt.trim()) return
    requestInProgress.current = true
    setSubmitting(true)
    setSubmitError('')
    setResumeError('')
    if (!requestId.current) requestId.current = crypto.randomUUID()
    const assetIds = images.map((image) => image.id)
    const protocolVersion = format === '3d' ? 2 : 1
    try {
      const result = await post<NewJob>('/jobs', {
        prompt: prompt.trim(), assetIds, gameId: game?.id, requestId: requestId.current, protocolVersion,
      })
      requestId.current = ''
      setExpectedStatus(result.status)
      setJobId(result.id)
      remember({
        id: result.gameId, title: game?.title || '新游戏草稿', prompt: prompt.trim(),
        assetIds, latestJobId: result.id, latestVersionId: game?.latestVersionId, protocolVersion,
        publishedVersionId: game?.publishedVersionId ?? null,
      })
      if (!game) navigate(`/create?game=${encodeURIComponent(result.gameId)}`, true)
    } catch (error) {
      setSubmitError(errorText(error))
    } finally {
      requestInProgress.current = false
      setSubmitting(false)
    }
  }

  async function resume() {
    if (!job?.canRetry || requestInProgress.current || busy || uploading) return
    requestInProgress.current = true
    setResuming(true)
    setResumeError('')
    try {
      const result = await post<NewJob>(`/jobs/${encodeURIComponent(job.id)}/retry`)
      setExpectedStatus(result.status)
      resumePolling(result.status)
    } catch (error) {
      setResumeError(errorText(error))
      refresh()
    } finally {
      requestInProgress.current = false
      setResuming(false)
    }
  }

  return <div className="workspace">
    <form className="composer panel" onSubmit={submit} aria-labelledby="compose-title">
      <div className="panel-heading"><h2 id="compose-title"><Icon name="spark" />{game ? game.title : '新游戏'}</h2></div>
      <div className="compose-body">
        <label htmlFor="game-prompt">游戏创意</label>
        <textarea id="game-prompt" maxLength={4000} required value={prompt} disabled={busy} placeholder="例如，做一个固定地图的第一人称 3D 训练场。玩家用 WASD 移动、鼠标瞄准，限时命中所有会巡逻的机器人。" onChange={(event) => {
          requestId.current = ''
          setPrompt(event.currentTarget.value)
        }} />
        <span className="length-counter">{prompt.length} / 4000</span>
        <div className="generation-format">
          <label htmlFor="game-format">生成方式</label>
          <select id="game-format" value={format} disabled={busy} onChange={(event) => {
            requestId.current = ''
            setFormat(event.currentTarget.value as GameFormat)
          }}>
            <option value="3d">3D 游戏</option>
            <option value="2d">2D 游戏</option>
          </select>
        </div>
        <div className="upload-area">
          <label htmlFor="game-images">参考图片</label>
          <p>可用作场景纹理或玩法参考。每张最多 4 MB。</p>
          {images.length > 0 && <ul className="asset-list">{images.map((image) => <li key={image.id}>
            <img src={`/api/assets/${encodeURIComponent(image.id)}`} alt="" />
            <span title={image.name}>{image.name}</span>
            <button type="button" aria-label={`移除 ${image.name}`} disabled={busy || uploading} onClick={() => {
              requestId.current = ''
              setImages((current) => current.filter((item) => item.id !== image.id))
            }}><Icon name="close" size={14} /></button>
          </li>)}</ul>}
          <input ref={input} hidden id="game-images" type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ''
            void upload(files)
          }} />
          <button className="button button-quiet upload-button" type="button" disabled={busy || uploading || images.length >= maxAssets} onClick={() => input.current?.click()}>
            <Icon name="image" size={17} />{uploading ? '正在上传…' : '添加图片'}<span>{images.length}/{maxAssets}</span>
          </button>
          {uploadError && <ErrorPanel message={uploadError} />}
        </div>
      </div>
      <div className="composer-footer">
        {submitError && <ErrorPanel message={submitError} />}
        <button className="button button-primary" type="submit" disabled={busy || uploading || !prompt.trim()}><Icon name="spark" size={16} />{busy ? '生成进行中' : game ? '生成新版本' : '生成游戏'}<Icon name="arrow" size={18} /></button>
      </div>
    </form>
    <Activity job={job} status={status} mode={mode} error={error} refresh={refresh} hasJob={!!jobId}
      previousVersionId={game?.latestVersionId} resume={resume} resuming={resuming} resumeError={resumeError} busy={busy || uploading} />
  </div>
}

export function Create({ mode, gameId }: { mode: Mode, gameId: string }) {
  const { data, error, reload } = useResource<{ games: MineGame[] }>('/mine', true)
  const [recent, setRecent] = useState<Record<string, MineGame>>({})
  const saved = Object.fromEntries((data?.games ?? []).map((game) => [game.id, game]))
  const games = [
    ...Object.values(recent).map((entry) => saved[entry.id]?.latestJobId === entry.latestJobId ? saved[entry.id] : entry),
    ...Object.values(saved).filter((entry) => !recent[entry.id]),
  ]
  const game = games.find((item) => item.id === gameId)
  const remember = (game: MineGame) => setRecent((current) => ({ ...current, [game.id]: game }))

  return <div className="page-wrap create-page">
    <div className="intro-heading" data-enter><div><h1>游戏创作台<span>.</span></h1><p>描述玩法、加入图片，再把生成的游戏带到试玩。</p></div></div>
    <div className="create-layout">
      <aside className="mine panel" aria-labelledby="mine-title">
        <div className="panel-heading"><h2 id="mine-title"><Icon name="grid" size={17} />我的游戏</h2></div>
        <Link className={`new-game ${gameId ? '' : 'selected'}`} href="/create" aria-current={!gameId ? 'page' : undefined}><Icon name="plus" size={18} />新建游戏</Link>
        {error && <ErrorPanel message={error} retry={reload} />}
        {!data && !error && <Loading>读取游戏…</Loading>}
        {games.length > 0 && <ul>{games.map((entry) => <li key={entry.id}>
          <Link href={`/create?game=${encodeURIComponent(entry.id)}`} aria-current={entry.id === gameId ? 'page' : undefined}>
            <Icon name="joystick" size={17} /><span><strong>{entry.title}</strong><small>{entry.publishedVersionId ? '已发布' : '草稿'}</small></span>
          </Link>
        </li>)}</ul>}
        {data && !games.length && <p className="empty-mine">你的游戏将在这里显示。</p>}
      </aside>
      {!gameId || game ? <Workspace key={gameId || 'new'} game={game} mode={mode} remember={remember} reloadGames={reload} /> :
        error ? <ErrorPanel message={error} retry={reload} /> : data ? <ErrorPanel message="找不到这款游戏。" /> : <Loading>正在打开游戏…</Loading>}
    </div>
  </div>
}
