import { z } from 'zod';

export const playEventDetailsSchema = z.object({
  event: z.enum(['load_started', 'load_ready', 'load_failed', 'load_cancelled', 'play_ended']),
  durationMs: z.number().finite().nonnegative().optional(),
  attemptId: z.uuid().optional(),
  surface: z.enum(['play', 'preview']).optional(),
  result: z.enum(['won', 'lost', 'error', 'left', 'restarted']).optional(),
  reason: z.enum(['download', 'download-timeout', 'initialization', 'frame', 'runtime', 'timeout', 'webgl', 'webgl-context', 'worker']).optional(),
});

export type PlayEventDetails = z.infer<typeof playEventDetailsSchema>;
