import { useEffect } from 'react'
import { useResource } from './api'
import { ErrorPanel, Loading } from './ui'

interface AccountQuotas {
  daily: { limit: number; used: number; remaining: number; resetsAt: string }
  storage: { limitBytes: number; usedBytes: number; remainingBytes: number }
}

const count = new Intl.NumberFormat('zh-CN')
const size = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
const resetTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const byteUnits = [
  { bytes: 1024 ** 4, symbol: 'TiB' },
  { bytes: 1024 ** 3, symbol: 'GiB' },
  { bytes: 1024 ** 2, symbol: 'MiB' },
  { bytes: 1024, symbol: 'KiB' },
  { bytes: 1, symbol: 'B' },
]

function formatBytes(bytes: number) {
  const unit = byteUnits.find((entry) => bytes >= entry.bytes) ?? byteUnits[4]
  return `${size.format(bytes / unit.bytes)} ${unit.symbol}`
}

export function useAccountQuotas() {
  const { data, error, reload } = useResource<AccountQuotas>('/quotas', true)
  const resetsAt = data?.daily.resetsAt

  useEffect(() => {
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') reload()
    }
    document.addEventListener('visibilitychange', refreshWhenVisible)
    return () => document.removeEventListener('visibilitychange', refreshWhenVisible)
  }, [reload])

  useEffect(() => {
    if (!resetsAt) return
    const delay = new Date(resetsAt).getTime() - Date.now()
    if (delay > 0) {
      const timer = window.setTimeout(reload, delay + 250)
      return () => window.clearTimeout(timer)
    }
  }, [resetsAt, reload])

  return { data, error, reload }
}

export function AccountQuotaPanel({ data, error, retry }: {
  data?: AccountQuotas, error?: string, retry: () => void
}) {
  return <section className="create-quotas panel" aria-labelledby="create-quota-title">
    <h2 id="create-quota-title">账户额度</h2>
    {data && <dl aria-live="polite">
      <div>
        <dt>今日生成</dt>
        <dd>剩余 <strong>{count.format(data.daily.remaining)}</strong> / {count.format(data.daily.limit)} 次</dd>
        <dd className="quota-reset">本地时间 <time dateTime={data.daily.resetsAt}>{resetTime.format(new Date(data.daily.resetsAt))}</time> 重置</dd>
      </div>
      <div>
        <dt>账户存储</dt>
        <dd>剩余 <strong>{formatBytes(data.storage.remainingBytes)}</strong> / {formatBytes(data.storage.limitBytes)}</dd>
      </div>
    </dl>}
    {error && <ErrorPanel message={data ? `额度刷新失败，以下次刷新为准。${error}` : `无法读取账户额度。${error}`} retry={retry} />}
    {!data && !error && <Loading>正在读取账户额度…</Loading>}
  </section>
}
