import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { activeJob, errorText, post, useResource } from './api'
import type { GameRevision, JobStatus, Mode } from './api'
import { ErrorPanel, Icon, Link, Loading } from './ui'

const publishCommands = new Set(['上传', '发布', '上传并发布'])
const revisionStatus: Record<JobStatus, string> = {
  pending: '等待生成', running: '正在修改', succeeded: '修改版已就绪', failed: '修改生成失败',
}
const revisionStep: Record<string, string> = {
  planning: '梳理修改意见', 'designing-feel': '调整游戏手感', 'designing-ui': '调整游戏界面',
  'designing-art': '调整角色与场景美术',
  coding: '修改游戏', validating: '验证修改版', reviewing: '评审修改版', repairing: '修复修改版', uploading: '保存修改版',
}
const emptyHistory: GameRevision[] = []

export function PreviewRevisions({ versionId, mode, focusPublish }: {
  versionId: string
  mode: Mode
  focusPublish: () => void
}) {
  const path = `/versions/${encodeURIComponent(versionId)}/revisions`
  const { data, error, reload } = useResource<{ revisions: GameRevision[] }>(path, true)
  const revisions = data?.revisions ?? emptyHistory
  const hasActiveRevision = revisions.some((revision) => activeJob(revision.status))
  const lastRevisionId = revisions.at(-1)?.id
  const history = useRef<HTMLOListElement>(null)
  const requestId = useRef('')
  const mutation = useRef(false)
  const [feedback, setFeedback] = useState('')
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState('')

  useEffect(() => {
    if (!hasActiveRevision || error) return
    const timer = window.setTimeout(reload, 1000)
    return () => window.clearTimeout(timer)
  }, [data, error, hasActiveRevision, reload])

  useEffect(() => {
    if (history.current) history.current.scrollTop = history.current.scrollHeight
  }, [lastRevisionId])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const message = feedback.trim()
    if (!message || mutation.current) return
    setActionError('')
    if (publishCommands.has(message)) {
      setFeedback('')
      requestId.current = ''
      focusPublish()
      return
    }
    if (mode !== 'live') {
      setActionError('修改游戏需要启用真实模型。')
      return
    }
    mutation.current = true
    setBusy(true)
    try {
      if (!requestId.current) requestId.current = crypto.randomUUID()
      await post(path, { feedback: message, requestId: requestId.current })
      setFeedback('')
      requestId.current = ''
      reload()
    } catch (error) {
      setActionError(errorText(error))
      reload()
    } finally {
      mutation.current = false
      setBusy(false)
    }
  }

  async function retry(revision: GameRevision) {
    if (mutation.current) return
    mutation.current = true
    setBusy(true)
    setActionError('')
    try {
      await post(`/jobs/${encodeURIComponent(revision.id)}/retry`)
    } catch (error) {
      setActionError(errorText(error))
    } finally {
      reload()
      mutation.current = false
      setBusy(false)
    }
  }

  return <section className="panel revision-panel" aria-labelledby="revision-title">
    <div className="panel-heading"><h2 id="revision-title"><Icon name="spark" />试玩反馈</h2></div>
    {error && <ErrorPanel message={error} retry={reload} />}
    {!data && !error && <Loading>正在读取修改记录…</Loading>}
    {revisions.length > 0 && <ol ref={history} className="revision-history" aria-label="修改对话">
      {revisions.map((revision) => <li key={revision.id} className="revision-exchange">
        <div className="revision-request">
          <strong>你</strong>
          <p>{revision.feedback}</p>
          {revision.baseVersionId !== versionId && <Link className="text-link" href={`/preview/${encodeURIComponent(revision.baseVersionId)}`}>查看修改前的版本</Link>}
        </div>
        <div className="revision-response">
          <div className="revision-reply-status" role="status">
            <Icon name={revision.status === 'succeeded' ? 'check' : revision.status === 'failed' ? 'alert' : 'clock'} size={15} />
            <strong>{revisionStatus[revision.status]}</strong>
          </div>
          {revision.status === 'running' && revisionStep[revision.step] && <p>{revisionStep[revision.step]}</p>}
          {revision.error && <p>{revision.error}</p>}
          {revision.status === 'succeeded' && revision.versionId && (
            revision.versionId === versionId
              ? <p>正在试玩此版本</p>
              : <Link className="button button-outline" href={`/preview/${encodeURIComponent(revision.versionId)}`}><Icon name="play" size={15} />试玩修改版</Link>
          )}
          {revision.status === 'failed' && revision.canRetry && mode === 'live' && (
            <button className="button button-outline" type="button" onClick={() => { void retry(revision) }} disabled={busy}>继续生成</button>
          )}
        </div>
      </li>)}
    </ol>}
    <form className="revision-composer" onSubmit={submit} aria-label="提交试玩反馈">
      <label htmlFor="revision-feedback">修改意见</label>
      <textarea id="revision-feedback" aria-describedby="revision-help" rows={3} maxLength={4000} value={feedback}
        disabled={busy} placeholder="例如，角色移动太快了。" onChange={(event) => {
          setFeedback(event.currentTarget.value)
          requestId.current = ''
          setActionError('')
        }} />
      <p id="revision-help">{mode === 'live'
        ? '修改以当前试玩版本为基础。输入「发布」可打开发布确认。'
        : '修改游戏需要真实模型。输入「发布」可打开发布确认。'}</p>
      {actionError && <ErrorPanel message={actionError} />}
      <button className="button button-primary" type="submit" disabled={busy || !feedback.trim()}>
        {busy ? '正在提交…' : '发送'}<Icon name="arrow" size={16} />
      </button>
    </form>
  </section>
}
