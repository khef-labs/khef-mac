export interface PingQuietHours {
  enabled: boolean;
  start: string;
  timezone: string;
}

export const DEFAULT_PING_QUIET_HOURS: PingQuietHours = {
  enabled: true,
  start: '20:00',
  timezone: 'America/Chicago',
};

export function isPingAfterCutoff(now: Date, quiet: PingQuietHours): boolean {
  if (!quiet.enabled) return false;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: quiet.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value);
  const current = hour * 60 + minute;
  const [startHour, startMinute] = quiet.start.split(':').map(Number);
  const start = startHour * 60 + startMinute;
  return current >= start;
}

