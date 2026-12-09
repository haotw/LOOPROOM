import { useEffect, useState } from 'react'
import { activeJob, api, errorText, RequestError } from './api'
import type { Job, JobLog, JobStatus, Mode } from './api'

export const statusNames: Record<JobStatus, string> = {
  pending: '等待生成', running: '正在生成', succeeded: '草稿已就绪', failed: '生成失败',
}

const stepNames: Record<string, string> = {
  queued: '等待 Worker 领取', planning: '玩法设计', 'designing-feel': '手感设计', 'designing-ui': '界面设计',
  'designing-art': '角色与场景美术',
  coding: '游戏编程', validating: '验证游戏', reviewing: '质量评审', repairing: '修复游戏',
  uploading: '打包与存储', ready: '生成结束',
}

export function jobStepName(step: string) {
  return stepNames[step] ?? step
}

export function useJob(id: string, expectedStatus?: JobStatus) {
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

export function ModeBadge({ mode }: { mode: Mode }) {
  return <span className={`mode-badge ${mode}`}><span className="status-dot" />{mode === 'live' ? '真实模型' : '离线演示'}</span>
}

const logStatusNames: Record<string, string> = {
  running: '进行中', succeeded: '已完成', failed: '失败', skipped: '已跳过',
}
const logTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })

export function JobLogs({ logs, detailed = false }: { logs: JobLog[], detailed?: boolean }) {
  if (!logs.length) return null
  return <ol className="agent-log" aria-label="Agent 日志" aria-live="polite">
    {logs.map((log, index) => <li key={`${log.at}-${index}`}>
      <span className={`log-dot ${log.status}`} aria-hidden="true" />
      <div>
        <strong>{log.role}</strong>
        {detailed && <div className="history-row-meta">
          <span>{jobStepName(log.step)}</span><span>{logStatusNames[log.status] ?? log.status}</span>
          <time dateTime={log.at}>{logTime.format(new Date(log.at))}</time>
        </div>}
        <p>{log.summary}</p>
      </div>
    </li>)}
  </ol>
}
