import { advanceUrlIndex } from './url-mention-index';
import { logger } from '../lib/logger';

let timer: ReturnType<typeof setTimeout> | undefined;
let stopped = true;
export function startUrlMentionWorker() {
  if (!stopped) return;
  stopped = false;
  const tick = async () => {
    try {
      // Yield periodically so a historical corpus cannot monopolize the pool.
      for (let i = 0; i < 10 && !stopped; i++) {
        const result = await advanceUrlIndex(100);
        if (!result.pending || result.indexed === 0) break;
      }
    } catch (err) {
      logger.warn({ err }, 'URL mention indexing failed; will retry');
    }
    if (!stopped) {
      timer = setTimeout(tick, 5000);
      timer.unref();
    }
  };
  void tick();
}
export function stopUrlMentionWorker() {
  stopped = true;
  if (timer) clearTimeout(timer);
}
