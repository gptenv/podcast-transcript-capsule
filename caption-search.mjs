import { auditCaptionBatch, parseCaptionCues } from './caption-audit.mjs';

export const CAPTION_SEARCH_LIMITS = { maxFiles: 12, maxFileBytes: 256 * 1024, maxTotalBytes: 1024 * 1024, maxCues: 5000, maxQueries: 50, maxQueryLength: 120, freeFileBytes: 64 * 1024 };
const encoder = new TextEncoder();
const base64 = value => btoa(unescape(encodeURIComponent(value)));
const csv = value => `"${String(value ?? '').replaceAll('"', '""')}"`;
const clean = value => String(value).replace(/<[^>]*>/g, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/\s+/g, ' ').trim();

function timecode(ms) {
  const sec = Math.floor(ms / 1000);
  return `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor(sec % 3600 / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}
function validateFiles(files) {
  if (!Array.isArray(files) || files.length < 1 || files.length > CAPTION_SEARCH_LIMITS.maxFiles) throw new Error(`files must contain 1 to ${CAPTION_SEARCH_LIMITS.maxFiles} SRT or WebVTT files.`);
  let total = 0;
  for (const file of files) {
    const size = typeof file?.content === 'string' ? encoder.encode(file.content).length : 0;
    if (size > CAPTION_SEARCH_LIMITS.maxFileBytes) throw new Error(`${file.filename || 'Caption file'} exceeds the ${CAPTION_SEARCH_LIMITS.maxFileBytes}-byte file limit.`);
    total += size;
  }
  if (total > CAPTION_SEARCH_LIMITS.maxTotalBytes) throw new Error(`Caption library exceeds the ${CAPTION_SEARCH_LIMITS.maxTotalBytes}-byte total limit.`);
  return auditCaptionBatch({ files });
}
function prepare({ files, queries, sourceAssets = [] }) {
  const audit = validateFiles(files);
  if (!Array.isArray(sourceAssets) || sourceAssets.length > CAPTION_SEARCH_LIMITS.maxFiles) throw new Error(`sourceAssets must contain at most ${CAPTION_SEARCH_LIMITS.maxFiles} entries.`);
  const sourceByCaption = new Map();
  for (const [i, asset] of sourceAssets.entries()) {
    if (!asset || typeof asset.captionFilename !== 'string' || typeof asset.sourceFilename !== 'string' || asset.sourceFilename === '.' || asset.sourceFilename === '..' || !/^[^\\/\x00-\x1f]{1,200}$/.test(asset.sourceFilename) || !/^[a-f\d]{64}$/i.test(asset.sourceSha256)) throw new Error(`Source asset ${i + 1} requires captionFilename, a safe sourceFilename, and a 64-character SHA-256.`);
    if (!files.some(file => file.filename === asset.captionFilename) || sourceByCaption.has(asset.captionFilename)) throw new Error(`Source asset ${i + 1} must map one included caption filename exactly once.`);
    if (asset.sourceBytes !== undefined && (!Number.isSafeInteger(asset.sourceBytes) || asset.sourceBytes < 0)) throw new Error(`Source asset ${i + 1} sourceBytes must be a non-negative safe integer.`);
    if (asset.durationMs !== undefined && (!Number.isSafeInteger(asset.durationMs) || asset.durationMs < 0)) throw new Error(`Source asset ${i + 1} durationMs must be a non-negative safe integer.`);
    if (asset.frameRate !== undefined && (typeof asset.frameRate !== 'string' || !/^\d{1,3}(?:\.\d{1,6})?$/.test(asset.frameRate))) throw new Error(`Source asset ${i + 1} frameRate must be a decimal string such as 23.976 or 25.`);
    sourceByCaption.set(asset.captionFilename, { filename: asset.sourceFilename, sha256: asset.sourceSha256.toLowerCase(), ...(asset.sourceBytes !== undefined ? { bytes: asset.sourceBytes } : {}), ...(asset.durationMs !== undefined ? { durationMs: asset.durationMs } : {}), ...(asset.frameRate !== undefined ? { frameRate: asset.frameRate } : {}) });
  }
  if (!Array.isArray(queries) || queries.length < 1 || queries.length > CAPTION_SEARCH_LIMITS.maxQueries) throw new Error(`queries must contain 1 to ${CAPTION_SEARCH_LIMITS.maxQueries} literal phrases.`);
  const normalized = queries.map((query, i) => {
    if (typeof query !== 'string' || !query.trim() || query.trim().length > CAPTION_SEARCH_LIMITS.maxQueryLength) throw new Error(`Query ${i + 1} must contain 1 to ${CAPTION_SEARCH_LIMITS.maxQueryLength} characters.`);
    return query.trim();
  });
  let totalCues = 0;
  const byFile = new Map();
  for (const file of files) {
    if (typeof file.filename !== 'string' || !/\.(srt|vtt)$/i.test(file.filename)) throw new Error('Caption files must use .srt or .vtt filenames.');
    const cues = parseCaptionCues(file.content, /\.vtt$/i.test(file.filename) ? 'vtt' : 'srt').map((cue, index) => ({ filename: file.filename, cue: index + 1, startMs: cue.startMs, endMs: cue.endMs, text: clean(cue.text) })).filter(cue => Number.isSafeInteger(cue.startMs) && Number.isSafeInteger(cue.endMs) && cue.endMs > cue.startMs);
    totalCues += cues.length;
    if (totalCues > CAPTION_SEARCH_LIMITS.maxCues) throw new Error(`Caption library exceeds the ${CAPTION_SEARCH_LIMITS.maxCues}-cue limit.`);
    byFile.set(file.filename, cues);
  }
  const matches = [];
  for (const query of normalized) {
    const needle = query.toLocaleLowerCase();
    for (const [filename, cues] of byFile) for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (cue.text.toLocaleLowerCase().includes(needle)) matches.push({ query, filename, cue: cue.cue, startMs: cue.startMs, endMs: cue.endMs, startTimecode: timecode(cue.startMs), endTimecode: timecode(cue.endMs), text: cue.text, previous: cues[i - 1]?.text || '', next: cues[i + 1]?.text || '' });
    }
  }
  const transcriptAssets = audit.files.map(file => ({ captionFilename: file.filename, captionSha256: file.sourceSha256, captionBytes: file.bytes, cueCount: file.cueCount, durationMs: file.durationMs, sourceAsset: sourceByCaption.get(file.filename) || null }));
  return { fileCount: files.length, totalCues, queries: normalized, matchCount: matches.length, matches, transcriptAssets, sourceManifestScope: 'Caption hashes are calculated from supplied caption bytes. Optional source-media hashes and metadata are supplied by the caller and are not independently verified because source media is not uploaded.', scope: 'Searches caller-supplied SRT/WebVTT captions only; does not transcribe, fetch or inspect media.' };
}

export function previewCaptionSearch({ filename = 'captions.vtt', content, query, sourceAssets = [] } = {}) {
  if (typeof content !== 'string') throw new Error('content must be subtitle text.');
  if (encoder.encode(content).length > CAPTION_SEARCH_LIMITS.freeFileBytes) throw new Error(`Free preview is limited to ${CAPTION_SEARCH_LIMITS.freeFileBytes} bytes.`);
  return prepare({ files: [{ filename, content }], queries: [query], sourceAssets });
}
export function buildCaptionSearchKit({ files, queries, sourceAssets = [] } = {}) {
  const result = prepare({ files, queries, sourceAssets });
  const report = JSON.stringify({ ...result, createdAt: new Date().toISOString() }, null, 2) + '\n';
  const csvText = ['query,filename,cue,start_ms,end_ms,start_timecode,end_timecode,text,previous,next', ...result.matches.map(match => [match.query, match.filename, match.cue, match.startMs, match.endMs, match.startTimecode, match.endTimecode, match.text, match.previous, match.next].map(csv).join(','))].join('\n') + '\n';
  const markdown = `# Caption library search\n\n${result.matchCount} matches across ${result.fileCount} caption files. Literal, case-insensitive substring matching.\n\n${result.matches.map(match => `## ${match.query} — ${match.filename} — ${match.startTimecode}–${match.endTimecode}\n\n${match.previous ? `_${match.previous}_\n\n` : ''}${match.text}${match.next ? `\n\n_${match.next}_` : ''}`).join('\n\n')}\n`;
  const sourceManifest = JSON.stringify({schemaVersion:1,generatedAt:new Date().toISOString(),assets:result.transcriptAssets,scope:result.sourceManifestScope},null,2)+'\n';
  const archiveFiles = [{ path: 'caption-search/report.json', content: report }, { path: 'caption-search/source-manifest.json', content: sourceManifest }, { path: 'caption-search/matches.csv', content: csvText }, { path: 'caption-search/matches.md', content: markdown }, ...files.map(file => ({ path: `captions/${file.filename}`, content: file.content }))].map(file => ({ path: file.path, dataBase64: base64(file.content) }));
  return { ...result, archiveFiles };
}
