import { RadarAlert, WebhookConfig } from './types.js';

const WEBHOOK_TIMEOUT_MS = 5000;

export async function dispatchWebhooks(
  webhooks: WebhookConfig[],
  alert: RadarAlert
): Promise<number> {
  const targets = webhooks
    .filter((w) => w.active && w.events.includes(alert.severity))
    .map((w) => w.url);

  const envUrl = process.env.ALERT_WEBHOOK_URL?.trim();
  if (envUrl && !targets.includes(envUrl)) {
    targets.push(envUrl);
  }

  if (targets.length === 0) return 0;

  let delivered = 0;
  await Promise.all(
    targets.map(async (url) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
      try {
        const res = await fetch(url, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ event: 'radar_alert', alert }),
        });
        if (res.ok) {
          delivered += 1;
        }
      } catch {
        // Non-fatal webhook delivery error
      } finally {
        clearTimeout(timer);
      }
    })
  );

  return delivered;
}
