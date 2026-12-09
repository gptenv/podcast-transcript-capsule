# Podcast Transcript Capsule

A Cloudflare Worker MCP service that turns publisher-provided podcast RSS transcripts into a searchable portable media capsule. It discovers Podcasting 2.0 `podcast:transcript` entries, fetches only supported WebVTT/SubRip caption files, creates literal caption search results, records SHA-256 provenance, and exports a LoaF archive plus PNGSpeak and gptgif visual shards.

## Boundaries

- HTTPS public hosts on the default port only; redirects are rejected.
- Checks each origin's `robots.txt` before fetching its feed or transcript.
- Rejects XML DTD/entity declarations, bounds feeds at 4 MiB and transcript sizes, and parses transcript text locally.
- Does not fetch audio, transcribe, store requests, send cookies, or execute content.
- Free preview captures up to three transcript excerpts (64 KiB each, 128 KiB total) and marks partial excerpts in the manifest; their SHA-256 covers the exact excerpt bytes included in the archive; paid builds support up to twelve complete transcripts (200 KiB per file, 200 KiB total, subject to the LoaF encoder size ceiling).
- x402 costs $0.10 USDC on Base. Stripe Checkout is available only when `STRIPE_SECRET_KEY` is configured. Manual payment addresses are for direct payments and do not automatically grant API access.

## Run

```sh
npm install
npm test
npm run dev
```

MCP Streamable HTTP endpoint: `/mcp`. REST endpoints: `POST /v1/inspect`, `POST /v1/preview`, and paid `POST /v1/podcast-transcript-capsule`.

## Deploy

```sh
npx wrangler login
npm run deploy
```

The default Worker config pays to the configured EVM address. Configure `STRIPE_SECRET_KEY` as a Worker secret only after connecting and verifying the intended Stripe account. The public Worker does not store feed contents.

## Research and fit

The differentiator is a source-faithful archive for feeds that already publish transcripts, rather than another audio transcription product. That avoids audio processing cost, makes a useful free preview possible within the existing Workers budget, and produces portable assets for downstream LoaF/gptgif/PNGSpeak workflows. The market has existing transcript search and archive products, so demand is plausible but not validated and commercial success is not guaranteed.
