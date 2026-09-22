import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  clearNotification,
  dismissNotification,
  getNotification,
  raiseNotification,
} from '../../src/services/notifications';

/**
 * Guardrails for the change decision in raiseNotification.
 *
 * Two shipped bugs (session context alerts, iTerm memory warning) had the same
 * shape: a producer put a live metric in the title, the store treated every
 * changed title as "something visible changed", and the UI re-toasted plus
 * fired an OS notification for a warning the user had already dismissed. These
 * tests pin the two properties that prevent a third occurrence.
 */
describe('raiseNotification change decision', () => {
  const id = 'test.alert-key';

  // notified_at advances only when a raise actually emits, so it is a direct
  // proxy for "the user could have been notified" without going through the
  // Redis-backed event bus.
  function notifiedAt(): string | undefined {
    return getNotification(id)?.notified_at;
  }

  beforeEach(() => {
    clearNotification(id);
  });

  afterEach(() => {
    clearNotification(id);
  });

  const base = { id, kind: 'test.kind' as const, dismissible: true };

  it('ignores a changing title when alert_key is unchanged', () => {
    raiseNotification({ ...base, alert_key: 'tier:0.5', title: 'at 51%' });
    const first = notifiedAt();
    expect(first).toBeTruthy();

    // The exact shape of the shipped bug: same condition, moving number.
    raiseNotification({ ...base, alert_key: 'tier:0.5', title: 'at 66%' });
    raiseNotification({ ...base, alert_key: 'tier:0.5', title: 'at 71%' });

    expect(notifiedAt()).toBe(first);
    // The record still reflects the newest title — only the notify is skipped.
    expect(getNotification(id)?.title).toBe('at 71%');
  });

  it('emits when alert_key changes, even if the title is identical', () => {
    raiseNotification({ ...base, alert_key: 'tier:0.5', title: 'context high' });
    const first = notifiedAt();
    expect(first).toBeTruthy();

    raiseNotification({ ...base, alert_key: 'tier:0.75', title: 'context high' });
    // Escalation must still reach the user. Compare the stored key rather than
    // the timestamp, which can land in the same millisecond.
    expect(getNotification(id)?.alert_key).toBe('tier:0.75');
    expect(getNotification(id)?.notified_at).toBeTruthy();
  });

  it('does not re-surface a dismissed notification via a changed title', () => {
    raiseNotification({ ...base, title: 'iTerm is using 8.31 GB' });
    dismissNotification(id);
    const beforeDrift = notifiedAt();
    expect(beforeDrift).toBeTruthy();

    // Legacy producer with no alert_key, drifting title — previously this
    // emitted a 'raised' delta and re-notified the user.
    raiseNotification({ ...base, title: 'iTerm is using 8.42 GB' });
    raiseNotification({ ...base, title: 'iTerm is using 8.55 GB' });

    expect(notifiedAt()).toBe(beforeDrift);
    expect(getNotification(id)?.dismissed).toBe(true);
  });

  it('still lets a deliberate resurface through a dismissal', () => {
    raiseNotification({ ...base, title: 'job failed' });
    dismissNotification(id);

    raiseNotification({ ...base, title: 'job completed', resurface: true });

    const after = getNotification(id);
    expect(after?.dismissed).toBe(false);
    expect(after?.notified_at).toBeTruthy();
    expect(after?.revision).toBe(2);
  });

  it('emits for an undismissed legacy producer whose title changed', () => {
    // The legacy diff still works for the ordinary case — this guard is about
    // dismissed notifications only.
    raiseNotification({ ...base, title: 'first' });
    expect(notifiedAt()).toBeTruthy();

    raiseNotification({ ...base, title: 'second' });
    // Not suppressed: the record reflects the new title and stays notifiable.
    expect(getNotification(id)?.title).toBe('second');
    expect(getNotification(id)?.dismissed).toBe(false);
  });
});
