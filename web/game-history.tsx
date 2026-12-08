import { useCallback, useEffect, useRef, useState } from 'react'
import { api, errorText, post } from './api'
import type { Job, JobStatus } from './api'
import { JobLogs, ModeBadge, jobStepName, statusNames, useJob } from './job-activity'
import { ErrorPanel, Icon, Link, Loading, useNavigate } from './ui'

type HistoryView = 'jobs' | 'versions'
type HistoryStatus = '' | JobStatus

interface HistoryGame {
  id: string
  title: string
  publishedVersionId: string | null
}

interface HistoryJob {
  id: string
  status: JobStatus
  step: string
  createdAt: string
  updatedAt: string
  versionId: string | null
  baseVersionId: string | null
  error: string | null
  canRetry: boolean
}

interface HistoryVersion {
  id: string
  title: string
  validatedAt: string
  protocolVersion: 1 | 2
  published: boolean
  jobId: string | null
}

interface HistoryPageInfo {
  game: HistoryGame
  nextCursor: string | null
}

type HistoryResponse = HistoryPageInfo & ({ jobs: HistoryJob[] } | { versions: HistoryVersion[] })
type HistoryPage = HistoryPageInfo & { entries: (HistoryJob | HistoryVersion)[] }

const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const jobKey = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/

export function gameHistoryPath(gameId: string, view: HistoryView = 'jobs', status: HistoryStatus = '', jobId = '') {
  const query = new URLSearchParams()
  if (view === 'versions') query.set('view', view)
  if (view === 'jobs' && status) query.set('status', status)
  if (view === 'jobs' && jobId) query.set('job', jobId)
  return `/create/games/${encodeURIComponent(gameId)}/history${query.size ? `?${query}` : ''}`
}

function previewPath(versionId: string) {
  return `/preview/${encodeURIComponent(versionId)}?from=history`
}

function useHistoryPages(gameId: string, view: HistoryView, status: HistoryStatus) {
  const [page, setPage] = useState<HistoryPage>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)

  const load = useCallback(async (cursor?: string) => {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setLoading(true)
    setError('')
    const query = new URLSearchParams()
    if (status) query.set('status', status)
    if (cursor) query.set('cursor', cursor)
    const path = `/mine/${encodeURIComponent(gameId)}/${view}${query.size ? `?${query}` : ''}`
    try {
      const response = await api<HistoryResponse>(path, { signal: controller.signal })
      if (controller.signal.aborted) return
      const entries = 'jobs' in response ? response.jobs : response.versions
      setPage((previous) => {
        const stored = cursor ? previous?.entries ?? [] : []
        const seen = new Set(stored.map((entry) => entry.id))
        return { game: response.game, nextCursor: response.nextCursor, entries: [...stored, ...entries.filter((entry) => !seen.has(entry.id))] }
      })
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorText(failure))
    } finally {
      if (request.current === controller) {
        request.current = null
        setLoading(false)
      }
    }
  }, [gameId, view, status])

  useEffect(() => {
    void load()
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [load])

  const updateJob = useCallback((job: Job) => {
    setPage((current) => {
      if (!current) return current
      const index = current.entries.findIndex((entry) => entry.id === job.id)
      const entry = current.entries[index]
      if (!entry || !('status' in entry)) return current
      if (job.status === entry.status && job.step === entry.step && job.versionId === entry.versionId &&
          job.error === entry.error && job.canRetry === entry.canRetry) return current
      const entries = current.entries.slice()
      entries[index] = { ...entry, status: job.status, step: job.step, versionId: job.versionId, error: job.error, canRetry: job.canRetry }
      return { ...current, entries }
    })
  }, [])

  return { page, error, loading, load, updateJob }
}

function HistoryDate({ value }: { value: string }) {
  return <time dateTime={value}>{dateTime.format(new Date(value))}</time>
}

function JobDetails({ gameId, jobId, closeUrl, onUpdate }: {
  gameId: string, jobId: string, closeUrl: string, onUpdate: (job: Job) => void
}) {
  const { job, status, error, refresh, resumePolling } = useJob(jobId)
  const retrying = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const [pending, setPending] = useState(false)
  const [retryError, setRetryError] = useState('')

  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    if (job?.gameId === gameId) onUpdate(job)
  }, [gameId, job, onUpdate])

  async function resume() {
    if (!job || job.gameId !== gameId || !job.canRetry || job.status !== 'failed' || retrying.current) return
    retrying.current = true
    setPending(true)
    setRetryError('')
    try {
      const result = await post<{ status: JobStatus }>(`/jobs/${encodeURIComponent(job.id)}/retry`)
      resumePolling(result.status)
    } catch (failure) {
      setRetryError(errorText(failure))
      refresh()
    } finally {
      retrying.current = false
      setPending(false)
    }
  }

  const ownJob = job?.gameId === gameId ? job : undefined

  return <section className="panel history-detail" aria-labelledby="history-job-title">
    <div className="panel-heading">
      <h2 id="history-job-title" ref={heading} tabIndex={-1}><Icon name="layers" />任务详情</h2>
      <Link href={closeUrl} className="button button-quiet">关闭详情</Link>
    </div>
    {job && !ownJob ? <ErrorPanel message="找不到这条任务。" /> :
      error ? <ErrorPanel message={error} retry={refresh} /> : !ownJob && <Loading>正在读取任务…</Loading>}
    {ownJob && <>
      <div className="panel-content history-detail-body">
        <div className="history-detail-status" role="status">
          <strong>{status && statusNames[status]}</strong><span>{jobStepName(ownJob.step)}</span><ModeBadge mode={ownJob.mode} />
        </div>
        <p className="history-prompt">{ownJob.prompt}</p>
        <p className="history-id">任务 ID <code>{ownJob.id}</code></p>
        {ownJob.error && <ErrorPanel message={ownJob.error} />}
        {retryError && <ErrorPanel message={retryError} />}
        <div className="history-actions">
          {ownJob.canRetry && ownJob.status === 'failed' && <button type="button" className="button button-outline" disabled={pending}
            onClick={() => { void resume() }}>{pending ? '正在继续…' : '继续生成'}</button>}
          {ownJob.versionId && <Link href={previewPath(ownJob.versionId)} className="button button-outline"><Icon name="play" size={16} />试玩产物</Link>}
        </div>
      </div>
      <JobLogs logs={ownJob.logs} detailed />
    </>}
  </section>
}

function HistoryDirectory({ gameId, view, status, selectedJob }: {
  gameId: string, view: HistoryView, status: HistoryStatus, selectedJob: string
}) {
  const { page, error, loading, load, updateJob } = useHistoryPages(gameId, view, status)
  const navigate = useNavigate()
  const editPath = `/create?game=${encodeURIComponent(gameId)}`
  const jobsView = view === 'jobs'
  const entries = page?.entries.filter((entry) => !status || !('status' in entry) || entry.status === status) ?? []

  return <div className="page-wrap history-page">
    <Link href={editPath} className="back-link"><Icon name="back" size={16} />返回创作台</Link>
    <div className="intro-heading" data-enter><div>
      <h1>{page ? page.game.title : '作品历史'}<span>.</span></h1>
      {page && <p>作品历史</p>}
    </div></div>
    <nav aria-label="作品历史" className="history-nav">
      <Link href={gameHistoryPath(gameId, 'jobs', status)} aria-current={jobsView ? 'page' : undefined}>生成任务</Link>
      <Link href={gameHistoryPath(gameId, 'versions')} aria-current={!jobsView ? 'page' : undefined}>游戏版本</Link>
    </nav>
    {page && jobsView && selectedJob && <JobDetails key={selectedJob} gameId={gameId} jobId={selectedJob}
      closeUrl={gameHistoryPath(gameId, 'jobs', status)} onUpdate={updateJob} />}
    <section className="panel history-directory" aria-labelledby="history-list-title">
      <div className="panel-heading">
        <h2 id="history-list-title"><Icon name={jobsView ? 'clock' : 'layers'} />{jobsView ? '任务历史' : '版本目录'}</h2>
        {jobsView && <label className="history-filter">任务状态
          <select value={status} onChange={(event) => navigate(gameHistoryPath(gameId, 'jobs', event.currentTarget.value as HistoryStatus, selectedJob))}>
            <option value="">全部</option>
            {(Object.keys(statusNames) as JobStatus[]).map((value) => <option key={value} value={value}>{statusNames[value]}</option>)}
          </select>
        </label>}
      </div>
      {!page && (error ? <ErrorPanel message={error} retry={() => { void load() }} /> : <Loading>正在读取历史…</Loading>)}
      {page && <>
        {!entries.length && <p className="panel-content history-empty">{jobsView
          ? status ? '暂无符合此状态的任务。' : '这款游戏还没有生成任务。'
          : '这款游戏还没有通过校验的版本。'}</p>}
        {!!entries.length && <ol className="history-list">
          {entries.map((entry) => 'status' in entry ? <li key={entry.id} className="history-row">
            <div className="history-row-primary">
              <strong>{statusNames[entry.status]}</strong>
              <div className="history-row-meta"><HistoryDate value={entry.createdAt} /><span>{jobStepName(entry.step)}</span>
                {entry.baseVersionId && <span>试玩改版</span>}
              </div>
            </div>
            <div className="history-actions">
              <Link className="button button-quiet"
                href={gameHistoryPath(gameId, 'jobs', status, entry.id === selectedJob ? '' : entry.id)}>
                {entry.id === selectedJob ? '关闭详情' : '查看任务'}
              </Link>
              {entry.versionId && <Link className="button button-outline" href={previewPath(entry.versionId)}>试玩版本</Link>}
            </div>
          </li> : <li key={entry.id} className="history-row">
            <div className="history-row-primary">
              <strong>{entry.title}</strong>
              <div className="history-row-meta"><HistoryDate value={entry.validatedAt} /><span>{entry.protocolVersion === 2 ? '3D' : '2D'}</span>
                <span className={entry.id === page.game.publishedVersionId ? 'history-current' : undefined}>
                  {entry.id === page.game.publishedVersionId ? '当前公开版本' : '私有版本'}
                </span>
              </div>
              <code className="history-version-id">{entry.id}</code>
            </div>
            <div className="history-actions">
              {entry.jobId && <Link className="button button-quiet" href={gameHistoryPath(gameId, 'jobs', '', entry.jobId)}>查看来源任务</Link>}
              <Link className="button button-outline" href={previewPath(entry.id)}><Icon name="play" size={16} />试玩版本</Link>
            </div>
          </li>)}
        </ol>}
        {error && <ErrorPanel message={error} />}
        {page.nextCursor && <div className="history-more">
          <button type="button" className="button button-outline" disabled={loading}
            onClick={() => { void load(page.nextCursor ?? undefined) }}>{loading ? '正在读取…' : error ? '重试加载' : '加载更早的记录'}</button>
        </div>}
      </>}
    </section>
  </div>
}

export function GameHistory({ gameId, query }: { gameId: string, query: URLSearchParams }) {
  const view: HistoryView = query.get('view') === 'versions' ? 'versions' : 'jobs'
  const requestedStatus = query.get('status')
  const status = view === 'jobs' && requestedStatus && Object.hasOwn(statusNames, requestedStatus) ? requestedStatus as JobStatus : ''
  const job = query.get('job') ?? ''
  return <HistoryDirectory key={`${gameId}-${view}-${status}`} gameId={gameId} view={view} status={status} selectedJob={jobKey.test(job) ? job : ''} />
}
