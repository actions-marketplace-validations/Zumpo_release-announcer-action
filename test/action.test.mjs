import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  USER_AGENT,
  buildCreatePostPayload,
  buildIdempotencyKey,
  buildReleaseContent,
  parseInputs,
  runAction,
  validateBaseUrl,
} from '../src/index.mjs';

// Zumpo POST /v1/posts OpenAPI contract (CreatePostDto, CreatePostResponseDto, Idempotency-Key).
const CREATE_POST_DTO_PROPS = [
  'title',
  'content',
  'tags',
  'hashtags',
  'mentions',
  'crosspostingEnabled',
  'metadata',
  'platforms',
  'tiktokSettings',
  'facebookSettings',
  'mediaIds',
  'mediaItems',
  'scheduledFor',
  'publishNow',
  'isDraft',
  'recycling',
  'timezone',
  'exactTiming',
  'queuedFromProfile',
  'queueId',
  'skipDuplicateCheck',
  'requiresApproval',
  'internalNotes',
];
const CREATE_POST_RESPONSE_REQUIRED = ['message', 'existingPost', 'post', 'targets'];
const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

function createBufferStream() {
  let content = '';
  return {
    write(chunk) {
      content += String(chunk);
      return true;
    },
    toString() {
      return content;
    },
  };
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zumpo-action-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function parseGithubOutputs(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split('\n');
  const result = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line) {
      i += 1;
      continue;
    }
    const match = /^([A-Za-z_][A-Za-z0-9_]*)<<(.+)$/.exec(line);
    assert.ok(match, `Expected heredoc output header, got: ${line}`);
    const [, key, delimiter] = match;
    i += 1;
    const valueLines = [];
    while (i < lines.length && lines[i] !== delimiter) {
      valueLines.push(lines[i]);
      i += 1;
    }
    assert.equal(lines[i], delimiter, `Missing closing delimiter for key ${key}`);
    result[key] = valueLines.join('\n');
    i += 1;
  }
  return result;
}

describe('buildReleaseContent', () => {
  it('auto-generates clean copy from GitHub release JSON and strips markdown', () => {
    const event = {
      repository: { full_name: 'acme/widget' },
      release: {
        name: 'Winter Release',
        tag_name: 'v2.4.0',
        html_url: 'https://github.com/acme/widget/releases/tag/v2.4.0',
        body: [
          '<!-- internal note -->',
          '## Highlights',
          '- Added **streaming webhooks** in [PR #42](https://github.com/acme/widget/pull/42)',
          '- Fixed `retry` backoff',
        ].join('\n'),
      },
    };

    const text = buildReleaseContent({
      event,
      repository: 'acme/widget',
      maxLength: 280,
    });

    assert.ok(text.length <= 280, `Expected <= 280 chars, got ${text.length}`);
    assert.ok(text.includes('acme/widget Winter Release (v2.4.0) is out!'));
    assert.ok(text.includes('streaming webhooks'));
    assert.ok(!text.includes('internal note'));
    assert.ok(!text.includes('**'));
    assert.ok(text.endsWith('https://github.com/acme/widget/releases/tag/v2.4.0'));
  });

  it('truncates long release notes while preserving the release URL within maxLength', () => {
    const longBody = 'Added major performance improvements across the worker pipeline. '.repeat(
      20,
    );
    const event = {
      release: {
        name: 'v3.0.0',
        tag_name: 'v3.0.0',
        html_url: 'https://github.com/acme/widget/releases/tag/v3.0.0',
        body: longBody,
      },
    };

    const text = buildReleaseContent({
      event,
      repository: 'acme/widget',
      maxLength: 180,
    });

    assert.ok(text.length <= 180, `Expected <= 180 chars, got ${text.length}`);
    assert.ok(text.includes('...'));
    assert.ok(text.includes('https://github.com/acme/widget/releases/tag/v3.0.0'));
  });

  it('respects tight maxLength even when headline and URL exceed limit', () => {
    const event = {
      release: {
        name: 'Super Long Enterprise Release Title Name',
        tag_name: 'v10.0.0-rc.1',
        html_url: 'https://github.com/acme/very-long-repo/releases/tag/v10.0.0-rc.1',
        body: 'Details here.',
      },
    };

    const text = buildReleaseContent({
      event,
      repository: 'acme/very-long-repo',
      maxLength: 90,
    });

    assert.ok(text.length <= 90, `Expected <= 90 chars, got ${text.length}`);
    assert.ok(text.includes('https://github.com/acme/very-long-repo/releases/tag/v10.0.0-rc.1'));
  });
});

describe('buildIdempotencyKey', () => {
  it('builds deterministic gh-release-<repo>-<tag> keys', () => {
    const keyA = buildIdempotencyKey({
      repository: 'acme/widget',
      release: { tag_name: 'v1.2.3' },
    });
    const keyB = buildIdempotencyKey({
      repository: 'acme/widget',
      release: { tag_name: 'v1.2.3' },
    });

    assert.equal(keyA, 'gh-release-acme-widget-v1.2.3');
    assert.equal(keyA, keyB);
  });

  it('bounds overly long keys to 255 characters deterministically', () => {
    const longTag = 'v1.0.0-' + 'a'.repeat(300);
    const key1 = buildIdempotencyKey({
      repository: 'acme/widget',
      release: { tag_name: longTag },
    });
    const key2 = buildIdempotencyKey({
      repository: 'acme/widget',
      release: { tag_name: longTag },
    });

    assert.equal(key1.length, 255);
    assert.equal(key1, key2);
  });
});

describe('parseInputs & validateBaseUrl', () => {
  const validPlatforms = JSON.stringify([
    { platform: 'linkedin', accountId: 'a1b2c3d4e5f6a7b8c9d0e1f2' },
  ]);

  it('enforces HTTPS for non-localhost base_url and allows localhost HTTP', () => {
    assert.equal(
      validateBaseUrl('https://api.zumpo.io/v1/'),
      'https://api.zumpo.io/v1',
    );
    assert.equal(
      validateBaseUrl('http://127.0.0.1:4000/v1/'),
      'http://127.0.0.1:4000/v1',
    );
    assert.equal(
      validateBaseUrl('http://localhost:3000/v1'),
      'http://localhost:3000/v1',
    );
    assert.throws(
      () => validateBaseUrl('http://api.zumpo.io/v1'),
      /HTTPS is required/,
    );
    assert.throws(
      () => validateBaseUrl('https://user:pass@api.zumpo.io/v1'),
      /embedded credentials/,
    );
  });

  it('rejects publish_now=true combined with scheduled_for', () => {
    assert.throws(
      () =>
        parseInputs({
          INPUT_API_KEY: 'sk_example_placeholder',
          INPUT_PLATFORMS: validPlatforms,
          INPUT_PUBLISH_NOW: 'true',
          INPUT_SCHEDULED_FOR: '2026-07-30T09:00:00Z',
        }),
      /mutually exclusive/,
    );
  });

  it('accepts custom content, scheduled_for (with publish_now=false), and media_ids', () => {
    const parsed = parseInputs({
      INPUT_API_KEY: 'sk_example_placeholder',
      INPUT_PLATFORMS: validPlatforms,
      INPUT_CONTENT: 'Custom release note!',
      INPUT_PUBLISH_NOW: 'false',
      INPUT_SCHEDULED_FOR: '2026-07-30T09:00:00.000Z',
      INPUT_MEDIA_IDS: JSON.stringify(['a1b2c3d4e5f6a7b8c9d0e1f2']),
    });

    assert.equal(parsed.publishNow, false);
    assert.equal(parsed.scheduledFor, '2026-07-30T09:00:00.000Z');
    assert.deepEqual(parsed.mediaIds, ['a1b2c3d4e5f6a7b8c9d0e1f2']);

    const payload = buildCreatePostPayload(parsed);
    assert.deepEqual(payload, {
      content: 'Custom release note!',
      platforms: [{ platform: 'linkedin', accountId: 'a1b2c3d4e5f6a7b8c9d0e1f2' }],
      scheduledFor: '2026-07-30T09:00:00.000Z',
      mediaIds: ['a1b2c3d4e5f6a7b8c9d0e1f2'],
    });
    assert.equal('publishNow' in payload, false);
  });
});

describe('runAction end-to-end', () => {
  it('dry_run=true skips HTTP call, writes GITHUB_OUTPUT, and never leaks api_key', async () => {
    await withTempDir(async (dir) => {
      const eventPath = path.join(dir, 'event.json');
      const outputPath = path.join(dir, 'github_output.txt');
      fs.writeFileSync(
        eventPath,
        JSON.stringify({
          repository: { full_name: 'zumpo/cli' },
          release: {
            name: 'CLI v1.5.0',
            tag_name: 'v1.5.0',
            html_url: 'https://github.com/zumpo/cli/releases/tag/v1.5.0',
            body: 'New `zumpo schedule` command.',
          },
        }),
      );
      fs.writeFileSync(outputPath, '');

      const secretKey = 'sk_example_super_secret_dry_run_key_999';
      const stdout = createBufferStream();
      const stderr = createBufferStream();
      let fetchCalled = false;

      const result = await runAction({
        env: {
          INPUT_API_KEY: secretKey,
          INPUT_PLATFORMS: JSON.stringify([
            { platform: 'bluesky', accountId: 'a1b2c3d4e5f6a7b8c9d0e1f2' },
          ]),
          INPUT_DRY_RUN: 'true',
          GITHUB_REPOSITORY: 'zumpo/cli',
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_OUTPUT: outputPath,
        },
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error('fetch must not be called during dry_run');
        },
        stdout,
        stderr,
      });

      assert.equal(fetchCalled, false);
      assert.equal(result.dryRun, true);
      assert.equal(result.postId, '');
      assert.equal(result.status, 'dry_run');
      assert.equal(result.idempotencyKey, 'gh-release-zumpo-cli-v1.5.0');
      assert.ok(!stdout.toString().includes(secretKey));
      assert.ok(!stderr.toString().includes(secretKey));

      const outputs = parseGithubOutputs(outputPath);
      assert.equal(outputs.post_id, '');
      assert.equal(outputs.status, 'dry_run');
      assert.equal(outputs.idempotency_key, 'gh-release-zumpo-cli-v1.5.0');
      assert.ok(outputs.content_preview.includes('CLI v1.5.0'));
    });
  });

  it('sends POST /v1/posts matching the Zumpo API schema and writes GITHUB_OUTPUT', async () => {
    const createPostDtoProps = CREATE_POST_DTO_PROPS;
    const createPostRespRequired = CREATE_POST_RESPONSE_REQUIRED;

    await withTempDir(async (dir) => {
      const outputPath = path.join(dir, 'github_output.txt');
      fs.writeFileSync(outputPath, '');

      const secretKey = 'sk_example_live_http_secret_token_12345';
      let capturedRequest = null;

      const server = http.createServer((req, res) => {
        let rawBody = '';
        req.on('data', (chunk) => {
          rawBody += chunk;
        });
        req.on('end', () => {
          capturedRequest = {
            method: req.method,
            url: req.url,
            headers: req.headers,
            body: JSON.parse(rawBody),
          };
          const responsePayload = {
            message: 'Post scheduled successfully',
            existingPost: false,
            post: {
              id: '66aa11bb22cc33dd44ee55ff',
              _id: '66aa11bb22cc33dd44ee55ff',
              profileId: '11aa22bb33cc44dd55ee66ff',
              content: capturedRequest.body.content,
              internalNotes: null,
              approvalStatus: null,
              approvalNote: null,
              approvalReviewedAt: null,
              status: 'scheduled',
              scheduledFor: '2026-07-30T09:00:00.000Z',
              timezone: 'UTC',
              scheduleKind: 'absolute',
              exactTiming: false,
              scheduleAdjusted: false,
              queueId: null,
              queueSlot: null,
              createdAt: '2026-07-29T09:00:00.000Z',
              updatedAt: '2026-07-29T09:00:00.000Z',
            },
            targets: [
              {
                id: '99aa11bb22cc33dd44ee5500',
                accountId: 'a1b2c3d4e5f6a7b8c9d0e1f2',
                platform: 'linkedin',
                status: 'scheduled',
                scheduledFor: '2026-07-30T09:00:00.000Z',
              },
            ],
          };
          for (const reqKey of createPostRespRequired) {
            assert.ok(reqKey in responsePayload);
          }
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(responsePayload));
        });
      });

      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      try {
        const stdout = createBufferStream();
        const stderr = createBufferStream();
        const customContent = 'Line 1: v2.0.0 is live!\nLine 2: Check out the changelog.';

        const result = await runAction({
          env: {
            GITHUB_ACTIONS: 'true',
            GITHUB_REPOSITORY: 'acme/sdk',
            GITHUB_REF_NAME: 'v2.0.0',
            GITHUB_OUTPUT: outputPath,
            INPUT_API_KEY: secretKey,
            INPUT_BASE_URL: `http://127.0.0.1:${port}/v1`,
            INPUT_PLATFORMS: JSON.stringify([
              { platform: 'linkedin', accountId: 'a1b2c3d4e5f6a7b8c9d0e1f2' },
              { platform: 'bluesky', accountId: 'b2c3d4e5f6a7b8c9d0e1f2a3' },
            ]),
            INPUT_CONTENT: customContent,
            INPUT_PUBLISH_NOW: 'false',
            INPUT_SCHEDULED_FOR: '2026-07-30T09:00:00.000Z',
            INPUT_MEDIA_IDS: JSON.stringify(['c3d4e5f6a7b8c9d0e1f2a3b4']),
          },
          stdout,
          stderr,
        });

        assert.ok(capturedRequest, 'Expected HTTP request to reach test server');
        assert.equal(capturedRequest.method, 'POST');
        assert.equal(capturedRequest.url, '/v1/posts');
        assert.equal(capturedRequest.headers.authorization, `Bearer ${secretKey}`);
        assert.equal(capturedRequest.headers['content-type'], 'application/json');
        assert.equal(capturedRequest.headers['user-agent'], USER_AGENT);
        assert.equal(
          capturedRequest.headers['idempotency-key'],
          'gh-release-acme-sdk-v2.0.0',
        );
        assert.ok(
          capturedRequest.headers['idempotency-key'].length <=
            IDEMPOTENCY_KEY_MAX_LENGTH,
        );

        // Verify every request body property exists in OpenAPI CreatePostDto.
        for (const field of Object.keys(capturedRequest.body)) {
          assert.ok(
            createPostDtoProps.includes(field),
            `Unexpected field "${field}" not in OpenAPI CreatePostDto`,
          );
        }
        assert.deepEqual(capturedRequest.body, {
          content: customContent,
          platforms: [
            { platform: 'linkedin', accountId: 'a1b2c3d4e5f6a7b8c9d0e1f2' },
            { platform: 'bluesky', accountId: 'b2c3d4e5f6a7b8c9d0e1f2a3' },
          ],
          scheduledFor: '2026-07-30T09:00:00.000Z',
          mediaIds: ['c3d4e5f6a7b8c9d0e1f2a3b4'],
        });

        assert.equal(result.postId, '66aa11bb22cc33dd44ee55ff');
        assert.equal(result.status, 'scheduled');
        assert.equal(result.idempotencyKey, 'gh-release-acme-sdk-v2.0.0');

        const outputs = parseGithubOutputs(outputPath);
        assert.equal(outputs.post_id, '66aa11bb22cc33dd44ee55ff');
        assert.equal(outputs.status, 'scheduled');
        assert.equal(outputs.idempotency_key, 'gh-release-acme-sdk-v2.0.0');
        assert.equal(outputs.content_preview, customContent);

        // Confirm ::add-mask:: was registered, and no other stdout/stderr line leaks api_key.
        const stdoutLines = stdout.toString().trim().split('\n');
        assert.equal(stdoutLines[0], `::add-mask::${secretKey}`);
        for (const line of stdoutLines.slice(1)) {
          assert.ok(!line.includes(secretKey), `API key leaked in stdout: ${line}`);
        }
        assert.ok(!stderr.toString().includes(secretKey));
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  it('handles 4xx and 5xx API errors cleanly and scrubs any echoed API key', async () => {
    const secretKey = 'sk_example_never_leak_on_error_777';
    const stdout = createBufferStream();
    const stderr = createBufferStream();

    await assert.rejects(
      () =>
        runAction({
          env: {
            INPUT_API_KEY: secretKey,
            INPUT_PLATFORMS: JSON.stringify([
              { platform: 'twitter', accountId: 'a1b2c3d4e5f6a7b8c9d0e1f2' },
            ]),
            INPUT_CONTENT: 'Release v1.0.0 is live!',
            GITHUB_REPOSITORY: 'acme/app',
            GITHUB_REF_NAME: 'v1.0.0',
          },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                error: `Rate limit hit for token ${secretKey}`,
                type: 'rate_limit_error',
                code: 'rate_limited',
                docUrl: 'https://docs.zumpo.io/errors/rate_limited',
                requestId: 'req_0123456789abcdef',
              }),
              {
                status: 429,
                headers: {
                  'Content-Type': 'application/json',
                  'Retry-After': '30',
                },
              },
            ),
          stdout,
          stderr,
        }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes('HTTP 429'));
        assert.ok(err.message.includes('code=rate_limited'));
        assert.ok(err.message.includes('requestId=req_0123456789abcdef'));
        assert.ok(err.message.includes('retryAfter=30s'));
        assert.ok(!err.message.includes(secretKey), 'Secret leaked in thrown error');
        return true;
      },
    );

    assert.ok(!stderr.toString().includes(secretKey), 'Secret leaked in stderr');

    // Also verify 5xx non-JSON server error handling.
    await assert.rejects(
      () =>
        runAction({
          env: {
            INPUT_API_KEY: secretKey,
            INPUT_PLATFORMS: JSON.stringify([
              { platform: 'linkedin', accountId: 'a1b2c3d4e5f6a7b8c9d0e1f2' },
            ]),
            INPUT_CONTENT: 'Release v1.0.0 is live!',
          },
          fetchImpl: async () =>
            new Response('upstream gateway timeout', {
              status: 503,
              headers: { 'Content-Type': 'text/plain' },
            }),
          stdout: createBufferStream(),
          stderr: createBufferStream(),
        }),
      /HTTP 503.*upstream gateway timeout/,
    );
  });
});
