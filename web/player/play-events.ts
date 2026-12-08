import type { PlayEventDetails } from '../../shared/play-events.ts';

type Details = Pick<PlayEventDetails, 'durationMs' | 'reason' | 'result'>;

export function createPlayReporter(versionId: string | undefined, surface: NonNullable<PlayEventDetails['surface']>) {
  const attemptId = crypto.randomUUID();
  return (event: PlayEventDetails['event'], details: Details = {}) => {
    const payload = { versionId, attemptId, surface, event, ...details };
    console.info(`[game] ${event}`, payload);
    if (!versionId) return;
    void fetch('/api/play-events', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {
      // A missed event must not interrupt play or trigger extra requests.
    });
  };
}
