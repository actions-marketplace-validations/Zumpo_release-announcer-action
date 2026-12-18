import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_BASE_URL = 'https://api.zumpo.io/v1';
export const DEFAULT_MAX_LENGTH = 280;
export const USER_AGENT = 'zumpo-release-announcer-action/1.0.0';
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
export const MAX_PLATFORM_TARGETS = 100;
export const MAX_MEDIA_IDS = 35;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const OUTPUT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ISO_OFFSET_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Replaces any accidental occurrence of the API key with a redaction marker.
 */
export function sanitizeSecret(text, secret) {
  const str = String(text ?? '');
  if (!secret) return str;
  return str.split(secret).join('***');
}

/**
 * Registers the API key as a masked value in GitHub Actions logs.
 */
export function maskSecret(secret, stdout = process.stdout, env = process.env) {
  if (!secret || env.GITHUB_ACTIONS !== 'true') return;
  for (const line of String(secret).split(/\r?\n/)) {
    if (line.length > 0) {
      stdout.write(`::add-mask::${line}\n`);
    }
  }
}

function getInput(env, name) {
  const key = `INPUT_${name.toUpperCase()}`;
  const raw = env[key];
  return typeof raw === 'string' ? raw.trim() : '';
}

function parseBooleanInput(raw, name, defaultValue) {
  if (raw === '') return defaultValue;
  const lowered = raw.toLowerCase();
  if (lowered === 'true') return true;
  if (lowered === 'false') return false;
  throw new Error(`Invalid boolean for input "${name}": expected "true" or "false".`);
}

/**
 * Validates the API base URL. Enforces HTTPS except for localhost test servers
 * and rejects embedded URL credentials.
 */
export function validateBaseUrl(rawUrl) {
  const candidate = (rawUrl || DEFAULT_BASE_URL).trim();
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid base_url "${candidate}": must be a valid URL.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid base_url: embedded credentials are not allowed.');
  }
  const isLocalhost = LOCALHOST_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
    throw new Error(
      `Invalid base_url "${candidate}": HTTPS is required (HTTP is only permitted for localhost).`,
    );
  }
  return parsed.href.replace(/\/+$/, '');
}

function parsePlatformsInput(raw) {
  if (!raw) {
    throw new Error(
      'Missing required input "platforms": provide a JSON array of Zumpo platform targets.',
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON for input "platforms": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('Input "platforms" must be a non-empty JSON array.');
  }
  if (parsed.length > MAX_PLATFORM_TARGETS) {
    throw new Error(
      `Input "platforms" exceeds the maximum of ${MAX_PLATFORM_TARGETS} targets.`,
    );
  }
  return parsed.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`platforms[${index}] must be a JSON object.`);
    }
    if (typeof item.platform !== 'string' || item.platform.trim() === '') {
      throw new Error(`platforms[${index}].platform must be a non-empty string.`);
    }
    if (typeof item.accountId !== 'string' || item.accountId.trim() === '') {
      throw new Error(`platforms[${index}].accountId must be a non-empty string.`);
    }
    if (
      Object.hasOwn(item, 'options') &&
      Object.hasOwn(item, 'platformSpecificData')
    ) {
      throw new Error(
        `platforms[${index}] must not specify both "options" and "platformSpecificData".`,
      );
    }
    return {
      ...item,
      platform: item.platform.trim(),
      accountId: item.accountId.trim(),
    };
  });
}

function parseMediaIdsInput(raw) {
  if (!raw) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON for input "media_ids": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error('Input "media_ids" must be a JSON array of strings.');
  }
  if (parsed.length > MAX_MEDIA_IDS) {
    throw new Error(`Input "media_ids" exceeds the maximum of ${MAX_MEDIA_IDS} items.`);
  }
  const cleaned = parsed.map((id, index) => {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new Error(`media_ids[${index}] must be a non-empty string.`);
    }
    return id.trim();
  });
  return cleaned.length > 0 ? cleaned : undefined;
}

function parseScheduledForInput(raw) {
  if (!raw) return undefined;
  if (!ISO_OFFSET_DATETIME_RE.test(raw) || !Number.isFinite(Date.parse(raw))) {
    throw new Error(
      `Invalid input "scheduled_for" ("${raw}"): must be an ISO 8601 date-time with timezone offset or Z (e.g. 2026-07-30T09:00:00Z).`,
    );
  }
  return raw;
}

function parseMaxLengthInput(raw) {
  if (!raw) return DEFAULT_MAX_LENGTH;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid input "max_length" ("${raw}"): must be a positive integer.`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid input "max_length" ("${raw}"): must be a positive integer.`);
  }
  return value;
}

function validateIdempotencyKey(value) {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > MAX_IDEMPOTENCY_KEY_LENGTH ||
    value.trim() !== value ||
    CONTROL_CHAR_RE.test(value)
  ) {
    throw new Error(
      `Invalid input "idempotency_key": must be 1-${MAX_IDEMPOTENCY_KEY_LENGTH} printable characters without leading/trailing whitespace.`,
    );
  }
  return value;
}

/**
 * Parses and validates all GitHub Action INPUT_* environment variables.
 */
export function parseInputs(env = process.env) {
  const apiKey = getInput(env, 'api_key');
  if (!apiKey) {
    throw new Error('Missing required input "api_key".');
  }
  if (CONTROL_CHAR_RE.test(apiKey)) {
    throw new Error('Invalid input "api_key": contains control characters.');
  }

  const platforms = parsePlatformsInput(getInput(env, 'platforms'));
  const content = getInput(env, 'content');
  const baseUrl = validateBaseUrl(getInput(env, 'base_url'));
  const scheduledFor = parseScheduledForInput(getInput(env, 'scheduled_for'));

  const rawPublishNow = getInput(env, 'publish_now');
  let publishNow;
  if (rawPublishNow === '') {
    publishNow = scheduledFor === undefined;
  } else {
    publishNow = parseBooleanInput(rawPublishNow, 'publish_now', true);
  }

  if (publishNow && scheduledFor !== undefined) {
    throw new Error(
      'Inputs "publish_now=true" and "scheduled_for" are mutually exclusive. Set publish_now to false when using scheduled_for.',
    );
  }

  const mediaIds = parseMediaIdsInput(getInput(env, 'media_ids'));
  const rawIdempotencyKey = getInput(env, 'idempotency_key');
  const idempotencyKey = rawIdempotencyKey
    ? validateIdempotencyKey(rawIdempotencyKey)
    : undefined;
  const maxLength = parseMaxLengthInput(getInput(env, 'max_length'));
  const dryRun = parseBooleanInput(getInput(env, 'dry_run'), 'dry_run', false);

  return {
    apiKey,
    platforms,
    content,
    baseUrl,
    publishNow,
    scheduledFor,
    mediaIds,
    idempotencyKey,
    maxLength,
    dryRun,
  };
}

/**
 * Strips common GitHub Release markdown formatting into compact plain text.
 */
export function stripMarkdownForSocial(markdown) {
  if (!markdown) return '';
  return String(markdown)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '- ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(text, limit) {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  if (limit <= 3) return text.slice(0, limit);
  const slice = text.slice(0, limit - 3);
  const lastSpace = slice.lastIndexOf(' ');
  const trimmed = lastSpace >= Math.floor((limit - 3) * 0.5)
    ? slice.slice(0, lastSpace)
    : slice;
  return `${trimmed.replace(/[\s.,;:!?-]+$/, '')}...`;
}

/**
 * Builds a clean, length-bounded release announcement from a GitHub release
 * event payload (GITHUB_EVENT_PATH).
 */
export function buildReleaseContent({
  event,
  repository = '',
  maxLength = DEFAULT_MAX_LENGTH,
} = {}) {
  const release = event?.release;
  if (!release || typeof release !== 'object') {
    throw new Error(
      'Input "content" was omitted and no GitHub release payload was found in GITHUB_EVENT_PATH.',
    );
  }

  const repoName = String(repository || event?.repository?.full_name || '').trim();
  const tagName = String(release.tag_name || '').trim();
  const releaseName = String(release.name || '').trim();
  const htmlUrl = String(release.html_url || '').trim();
  const summary = stripMarkdownForSocial(release.body || '');

  let headline;
  if (releaseName && tagName && !releaseName.includes(tagName)) {
    headline = `${repoName ? `${repoName} ` : ''}${releaseName} (${tagName}) is out!`;
  } else if (releaseName) {
    const hasRepo =
      repoName !== '' &&
      releaseName.toLowerCase().includes(repoName.toLowerCase());
    headline = `${repoName && !hasRepo ? `${repoName} ` : ''}${releaseName} is out!`;
  } else if (tagName) {
    headline = `${repoName ? `${repoName} ` : ''}${tagName} is out!`;
  } else {
    headline = `${repoName ? `${repoName} ` : 'New '}release is out!`;
  }

  const urlSuffix = htmlUrl ? `\n\n${htmlUrl}` : '';
  const bodyPrefix = '\n\n';

  if (summary) {
    const full = `${headline}${bodyPrefix}${summary}${urlSuffix}`;
    if (full.length <= maxLength) {
      return full;
    }

    const availableForSummary =
      maxLength - headline.length - bodyPrefix.length - urlSuffix.length;
    if (availableForSummary >= 16) {
      const clipped = truncateText(summary, availableForSummary);
      if (clipped.length > 0) {
        return `${headline}${bodyPrefix}${clipped}${urlSuffix}`;
      }
    }
  }

  const headlineWithUrl = `${headline}${urlSuffix}`;
  if (headlineWithUrl.length <= maxLength) {
    return headlineWithUrl;
  }

  if (htmlUrl && htmlUrl.length + 1 < maxLength) {
    const sep = maxLength - htmlUrl.length >= 12 ? '\n' : ' ';
    const availableForHeadline = maxLength - htmlUrl.length - sep.length;
    if (availableForHeadline >= 4) {
      return `${truncateText(headline, availableForHeadline)}${sep}${htmlUrl}`;
    }
  }

  return truncateText(headlineWithUrl, maxLength);
}

function slugifySegment(value) {
  return String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Generates a deterministic Idempotency-Key so GitHub Actions re-runs never
 * create duplicate posts. Matches Zumpo's 1..255 printable key contract.
 */
export function buildIdempotencyKey({
  explicitKey,
  repository = '',
  release,
  refName = '',
  content = '',
} = {}) {
  if (explicitKey) {
    return validateIdempotencyKey(explicitKey);
  }

  const repoSlug = slugifySegment(repository) || 'repo';
  const rawTag = String(release?.tag_name || refName || '').trim();
  const tagSlug =
    slugifySegment(rawTag) ||
    crypto
      .createHash('sha256')
      .update(`${repository}\n${content}`)
      .digest('hex')
      .slice(0, 16);

  const key = `gh-release-${repoSlug}-${tagSlug}`;
  if (key.length <= MAX_IDEMPOTENCY_KEY_LENGTH) {
    return key;
  }

  const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
  const maxPrefix = MAX_IDEMPOTENCY_KEY_LENGTH - digest.length - 1;
  return `${key.slice(0, maxPrefix)}-${digest}`;
}

/**
 * Builds the exact POST /v1/posts request body matching Zumpo's CreatePostDto.
 */
export function buildCreatePostPayload({
  content,
  platforms,
  publishNow,
  scheduledFor,
  mediaIds,
}) {
  const payload = {
    content,
    platforms,
  };

  if (scheduledFor !== undefined) {
    payload.scheduledFor = scheduledFor;
  } else if (publishNow) {
    payload.publishNow = true;
  } else {
    payload.isDraft = true;
  }

  if (mediaIds && mediaIds.length > 0) {
    payload.mediaIds = mediaIds;
  }

  return payload;
}

/**
 * Writes key/value pairs to GITHUB_OUTPUT using a random heredoc delimiter to
 * prevent multiline injection.
 */
export function writeGithubOutput(outputPath, outputs) {
  if (!outputPath) return;
  const chunks = [];
  for (const [key, rawValue] of Object.entries(outputs)) {
    if (!OUTPUT_KEY_RE.test(key)) {
      throw new Error(`Invalid GitHub output key "${key}".`);
    }
    const value = String(rawValue ?? '');
    let delimiter = `ghadelimiter_${crypto.randomBytes(16).toString('hex')}`;
    while (value.includes(delimiter)) {
      delimiter = `ghadelimiter_${crypto.randomBytes(16).toString('hex')}`;
    }
    chunks.push(`${key}<<${delimiter}\n${value}\n${delimiter}\n`);
  }
  fs.appendFileSync(outputPath, chunks.join(''), 'utf8');
}

function readEventPayload(env) {
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath) return null;
  if (!fs.existsSync(eventPath)) {
    throw new Error(`GITHUB_EVENT_PATH file does not exist: ${eventPath}`);
  }
  const raw = fs.readFileSync(eventPath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse GITHUB_EVENT_PATH JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function formatApiError(status, bodyText, responseHeaders, apiKey) {
  let parsed = null;
  if (bodyText) {
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = null;
    }
  }

  const parts = [`Zumpo API request failed with HTTP ${status}`];
  if (parsed && typeof parsed === 'object') {
    if (parsed.code) parts.push(`code=${parsed.code}`);
    if (parsed.param) parts.push(`param=${parsed.param}`);
    if (parsed.error || parsed.message) {
      parts.push(`message=${parsed.error || parsed.message}`);
    }
    if (parsed.requestId) parts.push(`requestId=${parsed.requestId}`);
    if (parsed.docUrl) parts.push(`docUrl=${parsed.docUrl}`);
  } else if (bodyText) {
    parts.push(`body=${bodyText.slice(0, 300)}`);
  }

  const retryAfter = responseHeaders?.get?.('retry-after');
  if (status === 429 && retryAfter) {
    parts.push(`retryAfter=${retryAfter}s`);
  }

  return sanitizeSecret(parts.join(' | '), apiKey);
}

/**
 * Main GitHub Action execution entry point.
 */
export async function runAction({
  env = process.env,
  fetchImpl = globalThis.fetch,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const rawApiKey = getInput(env, 'api_key');
  maskSecret(rawApiKey, stdout, env);

  const inputs = parseInputs(env);
  const event = readEventPayload(env);
  const repository = env.GITHUB_REPOSITORY || event?.repository?.full_name || '';

  const content =
    inputs.content ||
    buildReleaseContent({
      event,
      repository,
      maxLength: inputs.maxLength,
    });

  if (!content || content.trim() === '') {
    throw new Error('Resolved post content is empty.');
  }

  const idempotencyKey = buildIdempotencyKey({
    explicitKey: inputs.idempotencyKey,
    repository,
    release: event?.release,
    refName: env.GITHUB_REF_NAME || '',
    content,
  });

  const payload = buildCreatePostPayload({
    content,
    platforms: inputs.platforms,
    publishNow: inputs.publishNow,
    scheduledFor: inputs.scheduledFor,
    mediaIds: inputs.mediaIds,
  });

  const endpoint = `${inputs.baseUrl}/posts`;

  if (inputs.dryRun) {
    const previewSummary = {
      dryRun: true,
      endpoint,
      idempotencyKey,
      targetPlatforms: inputs.platforms.map((p) => p.platform),
      payload,
    };
    stdout.write(
      `${sanitizeSecret(
        `[dry_run] Validated Zumpo release announcement:\n${JSON.stringify(previewSummary, null, 2)}\n`,
        inputs.apiKey,
      )}`,
    );

    const outputs = {
      post_id: '',
      status: 'dry_run',
      idempotency_key: idempotencyKey,
      content_preview: content,
    };
    writeGithubOutput(env.GITHUB_OUTPUT, outputs);

    return {
      dryRun: true,
      postId: '',
      status: 'dry_run',
      replayed: false,
      idempotencyKey,
      contentPreview: content,
      payload,
    };
  }

  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is unavailable; Node.js 20+ is required.');
  }

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${inputs.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Idempotency-Key': idempotencyKey,
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    const msg = sanitizeSecret(
      err instanceof Error ? err.message : String(err),
      inputs.apiKey,
    );
    throw new Error(`Network error calling ${endpoint}: ${msg}`);
  }

  const responseText = await response.text();
  if (!response.ok) {
    const errMsg = formatApiError(
      response.status,
      responseText,
      response.headers,
      inputs.apiKey,
    );
    stderr.write(`${errMsg}\n`);
    throw new Error(errMsg);
  }

  let data;
  try {
    data = responseText ? JSON.parse(responseText) : {};
  } catch {
    throw new Error(
      `Zumpo API returned HTTP ${response.status} with non-JSON response body.`,
    );
  }

  const postId = String(data?.post?.id ?? data?.post?._id ?? data?.id ?? '');
  const status = String(data?.post?.status ?? data?.status ?? '');
  const replayed = Boolean(data?.existingPost);

  stdout.write(
    `${sanitizeSecret(
      `Zumpo release announcement accepted: post_id=${postId} status=${status} replayed=${replayed} targets=${inputs.platforms.length} idempotency_key=${idempotencyKey}\n`,
      inputs.apiKey,
    )}`,
  );

  const outputs = {
    post_id: postId,
    status,
    idempotency_key: idempotencyKey,
    content_preview: content,
  };
  writeGithubOutput(env.GITHUB_OUTPUT, outputs);

  return {
    dryRun: false,
    postId,
    status,
    replayed,
    idempotencyKey,
    contentPreview: content,
    payload,
    response: data,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const resolved = fs.realpathSync(path.resolve(process.argv[1]));
    return pathToFileURL(resolved).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isMainModule()) {
  runAction().catch((error) => {
    const rawKey = getInput(process.env, 'api_key');
    const message = sanitizeSecret(
      error instanceof Error ? error.message : String(error),
      rawKey,
    );
    if (process.env.GITHUB_ACTIONS === 'true') {
      process.stderr.write(`::error::${message.replace(/\r?\n/g, '%0A')}\n`);
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    process.exitCode = 1;
  });
}
