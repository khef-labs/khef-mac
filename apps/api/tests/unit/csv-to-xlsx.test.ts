import { expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { csvToXlsx, xlsxToCsv } from '../../src/services/csv-to-xlsx';

it('round-trips quoted CSV and retains spreadsheet styles and numeric values', async () => {
  const csv =
    'Name,Value,Notes\n"Garza, Roger",12.50,"Line 1\nLine 2"\n"Quote ""test""",-3,=literal text';
  const buffer = await csvToXlsx(csv, { sheetName: 'Export' });
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  const sheet = book.getWorksheet('Export')!;
  expect(sheet.getCell('A1').font.bold).toBe(true);
  expect(sheet.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
  expect(sheet.getCell('B2').value).toBe(12.5);
  expect(sheet.getCell('B2').numFmt).toBe('#,##0.00');
  expect(sheet.getCell('C3').value).toBe('=literal text');
  expect(await xlsxToCsv(buffer)).toBe(csv.replace('12.50', '12.5'));
});

it('keeps ExcelJS streaming archive writes and reads compatible with the dependency overrides', async () => {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  const writer = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream,
    useSharedStrings: false,
    useStyles: true,
  });
  const sheet = writer.addWorksheet('Streamed');
  sheet.addRow(['Name', 'Count']).commit();
  sheet.addRow(['Español ✓', 42]).commit();
  sheet.commit();
  await writer.commit();
  const buffer = Buffer.concat(chunks);
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(
    Readable.from([buffer]),
    {
      entries: 'emit',
      worksheets: 'emit',
      sharedStrings: 'cache',
      styles: 'cache',
    },
  );
  const rows: unknown[][] = [];
  for await (const worksheet of reader) {
    for await (const row of worksheet)
      rows.push([row.getCell(1).value, row.getCell(2).value]);
  }
  expect(rows).toEqual([
    ['Name', 'Count'],
    ['Español ✓', 42],
  ]);
});

it('honors absolute ignore rules inside a literal brace directory through the archive glob API', async () => {
  const base = await mkdtemp(join(tmpdir(), 'khef-archive-ignore-'));
  try {
    const root = join(base, 'root{7,8}');
    await mkdir(root);
    await writeFile(join(root, 'keep.txt'), 'keep');
    await writeFile(join(root, 'skip.log'), 'exclude');
    const require = createRequire(import.meta.url);
    const excelRequire = createRequire(require.resolve('exceljs'));
    const archiveRequire = createRequire(excelRequire.resolve('archiver'));
    const utils = archiveRequire('archiver-utils');
    expect(
      utils.file.expand({ cwd: root, root, ignore: ['/skip.log'] }, '*'),
    ).toEqual(['keep.txt']);
    const utilsRequire = createRequire(
      archiveRequire.resolve('archiver-utils'),
    );
    const globRequire = createRequire(utilsRequire.resolve('glob'));
    const { minimatch } = globRequire('minimatch');
    const pattern = 'report-' + 'x'.repeat(2048) + '.txt';
    minimatch(
      pattern.toUpperCase(),
      pattern,
      JSON.parse('{"__proto__":{"nocase":true}}'),
    );
    expect(minimatch(pattern.toUpperCase(), pattern)).toBe(false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
