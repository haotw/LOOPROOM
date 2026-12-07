import { createContext, useContext, useState } from 'react'
import type { AnchorHTMLAttributes } from 'react'

export const RouteContext = createContext<(href: string, replace?: boolean) => void>(() => undefined)

export function useNavigate() {
  return useContext(RouteContext)
}

export function Link({ href = '/', children, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const navigate = useNavigate()
  return <a href={href} onClick={(event) => {
    onClick?.(event)
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || rest.target) return
    if (!href.startsWith('/') || href.startsWith('//')) return
    event.preventDefault()
    navigate(href)
  }} {...rest}>{children}</a>
}

const paths = {
  arrow: 'M4 12h15m-6-6 6 6-6 6',
  back: 'M20 12H5m6-6-6 6 6 6',
  rise: 'M6 18 18 6M8 6h10v10',
  plus: 'M12 5v14M5 12h14',
  grid: 'M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z',
  spark: 'M12 2c0 6-4 10-10 10 6 0 10 4 10 10 0-6 4-10 10-10-6 0-10-4-10-10Z',
  joystick: 'M9 9h6M12 9v8m-5 0h10l3 3H4l3-3ZM14.5 6.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  play: 'm8 5 13 7-13 7V5Z',
  keyboard: 'M3 6h18v12H3zM6 10h1m3 0h1m3 0h1m2 0h1M7 14h10',
  image: 'M3 4h18v16H3zM5 17l5-6 3 4 3-3 3 4M16 8h.01',
  close: 'm6 6 12 12M18 6 6 18',
  check: 'm5 12 4 4L19 6',
  clock: 'M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0ZM12 7v5l3 2',
  logout: 'M11 4H5v16h6m3-12 4 4-4 4m4-4H9',
  layers: 'm12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5',
  code: 'm9 7-5 5 5 5m6-10 5 5-5 5m-3 2 2-14',
  globe: 'M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0ZM3 12h18M12 3a16 16 0 0 1 0 18m0-18a16 16 0 0 0 0 18',
  user: 'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2',
  alert: 'M12 3 2 20h20L12 3Zm0 6v4m0 4h.01',
}

export function Icon({ name, size = 18 }: { name: keyof typeof paths, size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill={name === 'play' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>
}

export function Brand() {
  return <Link className="brand" href="/" aria-label="回路街机首页">
    <span className="brand-mark" aria-hidden="true"><i /><i /><i /><i /></span>
    <span className="brand-word">LOOPROOM<span>.</span><small>回路街机</small></span>
  </Link>
}

export function Cover({ src, priority = false }: { src: string, priority?: boolean }) {
  const [failedSrc, setFailedSrc] = useState('')
  return <div className="game-cover" aria-hidden="true">
    {src && src !== failedSrc ? <img alt="" src={src} data-source="game-version" data-subject="game-cover" loading={priority ? 'eager' : 'lazy'} onError={() => setFailedSrc(src)} /> : <span><Icon name="joystick" size={54} /></span>}
  </div>
}

export function ErrorPanel({ message, retry }: { message: string, retry?: () => void }) {
  return <div className="notice error-panel" role="alert"><Icon name="alert" /><p>{message}</p>{retry && <button className="button button-quiet" type="button" onClick={retry}>重试</button>}</div>
}

export function Loading({ children = '加载中…' }: { children?: string }) {
  return <div className="notice loading" role="status"><span className="spinner" aria-hidden="true" />{children}</div>
}
