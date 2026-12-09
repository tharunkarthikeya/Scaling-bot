/**
 * Lines that only point people elsewhere.
 *
 * User request, 2026-12-06: anyone who messages +91 99679 26889 or
 * +91 89257 26036 is told
 *
 *     For more details, please contact +91 98844 47455.
 *
 * and nothing else happens: no candidate conversation, no stored turn, no CRM
 * intake. No read receipt either: these are staff numbers on the WhatsApp
 * Business app (coexistence), and a bot read receipt would mark the chat read
 * on the phone before anyone there saw it.
 *
 * The lines are named in `WHATSAPP_REDIRECT_LINES` by the number people see
 * (matched against the webhook's `display_phone_number`) or by Meta id, so the
 * rule starts working the moment a number is connected to the app, without
 * anyone looking up its id first.
 *
 * **At most once per sender, per line, per day (IST).** The first message of
 * the day gets it; the rest that day get nothing. The lock
 * (`line_redirect_replies`, `_id` = line + sender + day) is claimed before
 * sending, so a burst of messages or a queue retry sends it once. If WhatsApp
 * refuses the send, the lock is given back, so their next message that day
 * tries again. Rows expire two days later.
 *
 * Who never gets it: a number on the CRM suppression list, staff and Sourcing
 * Hub contacts. The webhook turns those away before it gets here (`server.ts`),
 * and the suppression list is checked again in the worker.
 *
 * Shadow mode sends nothing and takes no lock.
 */
import type { Collection } from 'mongodb';
import { config } from '../config.js';
import { isBotSuppressedNumber } from '../crm/suppression.js';
import { getDb } from '../db/client.js';
import { logger } from '../logger.js';
import type { JobPayloads } from '../queue/index.js';
import { sendText } from './client.js';

interface RedirectReply {
  /** `<line>|<sender>|<YYYY-MM-DD in IST>`: one row is one message sent. */
  _id: string;
  waId: string;
  lineId?: string;
  day: string;
  wamid: string;
  at: Date;
  expiresAt: Date;
}

export const redirectReplies = (): Collection<RedirectReply> =>
  getDb().collection<RedirectReply>('line_redirect_replies');

export async function ensureRedirectIndexes(): Promise<void> {
  await redirectReplies().createIndexes([
    { key: { expiresAt: 1 }, expireAfterSeconds: 0, name: 'expiresAt_ttl' },
  ]);
}

const digitsOf = (value: string | undefined): string => (value ?? '').replace(/\D/g, '');

/** The configured lines, digits only. */
function redirectEntries(): string[] {
  return [
    ...new Set(
      config.WHATSAPP_REDIRECT_LINES.split(',')
        .map((entry) => digitsOf(entry))
        .filter((entry) => entry.length >= 10),
    ),
  ];
}

/** Whether a message arrived on a line that only points people elsewhere. */
export function isRedirectLine(arrivedOn: { phoneNumberId?: string; displayPhoneNumber?: string }): boolean {
  const id = digitsOf(arrivedOn.phoneNumberId);
  const shown = digitsOf(arrivedOn.displayPhoneNumber);
  return redirectEntries().some(
    (entry) =>
      (id !== '' && entry === id) ||
      (shown !== '' && (entry === shown || (entry.length === 10 && shown.endsWith(entry)))),
  );
}

/** The calendar day in India, `YYYY-MM-DD`. */
export function istDay(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/** The `line_redirect` worker. Throws only before the claim (a database failure). */
export async function processLineRedirect(
  payload: JobPayloads['line_redirect'],
  now: Date = new Date(),
): Promise<void> {
  // Checked again: the number may have been suppressed while the job waited.
  if (await isBotSuppressedNumber(payload.waId)) {
    logger.info({ wamid: payload.wamid }, 'redirect reply for a bot-suppressed number dropped');
    return;
  }

  const text = config.WHATSAPP_REDIRECT_MESSAGE;
  if (config.SHADOW_MODE) {
    logger.info({ wamid: payload.wamid, text }, 'shadow mode: redirect reply not sent, no lock taken');
    return;
  }

  const day = istDay(now);
  const lock = `${payload.phoneNumberId ?? ''}|${payload.waId}|${day}`;
  try {
    await redirectReplies().insertOne({
      _id: lock,
      waId: payload.waId,
      ...(payload.phoneNumberId ? { lineId: payload.phoneNumberId } : {}),
      day,
      wamid: payload.wamid,
      at: now,
      expiresAt: new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000),
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      logger.info({ wamid: payload.wamid, day }, 'sender already had the redirect reply today; not sent again');
      return;
    }
    throw err;
  }

  try {
    await sendText(payload.waId, text, payload.phoneNumberId);
  } catch (err) {
    // Given back, so their next message today tries again. Nothing is thrown:
    // a queue retry of this job would only repeat the same refused send.
    await redirectReplies()
      .deleteOne({ _id: lock, wamid: payload.wamid })
      .catch((releaseErr) => logger.warn({ err: releaseErr, lock }, 'could not release a redirect lock'));
    logger.warn({ err, wamid: payload.wamid, phoneNumberId: payload.phoneNumberId }, 'could not send the redirect reply');
    return;
  }
  logger.info(
    { wamid: payload.wamid, phoneNumberId: payload.phoneNumberId, day },
    'sent the redirect reply (once today for this sender on this line)',
  );
}
