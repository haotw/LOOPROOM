import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { maxReferenceFileBytes, referenceFileFormats } from '../shared/reference-files.ts'
import { activeJob, api, errorText, post, RequestError, uploadVideoReference, useResource } from './api'
import type { Asset, GameVersion, Job, JobStatus, MineGame, Mode, ModelUsage, ModelUsageTotals, ReferenceFileMetadata, VideoReference } from './api'
import { ErrorPanel, Icon, Link, Loading, useNavigate } from './ui'

const maxAssets = 4
const acceptedImages = ['image/png', 'image/jpeg', 'image/webp']
const maxVideoBytes = 24 * 1024 * 1024
const videoFormats = new Map([['mp4', 'video/mp4'], ['webm', 'video/webm'], ['mov', 'video/quicktime'], ['qt', 'video/quicktime']])
const videoMimes = new Set(videoFormats.values())
const videoAccept = [...videoFormats.keys()].map((extension) => '.' + extension).concat([...videoMimes]).join(',')
const statusNames: Record<JobStatus, string> = { pending: '等待生成', running: '正在生成', succeeded: '草稿已就绪', failed: '生成失败' }
const stepNames: Record<string, string> = {
  queued: '等待 Worker 领取', planning: '玩法设计', 'designing-feel': '手感设计', 'designing-ui': '界面设计',
  'designing-art': '角色与场景美术',
  coding: '游戏编程', validating: '验证游戏', reviewing: '质量评审', repairing: '修复游戏',
  uploading: '打包与存储', ready: '生成结束',
}
type GameFormat = '3d' | '2d'

interface ImageInput { id: string, name: string }
interface VideoInput { id: string, metadata?: VideoReference, error?: string }
interface NewJob { id: string, gameId: string, status: JobStatus }

function useJob(id: string, expectedStatus?: JobStatus) {
  const [result, setResult] = useState<{ id: string, job?: Job, error?: string }>({ id: '' })
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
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

function readMedia(file: File, message: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error(message))
    reader.onerror = () => reject(new Error(message))
    reader.readAsDataURL(file)
  })
}

function getVideoMime(file: File): string | undefined {
  const mime = file.type.toLowerCase().split(';', 1)[0]
  if (videoMimes.has(mime)) return mime
  if (mime === 'video/x-quicktime') return 'video/quicktime'
  const extension = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]
  return extension ? videoFormats.get(extension.toLowerCase()) : undefined
}

function videoDuration(ms: number) {
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: ms < 1000 ? 3 : 1 }).format(ms / 1000)
}

function ModeBadge({ mode }: { mode: Mode }) {
  return <span className={`mode-badge ${mode}`}><span className="status-dot" />{mode === 'live' ? '真实模型' : '离线演示'}</span>
}

const tokenNumber = new Intl.NumberFormat('zh-CN')
const costNumber = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })
const usageRoleNames: Record<string, string> = {
  'game-design-theory': '玩法设计', 'game-feel': '手感设计', 'game-ui-design': '界面设计',
  'game-engine': '游戏编程', 'develop-web-design': '试玩验收',
}

function UsageMetrics({ usage }: { usage: ModelUsageTotals }) {
  const { attempts, reportedAttempts, pricedAttempts, inputTokens, outputTokens, cachedInputTokens, estimatedCostUsd } = usage
  let cost = '暂无估算'
  if (estimatedCostUsd !== null) {
    cost = estimatedCostUsd > 0 && estimatedCostUsd < 0.000001
      ? '< USD 0.000001'
      : 'USD ' + costNumber.format(estimatedCostUsd)
  }
  return <>
    <dl className="usage-values">
      <div>
        <dt>输入 Token</dt>
        <dd>{reportedAttempts ? tokenNumber.format(inputTokens) : '—'}</dd>
        {reportedAttempts > 0 && <dd className="usage-cached">含缓存输入 {tokenNumber.format(cachedInputTokens)}</dd>}
      </div>
      <div><dt>输出 Token</dt><dd>{reportedAttempts ? tokenNumber.format(outputTokens) : '—'}</dd></div>
      <div className="usage-cost">
        <dt>{pricedAttempts > 0 && pricedAttempts < attempts ? '已计价部分估算' : '估算费用'}</dt>
        <dd>{cost}</dd>
      </div>
    </dl>
    <p className="usage-coverage">
      <span>{tokenNumber.format(reportedAttempts)}/{tokenNumber.format(attempts)} 次已报告用量</span>
      <span>{tokenNumber.format(pricedAttempts)}/{tokenNumber.format(attempts)} 次已计价</span>
    </p>
  </>
}

function ModelUsagePanel({ usage, mine = false }: { usage?: ModelUsage, mine?: boolean }) {
  const titleId = mine ? 'mine-usage-title' : 'job-usage-title'
  return <section className="model-usage" aria-labelledby={titleId}>
    <h3 id={titleId}>{mine ? '我的模型用量' : '本次任务的模型用量'}</h3>
    {usage?.attempts ? <>
      <UsageMetrics usage={usage} />
      {!mine && usage.breakdown.length > 0 && <details className="usage-breakdown">
        <summary>按模型和 Agent 查看</summary>
        <ul>{usage.breakdown.map((entry) => <li key={JSON.stringify([entry.model, entry.role])}>
          <div className="usage-breakdown-heading"><strong>{entry.model}</strong><span>{usageRoleNames[entry.role] ?? entry.role}</span></div>
          <UsageMetrics usage={entry} />
        </li>)}</ul>
      </details>}
    </> : <p className="usage-coverage">暂无模型用量记录。</p>}
  </section>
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
    {job && <ModelUsagePanel usage={job.usage} />}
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
  const videoInput = useRef<HTMLInputElement>(null)
  const referenceInput = useRef<HTMLInputElement>(null)
  const fileUpload = useRef<AbortController | null>(null)
  const videoUpload = useRef<AbortController | null>(null)
  const requestId = useRef<string>('')
  const requestInProgress = useRef(false)
  const [prompt, setPrompt] = useState(game?.prompt ?? '')
  const [format, setFormat] = useState<GameFormat>(game?.protocolVersion === 1 ? '2d' : '3d')
  const [images, setImages] = useState<ImageInput[]>(() => (game?.assetIds ?? []).map((id) => ({ id, name: `已上传图片 ${id.slice(0, 6)}` })))
  const [video, setVideo] = useState<VideoInput | null>(() => game?.videoId ? { id: game.videoId } : null)
  const [reference, setReference] = useState<{ id: string; metadata?: ReferenceFileMetadata } | null>(
    () => game?.fileId ? { id: game.fileId } : null,
  )
  const [fileUploading, setFileUploading] = useState(false)
  const [fileError, setFileError] = useState('')
  const [videoProgress, setVideoProgress] = useState<number | 'reading' | null>(null)
  const [videoUploadError, setVideoUploadError] = useState('')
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
  const uploadingMedia = uploading || fileUploading || videoProgress !== null
  const fileId = reference?.id
  const needsFileMetadata = !!reference && !reference.metadata
  const videoId = video?.id
  const needsVideoMetadata = !!video && !video.metadata && !video.error

  useEffect(() => {
    if (job?.status === 'succeeded' || job?.status === 'failed') reloadGames()
  }, [job?.id, job?.status, reloadGames])

  useEffect(() => () => {
    videoUpload.current?.abort()
    fileUpload.current?.abort()
  }, [])

  useEffect(() => {
    if (!fileId || !needsFileMetadata) return
    const controller = new AbortController()
    api<ReferenceFileMetadata>(`/files/${encodeURIComponent(fileId)}`, { signal: controller.signal }).then(
      (metadata) => {
        if (!controller.signal.aborted) setReference((current) => current?.id === fileId ? { id: fileId, metadata } : current)
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setFileError(errorText(error))
      },
    )
    return () => controller.abort()
  }, [fileId, needsFileMetadata])

  useEffect(() => {
    if (!videoId || !needsVideoMetadata) return
    const controller = new AbortController()
    api<VideoReference>(`/videos/${encodeURIComponent(videoId)}`, { signal: controller.signal }).then(
      (metadata) => {
        if (!controller.signal.aborted) setVideo((current) => current?.id === videoId ? { id: videoId, metadata } : current)
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setVideo((current) => current?.id === videoId ? { id: videoId, error: errorText(error) } : current)
      },
    )
    return () => controller.abort()
  }, [videoId, needsVideoMetadata])

  async function uploadReference(file: File | undefined) {
    if (!file || busy || requestInProgress.current || fileUpload.current || mode !== 'live') return
    const extension = file.name.split('.').at(-1)?.toLowerCase()
    if (!file.size || file.size > maxReferenceFileBytes || !referenceFileFormats.some(format => format === extension)) {
      setFileError('请选择 16 KiB 以内的 UTF-8 TXT、Markdown、JSON 或 CSV 文件。')
      return
    }
    const controller = new AbortController()
    fileUpload.current = controller
    setFileError('')
    setFileUploading(true)
    try {
      const source = await readMedia(file, '无法读取参考文件。')
      if (controller.signal.aborted) return
      const metadata = await api<ReferenceFileMetadata>('/files', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: file.name, data: source.slice(source.indexOf(',') + 1) }),
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      requestId.current = ''
      setReference({ id: metadata.id, metadata })
    } catch (error) {
      if (!controller.signal.aborted) setFileError(errorText(error))
    } finally {
      if (fileUpload.current === controller) fileUpload.current = null
      if (!controller.signal.aborted) setFileUploading(false)
    }
  }

  async function uploadVideo(file: File | undefined) {
    if (!file || busy || requestInProgress.current || videoUpload.current || mode !== 'live') return
    const mime = getVideoMime(file)
    if (!mime || !file.size || file.size > maxVideoBytes) {
      setVideoUploadError('请选择 24 MiB 以内的 MP4、WebM 或 MOV 格式视频。')
      return
    }
    const controller = new AbortController()
    videoUpload.current = controller
    setVideoUploadError('')
    setVideoProgress('reading')
    try {
      const src = await readMedia(file, '无法读取视频。')
      controller.signal.throwIfAborted()
      setVideoProgress(0)
      const metadata = await uploadVideoReference({ name: file.name, mime, data: src.slice(src.indexOf(',') + 1) },
        (percent) => { if (!controller.signal.aborted) setVideoProgress(percent) }, controller.signal)
      if (controller.signal.aborted) return
      requestId.current = ''
      setVideo({ id: metadata.id, metadata })
    } catch (error) {
      if (!controller.signal.aborted) setVideoUploadError(errorText(error))
    } finally {
      if (videoUpload.current === controller) videoUpload.current = null
      if (!controller.signal.aborted) setVideoProgress(null)
    }
  }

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
        const src = await readMedia(file, '无法读取图片。')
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
    if (requestInProgress.current || busy || uploadingMedia || videoUpload.current || fileUpload.current || !prompt.trim()) return
    requestInProgress.current = true
    setSubmitting(true)
    setSubmitError('')
    setResumeError('')
    if (!requestId.current) requestId.current = crypto.randomUUID()
    const assetIds = images.map((image) => image.id)
    const protocolVersion = format === '3d' ? 2 : 1
    try {
      const result = await post<NewJob>('/jobs', {
        prompt: prompt.trim(), assetIds, videoId, fileId, gameId: game?.id, requestId: requestId.current, protocolVersion,
      })
      requestId.current = ''
      setExpectedStatus(result.status)
      setJobId(result.id)
      remember({
        id: result.gameId, title: game?.title || '新游戏草稿', prompt: prompt.trim(),
        assetIds, videoId: videoId ?? null, fileId: fileId ?? null, latestJobId: result.id, latestVersionId: game?.latestVersionId, protocolVersion,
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
    if (!job?.canRetry || requestInProgress.current || busy || uploadingMedia || videoUpload.current || fileUpload.current) return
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
        {(mode === 'live' || reference) && <div className="upload-area">
          <label htmlFor={mode === 'live' ? 'game-reference-file' : undefined}>参考文件 <span className="field-optional">选填</span></label>
          <p id="game-reference-file-help">{mode === 'live'
            ? '支持 UTF-8 TXT、Markdown、JSON 和 CSV，最多一份，16 KiB 以内。'
            : '离线演示请移除参考文件后生成。'}</p>
          {reference && <ul className="asset-list reference-file">
            <li>
              <span title={reference.metadata?.name}>{reference.metadata?.name ?? '已选参考文件'}</span>
              {reference.metadata && <small>{reference.metadata.sizeBytes} B</small>}
              <button type="button" aria-label="移除参考文件" disabled={busy || fileUploading} onClick={() => {
                requestId.current = ''
                setReference(null)
                setFileError('')
              }}><Icon name="close" size={14} /></button>
            </li>
          </ul>}
          {mode === 'live' && <>
            <input ref={referenceInput} hidden id="game-reference-file" type="file"
              accept={referenceFileFormats.map(format => '.' + format).join(',')}
              aria-describedby="game-reference-file-help" onChange={(event) => {
                const file = event.currentTarget.files?.[0]
                event.currentTarget.value = ''
                void uploadReference(file)
              }} />
            <button className="button button-quiet upload-button" type="button" aria-describedby="game-reference-file-help"
              disabled={busy || fileUploading} onClick={() => referenceInput.current?.click()}>
              {reference ? '更换文件' : '添加文件'}
            </button>
          </>}
          {fileUploading && <p className="file-upload-status" role="status">正在上传文件…</p>}
          {fileError && <ErrorPanel message={fileError} />}
        </div>}
        {(mode === 'live' || video) && <div className="upload-area">
          <label htmlFor={mode === 'live' ? 'game-video' : undefined}>参考视频 <span className="field-optional">选填</span></label>
          <p id="game-video-help">{mode === 'live'
            ? '上传一段 30 秒内的视频，支持 MP4、WebM、MOV，最大 24 MiB。模型会结合文字创意和视频关键帧理解你的需求。'
            : '离线演示无法使用视频参考。你可以移除视频后提交新版本。'}</p>
          {video && <div className="video-reference">
            {video.metadata && <img src={`/api/videos/${encodeURIComponent(video.id)}/poster`} alt="" />}
            <div className="video-reference-details">
              <span title={video.metadata?.name}>{video.metadata?.name ?? (video.error ? '已选视频' : '正在读取视频信息…')}</span>
              {video.metadata && <span>{videoDuration(video.metadata.durationMs)} 秒 · {video.metadata.frameCount} 帧参考画面</span>}
            </div>
            <button className="button button-quiet" type="button" aria-label="移除视频" disabled={busy || videoProgress !== null} onClick={() => {
              requestId.current = ''
              setVideo(null)
              setVideoUploadError('')
            }}><Icon name="close" size={14} /></button>
          </div>}
          {mode === 'live' && <>
            <input ref={videoInput} hidden id="game-video" type="file" accept={videoAccept} aria-describedby="game-video-help" onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              void uploadVideo(file)
            }} />
            <button className="button button-quiet upload-button" type="button" aria-describedby="game-video-help" disabled={busy || videoProgress !== null} onClick={() => videoInput.current?.click()}>
              <Icon name="play" size={17} />{video ? '更换视频' : '添加视频'}
            </button>
          </>}
          {videoProgress !== null && <div className="video-progress" role="status">
            <span>{videoProgress === 'reading' ? '正在读取视频…' : videoProgress === 100 ? '正在提取关键帧…' : '正在上传视频…'}</span>
            {typeof videoProgress === 'number' && videoProgress < 100 && <progress aria-label="视频上传进度" value={videoProgress} max={100} />}
          </div>}
          {(videoUploadError || video?.error) && <ErrorPanel message={videoUploadError || video?.error || ''} />}
        </div>}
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
        <button className="button button-primary" type="submit" disabled={busy || uploadingMedia || !prompt.trim()}><Icon name="spark" size={16} />{busy ? '生成进行中' : game ? '生成新版本' : '生成游戏'}<Icon name="arrow" size={18} /></button>
      </div>
    </form>
    <Activity job={job} status={status} mode={mode} error={error} refresh={refresh} hasJob={!!jobId}
      previousVersionId={game?.latestVersionId} resume={resume} resuming={resuming} resumeError={resumeError} busy={busy || uploadingMedia} />
  </div>
}

export function Create({ mode, gameId }: { mode: Mode, gameId: string }) {
  const { data, error, reload } = useResource<{ games: MineGame[]; usage?: ModelUsage }>('/mine', true)
  const [recent, setRecent] = useState<Record<string, MineGame>>({})
  const saved = Object.fromEntries((data?.games ?? []).map((game) => [game.id, game]))
  const games = [
    ...Object.values(recent).map((entry) => saved[entry.id]?.latestJobId === entry.latestJobId ? saved[entry.id] : entry),
    ...Object.values(saved).filter((entry) => !recent[entry.id]),
  ]
  const game = games.find((item) => item.id === gameId)
  const remember = (game: MineGame) => setRecent((current) => ({ ...current, [game.id]: game }))

  return <div className="page-wrap create-page">
    <div className="intro-heading" data-enter><div><h1>游戏创作台<span>.</span></h1><p>描述玩法、加入参考素材，再把生成的游戏带到试玩。</p></div></div>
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
        {data?.usage && <ModelUsagePanel mine usage={data.usage} />}
      </aside>
      {!gameId || game ? <Workspace key={gameId || 'new'} game={game} mode={mode} remember={remember} reloadGames={reload} /> :
        error ? <ErrorPanel message={error} retry={reload} /> : data ? <ErrorPanel message="找不到这款游戏。" /> : <Loading>正在打开游戏…</Loading>}
    </div>
  </div>
}
