# Daily News Digest

> A morning briefing that turns Korean general-news and economy YouTube into one skimmable Notion page.

**[See the visual explanation ->](https://vascode2.github.io/Daily-News-Digest/)**
*(One-page walkthrough with a flowchart, inputs/outputs, and a mock digest preview.)*

---

Korean general-news and economy-leaning YouTube digest. Every morning around 3:00 AM New York time, GitHub Actions checks the configured channels, summarizes yesterday's videos with GitHub Copilot Gemini models (Gemini API fallback), and publishes a new child page under your configured Notion page.

## What It Watches

The main feed lives in [config/channels.txt](config/channels.txt):

- General news / economy channels are included normally.
- 오건영 follow channels use `@channel :: 오건영`, so only videos whose title, description, or transcript mentions 오건영 are collected.

Example:

```text
@understanding.
@3protv :: 오건영
```

Global filtering through [config/keywords.txt](config/keywords.txt) is still available, but it is usually better to leave that file commented out and use per-channel filters for people or recurring topics.

## Output Format

- Channel names, video titles, and transcript-based timestamps are clickable.
- Video display titles follow the spoken language: English-spoken videos keep the original English title; Korean or other-spoken videos get a Korean title. If YouTube metadata arrives as an English auto-translation for a Korean video, the summarizer translates it back into Korean while keeping the YouTube link.
- When transcript timing data is available, key summary bullets include inline timestamp links like `[[02:02](https://www.youtube.com/watch?v=VIDEO_ID&t=122)]`.
- When transcript timing data is available, the main summary body must include at least 3 inline timestamp links. The separate `주요 타임라인` section is optional and usually omitted.
- When a video has only a description and no transcript segments, the digest does not invent timestamps.
- Daily digest titles use the publish date (the day the run produced them); the `output/YYYY-MM-DD.md` filename stays keyed to the video date.

## Daily Automation

The daily workflow is [.github/workflows/daily-digest.yml](.github/workflows/daily-digest.yml).

- Schedule: `0 7,8 * * *` with an in-workflow timezone gate
- Time: around 3:00 AM in `America/New_York` year-round; GitHub cron wakes at both UTC offsets and skips the non-3:00 AM slot
- Notion parent page: stored privately as the `NOTION_PAGE_ID` GitHub secret

Manual workflows are also available:

- `[MANUAL] Weekly News Digest` for the last 7 days
- `[MANUAL] Channel News Digest` for one channel's recent videos
- `[MANUAL] Republish News digests to Notion` to rebuild missing pages from `output/`
- `[MANUAL] Sort Notion Digests` to reorder pages newest-on-top

## Setup

1. Install local tools if testing on your machine:
   ```bash
   npm install
   ```

2. Add GitHub Actions secrets:

   | Name | Value |
   | --- | --- |
   | `GEMINI_API_KEY` | Google Gemini API key (summarizer fallback) |
   | `COPILOT_API_TOKEN` | GitHub OAuth token (gh auth token output) or PAT tied to a Copilot subscription; primary summarization provider |
   | `NOTION_TOKEN` | Notion integration token |
   | `NOTION_PAGE_ID` | Parent Notion page ID for News Digest |
   | `YOUTUBE_COOKIES_B64` | Base64 YouTube cookies for yt-dlp |

   Do not commit real token values or private page IDs to the repository.

   Optional repository variables:

   | Name | Default |
   | --- | --- |
   | `COPILOT_MODEL` | `gemini-4-hydrogen,gemini-3.8-flash,claude-sonnet-5.5,claude-haiku-5.5` — Copilot chain tried in order before Gemini |
   | `COPILOT_MAX_TOKENS` | `8192` — Copilot output budget (reasoning + answer); truncated responses are rejected |
   | `GEMINI_MODEL` | `gemini-3.5-flash` preferred; falls back to `gemini-3.7-flash` → `gemini-3.5-flash-lite` → `gemini-3.1-flash-lite` → `gemini-2.5-flash` → `gemini-2.5-flash-lite` → `gemini-2.0-flash` if unavailable |
   | `GEMINI_YOUTUBE_FALLBACK_LIMIT` | Unset: attempt direct video analysis for every video without usable captions, subject to API quota. Set to `0` to disable or a positive number to cap attempts. |

   Override the chain via `GEMINI_FALLBACK_MODELS` (comma-separated). Summarization uses the Copilot chain first when `COPILOT_API_TOKEN` is set, then Gemini (`npm run summarize` needs Copilot token or `GEMINI_API_KEY`).

3. In Notion, share the News Digest page with the same integration used by `NOTION_TOKEN`.

4. Test from GitHub Actions by running `[AUTO] Daily News Digest` manually.

## Local Commands

```bash
npm run collect        # yesterday's videos
npm run collect:week   # last 7 days
npm run summarize      # generate tmp/summaries-*.md with Gemini
npm run review         # validate latest tmp/summaries-*.md
npm run publish        # write output/ and publish to Notion if env vars are set
```

Daily digests combine the videos, Shorts, and completed livestreams found for the market-briefing channels into one Korean briefing with source links. These channels are exempt from the daily per-channel cap. Weekly and single-channel collection keep their existing configuration.

Single-channel mode ignores date and keyword filters:

```bash
node --env-file-if-exists=.env scripts/collect.js --channel @3protv --limit 5
```

In PowerShell, quote the handle: `--channel '@3protv'`.

## Folder Structure

```text
.
├── CLAUDE.md
├── agents/
├── config/
│   ├── channels.txt
│   ├── format.md
│   └── keywords.txt
├── scripts/
│   ├── collect.js
│   ├── summarize-gemini.js
│   ├── review.js
│   └── publish.js
├── .github/workflows/
└── output/
```

## Troubleshooting

**No videos collected** usually means either no watched channels uploaded yesterday, a handle is wrong, or YouTube cookies expired.

**Collected videos missing from the digest** means usable captions or direct video analysis were unavailable, or the generated summary did not pass the quality check. The digest reports the number excluded. It never substitutes the title and description for the video's content. If no collected video passes, the previous digest is left unchanged.

**Notion page not appearing** usually means the Notion parent page has not been shared with the integration token used by `NOTION_TOKEN`.

**오건영 videos missing** can happen when the host channel does not mention him in title, description, or transcript. Add more aliases after `::` if needed, separated by commas.
