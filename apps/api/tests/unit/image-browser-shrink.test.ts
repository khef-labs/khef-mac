import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import sharp from 'sharp';
import { listImageFolders, shrinkImage, streamThumbnail } from '../../src/services/image-browser';

const temporary: string[] = [];
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kpic-shrink-'));
  temporary.push(dir);
  const source = path.join(dir, 'sample.png');
  await sharp({ create: { width: 420, height: 300, channels: 4, background: '#7655aa' } }).png({ compressionLevel: 0 }).toFile(source);
  return { dir, source, trash: path.join(dir, 'Trash') };
}

afterEach(async () => { await Promise.all(temporary.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });

describe('Kpic image folders and shrinking', () => {
  it('serves a compact filmstrip thumbnail instead of the full image', async () => {
    const { source } = await fixture();
    const thumbnail = await streamThumbnail(source);
    const metadata = await sharp(thumbnail.bytes).metadata();
    expect(thumbnail.mime).toBe('image/webp');
    expect(metadata.width).toBe(240);
    expect(metadata.height).toBe(180);
    expect(thumbnail.bytes.length).toBeLessThan((await fs.stat(source)).size);
  });

  it('lists nested folders for the drawer without unrelated files', async () => {
    const { dir } = await fixture();
    await fs.mkdir(path.join(dir, 'Design', 'Mockups'), { recursive: true });
    await fs.mkdir(path.join(dir, '.hidden'));
    const result = await listImageFolders(dir);
    expect(result.folders.map((folder) => folder.name)).toEqual([path.basename(dir), 'Design', 'Mockups']);
    expect(result.folders[2].parent).toBe(path.join(dir, 'Design'));
  });

  it('creates a smaller copy and leaves the original intact', async () => {
    const { source, trash } = await fixture();
    const before = await fs.readFile(source);
    const result = await shrinkImage(source, 'optimize', 'copy', trash);
    expect(result.path).toMatch(/sample-sm\.png$/);
    expect(result.size).toBeLessThan(result.originalSize);
    expect(result.trashedPath).toBeNull();
    expect(await fs.readFile(source)).toEqual(before);
    expect((await sharp(result.path).metadata()).width).toBe(420);
  });

  it('replaces the image only after moving the original to Trash', async () => {
    const { source, trash } = await fixture();
    const before = await fs.readFile(source);
    const result = await shrinkImage(source, '1200', 'replace', trash);
    expect(result.path).toBe(source);
    expect(result.trashedPath).toBeTruthy();
    expect(await fs.readFile(result.trashedPath!)).toEqual(before);
    expect((await fs.stat(source)).size).toBeLessThan(before.length);
  });

  it('does not replace an image when no smaller output is possible', async () => {
    const { source, trash } = await fixture();
    await sharp({ create: { width: 1, height: 1, channels: 4, background: '#7655aa' } }).png({ compressionLevel: 9 }).toFile(source + '.tiny.png');
    const tiny = source + '.tiny.png';
    const before = await fs.readFile(tiny);
    await expect(shrinkImage(tiny, 'optimize', 'replace', trash)).rejects.toThrow('No smaller result');
    expect(await fs.readFile(tiny)).toEqual(before);
    await expect(fs.readdir(trash)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('preserves EXIF and ICC metadata when replacing a JPEG', async () => {
    const { dir, trash } = await fixture();
    const source = path.join(dir, 'photo.jpg');
    const pixels = Buffer.alloc(420 * 300 * 3);
    for (let index = 0; index < pixels.length; index++) pixels[index] = index % 251;
    await sharp(pixels, { raw: { width: 420, height: 300, channels: 3 } })
      .jpeg({ quality: 100 })
      .withExif({ IFD0: { Copyright: 'Kpic metadata test' } })
      .withIccProfile('p3')
      .toFile(source);
    const before = await sharp(source).metadata();
    expect(before.exif?.length).toBeGreaterThan(0);
    expect(before.icc?.length).toBeGreaterThan(0);
    const result = await shrinkImage(source, '1600', 'replace', trash);
    const after = await sharp(result.path).metadata();
    expect(after.exif?.length).toBeGreaterThan(0);
    expect(after.icc).toEqual(before.icc);
    expect(after.width).toBe(before.width);
    expect(after.height).toBe(before.height);
  });
});
