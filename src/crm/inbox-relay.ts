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
 *  WHAT THE BOT ITSELF SAYS
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Meta tells an app what became of a message it sent through the API (sent,
 * delivered, read) and never what the message was: `smb_message_echoes` is for
 * what somebody typed in the WhatsApp Business app. Copying the webhooks alone
 * therefore showed the inbox one half of every chat the bot holds, the other
 * person's.
 *
 * So each message Meta accepts from the bot on one of the inbox's numbers is
 * handed over as well (`copySentForInbox`): the request as it was made, under
 * WhatsApp's id for it, in the same envelope and to the same address as the
 * copies above, as a change the bot names `bot_message_echoes`. The request is
 * the only place the content exists. The delivery reports Meta sends later
 * find the message by that id.
 *
 * These are sent after the fact and beside the bot's work, never in its way:
 * the send has already happened, nothing waits on the hand-off and nothing
 * fails because of it. What could not be handed over waits in memory and is
 * tried again for `GIVE_UP_AFTER_MS`; a restart loses what was still waiting.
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
import { careIndiaIds } from '../whatsapp/route.js';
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
/** Whether the CRM has ever answered. Until it has, `lines` says nothing about any number. */
let linesKnown = false;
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
  linesKnown = false;
  askedAt = 0;
  refreshInFlight = undefined;
  failingSince = undefined;
  firstFailedAt.clear();
  sentWaiting.length = 0;
  sentFailures = 0;
  sentLetGoForRoom = 0;
  if (sentRetry) clearTimeout(sentRetry);
  sentRetry = undefined;
}

/** Ask the CRM which numbers its inbox reads. Throws when it cannot say; the old list stays. */
export async function refreshInboxLines(): Promise<InboxLines> {
  if (!crmConfigured()) {
    lines = NONE;
    linesKnown = true;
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
    linesKnown = true;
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

/* ───────────────────────────────────────────────────────────────────────────
 *  What the bot itself says
 * ─────────────────────────────────────────────────────────────────────────── */

/** The change the bot's own messages travel as. The bot's name: Meta has none for them. */
export const BOT_ECHOES_FIELD = 'bot_message_echoes';
/**
 * Meta puts the id of the WhatsApp account here. The bot does not hold that for
 * every line it sends from, and the CRM files these by the number alone.
 */
const BOT_ENTRY_ID = '0';
/** Messages in one hand-off. A job order broadcast is hundreds within seconds. */
export const MAX_SENT_PER_COPY = 25;
/** How many may wait while the CRM takes nothing. Past it the oldest go: a bound on memory. */
export const MAX_SENT_WAITING = 2_000;
/** The pause before a failed hand-off is tried again: doubling from the first, up to the second. */
const SENT_RETRY_MS = 1_000;
const SENT_RETRY_MAX_MS = 30_000;

interface SentMessage {
  /** The number it left from: Meta's phone number id. */
  line: string;
  echo: AnyRecord;
  /** When Meta accepted it, on this bot's clock. */
  at: number;
}

/** Sent, and not yet handed to the CRM. In the order Meta accepted them. */
const sentWaiting: SentMessage[] = [];
/** True from the moment a hand-off starts until the moment it finds nothing left to do. */
let sentFlushing = false;
let sentFlush: Promise<boolean> = Promise.resolve(true);
/** The wait before the next try, while hand-offs are failing. */
let sentRetry: ReturnType<typeof setTimeout> | undefined;
/** How many hand-offs in a row have failed. */
let sentFailures = 0;
/** How many were let go to make room since the last report of it. */
let sentLetGoForRoom = 0;

const describe = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : 'unknown');

/**
 * One message as the inbox is told of it: WhatsApp's id, who it went to, when,
 * and the content exactly as Meta was asked to send it. Null for anything that
 * is not a message Meta accepted.
 */
function sentEcho(request: unknown, response: unknown, at: number): AnyRecord | null {
  const asked = request as AnyRecord | null;
  const type = asked?.type;
  // A read receipt goes to the same address, and has neither.
  if (typeof type !== 'string' || !type || asked?.to === undefined || asked?.to === null) return null;

  const answer = response as AnyRecord | null;
  const wamid = answer?.messages?.[0]?.id;
  if (typeof wamid !== 'string' || !wamid) return null;

  // Meta answers with the WhatsApp id the number resolved to, which is what
  // its webhooks call this person from then on. What was asked for is second best.
  const to = String(answer?.contacts?.[0]?.wa_id ?? asked.to).replace(/\D/g, '');
  if (!to) return null;

  return {
    id: wamid,
    to,
    timestamp: String(Math.floor(at / 1000)),
    type,
    ...(asked[type] !== undefined ? { [type]: asked[type] } : {}),
    ...(asked.context !== undefined ? { context: asked.context } : {}),
  };
}

/**
 * Notes a message Meta has just accepted from the bot, for the CRM's inbox.
 *
 * `line` is the number it left from, `request` what Meta was asked to send and
 * `response` its answer. Returns at once and never throws: the send is done,
 * and neither the next one nor this one's caller may hear anything of the
 * inbox. Which numbers the inbox reads is decided when the copy is handed
 * over, so a process that only sends (a worker) asks the CRM for itself.
 *
 * `at` is the clock the message is timed by; tests move it.
 */
export function copySentForInbox(line: string, request: unknown, response: unknown, at: number = Date.now()): void {
  try {
    if (!crmConfigured()) return;
    const echo = sentEcho(request, response, at);
    if (!echo) return;
    if (sentWaiting.length >= MAX_SENT_WAITING) {
      // Only while hand-offs are failing, and the next failure reports it.
      sentWaiting.shift();
      sentLetGoForRoom++;
    }
    sentWaiting.push({ line: String(line), echo, at });
    // While hand-offs are failing, the wait already set decides when the next one is.
    if (!sentFlushing && !sentRetry) void flushSentForInbox();
  } catch (err) {
    logger.warn({ err: describe(err) }, 'could not note a sent message for the CRM inbox');
  }
}

/**
 * Hands over what is waiting, now. Resolves true when nothing is left waiting,
 * false when the CRM did not take it and it will be tried again. Never rejects.
 *
 * Called for every sent message, by the retry, and before the process stops.
 * `now` is the clock a message's age is measured on; tests move it.
 */
export function flushSentForInbox(now?: number): Promise<boolean> {
  if (sentFlushing) return sentFlush;
  if (sentRetry) clearTimeout(sentRetry);
  sentRetry = undefined;
  // Set here and cleared by `handOverSent` in the same step as it finds nothing
  // left, so a message noted in between is never left without a hand-off.
  sentFlushing = true;
  sentFlush = handOverSent(now);
  return sentFlush;
}

function forgetSent(batch: readonly SentMessage[]): void {
  // By identity, not by position: the list may have lost its oldest meanwhile.
  const gone = new Set(batch);
  let kept = 0;
  for (const message of sentWaiting) if (!gone.has(message)) sentWaiting[kept++] = message;
  sentWaiting.length = kept;
}

function sentEnvelope(messages: readonly SentMessage[]): AnyRecord {
  const byLine = new Map<string, AnyRecord[]>();
  for (const { line, echo } of messages) {
    const echoes = byLine.get(line);
    if (echoes) echoes.push(echo);
    else byLine.set(line, [echo]);
  }
  return {
    object: 'whatsapp_business_account',
    entry: [{
      id: BOT_ENTRY_ID,
      changes: [...byLine].map(([line, echoes]) => ({
        field: BOT_ECHOES_FIELD,
        value: { messaging_product: 'whatsapp', metadata: { phone_number_id: line }, message_echoes: echoes },
      })),
    }],
  };
}

/** A hand-off did not get through: let go of what has waited too long, and try the rest later. */
function retrySentLater(now: number, why: { status?: number; failure?: string }): false {
  const waiting = sentWaiting.length;
  let kept = 0;
  for (const message of sentWaiting) if (now - message.at < GIVE_UP_AFTER_MS) sentWaiting[kept++] = message;
  sentWaiting.length = kept;
  if (kept < waiting || sentLetGoForRoom) {
    logger.error(
      { ...why, letGoForAge: waiting - kept, letGoForRoom: sentLetGoForRoom, waiting: kept },
      'the CRM inbox has not taken what the bot sent for too long; the oldest messages are let go',
    );
    sentLetGoForRoom = 0;
  }

  sentFailures++;
  if (!sentWaiting.length) return false;
  if (sentFailures === 1) {
    logger.warn({ ...why, waiting: kept }, 'could not hand the CRM inbox what the bot sent; trying again');
  }
  const wait = Math.min(SENT_RETRY_MS * 2 ** Math.min(sentFailures - 1, 10), SENT_RETRY_MAX_MS);
  sentRetry = setTimeout(() => {
    sentRetry = undefined;
    void flushSentForInbox();
  }, wait);
  // Never the reason the process stays up.
  sentRetry.unref();
  return false;
}

async function handOverSent(clock?: number): Promise<boolean> {
  try {
    while (sentWaiting.length) {
      const inbox = await linesForDelivery();
      // Taken after the wait above, so everything a burst sent meanwhile goes together.
      const batch = sentWaiting.slice(0, MAX_SENT_PER_COPY);
      if (!batch.length) break;
      if (!linesKnown) {
        // The CRM has never said which numbers its inbox reads: a bot that
        // started while it was down. Not "none of them", so these wait.
        return retrySentLater(clock ?? Date.now(), { failure: 'the CRM has not said which numbers its inbox reads' });
      }

      // Care India's numbers are never the Adira CRM's, whatever it lists (`whatsapp/route.ts`).
      const careIndia = careIndiaIds().phones;
      const wanted = batch.filter(({ line }) => inbox.supported && inbox.phones.has(line) && !careIndia.has(line));
      if (!wanted.length) {
        forgetSent(batch);
        continue;
      }

      const copy = sentEnvelope(wanted);
      let status: number | undefined;
      let failure: string | undefined;
      try {
        status = await postInboxEvents(Buffer.from(JSON.stringify(copy), 'utf8'), TIMEOUT_MS);
      } catch (err) {
        failure = describe(err);
      }

      if (status !== undefined && status >= 200 && status < 300) {
        forgetSent(batch);
        if (sentFailures) {
          logger.info(
            { ...summary(copy), afterFailures: sentFailures },
            'the CRM inbox is taking what the bot sends again',
          );
          sentFailures = 0;
        }
        logger.debug({ ...summary(copy), messages: wanted.length }, 'sent messages copied to the CRM inbox');
        continue;
      }
      // The CRM's answer, and asking again gets the same one.
      if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        forgetSent(batch);
        logger.error(
          { ...summary(copy), messages: wanted.length, status },
          'the CRM inbox refused its copy of what the bot sent; the copy is dropped',
        );
        continue;
      }
      return retrySentLater(clock ?? Date.now(), { status, failure });
    }
    return true;
  } catch (err) {
    // Nothing above is meant to throw. If it does, it must not be the same
    // messages throwing again on every try.
    sentWaiting.splice(0, MAX_SENT_PER_COPY);
    logger.error(
      { err: describe(err) },
      'handing sent messages to the CRM inbox failed unexpectedly; they are dropped',
    );
    return false;
  } finally {
    sentFlushing = false;
  }
}

/**
 * One last hand-off before the process stops, so a restart does not cost the
 * inbox what the last jobs said. Bounded: stopping never waits long on the CRM.
 */
export async function handOverSentBeforeExit(timeoutMs: number = 3_000): Promise<void> {
  if (!sentWaiting.length && !sentFlushing) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    flushSentForInbox(),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (sentRetry) clearTimeout(sentRetry);
  sentRetry = undefined;
  if (sentWaiting.length) {
    logger.warn({ waiting: sentWaiting.length }, 'stopping with sent messages the CRM inbox was not handed');
  }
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
