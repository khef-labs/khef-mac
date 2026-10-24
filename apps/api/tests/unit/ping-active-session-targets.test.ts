import { describe, expect, it } from 'vitest';
import { isPingAfterCutoff, parsePingTargets, pingSelectionSkipReason, selectPingRecipients } from '../../scripts/kdag/ping-active-session-targets';

const sessions = [
  { id: 'one', status: 'active', nickname: 'Phil', project: { handle: 'khef' }, assistant: { handle: 'codex-cli' } },
  { id: 'two', status: 'active', nickname: 'Hana', project: { handle: 'khef' }, assistant: { handle: 'claude-code' } },
  { id: 'three', status: 'active', nickname: 'Other', project: { handle: 'demo' }, assistant: { handle: 'codex-cli' } },
  { id: 'four', status: 'inactive', nickname: 'Old', project: { handle: 'khef' }, assistant: { handle: 'codex-cli' } },
];

describe('ping active session targets', () => {
  it('defaults to every active session', () => {
    expect(selectPingRecipients(sessions, parsePingTargets(''))).toEqual(['one', 'two', 'three']);
  });

  it('combines include selectors and applies exclusions', () => {
    const targets = parsePingTargets(JSON.stringify({
      include: ['project:khef', 'session:three'],
      exclude: ['name:hana'],
    }));
    expect(selectPingRecipients(sessions, targets)).toEqual(['one', 'three']);
    expect(sessions.map((session) => pingSelectionSkipReason(session, targets))).toEqual([null, 'excluded', null, 'inactive']);
    expect(pingSelectionSkipReason(sessions[2], parsePingTargets('{"include":["project:khef"]}'))).toBe('not_included');
  });

  it('rejects malformed selectors', () => {
    expect(() => parsePingTargets('{"include":["banana"]}')).toThrow('Invalid ping target selector');
    expect(() => parsePingTargets('{"include":"all"}')).toThrow('string arrays');
    expect(() => parsePingTargets('{"includes":["name:phil"]}')).toThrow('Unknown ping target fields');
  });

  it('stops pings at 8 PM Chicago time and stays stopped through local midnight', () => {
    const quiet = parsePingTargets('{"include":["all"]}').quiet_hours;
    expect(quiet).toEqual({ enabled: true, start: '20:00', timezone: 'America/Chicago' });
    expect(isPingAfterCutoff(new Date('2026-10-16T00:59:00Z'), quiet)).toBe(false);
    expect(isPingAfterCutoff(new Date('2026-10-16T01:00:00Z'), quiet)).toBe(true);
    expect(isPingAfterCutoff(new Date('2026-10-16T04:59:00Z'), quiet)).toBe(true);
    expect(isPingAfterCutoff(new Date('2026-10-16T05:00:00Z'), quiet)).toBe(false);
    expect(isPingAfterCutoff(new Date('2026-01-16T02:00:00Z'), quiet)).toBe(true);
  });

  it('accepts old end times without using them, and allows daily gating to be disabled', () => {
    const custom = parsePingTargets(JSON.stringify({ quiet_hours: {
      start: '09:00', end: '17:00', timezone: 'UTC',
    } })).quiet_hours;
    expect(custom).toEqual({ enabled: true, start: '09:00', timezone: 'UTC' });
    expect(isPingAfterCutoff(new Date('2026-10-15T09:00:00Z'), custom)).toBe(true);
    expect(isPingAfterCutoff(new Date('2026-10-15T00:00:00Z'), custom)).toBe(false);
    const disabled = parsePingTargets(JSON.stringify({ quiet_hours: { enabled: false } })).quiet_hours;
    expect(isPingAfterCutoff(new Date('2026-10-16T03:00:00Z'), disabled)).toBe(false);
  });

  it('rejects invalid quiet-hour configuration', () => {
    expect(() => parsePingTargets('{"quiet_hours":{"start":"25:00"}}')).toThrow('HH:MM');
    expect(() => parsePingTargets('{"quiet_hours":{"end":"25:00"}}')).toThrow('HH:MM');
    expect(() => parsePingTargets('{"quiet_hours":{"timezone":"Mars/Base"}}')).toThrow('timezone');
  });
});
