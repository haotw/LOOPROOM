import { useCallback, useEffect, useState } from 'react'
import type { ReferenceFileFormat } from '../shared/reference-files.ts'

export interface User {
  id: string
  email: string
  name: string
}

export type Mode = 'live' | 'offline'

export interface Session {
  user: User | null
  mode: Mode
  canReviewContent: boolean
}

export interface GameCard {
  id: string
  versionId: string
  protocolVersion: 1 | 2
  title: string
  description: string
  author: string
  coverUrl: string
  tags: string[]
  publishedAt: string | null
  instructions: string
  playCount?: number
  likeCount?: number
}

export interface RemixSource {
  gameId: string
  versionId: string
  title: string
  author: string
  available?: boolean
}

export type ModerationStatus = 'approved' | 'pending_review' | 'rejected'

export interface PublicationResult {
  gameId: string
  versionId: string
  status: ModerationStatus
  reason: string
}

interface ReviewFile {
  path: string
  sha256: string
}

export interface ModerationRecord {
  status: ModerationStatus
  reason: string
  manifestSha256: string
  submittedAt: string
  reviewedAt?: string | null
  files?: ReviewFile[]
}

export interface ModerationReview extends ModerationRecord {
  versionId: string
  title: string
  author: string
}

export interface GameVersion extends GameCard {
  moderation?: ModerationRecord | null
  publishedVersionId?: string | null
  reviewOnly?: boolean
  manifestUrl: string
  manifestSha256: string
  remixAllowed: boolean
  remixSource?: RemixSource
}

export interface GameEngagement {
  likeCount: number
  liked: boolean
  favorited: boolean
}

export interface PublicGameVersion extends GameVersion, Omit<GameEngagement, 'likeCount'> {
  playCount: number
  likeCount: number
}

export interface MineGame {
  id: string
  title: string
  prompt: string
  assetIds: string[]
  videoId?: string | null
  fileId?: string | null
  latestJobId: string | null
  latestVersionId?: string | null
  protocolVersion?: 1 | 2 | null
  publishedVersionId: string | null
}

export interface Asset {
  id: string
  name: string
  mime: string
  width: number
  height: number
}

export interface ReferenceFileMetadata {
  id: string
  name: string
  format: ReferenceFileFormat
  sizeBytes: number
}

export interface VideoReference {
  id: string
  name: string
  mime: string
  durationMs: number
  frameCount: number
}

export type JobStatus = 'pending' | 'running' | 'succeeded' | 'failed'

export interface JobLog {
  role: string
  step: string
  status: string
  summary: string
  at: string
}

export interface ModelUsageTotals {
  attempts: number
  reportedAttempts: number
  pricedAttempts: number
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  estimatedCostUsd: number | null
}

export interface ModelUsage extends ModelUsageTotals {
  currency: 'USD'
  breakdown: Array<ModelUsageTotals & { model: string, role: string }>
}

export interface Job {
  id: string
  gameId: string
  status: JobStatus
  step: string
  mode: Mode
  prompt: string
  assetIds: string[]
  videoId?: string | null
  fileId?: string | null
  versionId: string | null
  error: string | null
  canRetry: boolean
  logs: JobLog[]
  usage?: ModelUsage
}

export interface GameRevision {
  id: string
  baseVersionId: string
  feedback: string
  status: JobStatus
  step: string
  versionId: string | null
  error: string | null
  canRetry: boolean
  createdAt: string
}

export class RequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

function responseError(body: unknown, status: number): RequestError {
  const message = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
    ? body.error : '请求失败，请重试。'
  return new RequestError(message, status)
}

export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api${path}`, options)
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new RequestError('连接失败，请检查网络后重试。', 0)
  }
  if (response.status === 204) return undefined as T
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new RequestError('服务器返回了无效的响应，请重试。', response.status)
  }
  if (!response.ok) throw responseError(body, response.status)
  return body as T
}

export function post<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  return api<T>(path, body === undefined ? { method: 'POST', signal } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
}

export function uploadVideoReference(
  body: Pick<VideoReference, 'name' | 'mime'> & { data: string },
  onProgress: (percent: number) => void,
  signal: AbortSignal,
): Promise<VideoReference> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const request = new XMLHttpRequest()
    request.open('POST', '/api/videos')
    request.setRequestHeader('Content-Type', 'application/json')
    request.responseType = 'json'
    const abort = () => request.abort()
    signal.addEventListener('abort', abort, { once: true })
    request.onloadend = () => signal.removeEventListener('abort', abort)
    request.onerror = () => reject(new RequestError('连接失败，请检查网络后重试。', 0))
    request.onabort = () => reject(signal.reason)
    request.onload = () => {
      const response: unknown = request.response
      if (request.status < 200 || request.status >= 300) reject(responseError(response, request.status))
      else if (!response) reject(new RequestError('服务器返回了无效的响应，请重试。', request.status))
      else resolve(response as VideoReference)
    }
    request.upload.onprogress = ({ lengthComputable, loaded, total }) => {
      if (lengthComputable && total > 0) onProgress(Math.floor(loaded / total * 100))
    }
    request.upload.onload = () => onProgress(100)
    request.send(JSON.stringify(body))
  })
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试。'
}

export function useResource<T>(path: string, keepPreviousData = false) {
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ path: string, revision: number, data?: T, error?: string }>({ path: '', revision: 0 })
  useEffect(() => {
    const controller = new AbortController()
    api<T>(path, { signal: controller.signal }).then(
      (data) => {
        if (!controller.signal.aborted) setResult({ path, revision, data })
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setResult((previous) => ({
          path, revision, error: errorText(error),
          data: keepPreviousData && previous.path === path ? previous.data : undefined,
        }))
      },
    )
    return () => controller.abort()
  }, [path, revision, keepPreviousData])

  const samePath = result.path === path
  const current = samePath && result.revision === revision ? result : null
  const reload = useCallback(() => setRevision((value) => value + 1), [])
  return { data: current?.data ?? (keepPreviousData && samePath ? result.data : undefined), error: current?.error, reload }
}

export function activeJob(status: JobStatus | undefined): boolean {
  return status === 'pending' || status === 'running'
}

export function readableDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('zh-CN')
}
