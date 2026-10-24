import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import sharp from 'sharp';

/**
 * Image-browser service: directory listing, file streaming with on-demand
 * HEIC->JPEG conversion, and metadata for a single image. Path validation
 * mirrors apps/api/src/routes/filesystem.ts (tilde expansion + path.resolve).
 */

const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.avif', '.bmp', '.tiff', '.tif', '.svg',
]);

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.tiff': 'image/tiff',
  '.tif': 'image/tiff',
  '.svg': 'image/svg+xml',
};

const CONVERT_TO_JPEG = new Set(['.heic', '.heif']);

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '__pycache__', '.DS_Store',
  '.next', '.nuxt', '.cache', '.turbo', '.parcel-cache', 'coverage',
]);

const MAX_RECURSIVE_DEPTH = 8;
const MAX_LIST_ENTRIES = 5000;
const MAX_FOLDER_ENTRIES = 2000;

export interface ListedImage {
  name: string;
  path: string;
  size: number;
  modified: string;
  ext: string;
  mime: string;
}

export interface ImageMetadata {
  path: string;
  name: string;
  size: number;
  modified: string;
  mime: string;
  width: number | null;
  height: number | null;
  format: string | null;
}

export interface StreamedImage {
  bytes: Buffer;
  mime: string;
  converted: boolean;
}

export interface ListedFolder {
  path: string;
  parent: string | null;
  name: string;
}

export type ShrinkMode = 'optimize' | '1600' | '1200';
export type ShrinkDisposition = 'copy' | 'replace';

export class ImageBrowserError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function expandTilde(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function validatePath(rawPath: string): string {
  if (!rawPath) throw new ImageBrowserError(400, 'path is required');
  const expanded = expandTilde(rawPath);
  if (!path.isAbsolute(expanded)) {
    throw new ImageBrowserError(400, 'Path must be absolute');
  }
  return path.resolve(expanded);
}

export function isImageFile(name: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase());
}

export async function listImages(rawPath: string, recursive = false): Promise<{ root: string; images: ListedImage[]; truncated: boolean }> {
  const root = validatePath(rawPath);
  let stat;
  try {
    stat = await fs.stat(root);
  } catch {
    throw new ImageBrowserError(404, 'Directory not found');
  }
  if (!stat.isDirectory()) {
    throw new ImageBrowserError(400, 'Path is not a directory');
  }

  const images: ListedImage[] = [];
  let truncated = false;

  async function walk(dir: string, depth: number): Promise<void> {
    if (images.length >= MAX_LIST_ENTRIES) { truncated = true; return; }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (images.length >= MAX_LIST_ENTRIES) { truncated = true; return; }
      if (entry.name === '.DS_Store') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!recursive) continue;
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (entry.name.startsWith('.')) continue;
        if (depth >= MAX_RECURSIVE_DEPTH) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!isImageFile(entry.name)) continue;
      try {
        const s = await fs.stat(full);
        const ext = path.extname(entry.name).toLowerCase();
        images.push({
          name: entry.name,
          path: full,
          size: s.size,
          modified: s.mtime.toISOString(),
          ext,
          mime: MIME_BY_EXT[ext] ?? 'application/octet-stream',
        });
      } catch {
        // Skip unreadable entries
      }
    }
  }

  await walk(root, 1);

  images.sort((a, b) =>
    b.modified.localeCompare(a.modified) ||
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true })
  );

  return { root, images, truncated };
}

export async function listImageFolders(rawPath: string): Promise<{ root: string; folders: ListedFolder[]; truncated: boolean }> {
  const root = validatePath(rawPath);
  let stat;
  try { stat = await fs.stat(root); } catch { throw new ImageBrowserError(404, 'Directory not found'); }
  if (!stat.isDirectory()) throw new ImageBrowserError(400, 'Path is not a directory');
  const folders: ListedFolder[] = [{ path: root, parent: null, name: path.basename(root) || root }];
  let truncated = false;
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth >= MAX_RECURSIVE_DEPTH) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
      if (folders.length >= MAX_FOLDER_ENTRIES) { truncated = true; return; }
      const full = path.join(dir, entry.name);
      folders.push({ path: full, parent: dir, name: entry.name });
      await walk(full, depth + 1);
      if (truncated) return;
    }
  }
  await walk(root, 0);
  return { root, folders, truncated };
}

export async function shrinkImage(
  rawPath: string,
  mode: ShrinkMode,
  disposition: ShrinkDisposition,
  trashDir = path.join(os.homedir(), '.Trash'),
): Promise<{ path: string; originalSize: number; size: number; trashedPath: string | null }> {
  if (!['optimize', '1600', '1200'].includes(mode)) throw new ImageBrowserError(400, 'Invalid shrink mode');
  if (!['copy', 'replace'].includes(disposition)) throw new ImageBrowserError(400, 'Invalid save choice');
  const source = validatePath(rawPath);
  let stat;
  try { stat = await fs.lstat(source); } catch { throw new ImageBrowserError(404, 'Image not found'); }
  if (stat.isSymbolicLink()) throw new ImageBrowserError(415, 'Linked images cannot be shrunk here');
  if (!stat.isFile() || !isImageFile(source)) throw new ImageBrowserError(415, 'Not an image file');
  const ext = path.extname(source).toLowerCase();
  if (ext === '.gif' || ext === '.svg') throw new ImageBrowserError(415, 'Animated GIF and SVG images cannot be shrunk here');
  const outputExt = ['.jpg', '.jpeg', '.png', '.webp', '.avif'].includes(ext) ? ext : '.png';
  let pipeline = sharp(source).rotate().keepMetadata();
  if (mode !== 'optimize') pipeline = pipeline.resize(Number(mode), Number(mode), { fit: 'inside', withoutEnlargement: true });
  let bytes: Buffer;
  try {
    if (outputExt === '.jpg' || outputExt === '.jpeg') bytes = await pipeline.jpeg({ quality: 82, mozjpeg: true }).toBuffer();
    else if (outputExt === '.webp') bytes = await pipeline.webp({ quality: 80, effort: 5 }).toBuffer();
    else if (outputExt === '.avif') bytes = await pipeline.avif({ quality: 65, effort: 5 }).toBuffer();
    else bytes = await pipeline.png({ compressionLevel: 9, effort: 10 }).toBuffer();
  } catch { throw new ImageBrowserError(415, 'This image format could not be shrunk'); }
  if (bytes.length >= stat.size) throw new ImageBrowserError(422, 'No smaller result was produced; the original was left untouched');
  const latest = await fs.stat(source).catch(() => { throw new ImageBrowserError(409, 'Image changed while shrinking; try again'); });
  if (latest.size !== stat.size || latest.mtimeMs !== stat.mtimeMs) throw new ImageBrowserError(409, 'Image changed while shrinking; try again');
  const base = path.parse(source).name;
  const dir = path.dirname(source);
  const replacement = path.join(dir, base + outputExt);
  const destination = disposition === 'replace' ? replacement : await availablePath(path.join(dir, `${base}-sm${outputExt}`));
  if (disposition === 'replace' && destination !== source) {
    try { await fs.access(destination); throw new ImageBrowserError(409, 'The replacement filename already exists'); }
    catch (err) { if (err instanceof ImageBrowserError) throw err; if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  }
  if (disposition === 'copy') {
    await fs.writeFile(destination, bytes, { flag: 'wx' });
    return { path: destination, originalSize: stat.size, size: bytes.length, trashedPath: null };
  }
  const temporary = path.join(dir, `.${base}-${crypto.randomUUID()}.tmp`);
  await fs.writeFile(temporary, bytes, { flag: 'wx' });
  let trashedPath: string | null = null;
  let originalMoved = false;
  try {
    await fs.mkdir(trashDir, { recursive: true });
    trashedPath = await availablePath(path.join(trashDir, path.basename(source)));
    try { await fs.rename(source, trashedPath); originalMoved = true; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      await fs.copyFile(source, trashedPath, fs.constants.COPYFILE_EXCL);
      try { await fs.unlink(source); originalMoved = true; }
      catch (unlinkError) { await fs.unlink(trashedPath).catch(() => undefined); throw unlinkError; }
    }
    await fs.link(temporary, destination);
    await fs.unlink(temporary);
    return { path: destination, originalSize: stat.size, size: bytes.length, trashedPath };
  } catch (err) {
    if (originalMoved && trashedPath) {
      try { await fs.rename(trashedPath, source); }
      catch (restoreError) {
        if ((restoreError as NodeJS.ErrnoException).code === 'EXDEV') {
          try {
            await fs.copyFile(trashedPath, source, fs.constants.COPYFILE_EXCL);
            await fs.unlink(trashedPath);
          } catch { throw new ImageBrowserError(500, `Replacement failed; original is in Trash at ${trashedPath}`); }
        } else {
          throw new ImageBrowserError(500, `Replacement failed; original is in Trash at ${trashedPath}`);
        }
      }
    }
    throw err;
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
}

async function availablePath(candidate: string): Promise<string> {
  const ext = path.extname(candidate);
  const stem = candidate.slice(0, -ext.length);
  for (let index = 1; index < 1000; index++) {
    const pathToCheck = index === 1 ? candidate : `${stem}-${index}${ext}`;
    try { await fs.access(pathToCheck); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return pathToCheck; throw err; }
  }
  throw new ImageBrowserError(409, 'No available filename found');
}

export async function streamImage(rawPath: string): Promise<StreamedImage> {
  const full = validatePath(rawPath);
  let stat;
  try {
    stat = await fs.stat(full);
  } catch {
    throw new ImageBrowserError(404, 'File not found');
  }
  if (!stat.isFile()) throw new ImageBrowserError(400, 'Path is not a file');
  if (!isImageFile(full)) throw new ImageBrowserError(415, 'Not an image file');

  const ext = path.extname(full).toLowerCase();

  if (CONVERT_TO_JPEG.has(ext)) {
    try {
      const bytes = await sharp(full).rotate().jpeg({ quality: 85 }).toBuffer();
      return { bytes, mime: 'image/jpeg', converted: true };
    } catch (err) {
      throw new ImageBrowserError(500, `HEIC conversion failed: ${(err as Error).message}`);
    }
  }

  const bytes = await fs.readFile(full);
  return { bytes, mime: MIME_BY_EXT[ext] ?? 'application/octet-stream', converted: false };
}

export async function streamThumbnail(rawPath: string): Promise<StreamedImage> {
  const full = validatePath(rawPath);
  let stat;
  try { stat = await fs.stat(full); }
  catch { throw new ImageBrowserError(404, 'File not found'); }
  if (!stat.isFile()) throw new ImageBrowserError(400, 'Path is not a file');
  if (!isImageFile(full)) throw new ImageBrowserError(415, 'Not an image file');

  try {
    const bytes = await sharp(full)
      .rotate()
      .resize(240, 180, { fit: 'cover', position: 'centre', withoutEnlargement: true })
      .webp({ quality: 72, effort: 3 })
      .toBuffer();
    return { bytes, mime: 'image/webp', converted: true };
  } catch (err) {
    throw new ImageBrowserError(415, `Thumbnail could not be created: ${(err as Error).message}`);
  }
}

export async function getImageMetadata(rawPath: string): Promise<ImageMetadata> {
  const full = validatePath(rawPath);
  let stat;
  try {
    stat = await fs.stat(full);
  } catch {
    throw new ImageBrowserError(404, 'File not found');
  }
  if (!stat.isFile()) throw new ImageBrowserError(400, 'Path is not a file');
  if (!isImageFile(full)) throw new ImageBrowserError(415, 'Not an image file');

  const ext = path.extname(full).toLowerCase();
  let width: number | null = null;
  let height: number | null = null;
  let format: string | null = null;
  try {
    const meta = await sharp(full).metadata();
    width = meta.width ?? null;
    height = meta.height ?? null;
    format = meta.format ?? null;
  } catch {
    // metadata read failed (e.g., svg or unsupported variant) — leave nulls
  }

  return {
    path: full,
    name: path.basename(full),
    size: stat.size,
    modified: stat.mtime.toISOString(),
    mime: MIME_BY_EXT[ext] ?? 'application/octet-stream',
    width,
    height,
    format,
  };
}
