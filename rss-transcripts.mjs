import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { createHash } from 'node:crypto';
import { validatePublicPageUrl, robotsAllows, readLimited } from './public-page.mjs';
import { parseCaptionCues } from './caption-audit.mjs';

export const LIMITS = Object.freeze({ feedBytes: 4 * 1024 * 1024, freeTranscriptBytes: 64 * 1024, paidTranscriptBytes: 200 * 1024, freeTotalBytes: 128 * 1024, paidTotalBytes: 200 * 1024, freeEpisodes: 3, paidEpisodes: 12, timeoutMs: 8000 });
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: false, processEntities: false, parseTagValue: false, trimValues: true, isArray: name => name === 'item' || name === 'podcast:transcript' });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const text = value => typeof value === 'string' || typeof value === 'number' ? String(value).trim().slice(0, 1000) : '';
const arr = value => Array.isArray(value) ? value : value == null ? [] : [value];

export function validateFeedUrl(value) {
  const url = validatePublicPageUrl(value);
  if (url.protocol !== 'https:') throw new Error('Podcast feeds and transcript files must use HTTPS.');
  return url;
}
function getTranscriptLinks(item, prefixes) {
  const links = prefixes.flatMap(prefix => arr(item[`${prefix}:transcript`]));
  return links.map(link => ({
    url: text(link?.['@_url']), type: text(link?.['@_type']).toLowerCase(), language: text(link?.['@_language']), rel: text(link?.['@_rel']).toLowerCase(),
  })).filter(link => link.url && (!link.rel || link.rel === 'captions'));
}
export function parsePodcastFeed(xml, feedUrl) {
  if (typeof xml !== 'string' || new TextEncoder().encode(xml).length > LIMITS.feedBytes) throw new Error(`RSS feed must be text within the ${LIMITS.feedBytes}-byte limit.`);
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(xml)) throw new Error('RSS DTD and entity declarations are not supported.');
  if (XMLValidator.validate(xml) !== true) throw new Error('RSS XML is malformed.');
  const doc = parser.parse(xml), channel = doc?.rss?.channel;
  if (!channel) throw new Error('Expected an RSS 2.0 channel.');
  const base = validateFeedUrl(feedUrl);
  const prefixes = [...xml.matchAll(/xmlns:([\w.-]+)\s*=\s*['"]https:\/\/podcastindex\.org\/namespace\/1\.0\/?['"]/gi)].map(match => match[1]);
  return arr(channel.item).map((item, index) => ({
    index: index + 1, title: text(item.title) || `Episode ${index + 1}`, guid: text(item.guid?.['#text'] ?? item.guid), published: text(item.pubDate),
    transcriptLinks: getTranscriptLinks(item, prefixes).map(link => {
      const url = validateFeedUrl(new URL(link.url, base).href);
      return { ...link, url: url.href, format: /vtt/i.test(link.type) || /\.vtt(?:$|[?#])/i.test(url.pathname) ? 'vtt' : /subrip|srt/i.test(link.type) || /\.srt(?:$|[?#])/i.test(url.pathname) ? 'srt' : null };
    }).filter(link => link.format),
  })).filter(episode => episode.transcriptLinks.length);
}
async function readPrefix(response, limit) {
  const reader = response.body?.getReader(); if (!reader) return { bytes: new Uint8Array(), truncated: false };
  const parts = []; let size = 0, truncated = false;
  try { while (true) { const { done, value } = await reader.read(); if (done) break; const room = limit - size; if (value.length > room) { if (room > 0) parts.push(value.subarray(0, room)); size += Math.max(0, room); truncated = true; await reader.cancel(); break; } parts.push(value); size += value.length; } } finally { reader.releaseLock?.(); }
  const bytes = new Uint8Array(size); let offset = 0; for (const part of parts) { bytes.set(part, offset); offset += part.length; } return { bytes, truncated };
}
async function fetchBounded(url, limit, fetcher, signal, { prefix = false } = {}) {
  const target = validateFeedUrl(url), robotsUrl = new URL('/robots.txt', target);
  let robots = '';
  try {
    const response = await fetcher(robotsUrl.href, { redirect: 'manual', signal, headers: { 'user-agent': 'PodcastTranscriptCapsule/1.0 (+https://github.com/gptenv/podcast-transcript-capsule)' } });
    if (response.status >= 300 && response.status < 400) throw new Error('robots.txt redirects are not followed.');
    if (response.ok) robots = new TextDecoder().decode(await readLimited(response, 65536, 'robots.txt'));
  } catch (error) { if (error?.name === 'AbortError') throw error; }
  const permission = robotsAllows(robots, target, 'PodcastTranscriptCapsule');
  if (!permission.allowed) throw new Error(`robots.txt disallows ${target.origin}${target.pathname}.`);
  const response = await fetcher(target.href, { redirect: 'manual', signal, headers: { 'user-agent': 'PodcastTranscriptCapsule/1.0 (+https://github.com/gptenv/podcast-transcript-capsule)', accept: 'application/rss+xml, application/xml, text/xml, text/vtt, application/x-subrip, text/plain;q=0.8' } });
  if (response.status >= 300 && response.status < 400) throw new Error('Remote redirects are not followed.');
  if (!response.ok) throw new Error(`Remote resource returned HTTP ${response.status}.`);
  return prefix ? readPrefix(response, limit) : readLimited(response, limit, 'Remote resource');
}
export async function inspectFeed(feedUrl, { fetcher = fetch } = {}) {
  const url = validateFeedUrl(feedUrl), controller = new AbortController(), timeout = setTimeout(() => controller.abort(), LIMITS.timeoutMs);
  try {
    const bytes = await fetchBounded(url.href, LIMITS.feedBytes, fetcher, controller.signal);
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { feedUrl: url.href, feedSha256: sha256(bytes), episodes: parsePodcastFeed(xml, url.href), scope: 'Reads publisher-supplied RSS metadata and transcript links only; never downloads audio or transcribes.' };
  } finally { clearTimeout(timeout); }
}
export async function buildTranscriptCapsule(feedUrl, { queries = [], maxEpisodes = LIMITS.freeEpisodes, fetcher = fetch, visual = true, maxTranscriptBytes = LIMITS.paidTranscriptBytes, maxTotalBytes = LIMITS.paidTotalBytes, truncateTranscripts = false } = {}) {
  if (!Number.isInteger(maxEpisodes) || maxEpisodes < 1 || maxEpisodes > LIMITS.paidEpisodes) throw new Error(`maxEpisodes must be between 1 and ${LIMITS.paidEpisodes}.`);
  if (!Number.isInteger(maxTranscriptBytes) || maxTranscriptBytes < 1 || maxTranscriptBytes > LIMITS.paidTranscriptBytes) throw new Error('maxTranscriptBytes is outside the supported range.');
  const inspected = await inspectFeed(feedUrl, { fetcher }), chosen = inspected.episodes.slice(0, maxEpisodes);
  if (!chosen.length) throw new Error('No publisher-supplied .vtt or .srt transcript links were found.');
  let total = 0; const files = [], assets = [];
  for (const episode of chosen) {
    const link = episode.transcriptLinks[0], controller = new AbortController(), timeout = setTimeout(() => controller.abort(), LIMITS.timeoutMs);
    try {
      const captured = await fetchBounded(link.url, maxTranscriptBytes, fetcher, controller.signal, { prefix: truncateTranscripts });
      let content = new TextDecoder('utf-8').decode(truncateTranscripts ? captured.bytes : captured);
      if (truncateTranscripts && captured.truncated) { const boundary = content.lastIndexOf('\n\n'); if (boundary > 8) content = content.slice(0, boundary + 2); }
      const bytes = new TextEncoder().encode(content);
      total += bytes.length; if (total > maxTotalBytes) throw new Error(`Selected transcripts exceed ${maxTotalBytes} bytes.`);
      const cues = parseCaptionCues(content, link.format);
      if (!cues.length || cues.length > 5000) throw new Error(`${episode.title}: transcript has no valid cues or exceeds 5000 cues.`);
      const filename = `episode-${String(episode.index).padStart(3, '0')}.${link.format}`;
      const record = { filename, episode: episode.index, title: episode.title, guid: episode.guid, published: episode.published, transcriptUrl: link.url, language: link.language, mimeType: link.type, bytes: bytes.length, sha256: sha256(bytes), cueCount: cues.length, partial: Boolean(truncateTranscripts && captured.truncated) };
      assets.push(record); files.push({ filename, content });
    } finally { clearTimeout(timeout); }
  }
  const manifest = { schemaVersion: 1, generatedAt: new Date().toISOString(), feedUrl: inspected.feedUrl, feedSha256: inspected.feedSha256, assets, scope: inspected.scope };
  const { buildCaptionSearchKit } = await import('./caption-search.mjs');
  const sourceAssets = assets.map(a => ({ captionFilename: a.filename, sourceFilename: `episode-${a.episode}.transcript`, sourceSha256: a.sha256, sourceBytes: a.bytes }));
  const search = buildCaptionSearchKit({ files, queries: queries.length ? queries : ['\u0000'], sourceAssets });
  const entries = [{ path: 'podcast-capsule/manifest.json', dataBase64: b64(JSON.stringify(manifest, null, 2) + '\n') }, ...files.map(f => ({ path: `captions/${f.filename}`, dataBase64: b64(f.content) }))];
  const { encodeLoafBundle, encodeLoafVisualShards } = await import('./binary-formats.mjs');
  const loaf = await encodeLoafBundle(entries);
  const output = { manifest, search: { matchCount: search.matchCount, totalCues: search.totalCues, matches: search.matches, queries }, loaf, visualShards: [] };
  if (visual) {
    output.visualShards = {};
    for (const format of ['pngspeak', 'gptgif']) {
      try { output.visualShards[format] = await encodeLoafVisualShards(loaf.text, format); }
      catch (error) { output.visualShards[format] = { available: false, reason: String(error?.message ?? error).slice(0, 200) }; }
    }
  }
  return output;
}
function b64(value) { const bytes = new TextEncoder().encode(value); let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte); return btoa(binary); }
