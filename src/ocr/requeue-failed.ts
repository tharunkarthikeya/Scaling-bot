/**
 * Puts document extractions that failed because Veris could not be reached
 * back in the queue, quietly.
 *
 *   npm run ocr:requeue                          what would be re-queued (nothing is written)
 *   npm run ocr:requeue -- --apply               re-queue it; the running bot does the rest
 *   npm run ocr:requeue:prod -- --since 2026-11-20 --apply     (inside the bot container)
 *
 * Options:
 *   --since <date>   only failures at or after this time (default: seven days ago)
 *   --limit <n>      re-queue at most n uploads, oldest first. Try a few before all
 *   --any-error      also take failures that were not connection problems
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  WHY IT EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * On 2026-11-20 `adiragroups.com` moved to Cloudflare and the import dropped the
 * `veriis` record. Every submission failed `getaddrinfo ENOTFOUND`, ran out of
 * attempts, and took the failure path: the slot was marked `ocr_failed`, the
 * file was acknowledged, and the conversation moved on with nothing read off
 * it. No date of birth, so tracking refused those candidates. No passport
 * number or expiry, so the CRM got an empty identity.
 *
 * Nothing retries a failed extraction by itself. That is right for a file the
 * service read and judged, and wrong for one it never saw.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  THE RULES IT KEEPS
 * ─────────────────────────────────────────────────────────────────────────────
 *
 *   1. ONLY WHAT THE CONNECTION BROKE. A failure is taken only if its error
 *      reads as the service being unreachable (`CONNECTION_FAILURE`), unless
 *      `--any-error` says otherwise. A verdict the service actually returned
 *      stands.
 *   2. ONLY THE UPLOAD THE SLOT HOLDS. A replaced upload's verdict is thrown
 *      away when it lands (`uploadStillCurrent`), so reading it again is a
 *      wasted job.
 *   3. NEVER A RECORD THAT IS GONE. Deleted and not-eligible conversations are
 *      left alone: there is nobody to file a profile for.
 *   4. NEVER INTO THE SAME OUTAGE. `--apply` asks Veris' health endpoint first
 *      and refuses if it does not answer. Re-queuing while it is still
 *      unreachable would just exhaust every attempt again.
 *   5. NOT A WORD TO THE CANDIDATE. Each upload is marked `ocr.backfill`, and
 *      the terminal path files the verdict (slot, profile, CRM sync, identity
 *      checks) without the acknowledgement or the next question. The failure
 *      already did both. Eligibility stops still apply, as on the day.
 *   6. THE BOT DOES THE WORK. This only changes state. The running bot's sweep
 *      submits and polls at its own concurrency, under its own claims, exactly
 *      as for a fresh upload. That is why `VERIS_OCR_ASYNC` must be on.
 *   7. ONLY A FILE THAT IS STILL THERE. A missing file would fail every sweep
 *      tick forever, so it is reported and left as it is.
 *
 * Written to run twice: a second run finds the re-queued uploads no longer
 * failed, and says so.
 */

import type { ObjectId } from 'mongodb';
import { config } from '../config.js';
import { closeDb, connectDb } from '../db/client.js';
import {
  documentStoreFor,
  findConversationById,
  type DocumentUpload,
} from '../db/models.js';
import { DOCUMENTS } from '../conversation/rules.js';
import { readFile } from '../storage/index.js';

/** Errors that mean the request never got an answer: DNS, TCP, TLS, timeouts. */
const CONNECTION_FAILURE =
  /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket hang up|aborted|timed? ?out|did not finish within the job deadline/i;

const DAY_MS = 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Arguments                                                           */
/* ------------------------------------------------------------------ */

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const apply = process.argv.includes('--apply');
const anyError = process.argv.includes('--any-error');

const sinceArg = argValue('--since');
const since = sinceArg ? new Date(sinceArg) : new Date(Date.now() - 7 * DAY_MS);

const limitArg = argValue('--limit');
const limit = limitArg === undefined ? Infinity : Number(limitArg);

/* ------------------------------------------------------------------ */
/* What was found                                                      */
/* ------------------------------------------------------------------ */

interface Found {
  waId: string;
  docType: string;
  upload: DocumentUpload;
  candidateId: ObjectId;
  failedAt: Date;
  error: string;
  /** Undefined when it should be re-queued; otherwise why not. */
  skip?: string;
}

async function veriisAnswers(): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${config.VERIS_OCR_BASE_URL.replace(/\/$/, '')}/v1/health`, {
      headers: { 'X-API-Key': config.VERIS_OCR_API_KEY },
      signal: AbortSignal.timeout(15_000),
    });
    return { ok: res.ok, detail: `HTTP ${res.status}` };
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: cause?.code ? `${detail} (${cause.code})` : detail };
  }
}

async function fileStillStored(storageKey: string): Promise<boolean> {
  try {
    await readFile(storageKey);
    return true;
  } catch {
    return false;
  }
}

/** Every failed upload in the window, each with a verdict on whether to re-queue it. */
async function survey(): Promise<Found[]> {
  const found: Found[] = [];

  for (const docType of DOCUMENTS.map((d) => d.id)) {
    const rows = await documentStoreFor(docType)
      .find(
        {
          [`${docType}.uploads`]: {
            $elemMatch: { 'ocr.status': 'failed', 'ocr.finishedAt': { $gte: since } },
          },
        },
        { projection: { waId: 1, candidateId: 1, [docType]: 1 } },
      )
      .toArray();

    for (const row of rows) {
      const uploads =
        (row as unknown as Record<string, { uploads?: DocumentUpload[] } | undefined>)[docType]
          ?.uploads ?? [];

      for (const upload of uploads) {
        const ocr = upload.ocr;
        if (ocr?.status !== 'failed' || !ocr.finishedAt || ocr.finishedAt < since) continue;

        const item: Found = {
          waId: row.waId,
          docType,
          upload,
          candidateId: row.candidateId,
          failedAt: ocr.finishedAt,
          error: ocr.error ?? '',
        };
        found.push(item);

        if (!anyError && !CONNECTION_FAILURE.test(item.error)) {
          item.skip = 'not a connection failure';
          continue;
        }
        if (upload.supersededAt || upload.refiledTo) {
          item.skip = 'replaced by a later upload';
          continue;
        }

        const conversation = row.candidateId
          ? await findConversationById(row.candidateId)
          : null;
        if (!conversation) {
          item.skip = 'no conversation record';
          continue;
        }
        if (conversation.stage === 'DELETED' || conversation.stage === 'NOT_ELIGIBLE') {
          item.skip = `conversation is ${conversation.stage}`;
          continue;
        }
        const held = conversation.documents?.[docType]?.documentId;
        if (!held || !held.equals(upload.uploadId)) {
          item.skip = 'not the upload the slot holds';
          continue;
        }
        if (!(await fileStillStored(upload.storageKey))) {
          item.skip = 'file missing from storage';
          continue;
        }
      }
    }
  }

  return found.sort((a, b) => a.failedAt.getTime() - b.failedAt.getTime());
}

/**
 * Puts one upload back in the sweep's path, marked quiet.
 *
 * The filter insists the upload is still `failed`, so an upload the live bot
 * has touched since the survey is left to the bot. `attempts` starts again
 * because the old count belongs to the outage. The job id, status URL and
 * timings go, so the next submission starts clean. `previousError` keeps what
 * happened.
 */
async function requeue(item: Found, now: Date): Promise<boolean> {
  const { waId, docType, upload } = item;
  const at = `${docType}.uploads.$[u].ocr`;

  const res = await documentStoreFor(docType).updateOne(
    {
      waId,
      [`${docType}.uploads`]: { $elemMatch: { uploadId: upload.uploadId, 'ocr.status': 'failed' } },
    },
    {
      $set: {
        updatedAt: now,
        [`${docType}.uploads.$[u].updatedAt`]: now,
        [`${at}.status`]: 'queued',
        [`${at}.attempts`]: 0,
        [`${at}.backfill`]: true,
        [`${at}.requeuedAt`]: now,
        [`${at}.nextPollAt`]: now,
        [`${at}.previousError`]: item.error,
      },
      $unset: {
        [`${at}.error`]: '',
        [`${at}.finishedAt`]: '',
        [`${at}.startedAt`]: '',
        [`${at}.needsReview`]: '',
        [`${at}.reviewReasons`]: '',
        [`${at}.claimedAt`]: '',
        [`${at}.jobId`]: '',
        [`${at}.statusUrl`]: '',
        [`${at}.submittedAt`]: '',
      },
    },
    { arrayFilters: [{ 'u.uploadId': upload.uploadId, 'u.ocr.status': 'failed' }] },
  );

  return res.modifiedCount === 1;
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

function stamp(d: Date): string {
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

async function main(): Promise<number> {
  if (Number.isNaN(since.getTime())) {
    console.error(`--since "${sinceArg}" is not a date. Try --since 2026-11-20`);
    return 1;
  }
  if (!(limit > 0)) {
    console.error(`--limit "${limitArg}" must be a positive number`);
    return 1;
  }

  await connectDb();

  const health = await veriisAnswers();
  console.log(`\nVeris at ${config.VERIS_OCR_BASE_URL}: ${health.ok ? 'answering' : 'NOT answering'} (${health.detail})`);
  console.log(`failed extractions since ${stamp(since)} UTC${anyError ? ', any error' : ', connection failures only'}\n`);

  const found = await survey();
  if (!found.length) {
    console.log('nothing failed in that window. Nothing to do.');
    return 0;
  }

  const eligible = found.filter((f) => !f.skip);
  const chosen = eligible.slice(0, limit === Infinity ? eligible.length : limit);
  const chosenSet = new Set(chosen);

  for (const f of found) {
    const action = f.skip
      ? `skip: ${f.skip}`
      : chosenSet.has(f)
        ? apply ? 're-queue' : 'would re-queue'
        : 'over --limit, left for the next run';
    console.log(
      `  ${stamp(f.failedAt)}  ${f.waId.padEnd(13)} ${f.docType.padEnd(12)} ` +
        `${f.upload.uploadId.toHexString()}  ${action}`,
    );
    if (f.skip === 'not a connection failure') console.log(`      error: ${f.error.slice(0, 140)}`);
  }

  console.log(
    `\n${found.length} failed, ${eligible.length} to re-queue, ${found.length - eligible.length} skipped.`,
  );

  if (!apply) {
    console.log(chosen.length ? '\nDry run. Add --apply to re-queue them.' : '');
    return 0;
  }
  if (!chosen.length) return 0;

  if (!health.ok) {
    console.error(
      '\nRefusing to re-queue: Veris is not answering, so every upload would fail again.' +
        '\nFix that first (does the hostname resolve?), then run this again.',
    );
    return 1;
  }
  if (!config.VERIS_OCR_ASYNC) {
    console.error(
      '\nRefusing to re-queue: VERIS_OCR_ASYNC is off, so the bot has no sweep to pick these up.',
    );
    return 1;
  }

  const now = new Date();
  let done = 0;
  let moved = 0;
  for (const item of chosen) {
    if (await requeue(item, now)) done++;
    else moved++;
  }

  console.log(`\nre-queued ${done}.${moved ? ` ${moved} changed underneath us and were left to the bot.` : ''}`);
  console.log(
    'The running bot picks them up on its next sweep. In its logs, look for\n' +
      '"ocr job submitted", then "backfilled extraction filed; the candidate was not messaged".\n' +
      'Run this again without --apply later. Anything still listed failed a second time.',
  );
  return 0;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.error('\nre-queue failed part way; whatever was re-queued stays re-queued.', err);
} finally {
  await closeDb();
}

process.exit(code);
