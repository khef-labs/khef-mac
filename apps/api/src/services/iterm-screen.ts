import { execFile } from 'child_process';
import { promisify } from 'util';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { connect as connectSocket } from 'net';
import WebSocket from 'ws';
import { parse } from 'protobufjs';

const exec = promisify(execFile);
// Read-only subset of iTerm's published api.proto. Unknown fields are skipped.
// https://github.com/gnachman/iTerm2/blob/master/proto/api.proto
const protocol = parse(`syntax = "proto2";
message Request { optional int64 id=1; optional BufferRequest getBufferRequest=100; }
message BufferRequest { optional string session=1; optional Lines lineRange=2; optional bool includeStyles=3; }
message Lines { optional bool screenContentsOnly=1; }
message Response { optional int64 id=1; optional string error=2; optional Screen getBufferResponse=100; }
message Screen { optional int32 status=1; repeated Line contents=3; optional Point cursor=4; optional int64 numLinesAboveScreen=5; optional WindowRange windowedCoordRange=6; }
message WindowRange { optional CoordRange coordRange=1; }
message CoordRange { optional Point start=1; optional Point end=2; }
message Point { optional int32 x=1; optional int64 y=2; }
message Line { optional string text=1; repeated CellWidth codePointsPerCell=2; optional int32 continuation=3; repeated Style style=4; }
message CellWidth { optional int32 numCodePoints=1 [default=1]; optional int32 repeats=2; }
message Style { optional uint32 fgStandard=1; optional uint32 fgAlternate=2; optional RGB fgRgb=3; optional bool faint=10; optional bool italic=11; optional uint32 repeats=22; }
message RGB { optional uint32 red=1; optional uint32 green=2; optional uint32 blue=3; }
`).root;
const requestType = protocol.lookupType('Request');
const responseType = protocol.lookupType('Response');

export interface ItermStyle { faint?: boolean; italic?: boolean; fgStandard?: number; fgAlternate?: number; fgRgb?: { red?: number; green?: number; blue?: number }; repeats?: number }
export interface ItermLine { text?: string; codePointsPerCell?: { numCodePoints?: number; repeats?: number }[]; style?: ItermStyle[]; continuation?: number }
export interface ItermScreen { contents: ItermLine[]; cursor: { x: number; y: number }; numLinesAboveScreen?: number; windowedCoordRange?: { coordRange?: { start?: { y: number } } } }

let connection: Promise<WebSocket> | undefined;
let retryAfter = 0;
let lastError = '';
let sequence = 0;
async function connect(): Promise<WebSocket> {
  if (connection) return connection;
  if (Date.now() < retryAfter) throw new Error(lastError);
  connection = (async () => {
    const socketPath = join(homedir(), 'Library/Application Support/iTerm2/private/socket');
    const { stdout } = await exec('osascript', ['-e', 'tell application "iTerm2" to request cookie and key for app named "Khef prompt reader"'], { timeout: 5000 });
    const [cookie, key] = stdout.trim().split(/\s+/);
    if (!cookie || !key) throw new Error('iTerm did not authorize the prompt reader.');
    return await new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket('ws://127.0.0.1:1912', 'api.iterm2.com', {
        ...(existsSync(socketPath) ? { createConnection: () => connectSocket(socketPath) } : {}),
        handshakeTimeout: 3000, maxPayload: 8 * 1024 * 1024,
        headers: { origin: 'ws://localhost/', 'x-iterm2-cookie': cookie, 'x-iterm2-key': key, 'x-iterm2-advisory-name': 'Khef prompt reader', 'x-iterm2-library-version': 'node 1.0', 'x-iterm2-disable-auth-ui': 'true' },
      });
      socket.once('open', () => resolve(socket));
      socket.on('error', reject);
      socket.once('close', () => { connection = undefined; });
    });
  })().catch(error => {
    connection = undefined;
    retryAfter = Date.now() + 30000;
    lastError = `Unable to inspect suggested text. Enable iTerm2 Settings > General > Magic > Enable Python API. ${error.message}`;
    throw new Error(lastError);
  });
  return connection;
}

export async function readItermScreen(session: string): Promise<ItermScreen> {
  const socket = await connect();
  const id = ++sequence;
  return await new Promise((resolve, reject) => {
    const finish = (error?: Error, screen?: ItermScreen) => {
      clearTimeout(timer); socket.off('message', onMessage); socket.off('close', onClose);
      if (error) reject(error); else resolve(screen!);
    };
    const onClose = () => finish(new Error('iTerm screen connection closed.'));
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const msg = responseType.toObject(responseType.decode(Buffer.from(data as Buffer)), { longs: Number }) as any;
        if (msg.id !== id) return;
        if (msg.error || !msg.getBufferResponse || msg.getBufferResponse.status) return finish(new Error(msg.error || 'Unable to read terminal screen.'));
        finish(undefined, msg.getBufferResponse);
      } catch (error) { finish(error as Error); }
    };
    const timer = setTimeout(() => finish(new Error('iTerm screen request timed out.')), 3000);
    socket.on('message', onMessage); socket.once('close', onClose);
    socket.send(requestType.encode({ id, getBufferRequest: { session, lineRange: { screenContentsOnly: true }, includeStyles: true } }).finish(), error => { if (error) finish(error); });
  });
}

function cells(line: ItermLine): { text: string; style?: ItermStyle }[] {
  const chars = Array.from(line.text ?? '');
  const styles = (line.style ?? []).flatMap(style => Array.from({ length: style.repeats ?? 0 }, () => style));
  const result: { text: string; style?: ItermStyle }[] = [];
  let offset = 0;
  for (const width of line.codePointsPerCell ?? []) for (let i = 0; i < (width.repeats ?? 0); i++) {
    const count = width.numCodePoints ?? 1;
    result.push({ text: chars.slice(offset, offset + count).join(''), style: styles[result.length] });
    offset += count;
  }
  // Some iTerm versions omit cell-width runs for simple prompt rows. Recover
  // only when every character has a known single-column width; complex Unicode
  // without width metadata still fails closed rather than misaligning styles.
  if (offset !== chars.length) return chars.every(char => /^[\x00\x20-\x7e\u00a0❯›]$/.test(char))
    ? chars.map((text, index) => ({ text, style: styles[index] }))
    : [];
  return result;
}

/** Prove the cursor is in a blank composer, rather than on an old prompt in scrollback. */
export function hasEmptyPromptAtCursor(screen: ItermScreen): boolean {
  if (!screen.cursor || !screen.contents?.length) return false;
  const startY = screen.windowedCoordRange?.coordRange?.start?.y ?? screen.numLinesAboveScreen;
  if (startY === undefined) return false;
  const y = screen.cursor.y - startY;
  const line = screen.contents[y];
  const prompt = (line?.text ?? '').match(/^[\s\0]*[❯›>][\s\0]*/);
  if (!prompt || (line?.text ?? '').slice(prompt[0].length).trim()) return false;
  const row = cells(line!);
  let prefix = '';
  let inputStart = 0;
  while (inputStart < row.length && prefix.length < prompt[0].length) prefix += row[inputStart++].text;
  if (prefix !== prompt[0] || screen.cursor.x !== inputStart) return false;
  for (let n = y + 1; screen.contents[n - 1]?.continuation === 2; n++) {
    if (!screen.contents[n] || (screen.contents[n].text ?? '').trim()) return false;
  }
  return true;
}

/** Return a content-free reason when a prompt cannot be proven to contain only a suggestion. */
export function ghostSuggestionBlocker(screen: ItermScreen): string | null {
  if (!screen.cursor || !screen.contents?.length) return 'iTerm did not provide a cursor and screen contents.';
  const startY = screen.windowedCoordRange?.coordRange?.start?.y ?? screen.numLinesAboveScreen;
  if (startY === undefined) return 'iTerm did not provide the screen position.';
  const y = screen.cursor.y - startY;
  const line = screen.contents[y];
  if (!line) return 'The cursor is outside the visible iTerm screen.';
  const prompt = (line.text ?? '').match(/^[\s\0]*[❯›>][\s\0]*/);
  if (!prompt) return 'The cursor row has no recognized assistant prompt.';
  const row = cells(line);
  let prefix = '';
  let inputStart = 0;
  while (inputStart < row.length && prefix.length < prompt[0].length) prefix += row[inputStart++].text;
  if (prefix !== prompt[0]) return 'iTerm did not provide matching character cells for the prompt marker.';
  if (screen.cursor.x !== inputStart) return `iTerm reports cursor column ${screen.cursor.x}, but prompt input begins at column ${inputStart}.`;
  let found = false;
  // Include continuation lines so a blank first line cannot hide a real draft.
  for (let n = y; n < screen.contents.length; n++) {
    const current = screen.contents[n];
    if (n > y && /^[─━]+/.test(current.text ?? '')) break;
    const mapped = cells(current);
    if ((current.text ?? '').length > 0 && mapped.length === 0) return 'iTerm did not provide matching character cells for the prompt text.';
    for (const cell of mapped.slice(n === y ? inputStart : 0)) {
      if (!cell.text.trim()) continue;
      if (!cell.style || !(cell.style.faint || cell.style.italic)) return 'Prompt text is not marked as a suggestion.';
      found = true;
    }
    if (current.continuation !== 2) break;
    if (!screen.contents[n + 1]) return 'iTerm did not provide the complete prompt continuation.';
  }
  return found ? null : 'No styled suggestion was found at the prompt.';
}

/** A ghost suggestion has no entered text and a cursor at the input's start. */
export function hasOnlyGhostSuggestion(screen: ItermScreen): boolean {
  return ghostSuggestionBlocker(screen) === null;
}
