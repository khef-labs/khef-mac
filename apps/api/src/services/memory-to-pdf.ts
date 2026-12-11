import { readFile } from 'node:fs/promises';
import { join, basename, dirname } from 'node:path';
import { marked, type Tokens } from 'marked';
import Papa from 'papaparse';
import { chromium, type Page } from 'playwright';
import { getPlaywrightExecutablePath, renderDiagramToPng, type DiagramType } from './diagram';
import { query } from '../db/client';
import { logger } from '../lib/logger';
import type { MemoryExportData } from './memory-to-markdown';

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const attachmentPath = /^\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function attachmentId(src: string): string | undefined {
  try {
    const url = new URL(src, 'http://localhost');
    if (!['http:', 'https:'].includes(url.protocol)) return;
    const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (!isLocal && url.origin !== process.env.KHEF_API_URL) return;
    return attachmentPath.exec(url.pathname)?.[1];
  } catch {
    return;
  }
}

async function embedAttachments(page: Page): Promise<void> {
  const cache = new Map<string, string>();
  for (const image of await page.locator('img[src]:not([src^="data:"])').all()) {
    const id = attachmentId(await image.getAttribute('src') ?? '');
    if (!id) continue;
    let dataUrl = cache.get(id);
    if (!dataUrl) {
      const [file] = await query<{ path: string; mime_type: string }>(
        'SELECT path, mime_type FROM files WHERE id = $1', [id]
      );
      if (!file || !/^image\/(png|jpeg|gif|webp|bmp)$/i.test(file.mime_type)) continue;
      try {
        const data = await readFile(file.path);
        dataUrl = `data:${file.mime_type};base64,${data.toString('base64')}`;
        cache.set(id, dataUrl);
      } catch (err) {
        logger.warn({ err, id }, 'PDF attachment could not be read');
        continue;
      }
    }
    await image.evaluate(async (img, src) => {
      img.removeAttribute('srcset');
      img.src = src;
      await img.decode().catch(() => {});
    }, dataUrl);
  }
}

async function renderPdfMarkdown(memory: MemoryExportData): Promise<string> {
  const tokens = marked.lexer(memory.content);
  const diagrams: Tokens.Code[] = [];
  marked.walkTokens(tokens, token => {
    if (token.type === 'code' && /^(mermaid|d2|plantuml|graphviz)$/.test(token.lang ?? '')) {
      diagrams.push(token as Tokens.Code);
    }
  });
  for (const token of diagrams) {
    const type = token.lang as DiagramType;
    try {
      const png = await renderDiagramToPng(type, token.text, memory.export_image_theme ?? 'light');
      Object.assign(token, { type: 'html', text: `<img alt="${type} diagram" src="data:image/png;base64,${png.toString('base64')}">\n` });
    } catch (err) {
      logger.warn({ err, type }, 'PDF diagram rendering failed, keeping source');
    }
  }
  return marked.parser(tokens);
}

export async function memoryToPdf(memory: MemoryExportData): Promise<Buffer> {
  const isCanvas = memory.type === 'canvas' || memory.parent_type === 'canvas';
  const isClaudeDoc = isCanvas && memory.external_source_type === 'claude-doc';
  let body: string;
  if (isCanvas) {
    body = memory.content;
  } else if (memory.type === 'csv') {
    const rows = Papa.parse<string[]>(memory.content, { skipEmptyLines: true }).data;
    body = '<table>' + rows.map((row, index) => {
      const tag = index === 0 ? 'th' : 'td';
      return '<tr>' + row.map(cell => `<${tag}>${escapeText(cell)}</${tag}>`).join('') + '</tr>';
    }).join('') + '</table>';
  } else {
    body = await renderPdfMarkdown(memory);
  }

  const browser = await chromium.launch({ executablePath: getPlaywrightExecutablePath() ?? undefined });
  try {
    const page = await browser.newPage({ javaScriptEnabled: false, offline: true });
    await page.route('**/*', route => route.abort());
    if (isClaudeDoc) {
      const built = basename(dirname(__dirname)) === 'dist';
      const files = built
        ? ['../assets/local-apps-tokens.css', '../assets/claude-doc.css']
        : ['../../../ui/src/styles/tokens.css', '../../../ui/src/components/canvas/claude-doc.css'];
      const styles = await Promise.all(files.map(file => readFile(join(__dirname, file), 'utf8')));
      body += `<style>${styles.join('\n')}</style>`;
    }
    await page.setContent(`<!doctype html><html${isClaudeDoc ? ' data-khef-claude-doc data-theme="light"' : ''}><head><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'">
      <title>${escapeText(memory.title)}</title>
      <style>
        body { font: 11pt/1.5 system-ui, sans-serif; color: #202124; overflow-wrap: anywhere; }
        h1, h2, h3 { break-after: avoid; }
        pre { white-space: pre-wrap; padding: 0.75em; background: #f4f5f6; }
        table { border-collapse: collapse; max-width: 100%; }
        th, td { border: 1px solid #bbb; padding: 0.3em 0.6em; text-align: left; }
        img, svg { max-width: 100%; }
      </style></head><body>${body}</body></html>`);
    await embedAttachments(page);
    return await page.pdf({
      format: 'Letter', printBackground: true,
      margin: { top: '0.65in', bottom: '0.65in', left: '0.7in', right: '0.7in' },
    });
  } finally {
    await browser.close();
  }
}
