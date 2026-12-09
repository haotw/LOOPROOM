import type { DatabaseSync } from 'node:sqlite';

export function dailyTaskQuota(db: DatabaseSync, ownerId: string, now: Date) {
  const rawLimit = process.env.ACCOUNT_DAILY_TASK_LIMIT?.trim();
  const limit = rawLimit ? Number(rawLimit) : 20;
  if (!Number.isSafeInteger(limit) || (rawLimit && !/^[1-9]\d*$/.test(rawLimit))) {
    throw new Error('ACCOUNT_DAILY_TASK_LIMIT must be a positive integer');
  }

  const midnight = new Date(now);
  midnight.setUTCHours(0, 0, 0, 0);
  const nextMidnight = new Date(midnight);
  nextMidnight.setUTCDate(nextMidnight.getUTCDate() + 1);
  const start = midnight.toISOString();
  const resetsAt = nextMidnight.toISOString();
  const { used } = db.prepare(`
    SELECT
      (SELECT count(*) FROM generation_jobs j
       WHERE j.owner_id = ? AND j.created_at >= ? AND j.created_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM game_remixes r WHERE r.game_id = j.game_id AND r.initial_version_id = j.version_id
         ))
      +
      (SELECT count(*) FROM generation_jobs
       WHERE owner_id = ? AND manually_resumed_at >= ? AND manually_resumed_at < ?) AS used
  `).get(ownerId, start, resetsAt, ownerId, start, resetsAt) as { used: number };
  return { limit, used, remaining: Math.max(0, limit - used), resetsAt };
}
