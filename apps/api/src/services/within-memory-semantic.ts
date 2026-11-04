import { createHash } from 'crypto';
import type { VectorResult } from '@khef/kvec';
import { query } from '../db/client';
import { getMemoriesCollection } from './kvec-service';
import { isSemanticInfrastructureFailure } from './memory-semantic-candidates';

interface IndexedChunk {
  chunk_index: number;
  content: string;
  metadata: Record<string, unknown> | null;
}

interface IndexedMemory {
  content_hash: string;
}

export interface SemanticPassage {
  start: number;
  end: number;
  excerpt: string;
  anchor_text: string;
  score: number;
}

export type SemanticPassageStatus = 'ready' | 'indexing' | 'unavailable';

const STOP_WORDS = new Set(['about', 'after', 'before', 'could', 'does', 'from', 'have', 'into', 'that', 'them', 'there', 'these', 'this', 'what', 'when', 'where', 'which', 'with', 'would']);

function passageWithinChunk(chunk: string, queryText: string): { start: number; end: number; excerpt: string; anchor_text: string; termHits: number } {
  const terms = queryText.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)
    ?.filter((term) => !STOP_WORDS.has(term)) ?? [];
  const paragraphs = [...chunk.matchAll(/[^\n]+(?:\n(?!\n)[^\n]+)*/g)]
    .map((match) => ({ text: match[0], start: match.index ?? 0 }))
    .filter((part) => part.text.trim().length > 30);
  const selected = paragraphs
    .map((part) => ({
      ...part,
      score: terms.filter((term) => part.text.toLowerCase().includes(term)).length,
      distance: Math.abs(part.start + part.text.length / 2 - chunk.length / 2),
    }))
    .sort((a, b) => b.score - a.score || a.distance - b.distance)[0];
  const start = selected?.start ?? Math.max(0, Math.floor(chunk.length / 2) - 160);
  const text = selected?.text ?? chunk.slice(start, start + 320);
  const end = Math.min(chunk.length, start + Math.min(text.length, 320));
  const excerpt = `${start > 0 ? '…' : ''}${chunk.slice(start, end).replace(/\s+/g, ' ').trim()}${end < chunk.length ? '…' : ''}`;
  const anchor_text = chunk.slice(start, Math.min(end, start + 100))
    .replace(/[#*`_\[\]()]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { start, end, excerpt, anchor_text, termHits: selected?.score ?? 0 };
}

/** Resolve overlapping indexed chunks against the exact memory revision. */
export function mapSemanticPassages(
  content: string,
  indexedChunks: IndexedChunk[],
  results: VectorResult[],
  queryText: string,
): SemanticPassage[] {
  const positions = new Map<number, number>();
  let previousStart = -1;
  let previousLength = 0;

  for (const chunk of [...indexedChunks].sort((a, b) => a.chunk_index - b.chunk_index)) {
    const metadataStart = chunk.metadata?.source_start;
    let start = typeof metadataStart === 'number' && content.slice(metadataStart, metadataStart + chunk.content.length) === chunk.content
      ? metadataStart
      : -1;
    if (start < 0) {
      const expected = previousStart < 0 ? 0 : previousStart + Math.floor(previousLength * 0.9);
      let candidate = content.indexOf(chunk.content, Math.max(0, previousStart + 1));
      let bestDistance = Infinity;
      while (candidate >= 0) {
        const distance = Math.abs(candidate - expected);
        if (distance < bestDistance) {
          start = candidate;
          bestDistance = distance;
        }
        if (candidate > expected && distance > bestDistance) break;
        candidate = content.indexOf(chunk.content, candidate + 1);
      }
    }
    if (start < 0 || start <= previousStart) continue;
    positions.set(chunk.chunk_index, start);
    previousStart = start;
    previousLength = chunk.content.length;
  }

  const chunksByIndex = new Map(indexedChunks.map((chunk) => [chunk.chunk_index, chunk]));
  const passages: Array<SemanticPassage & { termHits: number }> = [];
  for (const result of results) {
    const chunk = chunksByIndex.get(result.chunkIndex);
    const chunkStart = positions.get(result.chunkIndex);
    if (!chunk || chunkStart === undefined || result.content !== chunk.content) continue;
    const selected = passageWithinChunk(chunk.content, queryText);
    passages.push({
      start: chunkStart + selected.start,
      end: chunkStart + selected.end,
      excerpt: selected.excerpt,
      anchor_text: selected.anchor_text,
      score: result.score,
      termHits: selected.termHits,
    });
  }
  const ranked = passages.sort((a, b) => b.termHits - a.termHits || b.score - a.score);
  return ranked.filter((passage, index) => !ranked.slice(0, index).some((prior) =>
    Math.max(0, Math.min(prior.end, passage.end) - Math.max(prior.start, passage.start))
      > Math.min(prior.end - prior.start, passage.end - passage.start) * 0.6
  )).slice(0, 8).map(({ termHits: _termHits, ...passage }) => passage);
}

export async function searchSemanticPassages(
  memoryId: string,
  content: string,
  queryText: string,
): Promise<{ status: SemanticPassageStatus; passages: SemanticPassage[] }> {
  const indexed = await query<IndexedMemory>(
    `SELECT f.content_hash FROM kvec.tracked_files f
      JOIN kvec.collections c ON c.id = f.collection_id
      WHERE c.name = 'khef-memories' AND f.file_path = $1`,
    [memoryId],
  );
  const currentHash = createHash('sha256').update(content).digest('hex');
  if (indexed[0]?.content_hash !== currentHash) return { status: 'indexing', passages: [] };

  const chunks = await query<IndexedChunk>(
    `SELECT ch.chunk_index, ch.content, ch.metadata FROM kvec.chunks ch
      JOIN kvec.tracked_files f ON f.id = ch.file_id
      JOIN kvec.collections c ON c.id = f.collection_id
      WHERE c.name = 'khef-memories' AND f.file_path = $1 AND f.content_hash = $2
      ORDER BY ch.chunk_index`,
    [memoryId, currentHash],
  );
  if (chunks.length === 0) return { status: 'indexing', passages: [] };

  try {
    const collection = await getMemoriesCollection();
    const results = await collection.query(queryText, {
      filter: { memory_id: memoryId },
      limit: 20,
      minScore: 0.10,
    });
    return {
      status: 'ready',
      passages: mapSemanticPassages(content, chunks, results.filter((result) => result.filePath === memoryId), queryText),
    };
  } catch (error) {
    if (isSemanticInfrastructureFailure(error)) return { status: 'unavailable', passages: [] };
    throw error;
  }
}
