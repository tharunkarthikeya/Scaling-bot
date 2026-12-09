/**
 * Which business a webhook delivery belongs to.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  TWO BUSINESSES, ONE META APP, ONE CALLBACK URL.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Care India Overseas is a separate business with its own backend and its own
 * database. Its WABA is subscribed to this bot's Meta app, and Meta sends every
 * subscribed WABA's webhooks to the app's one callback - this bot's
 * `/webhook`. Nothing downstream filters by line (`sendingNumberFor` replies
 * from whatever number a message arrived on), so an unrouted Care India
 * customer is an Adira candidate: claimed, stored, sent to the CRM and answered.
 *
 * So the delivery is split before it is parsed. Changes for a Care India phone
 * number or WABA are cut out of the envelope, and Adira's flow is handed the
 * rest - the original object, untouched, whenever there was nothing to cut.
 *
 * The Care India part keeps Meta's envelope shape, so its backend reads it with
 * an ordinary Meta parser. Meta's signature covered the whole delivery, not this
 * part of it, so it is re-signed with `CARE_INDIA_WEBHOOK_SECRET` and sent as
 * `x-adira-signature-256: sha256=<hex HMAC of the exact body bytes>`.
 *
 * Nothing from Adira's part is ever sent: a change goes to one side or the
 * other, never both.
 */

import crypto from 'node:crypto';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { parseWebhook } from './parse.js';

type AnyRecord = Record<string, any>;

export const FORWARD_SIGNATURE_HEADER = 'x-adira-signature-256';

export interface CareIndiaIds {
  phones: ReadonlySet<string>;
  wabas: ReadonlySet<string>;
}

export interface BusinessSplit {
  /** What Adira's own handler parses. The original body when nothing was cut. */
  adira: unknown;
  /** Care India's changes in Meta's envelope, or null when there were none. */
  careIndia: AnyRecord | null;
}

function csv(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(',').map((part) => part.trim()).filter(Boolean));
}

/** Read at call time, so a test can change the configuration between deliveries. */
export function careIndiaIds(): CareIndiaIds {
  return {
    phones: csv(config.CARE_INDIA_PHONE_NUMBER_IDS),
    wabas: csv(config.CARE_INDIA_WABA_IDS),
  };
}

/**
 * Cuts Care India's changes out of a Meta delivery.
 *
 * A change is Care India's when its entry is a Care India WABA (`entry[].id`)
 * or its `value.metadata.phone_number_id` is a Care India number. The WABA
 * match is what catches template, account and quality updates, which carry no
 * phone number.
 */
export function splitByBusiness(body: unknown, ids: CareIndiaIds = careIndiaIds()): BusinessSplit {
  const untouched: BusinessSplit = { adira: body, careIndia: null };
  if (!ids.phones.size && !ids.wabas.size) return untouched;

  const payload = body as AnyRecord;
  if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) {
    return untouched;
  }

  const adiraEntries: AnyRecord[] = [];
  const careIndiaEntries: AnyRecord[] = [];

  for (const entry of payload.entry as AnyRecord[]) {
    const changes: AnyRecord[] = Array.isArray(entry?.changes) ? entry.changes : [];
    const wholeEntry = entry?.id !== undefined && ids.wabas.has(String(entry.id));

    const ours: AnyRecord[] = [];
    const theirs: AnyRecord[] = [];
    for (const change of changes) {
      const phone = change?.value?.metadata?.phone_number_id;
      const careIndia = wholeEntry || (phone !== undefined && ids.phones.has(String(phone)));
      (careIndia ? theirs : ours).push(change);
    }

    if (!theirs.length) {
      adiraEntries.push(entry);
      continue;
    }
    careIndiaEntries.push({ ...entry, changes: theirs });
    if (ours.length) adiraEntries.push({ ...entry, changes: ours });
  }

  if (!careIndiaEntries.length) return untouched;

  return {
    adira: { ...payload, entry: adiraEntries },
    careIndia: { ...payload, entry: careIndiaEntries },
  };
}

/** `sha256=<hex>` over exactly these bytes. */
export function signForward(body: Buffer, secret: string): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

/** What to log about a Care India delivery: ids and counts, never content. */
function summary(envelope: AnyRecord) {
  const { messages, statuses } = parseWebhook(envelope);
  return {
    messages: messages.length,
    statuses: statuses.length,
    wamids: [...messages, ...statuses].map((event) => event.wamid).slice(0, 20),
  };
}

/**
 * Hands Care India's part of a delivery to its backend.
 *
 * True when the webhook may be acknowledged. False only when a configured
 * forward failed: the caller then answers Meta with a 5xx *before* processing
 * any of Adira's part, so Meta's retry of the whole delivery is the retry of
 * the forward, and Adira's part is processed once, on the delivery that
 * succeeds. The receiver must therefore treat a repeated wamid as a duplicate.
 *
 * With no receiver configured the part is dropped and logged. That is the
 * state before the Care India backend exists - Adira must not process those
 * events, and there is nowhere yet to put them.
 */
export async function handOffCareIndia(envelope: AnyRecord): Promise<boolean> {
  const url = config.CARE_INDIA_WEBHOOK_URL;
  const secret = config.CARE_INDIA_WEBHOOK_SECRET;

  if (!url || !secret) {
    logger.warn(
      summary(envelope),
      'Care India webhook events removed from the Adira flow and dropped: CARE_INDIA_WEBHOOK_URL is not set',
    );
    return true;
  }

  const body = Buffer.from(JSON.stringify(envelope), 'utf8');

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [FORWARD_SIGNATURE_HEADER]: signForward(body, secret),
      },
      body,
      // A redirect would resend the body somewhere this configuration never named.
      redirect: 'error',
      signal: AbortSignal.timeout(config.CARE_INDIA_FORWARD_TIMEOUT_MS),
    });
    // Drained so the connection is released; the receiver's body is not ours to log.
    await res.arrayBuffer().catch(() => undefined);

    if (!res.ok) {
      logger.warn(
        { ...summary(envelope), status: res.status },
        'Care India forward refused; answering Meta 503 so it retries',
      );
      return false;
    }

    logger.info(summary(envelope), 'Care India webhook events forwarded');
    return true;
  } catch (err) {
    logger.warn(
      {
        ...summary(envelope),
        err: err instanceof Error ? `${err.name}: ${err.message}` : 'unknown',
        cause: (err as { cause?: { code?: string } })?.cause?.code,
      },
      'Care India forward failed; answering Meta 503 so it retries',
    );
    return false;
  }
}
