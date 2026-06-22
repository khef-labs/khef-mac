/**
 * Sweep stuck claim rows. A schedule_fires row sitting at status='claimed'
 * past the threshold means the runner crashed between the claim insert and
 * the job-create/run step — there is no way to recover the job state, but
 * we can mark the row visible so an operator notices and so a fresh claim
 * for the same occurrence is not blocked forever.
 *
 * The sweep runs at the top of every tick; the threshold is a multiple of
 * the tick interval so a normal in-flight fire is never mistaken for stuck.
 */

import { query } from '../../db/client';
import { logger } from '../../lib/logger';

const log = logger.child({ component: 'task-runner-sweep' });

export interface SweepResult {
  scheduleFiresAbandoned: number;
  triggerFiresAbandoned: number;
}

export async function sweepStuckClaims(intervalMs: number): Promise<SweepResult> {
  const thresholdSeconds = Math.max(1, Math.floor((intervalMs * 3) / 1000));
  const errorMessage = 'claim never resolved — likely process crash between claim and create/run';

  const scheduleResult = await query<{ id: string }>(
    `UPDATE kdag.schedule_fires
       SET status = 'abandoned',
           resolved_at = NOW(),
           error = $1
     WHERE status = 'claimed'
       AND claimed_at < NOW() - make_interval(secs => $2)
     RETURNING id`,
    [errorMessage, thresholdSeconds]
  );

  const triggerResult = await query<{ id: string }>(
    `UPDATE kdag.trigger_fires
       SET status = 'abandoned',
           resolved_at = NOW(),
           error = $1
     WHERE status = 'claimed'
       AND claimed_at < NOW() - make_interval(secs => $2)
     RETURNING id`,
    [errorMessage, thresholdSeconds]
  );

  if (scheduleResult.length > 0 || triggerResult.length > 0) {
    log.warn(
      { scheduleFires: scheduleResult.length, triggerFires: triggerResult.length, thresholdSeconds },
      'Marked stuck fires as abandoned'
    );
  }

  return {
    scheduleFiresAbandoned: scheduleResult.length,
    triggerFiresAbandoned: triggerResult.length,
  };
}
