import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePodcastFeed, validateFeedUrl, inspectFeed, buildTranscriptCapsule } from '../rss-transcripts.mjs';

const feedUrl = 'https://pod.example.com/feed.xml';
const transcript = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello capsule\n';
const xml = `<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Show</title><item><title>Episode One</title><guid>one</guid><podcast:transcript url="https://pod.example.com/one.vtt" type="text/vtt" language="en" /></item><item><title>No transcript</title></item></channel></rss>`;
function mockFetch(url) {
  const u = new URL(url);
  if (u.pathname === '/robots.txt') return new Response('User-agent: PodcastTranscriptCapsule\nAllow: /\n', { status: 200 });
  if (u.pathname === '/feed.xml') return new Response(xml, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
  if (u.pathname === '/one.vtt') return new Response(transcript, { status: 200, headers: { 'content-type': 'text/vtt' } });
  return new Response('', { status: 404 });
}

test('accepts HTTPS public feeds and rejects non-HTTPS or local destinations', () => {
  assert.equal(validateFeedUrl(feedUrl).href, feedUrl);
  assert.throws(() => validateFeedUrl('http://pod.example.com/feed'), /HTTPS/);
  assert.throws(() => validateFeedUrl('https://localhost/feed'), /public/);
});
test('extracts transcript links only and rejects XML DTD/entity declarations', () => {
  const result = parsePodcastFeed(xml, feedUrl);
  assert.equal(result.length, 1);
  assert.equal(result[0].transcriptLinks[0].format, 'vtt');
  assert.throws(() => parsePodcastFeed('<!DOCTYPE x [<!ENTITY e "bad">]><rss/>', feedUrl), /DTD/);
  assert.throws(() => parsePodcastFeed('<rss>', feedUrl), /malformed/);
});
test('inspects and builds a portable LoaF capsule with caption matches and both visual carriers', async () => {
  const inspected = await inspectFeed(feedUrl, { fetcher: mockFetch });
  assert.equal(inspected.episodes[0].title, 'Episode One');
  const result = await buildTranscriptCapsule(feedUrl, { queries: ['capsule'], fetcher: mockFetch });
  assert.equal(result.manifest.assets[0].cueCount, 1);
  assert.equal(result.search.matchCount, 1);
  assert.equal(result.loaf.format, 'LoaF');
  assert.equal(result.visualShards.pngspeak.format, 'pngspeak');
  assert.equal(result.visualShards.gptgif.format, 'gptgif');
});
test('honors robots disallow rules', async () => {
  await assert.rejects(inspectFeed(feedUrl, { fetcher: async url => new URL(url).pathname === '/robots.txt' ? new Response('User-agent: *\nDisallow: /feed.xml') : mockFetch(url) }), /robots.txt disallows/);
});
