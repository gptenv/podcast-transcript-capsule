import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { inspectFeed, buildTranscriptCapsule, LIMITS } from './rss-transcripts.mjs';

export function createMcpServer() {
  const server = new McpServer({ name: 'Podcast Transcript Capsule', version: '0.1.0' });
  server.registerTool('inspect_podcast_transcripts', { description: 'List an RSS feed’s publisher-supplied WebVTT/SubRip transcript links and episode metadata. Does not fetch audio.', inputSchema: { feedUrl: z.string().url() } }, async ({ feedUrl }) => ({ content: [{ type: 'text', text: JSON.stringify(await inspectFeed(feedUrl)) }] }));
  server.registerTool('build_free_transcript_capsule_preview', { description: `Create a free capsule preview from at most ${LIMITS.freeEpisodes} episodes and ${LIMITS.freeTranscriptBytes} bytes per transcript. Returns search matches and LoaF plus PNGSpeak/gptgif shard artifacts.`, inputSchema: { feedUrl: z.string().url(), queries: z.array(z.string().max(120)).max(10).default([]) } }, async ({ feedUrl, queries }) => ({ content: [{ type: 'text', text: JSON.stringify(await buildTranscriptCapsule(feedUrl, { queries, maxEpisodes: LIMITS.freeEpisodes, maxTranscriptBytes: LIMITS.freeTranscriptBytes, maxTotalBytes: LIMITS.freeTotalBytes, truncateTranscripts: true })) }] }));
  return server;
}
