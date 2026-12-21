import crypto from 'node:crypto';
import net from 'node:net';
import { RadarAlert, WebhookConfig } from './types.js';

const WEBHOOK_TIMEOUT_MS = 5000;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::' || normalized === '::1') return true;
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
  if (normalized.startsWith('::ffff:')) {
    const v4 = normalized.slice(7);
    if (net.isIPv4(v4)) return isPrivateIpv4(v4);
  }
  const firstHextet = parseInt(normalized.split(':')[0] || '0', 16);
  // fc00::/7 (unique local) or fe80::/10 (link-local)
  if ((firstHextet & 0xfe00) === 0xfc00) return true;
  if ((firstHextet & 0xffc0) === 0xfe80) return true;
  return false;
}

/**
 * Validate a webhook URL and block SSRF targets (loopback, private, link-local)
 * unless ALLOW_PRIVATE_WEBHOOKS=true.
 */
export function validateWebhookUrl(
  rawUrl: string
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Valid http(s) webhook URL required' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use http:// or https://' };
  }

  if (process.env.ALLOW_PRIVATE_WEBHOOKS === 'true') {
    return { ok: true, url: parsed.toString() };
  }

  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '0.0.0.0'
  ) {
    return { ok: false, error: 'Private or loopback webhook hosts are blocked' };
  }

  const ipType = net.isIP(host);
  if (ipType === 4 && isPrivateIpv4(host)) {
    return { ok: false, error: 'Private or loopback IPv4 webhook addresses are blocked' };
  }
  if (ipType === 6 && isPrivateIpv6(host)) {
    return { ok: false, error: 'Private or loopback IPv6 webhook addresses are blocked' };
  }

  return { ok: true, url: parsed.toString() };
}

export function signWebhookPayload(
  payload: string,
  secret: string,
  timestampSec: number
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${payload}`)
    .digest('hex');
}

export async function deliverWebhook(
  target: { url: string; secret?: string },
  payloadObj: unknown,
  options: { maxRetries?: number; baseDelayMs?: number } = {}
): Promise<{ ok: boolean; status: number | null; error?: string }> {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 250;
  const body = JSON.stringify(payloadObj);
  const secret = target.secret || process.env.WEBHOOK_SIGNING_SECRET?.trim() || '';

  let lastStatus: number | null = null;
  let lastError: string | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const timestampSec = Math.floor(Date.now() / 1000);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Immortalizer-Timestamp': String(timestampSec),
      };
      if (secret) {
        headers['X-Immortalizer-Signature'] = `sha256=${signWebhookPayload(
          body,
          secret,
          timestampSec
        )}`;
      }

      const res = await fetch(target.url, {
        method: 'POST',
        signal: controller.signal,
        headers,
        body,
      });
      lastStatus = res.status;

      if (res.ok) {
        return { ok: true, status: res.status };
      }

      lastError = `HTTP ${res.status}`;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === maxRetries) {
        return { ok: false, status: res.status, error: lastError };
      }
    } catch (err) {
      lastStatus = null;
      lastError = err instanceof Error ? err.message : 'Webhook request failed';
      if (attempt === maxRetries) {
        return { ok: false, status: null, error: lastError };
      }
    } finally {
      clearTimeout(timer);
    }

    await new Promise((r) => setTimeout(r, baseDelayMs * 2 ** attempt));
  }

  return { ok: false, status: lastStatus, error: lastError };
}

export async function dispatchWebhooks(
  webhooks: WebhookConfig[],
  alert: RadarAlert
): Promise<number> {
  const matching = webhooks.filter((w) => w.active && w.events.includes(alert.severity));
  const envUrl = process.env.ALERT_WEBHOOK_URL?.trim();
  const hasEnvUrl = Boolean(envUrl && !matching.some((w) => w.url === envUrl));

  if (matching.length === 0 && !hasEnvUrl) return 0;

  let delivered = 0;
  const payload = { event: 'radar_alert', alert };

  await Promise.all([
    ...matching.map(async (w) => {
      const res = await deliverWebhook({ url: w.url, secret: w.secret }, payload);
      w.lastDeliveryAt = new Date().toISOString();
      w.lastStatus = res.status;
      if (res.ok) {
        w.failureCount = 0;
        delivered += 1;
      } else {
        w.failureCount = (w.failureCount ?? 0) + 1;
      }
    }),
    ...(hasEnvUrl && envUrl
      ? [
          deliverWebhook({ url: envUrl }, payload).then((res) => {
            if (res.ok) delivered += 1;
          }),
        ]
      : []),
  ]);

  return delivered;
}
