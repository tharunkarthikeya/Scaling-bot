/**
 * The CRM's shared WhatsApp inbox, and the numbers it shares with this bot.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  ONE META APP, ONE CALLBACK URL. THE INBOX GETS A COPY, NOT THE NUMBER.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * The CRM has an inbox where staff read and answer the chats of numbers an
 * administrator connected to it. Some of those are numbers this bot works on:
 * the agent line (+91 98844 47455) takes agents' CVs and sends the job order
 * broadcasts here, while Rafi reads and answers it in the WhatsApp Business app.
 *
 * Meta sends every subscribed number's webhooks to the app's one callback,
 * which is this bot. A number can be pointed at another address, but then the
 * bot stops hearing it. So nothing is moved at Meta. The bot goes on receiving
 * everything and hands the CRM a copy of the changes for the inbox's numbers,
 * over the service key the two already share.
 *
 * A copy, not a cut. Care India's changes (`whatsapp/route.ts`) are removed
 * from Adira's flow and sent away. These are not: the agent résumé worker, the
 * candidate conversation and everything else see the delivery exactly as before.
 *
 * What is copied:
 *
 *   - every change for a number the CRM lists (`GET /whatsapp/inbox-lines`):
 *     messages, the owner's own messages from the phone (`smb_message_echoes`),
 *     delivery reports;
 *   - `account_update` for those numbers' WhatsApp accounts. Meta sends that
 *     only to the app's own callback, so this is the only way the inbox learns
 *     a phone was disconnected;
 *   - every `history` and `smb_app_state_sync` change, whatever the number.
 *     A phone sends its earlier chats and its address book once, when the
 *     inbox asks for them, and it starts within seconds of the number being
 *     connected there: before this bot's list has caught up. Nothing else ever
 *     asks for them, so they are the inbox's by nature, and the CRM keeps only
 *     what belongs to a number of its own.
 *
 * The CRM decides what it keeps. This list only spares it the traffic of the
 * numbers that are none of the inbox's business.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  THE INBOX NEVER HOLDS THE BOT HOSTAGE
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * A copy that could not be handed over answers Meta 503 before anything of
 * Adira's is touched, exactly like a failed Care India hand-off, so Meta's
 * retry is the retry of the copy and repeats nothing the bot already did. The
 * CRM files a message it is handed twice once.
 *
 * That lasts `GIVE_UP_AFTER_MS`. Past it the copy is dropped and the delivery
 * goes ahead: candidates, agents and attendance matter more than the inbox
 * missing some messages, which are still on the phone. The limit is kept twice
 * over: for a CRM that takes nothing at all, and for one delivery it keeps
 * failing on while others get through, which would otherwise be answered 503
 * for as long as Meta goes on retrying it. An answer from the CRM that asking
 * again will not change (an older CRM, a rejected key, a body it will not
 * take) is dropped at once.
 */
import { createHash } from 'node:crypto';
import { logger } from '../logger.js';
import { crmConfigured, fetchInboxLines, postInboxEvents } from './client.js';

type AnyRecord = Record<string, any>;

export interface InboxLines {
  /** Whether the CRM has an inbox at all. */
  supported: boolean;
  phones: ReadonlySet<string>;
  wabas: ReadonlySet<string>;
}

const NONE: InboxLines = { supported: false, phones: new Set(), wabas: new Set() };

/** How old the list may be when a delivery is decided on. */
const FRESH_FOR_MS = 10_000;
/**
 * How often the list is asked for when nothing is arriving. The CRM reads the
 * asking as "the bot is there, passing things on" and gives it five minutes.
 */
export const INBOX_LINES_REFRESH_MS = 60_000;
/** One ask, or one hand-off. Meta's own delivery waits on it. */
const TIMEOUT_MS = 5_000;
/** How long nothing may get through before the bot stops making Meta wait on the inbox. */
export const GIVE_UP_AFTER_MS = 5 * 60_000;

let lines: InboxLines = NONE;
/** The last time the list was asked for, whether or not the CRM answered. */
let askedAt = 0;
let refreshInFlight: Promise<InboxLines> | undefined;
/** When the current run of failed hand-offs began. Undefined while they get through. */
let failingSince: number | undefined;
/**
 * When each copy that has not got through yet first failed, by its bytes.
 *
 * `failingSince` ends on any success, so by itself it never gives up on one
 * delivery the CRM keeps failing on while the others get through. Meta sends a
 * delivery again as the same bytes, which is how that one is recognised.
 */
const firstFailedAt = new Map<string, number>();
/** A bound on memory, nothing more: an entry is a hash and a time. */
const MAX_FAILING_COPIES = 2_000;

/** Forget the list and any run of failures. For tests, which change the CRM under the bot. */
export function resetInboxRelay(): void {
  lines = NONE;
  askedAt = 0;
  refreshInFlight = undefined;
  failingSince = undefined;
  firstFailedAt.clear();
}

/** Ask the CRM which numbers its inbox reads. Throws when it cannot say; the old list stays. */
export async function refreshInboxLines(): Promise<InboxLines> {
  if (!crmConfigured()) {
    lines = NONE;
    askedAt = Date.now();
    return lines;
  }
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    // Set before the answer, so a CRM that is down is asked once per
    // `FRESH_FOR_MS` and not once per delivery.
    askedAt = Date.now();
    const found = await fetchInboxLines(TIMEOUT_MS);
    lines = {
      supported: found.supported,
      phones: new Set(found.phoneNumberIds),
      wabas: new Set(found.wabaIds),
    };
    return lines;
  })();

  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = undefined;
  }
}

/**
 * The list to decide a delivery by.
 *
 * Never throws and never waits on a CRM that was asked a moment ago: a list
 * that is a few seconds old, or the last one that loaded, is what there is.
 */
async function linesForDelivery(): Promise<InboxLines> {
  if (Date.now() - askedAt < FRESH_FOR_MS) return lines;
  try {
    return await refreshInboxLines();
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? `${err.name}: ${err.message}` : 'unknown' },
      'could not ask the CRM which numbers its inbox reads; using the last list',
    );
    return lines;
  }
}

function wantedByInbox(entry: AnyRecord, change: AnyRecord, inbox: InboxLines): boolean {
  const phone = change?.value?.metadata?.phone_number_id;
  if (phone !== undefined && inbox.phones.has(String(phone))) return true;

  const field = change?.field;
  // Asked for by the inbox alone, and arriving before this list knows the
  // number. The CRM keeps what is its own.
  if (field === 'history' || field === 'smb_app_state_sync') return true;
  if (field === 'account_update') {
    const waba = change?.value?.waba_info?.waba_id ?? entry?.id;
    return waba !== undefined && inbox.wabas.has(String(waba));
  }
  return false;
}

/**
 * The part of a delivery the CRM's inbox wants, in Meta's own envelope, or null
 * when there is none. The delivery itself is not changed: this is a copy.
 */
export function copyForInbox(body: unknown, inbox: InboxLines): AnyRecord | null {
  if (!inbox.supported) return null;
  const payload = body as AnyRecord;
  if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return null;

  const entries: AnyRecord[] = [];
  for (const entry of payload.entry as AnyRecord[]) {
    const changes: AnyRecord[] = Array.isArray(entry?.changes) ? entry.changes : [];
    const wanted = changes.filter((change) => wantedByInbox(entry, change, inbox));
    if (!wanted.length) continue;
    entries.push(wanted.length === changes.length ? entry : { ...entry, changes: wanted });
  }
  return entries.length ? { ...payload, entry: entries } : null;
}

/** What to log about a copy: which numbers and what kind of change, never content. */
function summary(envelope: AnyRecord) {
  const fields: Record<string, number> = {};
  const numbers = new Set<string>();
  for (const entry of (envelope.entry ?? []) as AnyRecord[]) {
    for (const change of (entry?.changes ?? []) as AnyRecord[]) {
      const field = String(change?.field ?? 'unknown');
      fields[field] = (fields[field] ?? 0) + 1;
      const phone = change?.value?.metadata?.phone_number_id;
      if (phone !== undefined) numbers.add(String(phone));
    }
  }
  return { fields, lines: [...numbers] };
}

/**
 * Hands the CRM's inbox its copy of Adira's part of a delivery.
 *
 * True when the webhook may go ahead. False only while a hand-off that could
 * still succeed is failing: the caller then answers Meta 503 *before*
 * processing anything, so the retry of the delivery is the retry of the copy.
 *
 * `now` is the clock the run of failures is measured on; tests move it.
 */
export async function relayToInbox(adira: unknown, now: number = Date.now()): Promise<boolean> {
  if (!crmConfigured()) return true;

  const copy = copyForInbox(adira, await linesForDelivery());
  if (!copy) return true;

  const body = Buffer.from(JSON.stringify(copy), 'utf8');
  const id = createHash('sha256').update(body).digest('base64');
  let status: number | undefined;
  let failure: string | undefined;
  try {
    status = await postInboxEvents(body, TIMEOUT_MS);
  } catch (err) {
    failure = err instanceof Error ? `${err.name}: ${err.message}` : 'unknown';
  }

  if (status !== undefined && status >= 200 && status < 300) {
    firstFailedAt.delete(id);
    if (failingSince !== undefined) {
      logger.info({ ...summary(copy), afterMs: now - failingSince }, 'the CRM inbox is taking its copies again');
      failingSince = undefined;
    }
    logger.debug(summary(copy), 'webhook changes copied to the CRM inbox');
    return true;
  }

  // The CRM's answer, and asking again gets the same one.
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    firstFailedAt.delete(id);
    logger.error(
      { ...summary(copy), status },
      'the CRM inbox refused its copy of a delivery; the copy is dropped and the delivery goes ahead',
    );
    return true;
  }

  failingSince ??= now;
  const firstFailed = firstFailedAt.get(id) ?? now;
  const nothingGetsThrough = now - failingSince >= GIVE_UP_AFTER_MS;
  if (nothingGetsThrough || now - firstFailed >= GIVE_UP_AFTER_MS) {
    firstFailedAt.delete(id);
    logger.error(
      { ...summary(copy), status, failure, failingForMs: now - (nothingGetsThrough ? failingSince : firstFailed) },
      nothingGetsThrough
        ? 'the CRM inbox has taken nothing for too long; its copy is dropped so the bot keeps working'
        : 'the CRM inbox keeps failing on this one delivery; its copy is dropped so the bot keeps working',
    );
    return true;
  }
  if (!firstFailedAt.has(id)) {
    if (firstFailedAt.size >= MAX_FAILING_COPIES) {
      // The oldest goes: a Map keeps the order its entries were added in.
      const oldest = firstFailedAt.keys().next().value;
      if (oldest !== undefined) firstFailedAt.delete(oldest);
    }
    firstFailedAt.set(id, now);
  }
  logger.warn(
    { ...summary(copy), status, failure },
    'could not hand the CRM inbox its copy; answering Meta 503 so it retries',
  );
  return false;
}

/**
 * Keeps asking for the list while nothing is arriving, so the CRM goes on
 * showing its numbers as receiving. Returns the function that stops it.
 */
export function startInboxRelay(): () => void {
  const timer = setInterval(() => {
    void refreshInboxLines().catch((err) =>
      logger.warn(
        { err: err instanceof Error ? `${err.name}: ${err.message}` : 'unknown' },
        'could not refresh the CRM inbox lines',
      ),
    );
  }, INBOX_LINES_REFRESH_MS);
  timer.unref();
  return () => clearInterval(timer);
}
