import { useId, useState } from 'react'
import { errorText, post, readableDate, useResource } from './api'
import type { ModerationRecord, ModerationReview, PublicationResult } from './api'
import { ErrorPanel, Icon, Link, Loading } from './ui'

export function ModerationQueue() {
  const { data, error, reload } = useResource<{ reviews: ModerationReview[] }>('/moderation', true)

  return <div className="page-wrap moderation-page">
    <div className="intro-heading">
      <div><h1>内容审核<span>.</span></h1></div>
      <button className="button button-outline" type="button" onClick={reload}>刷新队列</button>
    </div>
    {error && <ErrorPanel message={error} retry={reload} />}
    {!data && !error && <Loading>正在读取复核队列…</Loading>}
    {data && data.reviews.length === 0 && <p className="notice">暂无待复核的版本。</p>}
    {data && data.reviews.length > 0 && <ul className="panel moderation-queue" aria-label="待复核版本">
      {data.reviews.map((review) => <li className="moderation-row" key={review.versionId}>
        <div className="moderation-row-content">
          <h2>{review.title}</h2>
          <p>{review.author} · <time dateTime={review.submittedAt}>{readableDate(review.submittedAt)}</time></p>
          <p>{review.reason}</p>
        </div>
        <Link className="button button-outline" href={'/moderation/' + encodeURIComponent(review.versionId)}>
          复核版本<Icon name="arrow" size={16} />
        </Link>
      </li>)}
    </ul>}
  </div>
}

export function ReviewPanel({ review, versionId, reload }: { review: ModerationRecord, versionId: string, reload: () => void }) {
  const headingId = useId()
  const reasonId = useId()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null)
  const [result, setResult] = useState<PublicationResult>()
  const [error, setError] = useState('')
  const status = result?.status ?? review.status

  async function decide(decision: 'approve' | 'reject') {
    if (busy || !reason.trim() || status !== 'pending_review') return
    setBusy(decision)
    setError('')
    try {
      const submitted = await post<PublicationResult>('/moderation/' + encodeURIComponent(versionId) + '/decision', {
        decision, reason: reason.trim(), manifestSha256: review.manifestSha256,
      })
      setResult(submitted)
    } catch (error) {
      setError(errorText(error))
    } finally {
      setBusy(null)
    }
  }

  return <section className="panel review-panel" aria-labelledby={headingId}>
    <div className="panel-heading"><h2 id={headingId}><Icon name="check" />人工复核</h2></div>
    <div className="panel-content">
      {status === 'pending_review' ? <p>{review.reason}</p> : <div className="notice" role="status">
        <p>{status === 'approved' ? '已通过并发布' : '已拒绝发布'}。{result?.reason ?? review.reason}</p>
      </div>}
      <details className="artifact-details moderation-evidence">
        <summary>查看审核文件与摘要</summary>
        <dl>
          {review.files?.map(({ path, sha256 }) => <div key={path}>
            <dt>{status === 'rejected' ? path : <a className="text-link" target="_blank" rel="noreferrer"
              href={'/api/objects/' + encodeURIComponent(versionId) + '/' + path.split('/').map(encodeURIComponent).join('/')}>{path}</a>}</dt>
            <dd>{sha256}</dd>
          </div>)}
          {!review.files?.length && <><dt>Manifest SHA-256</dt><dd>{review.manifestSha256}</dd></>}
        </dl>
      </details>
      {status === 'pending_review' && <>
        <label className="review-reason" htmlFor={reasonId}>复核意见</label>
        <textarea id={reasonId} maxLength={500} value={reason} disabled={Boolean(busy)}
          onChange={(event) => setReason(event.target.value)} />
        {error && <ErrorPanel message={error} retry={reload} />}
        <div className="review-actions">
          <button className="button button-primary" type="button" disabled={Boolean(busy) || !reason.trim()}
            onClick={() => void decide('approve')}>{busy === 'approve' ? '正在发布…' : '通过并发布'}</button>
          <button className="button button-quiet" type="button" disabled={Boolean(busy) || !reason.trim()}
            onClick={() => void decide('reject')}>{busy === 'reject' ? '正在提交…' : '拒绝发布'}</button>
        </div>
      </>}
    </div>
  </section>
}
