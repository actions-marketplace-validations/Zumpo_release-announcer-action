# Zumpo Release Announcer

Automatically announce GitHub Releases across X (Twitter), LinkedIn, Bluesky, Threads, Mastodon, Discord, Slack, and more using the [Zumpo API](https://zumpo.io).

Zero external runtime dependencies: runs directly on GitHub Actions `node20` (and `node24`) runners using Node.js built-in `fetch`, `node:fs`, and `node:crypto`.

## Quick Start

Add `.github/workflows/announce-release.yml` to your repository and store your Zumpo API key in **Settings -> Secrets and variables -> Actions** as `ZUMPO_API_KEY`:

```yaml
name: Announce Release

on:
  release:
    types: [published]

jobs:
  announce:
    runs-on: ubuntu-latest
    steps:
      - name: Announce release via Zumpo
        id: announce
        uses: Zumpo/release-announcer-action@v1
        with:
          api_key: ${{ secrets.ZUMPO_API_KEY }}
          platforms: |
            [
              { "platform": "linkedin", "accountId": "YOUR_LINKEDIN_ACCOUNT_ID" },
              { "platform": "bluesky", "accountId": "YOUR_BLUESKY_ACCOUNT_ID" },
              { "platform": "discord", "accountId": "YOUR_DISCORD_ACCOUNT_ID" }
            ]

      - name: Print post summary
        run: |
          echo "Post ID: ${{ steps.announce.outputs.post_id }}"
          echo "Status: ${{ steps.announce.outputs.status }}"
          echo "Idempotency Key: ${{ steps.announce.outputs.idempotency_key }}"
```

When `content` is omitted, the action automatically builds a clean announcement from your GitHub Release payload (`release.name`, `release.tag_name`, trimmed `release.body`, and `release.html_url`) fitted within `max_length`.

### Scheduled Release with Custom Copy and Media

Set `publish_now: 'false'` when using `scheduled_for`:

```yaml
- name: Schedule release announcement
  uses: Zumpo/release-announcer-action@v1
  with:
    api_key: ${{ secrets.ZUMPO_API_KEY }}
    platforms: '[{"platform":"linkedin","accountId":"YOUR_ACCOUNT_ID"}]'
    content: |
      We just shipped ${{ github.event.release.tag_name }}!
      Read the release notes: ${{ github.event.release.html_url }}
    publish_now: 'false'
    scheduled_for: '2026-07-30T14:00:00Z'
    media_ids: '["YOUR_ZUMPO_MEDIA_ID"]'
```

### Dry Run Validation

Validate your workflow configuration and preview the generated copy without making an HTTP request:

```yaml
- name: Preview release announcement
  uses: Zumpo/release-announcer-action@v1
  with:
    api_key: ${{ secrets.ZUMPO_API_KEY }}
    platforms: '[{"platform":"bluesky","accountId":"YOUR_ACCOUNT_ID"}]'
    dry_run: 'true'
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api_key` | Yes | - | Zumpo API key (`sk_...`). Always pass via GitHub Secrets (`${{ secrets.ZUMPO_API_KEY }}`). Automatically masked in logs. |
| `platforms` | Yes | - | JSON array of Zumpo platform targets (`1-100` items), each with `platform` and `accountId` (plus optional `customContent`, `customMedia`, `scheduledFor`, `options`). |
| `content` | No | Auto-generated | Custom post copy. If omitted, built from `GITHUB_EVENT_PATH` release data and safely trimmed to `max_length`. |
| `base_url` | No | `https://api.zumpo.io/v1` | Zumpo API base URL. Enforces HTTPS (HTTP allowed only for `localhost` / `127.0.0.1` / `[::1]` tests). |
| `publish_now` | No | `true` | Publish immediately. Mutually exclusive with `scheduled_for` (set `publish_now: 'false'` when scheduling). |
| `scheduled_for` | No | - | ISO 8601 date-time with timezone offset or `Z` (e.g. `2026-07-30T09:00:00Z`). Mutually exclusive with `publish_now=true`. |
| `media_ids` | No | - | Optional JSON array of team-owned Zumpo media IDs (`1-35` items). |
| `idempotency_key` | No | `gh-release-<repo>-<tag>` | Explicit `Idempotency-Key` header (`1-255` printable chars). Deterministic default ensures workflow re-runs never double-post. |
| `max_length` | No | `280` | Maximum character length for auto-generated release announcement copy. |
| `dry_run` | No | `false` | When `true`, validates inputs and prints a sanitized preview without calling the Zumpo API. |

## Outputs

| Output | Description |
| --- | --- |
| `post_id` | Created or replayed Zumpo post ID (empty string when `dry_run` is `true`). |
| `status` | Post status returned by Zumpo (e.g. `scheduled`, `queued`, `draft`, or `dry_run`). |
| `idempotency_key` | Deterministic or explicit `Idempotency-Key` used for the request. |
| `content_preview` | Final post text sent to Zumpo (or validated in `dry_run` mode). |

## Safe Re-Runs with Idempotency

By default, this action sends `Idempotency-Key: gh-release-<repo>-<tag>` to `POST /v1/posts`. Zumpo scopes `Idempotency-Key` per team for 24 hours, so re-running a failed GitHub Actions workflow replays the original post instead of publishing duplicates.

## Supported Platforms

Every Zumpo publishing platform target is supported in `platforms`, including:
`twitter`, `linkedin`, `bluesky`, `threads`, `mastodon`, `discord`, `slack`, `facebook`, `instagram`, `pinterest`, `reddit`, `telegram`, `tiktok`, `youtube`, `whatsapp`, `google_business`, `snapchat`.

## Pricing

- Your first **2 connected accounts** on Zumpo are **free permanently**, making this action free to use for announcing releases on two platforms (for example, LinkedIn + Bluesky or Discord + Slack).
- **Live X (Twitter) publishing** is billed separately due to upstream X API pass-through costs.

## Local Testing

Requires Node.js 20+ and zero installed packages:

```bash
node --test test/action.test.mjs
```

## Versioning & Releases

Pin to the floating major tag (`@v1`) to automatically receive backwards-compatible updates, or pin to a specific release tag (for example `@v1.0.0`):

```yaml
uses: Zumpo/release-announcer-action@v1
```

## Documentation & Support

- API Documentation: [docs.zumpo.io](https://docs.zumpo.io)
- Issues: [github.com/Zumpo/release-announcer-action/issues](https://github.com/Zumpo/release-announcer-action/issues)

## License

[MIT](./LICENSE)
