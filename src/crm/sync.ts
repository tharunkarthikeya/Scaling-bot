/**
 * Handing a finished registration to the CRM.
 *
 * Runs as a queue job, after the candidate has confirmed and been told they are
 * registered — never during the conversation. The two are deliberately
 * decoupled: registration succeeds when the candidate finishes answering, and
 * whether the CRM is reachable at that moment is not their problem. A record
 * that has not synced yet is a delivery still in flight, not a lost candidate.
 *
 * Three outcomes, and the third is the interesting one:
 *
 *   synced     the CRM has it, and told us its id for them
 *   failed     attempts exhausted; the record is intact and an operator picks
 *              it up. Nothing is discarded, ever.
 *   needs_cv   the CRM's policy requires a CV this candidate did not send.
 *              Retrying is pointless — the request is not wrong, the candidate
 *              is incomplete — so the CV step is reopened and the same
 *              submission goes out again once the file arrives, under the same
 *              idempotency key.
 */

import { ObjectId } from 'mongodb';
import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  documentsFor,
  findConversation,
  recordsFor,
  type CandidateDoc,
} from '../db/models.js';
import { readFile } from '../storage/index.js';
import { externalCandidateDeliveryBlocked } from '../conversation/eligibility.js';
import {
  CrmError,
  createCandidate,
  crmConfigured,
  uploadIdentityFile,
  uploadResume,
  type CrmCandidateResponse,
} from './client.js';
import { toCrmPayload } from './mapping.js';
import { identityUploadsFor, snapshotFor, type IdentityUpload } from './snapshot.js';

/**
 * What one scheduled sync should actually do.
 *
 * Three answers, and the third is the one that used to be missing:
 *
 *   update             send what is on the record now. A registration still
 *                      being answered, *or* one that finished and has changed
 *                      since — a passport that was promised and arrived a week
 *                      later, an answer corrected.
 *   handover           the real submission at the end of registration. Its
 *                      outcome is what `crmSync.status` records.
 *   already_delivered  a duplicate job for a handover that has happened and a
 *                      record that has not moved since.
 *
 * The case that was silently dropped: a document arriving after the candidate
 * was told they were registered. It scheduled a sync, the sync saw a finished
 * registration and stopped treating it as a partial, then saw `synced` and
 * returned — so the CRM never learned about the document, and never would.
 *
 * A post-handover update is safe now in a way it was not before, and for a
 * reason on the other side of the wire: the CRM refreshes an existing candidate
 * on a repeated key instead of returning early. `registrationStateOf` is
 * derived from the stage, so an update after completion correctly reports
 * `complete: true` — it cannot tell the CRM the conversation is still open.
 *
 * Exported for the smoke checks: this is a decision about three fields and it
 * should be testable without a database, a queue or a conversation.
 */
export function syncModeFor(
  candidate: CandidateDoc,
  requestedPartial: boolean,
): 'update' | 'handover' | 'already_delivered' {
  const finished = candidate.stage === 'REGISTRATION_COMPLETED';
  const handedOver = candidate.crmSync?.status === 'synced';

  if (requestedPartial) {
    // A partial scheduled while the candidate was still answering, whose debounce
    // ran out after they finished. It is not an update, it is the handover
    // arriving early — and delivering it as an update would leave the handover
    // unrecorded and the candidate permanently `pending`.
    if (finished && !handedOver) return 'handover';
    return 'update';
  }

  return handedOver ? 'already_delivered' : 'handover';
}

/**
 * Submits one candidate.
 *
 * Idempotent by construction: the payload carries a key derived from the
 * candidate's WhatsApp id, so every retry — this minute or next week, after a
 * crash or a redeploy — is recognised by the CRM as the same submission and
 * returns the same candidate rather than creating another.
 */
export async function syncCandidateToCrm(payload: {
  waId: string;
  partial?: boolean;
  cvOnly?: boolean;
}): Promise<void> {
  const { waId } = payload;

  if (!crmConfigured()) {
    // Nothing to sync to. Left `pending` rather than `failed`, because no
    // attempt was made and none failed — wiring up a CRM later should find
    // these waiting, not written off.
    logger.debug({ waId }, 'crm not configured; candidate left pending');
    return;
  }

  const candidate = await findConversation(waId);
  if (!candidate) {
    logger.warn({ waId }, 'crm sync for an unknown conversation');
    return;
  }

  if (externalCandidateDeliveryBlocked(candidate)) {
    logger.info({ waId }, 'crm sync skipped: nationality ineligible or still being checked');
    return;
  }

  if (payload.cvOnly) {
    await syncCvOnly(candidate);
    return;
  }

  const mode = syncModeFor(candidate, !!payload.partial);

  if (mode === 'update') {
    await syncPartial(candidate);
    return;
  }

  // Already delivered and nothing new to say. A duplicate job, or a retry that
  // raced the success.
  if (mode === 'already_delivered') {
    logger.debug({ waId, crmId: candidate.crmSync?.candidateId }, 'already synced');
    return;
  }

  const attempts = (candidate.crmSync?.attempts ?? 0) + 1;
  const body = toCrmPayload(candidate, await snapshotFor(candidate));

  // Read once, before anything is sent. Both paths below may need it, and a
  // file read is not worth doing twice inside a retry.
  const cv = await readCv(candidate);

  try {
    let result: CrmCandidateResponse;
    let sentWithSubmission = false;
    try {
      result = await createCandidate(body);
    } catch (err) {
      // "You owe me a CV" — and we are holding one.
      //
      // This is the §12 recovery in its short form. The CRM's policy disagreed
      // with our cached answer, but the candidate did send a CV, so nothing has
      // to be asked of them: the same submission goes again under the same
      // idempotency key with the file inside it. Reopening the CV step here
      // would ask someone to upload a document they already uploaded, which
      // looks exactly like the bot having lost it.
      if (err instanceof CrmError && err.needsCv && cv) {
        logger.info(
          { waId },
          'crm requires a cv we already hold; resubmitting with the file attached',
        );
        result = await createCandidate({
          ...body,
          resume: {
            filename: cv.filename,
            mime_type: cv.mimeType,
            content_base64: cv.buffer.toString('base64'),
          },
        });
        sentWithSubmission = true;
      } else {
        throw err;
      }
    }

    // The CV, where there is one and it did not already travel with the
    // submission. After creation because the CRM assigns the id the file is
    // filed against — and the bytes go over, never a path into our own storage,
    // which the CRM has no way to read.
    const cvDelivery: CvDelivery | undefined = !cv
      ? undefined
      : sentWithSubmission
        ? { status: 'delivered', sha256: cv.sha256, attempts: 1, lastAttemptAt: new Date() }
        : await uploadCv(candidate, result.candidate_id, cv);

    // And the Aadhaar and passport scans, for the records the submission above
    // just created or refreshed.
    const identity = await sendIdentityFiles(candidate, result.candidate_id);

    await setSync(candidate, {
      ...candidate.crmSync,
      status: 'synced',
      candidateId: result.candidate_id,
      candidateCode: result.candidate_code ?? candidate.crmSync?.candidateCode,
      attempts,
      lastAttemptAt: new Date(),
      syncedAt: new Date(),
      lastError: undefined,
      // Only a file that actually landed. Recording the digest of an upload
      // that failed told every later sync the CRM already had it, so that CV
      // was never offered again.
      resumeSha256:
        cvDelivery?.status === 'delivered' ? cv!.sha256 : candidate.crmSync?.resumeSha256,
      ...(cvDelivery ? { cv: cvDelivery } : {}),
      // Merged rather than replaced: what landed this time joins what landed
      // before it, and a scan that failed today keeps its slot empty so the
      // next sync offers it again.
      identitySha256: { ...(candidate.crmSync?.identitySha256 ?? {}), ...identity },
    });

    logger.info(
      {
        waId,
        crmId: result.candidate_id,
        created: result.created,
        cvRequired: result.cv_required,
        // Worth seeing in the log: it means our cached policy has drifted from
        // the CRM's, and every candidate after this one will drift the same way
        // until the cache refreshes.
        policyOverrode: result.policy_overrode_claim ?? false,
      },
      'candidate synced to crm',
    );
    await exportAfterHandover(waId);
    return;
  } catch (err) {
    const crmErr = err instanceof CrmError ? err : undefined;

    // The CRM wants a CV. The submission is correct and the candidate is not
    // complete, so this is not a retry — it is a question to ask.
    if (crmErr?.needsCv) {
      await setSync(candidate, {
        ...candidate.crmSync,
        status: 'needs_cv',
        attempts,
        lastAttemptAt: new Date(),
        lastError: crmErr.message,
      });
      await exportAfterHandover(waId);
      // They did send one and we could not open it. Asking again would be a
      // message about our own fault, possibly weeks after they wrote to us.
      if (candidate.documents?.cv?.documentId && !cv) {
        logger.error({ waId }, 'crm requires a cv and the one we hold could not be read');
        return;
      }
      logger.warn(
        { waId, detail: crmErr.message },
        'crm policy requires a CV this candidate has not sent; reopening the CV step',
      );
      const { reopenCvForCrm } = await import('../conversation/engine.js');
      await reopenCvForCrm(candidate);
      return;
    }

    const exhausted = !crmErr?.retryable || attempts >= config.CRM_SYNC_MAX_ATTEMPTS;

    await setSync(candidate, {
      ...candidate.crmSync,
      status: exhausted ? 'failed' : 'pending',
      attempts,
      lastAttemptAt: new Date(),
      lastError: crmErr?.message ?? String(err),
    });

    if (exhausted) await exportAfterHandover(waId);

    logger[exhausted ? 'error' : 'warn'](
      { waId, attempts, status: crmErr?.status, detail: crmErr?.message },
      exhausted ? 'crm sync exhausted; candidate retained for an operator' : 'crm sync failed; will retry',
    );

    // Rethrown so the queue applies its own backoff and schedules the retry.
    // The record is already written, so nothing is lost either way.
    if (!exhausted) throw err;
  }
}

/**
 * Files the bot's own copy, now that the CRM has given its answer.
 *
 * `exportToAts` leaves the candidate row alone while a handover is on its way,
 * because a row written then is a second record of the same person. Somebody
 * the CRM turned down still has to be visible to staff, and this is what puts
 * them there.
 */
async function exportAfterHandover(waId: string): Promise<void> {
  try {
    const { queue } = await import('../queue/index.js');
    await queue.enqueue('ats_export', { waId });
  } catch (err) {
    logger.warn({ err, waId }, 'could not queue the ats export after the crm handover');
  }
}

/**
 * Delivers the record as it stands, without claiming to be the handover.
 *
 * Two callers, both from `syncModeFor`: a registration still being answered,
 * and one that finished and has changed since — a document that arrived after
 * the candidate was told they were registered, an answer they corrected.
 *
 * The same endpoint, the same idempotency key, the same candidate — this is not
 * a second record, it is the one the CRM already has, filling in. What makes it
 * safe is that the CRM is told where the conversation actually is:
 * `registration.complete` is derived from the stage, so a mid-registration
 * delivery says `false` — the CV policy is not applied to somebody who has not
 * reached the question that would have produced a CV, and they are not put in
 * front of a recruiter as a finished profile — and a post-completion update
 * says `true`, because by then they are.
 *
 * Three things it deliberately does not do.
 *
 * It **never reopens a step and never fails the candidate.** A partial is a
 * courtesy to the recruiter watching the desk; nothing in the conversation
 * depends on it, and a candidate must not be asked a question because a
 * background delivery to another system did not land. So a failure here is a
 * log line and a note on the record, and the next answer schedules another one.
 *
 * It **never touches `crmSync.status`.** That field means "has this candidate
 * been handed over?", and the answer is still no. Writing `synced` on a partial
 * would take the candidate out of `reconcileCrmSync`'s sight and a registration
 * that never completed would never be delivered.
 *
 * It **does not resend the CV it has already sent.** The bytes are the
 * expensive part of the submission and a partial runs on every answered
 * question. The digest on the record is what decides, so replacing a CV still
 * sends the new one.
 */
async function syncPartial(candidate: CandidateDoc): Promise<void> {
  const { waId } = candidate;

  // §4 — nothing about anybody who has not consented leaves this system, and
  // that is not softened by the destination being our own CRM.
  if (!candidate.consent?.given) {
    logger.debug({ waId }, 'partial crm sync skipped: no consent on record');
    return;
  }

  // A business contact is not a candidate (§2), and somebody reading back an
  // application is not a record at all.
  //
  // A staff enquiry is neither, and it does sync. They gave a name, a
  // destination and a job precisely so that the person calling them back would
  // have them, and the CRM is where that person works — a record that reached
  // only the ATS was a record nobody could be assigned. It goes through this
  // path rather than the finished-registration one because that is exactly what
  // it is: a record that is complete for its own purpose and will never carry
  // `complete: true`. `registrationStateOf` marks it `enquiry: 'staff'`.
  if (candidate.enquiry === 'b2b' || candidate.enquiry === 'track') {
    logger.debug({ waId, enquiry: candidate.enquiry }, 'partial crm sync skipped: not a candidate');
    return;
  }

  // Somebody who has answered nothing yet. The CRM would get a record with a
  // phone number on it and nothing else, which is not a candidate, it is a
  // missed call — and it would be allocated to a recruiter as though it were.
  if (!worthSending(candidate)) {
    logger.debug({ waId }, 'partial crm sync skipped: nothing answered yet');
    return;
  }

  const body = toCrmPayload(candidate, await snapshotFor(candidate));

  try {
    const result = await createCandidate(body);

    // The CV, once. `uploadResume` needs an id, which is why this is after the
    // submission rather than inside it — and a partial never sends the file
    // inline, because the inline path exists for the CV policy and a partial is
    // not held to it.
    const cv = await readCv(candidate);
    const cvDelivery =
      cv && cv.sha256 !== candidate.crmSync?.resumeSha256
        ? await uploadCv(candidate, result.candidate_id, cv)
        : undefined;
    const sent = cvDelivery?.status === 'delivered';

    // The identity scans, on the same terms as the CV: once each, and only
    // once the record they attach to exists. A candidate who sends their
    // passport on Friday reaches the record created on Tuesday through here.
    const identity = await sendIdentityFiles(candidate, result.candidate_id);

    await setSync(candidate, {
      ...(candidate.crmSync ?? { status: 'pending', attempts: 0 }),
      candidateId: result.candidate_id,
      candidateCode: result.candidate_code ?? candidate.crmSync?.candidateCode,
      partialSyncedAt: new Date(),
      partialError: undefined,
      ...(sent ? { resumeSha256: cv!.sha256 } : {}),
      ...(cvDelivery ? { cv: cvDelivery } : {}),
      ...(Object.keys(identity).length
        ? { identitySha256: { ...(candidate.crmSync?.identitySha256 ?? {}), ...identity } }
        : {}),
    });

    logger.info(
      {
        waId,
        crmId: result.candidate_id,
        stage: candidate.stage,
        cv: sent,
        identity: Object.keys(identity).length,
      },
      candidate.stage === 'REGISTRATION_COMPLETED'
        ? 'a change after registration delivered to the crm'
        : 'registration in progress delivered to the crm',
    );
  } catch (err) {
    const detail = err instanceof CrmError ? err.message : String(err);

    await setSync(candidate, {
      ...(candidate.crmSync ?? { status: 'pending', attempts: 0 }),
      partialError: detail,
    });

    // Warn, and stop. The next answer schedules another delivery carrying
    // everything this one was carrying, so retrying here would only race it.
    logger.warn(
      { waId, detail, status: err instanceof CrmError ? err.status : undefined },
      'partial crm sync failed; the next answer will carry it',
    );
  }
}

/**
 * Whether there is enough on the record for the CRM to be worth telling.
 *
 * Consent alone is not enough: it is given before a single question is asked,
 * so syncing on it would file every "hi" as a candidate. One answer is, because
 * one answer is a person who started registering — and someone who starts and
 * stops is exactly the candidate a recruiter wants to see.
 */
function worthSending(candidate: CandidateDoc): boolean {
  const p = candidate.profile ?? {};
  if (typeof p.fullName === 'string' && p.fullName.trim()) return true;

  // A CV or any other document is an answer, and often the first one — a
  // candidate who sends their CV before anything else has told us a great deal.
  const documents = Object.values(candidate.documents ?? {});
  if (documents.some((slot) => slot?.documentId)) return true;

  // Anything the flow has recorded, other than the bookkeeping it writes for
  // itself. Without this exclusion the language question alone would count.
  const BOOKKEEPING = new Set([
    'lookingForOverseasJob',
    'tradePacks',
    'tradeQuestions',
    'tradeQuestionsFor',
    'jobLevel',
    'jobLevelFor',
    'cvRequired',
    'cvPolicyVersion',
    'identityFlagged',
    'aadhaarFieldsRead',
    'passportExpiryNotifiedFor',
  ]);

  return Object.entries(p).some(([key, value]) => {
    if (BOOKKEEPING.has(key)) return false;
    if (value === undefined || value === null || value === '') return false;
    return !Array.isArray(value) || value.length > 0;
  });
}

/** A CV read off our own disk, ready to go over the wire as bytes. */
interface CvFile {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  /** The upload's digest, so a file already handed over is not handed over twice. */
  sha256?: string;
}

/**
 * The candidate's CV, if they sent us one and we can still read it.
 *
 * Returns undefined rather than throwing when there is no file, and also when
 * there is one we cannot open: a missing byte on our side must not hold up a
 * profile the CRM can use. Whether that absence then matters is the CRM's
 * decision, not ours — it will refuse the submission if its policy requires a
 * CV, and that refusal is handled where it lands.
 */
export async function readCv(candidate: CandidateDoc): Promise<CvFile | undefined> {
  const slot = candidate.documents?.cv;
  if (!slot?.documentId) return undefined;

  try {
    const record = await documentsFor(candidate.waId, 'cv');
    const upload = record?.cv?.uploads?.find((u) => u.uploadId.equals(slot.documentId as ObjectId));
    if (!upload) return undefined;

    return {
      buffer: await readFile(upload.storageKey),
      filename: upload.originalFilename ?? 'cv.pdf',
      mimeType: upload.mimeType,
      sha256: upload.sha256,
    };
  } catch (err) {
    logger.error(
      { err, waId: candidate.waId },
      'the candidate’s cv could not be read; submitting without it',
    );
    return undefined;
  }
}

type CvDelivery = NonNullable<NonNullable<CandidateDoc['crmSync']>['cv']>;

/**
 * Hands a CV to a candidate the CRM already has, and says how that went.
 *
 * Never throws. A candidate who reached the CRM without their file attached is
 * a far better outcome than one who did not reach it at all, so a failure here
 * never fails the sync — but it is recorded rather than only logged: the
 * returned delivery goes onto `crmSync.cv`, and a `pending` one is what
 * `reconcileCrmSync` comes back for.
 *
 * A 409 is the ordinary case rather than a fault: the CRM keeps the résumé it
 * already holds, because a recruiter may have read it and formed a view, and
 * swapping the document under that view is not a refresh. That is the file
 * being *there*, so it counts as delivered.
 */
async function uploadCv(
  candidate: CandidateDoc,
  crmCandidateId: string,
  cv: CvFile,
): Promise<CvDelivery> {
  const attempts = nextCvAttempt(candidate, cv.sha256);
  try {
    await uploadResume({
      candidateId: crmCandidateId,
      buffer: cv.buffer,
      filename: cv.filename,
      mimeType: cv.mimeType,
    });
    logger.info({ waId: candidate.waId, crmId: crmCandidateId }, 'cv uploaded to crm');
    return { status: 'delivered', sha256: cv.sha256, attempts, lastAttemptAt: new Date() };
  } catch (err) {
    const crmErr = err instanceof CrmError ? err : undefined;
    if (crmErr?.status === 409) {
      logger.info(
        { waId: candidate.waId, crmId: crmCandidateId, code: crmErr.code },
        'the crm already holds a cv for this candidate; keeping theirs',
      );
      return { status: 'delivered', sha256: cv.sha256, attempts, lastAttemptAt: new Date() };
    }

    // Only transport and server errors are worth another go. A file the CRM
    // refused outright — an unsupported type, a candidate it no longer has —
    // would be refused identically next time.
    const retryable = crmErr ? crmErr.retryable : true;
    const status = retryable && attempts < config.CRM_SYNC_MAX_ATTEMPTS ? 'pending' : 'rejected';
    logger.error(
      { err, waId: candidate.waId, crmId: crmCandidateId, attempts, status: crmErr?.status },
      status === 'pending'
        ? 'cv upload to crm failed; it will be retried'
        : 'cv upload to crm refused; the candidate is synced without it',
    );
    return {
      status,
      sha256: cv.sha256,
      attempts,
      lastAttemptAt: new Date(),
      lastError: crmErr?.message ?? String(err),
    };
  }
}

/** Which attempt this is at delivering the file with this digest. */
function nextCvAttempt(candidate: CandidateDoc, sha256: string | undefined): number {
  const prior = candidate.crmSync?.cv;
  return prior?.status === 'pending' && prior.sha256 === sha256 ? prior.attempts + 1 : 1;
}

/**
 * The sweep's retry: the CV alone, for a candidate already handed over.
 *
 * Reached for a CV that failed earlier and for a synced candidate whose CV was
 * never confirmed at all — which covers everyone handed over before delivery
 * was tracked, including those whose failed upload was recorded as sent. For a
 * candidate whose CV did land, the CRM answers 409 and the record is simply
 * marked delivered; nothing is replaced.
 *
 * Deliberately ignores `resumeSha256`: on exactly the records this exists to
 * repair, that digest claims a delivery that never happened.
 */
async function syncCvOnly(candidate: CandidateDoc): Promise<void> {
  const crmId = candidate.crmSync?.candidateId;
  if (!candidate.crmSync || !crmId) return;
  if (!candidate.documents?.cv?.documentId) return;
  // A second job queued by an earlier sweep, after the first settled it.
  if (candidate.crmSync.cv && candidate.crmSync.cv.status !== 'pending') return;

  const cv = await readCv(candidate);
  let delivery: CvDelivery;
  if (cv) {
    delivery = await uploadCv(candidate, crmId, cv);
  } else {
    // Our own storage could not produce it. Possibly a blip, so it is retried
    // like any other failure rather than written off on the first go.
    const attempts = nextCvAttempt(candidate, undefined);
    delivery = {
      status: attempts < config.CRM_SYNC_MAX_ATTEMPTS ? 'pending' : 'rejected',
      attempts,
      lastAttemptAt: new Date(),
      lastError: 'the cv could not be read from bot storage',
    };
  }

  await setSync(candidate, {
    ...candidate.crmSync!,
    ...(delivery.status === 'delivered' && cv ? { resumeSha256: cv.sha256 } : {}),
    cv: delivery,
  });
}

/**
 * Hands over every identity scan the CRM does not already hold.
 *
 * Returns the digests that landed, to be merged into `crmSync.identitySha256`.
 * An empty object means there was nothing new — which is the normal answer,
 * because a partial sync runs on every answered question and the documents
 * arrive once.
 *
 * Runs after the submission and never before it: the record each file attaches
 * to is created by the submission, so uploading first would be a 404 every
 * time. Nothing here throws — a scan the CRM refused must not fail a
 * registration that has already landed, and the next sync offers it again.
 */
async function sendIdentityFiles(
  candidate: CandidateDoc,
  crmCandidateId: string,
): Promise<Record<string, string>> {
  const already = candidate.crmSync?.identitySha256 ?? {};
  const uploads = await identityUploadsFor(candidate);
  const outstanding = uploads.filter((upload) => already[upload.recordId] !== upload.sha256);
  if (!outstanding.length) return {};

  const delivered: Record<string, string> = {};
  for (const upload of outstanding) {
    if (await sendIdentityFile(candidate, crmCandidateId, upload)) {
      delivered[upload.recordId] = upload.sha256;
    }
  }
  return delivered;
}

/** One scan. True when the CRM has it afterwards. */
async function sendIdentityFile(
  candidate: CandidateDoc,
  crmCandidateId: string,
  upload: IdentityUpload,
): Promise<boolean> {
  let buffer: Buffer;
  try {
    buffer = await readFile(upload.storageKey);
  } catch (err) {
    // A missing byte on our side. Worth an error line and nothing more: the
    // record describing the document has already reached the CRM, and the
    // profile is not worth less for the scan being unreadable here.
    logger.error(
      { err, waId: candidate.waId, recordId: upload.recordId },
      'an identity document could not be read from storage; syncing without the file',
    );
    return false;
  }

  try {
    await uploadIdentityFile({
      candidateId: crmCandidateId,
      documentType: upload.documentType,
      recordId: upload.recordId,
      buffer,
      filename: upload.filename,
      mimeType: upload.mimeType,
    });
    logger.info(
      {
        waId: candidate.waId,
        crmId: crmCandidateId,
        documentType: upload.documentType,
        recordId: upload.recordId,
      },
      'identity document uploaded to crm',
    );
    return true;
  } catch (err) {
    // A 404 is the record not being there yet — the submission that describes
    // it has not landed, or landed after this. Not delivered, not an error to
    // shout about: the next sync sends both again, in order.
    const missing = err instanceof CrmError && err.status === 404;
    logger[missing ? 'info' : 'error'](
      {
        err,
        waId: candidate.waId,
        crmId: crmCandidateId,
        documentType: upload.documentType,
        recordId: upload.recordId,
      },
      missing
        ? 'the crm has no identity record for this document yet; it will go with the next sync'
        : 'identity document upload to crm failed; the candidate is synced without it',
    );
    return false;
  }
}

async function setSync(
  candidate: CandidateDoc,
  sync: NonNullable<CandidateDoc['crmSync']>,
): Promise<void> {
  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidate._id },
    { $set: { crmSync: sync, updatedAt: new Date() } },
  );
  candidate.crmSync = sync;
}

/**
 * Re-queues candidates whose delivery is still outstanding.
 *
 * The queue's own retries cover a failing call; this covers the cases it cannot
 * see — a job lost to a restart, a candidate registered while the CRM was
 * unconfigured, a `needs_cv` that has since been resolved. Nothing here is
 * discarded on age: an undelivered candidate stays undelivered until someone
 * delivers them.
 */
export async function reconcileCrmSync(): Promise<number> {
  if (!crmConfigured()) return 0;

  const { queue } = await import('../queue/index.js');
  const stale = new Date(Date.now() - config.INGESTION_STALE_AFTER_MS);

  const pending = await recordsFor(undefined)
    .find({
      stage: 'REGISTRATION_COMPLETED',
      $or: [
        { crmSync: { $exists: false } },
        { 'crmSync.status': 'pending', 'crmSync.lastAttemptAt': { $lt: stale } },
        // Pending and never attempted at all.
        //
        // `completeRegistration` writes `{status: 'pending', attempts: 0}` the
        // moment it queues the handover, so a job lost between the queue and a
        // worker leaves a record that satisfies neither clause above: `crmSync`
        // exists, and `lastAttemptAt` is absent rather than old — and a `$lt`
        // never matches a missing field. That candidate was invisible to the
        // one sweep whose entire job is to find them.
        //
        // Gated on the registration having finished a while ago, so a handover
        // still legitimately in flight is not chased a second time.
        {
          'crmSync.status': 'pending',
          'crmSync.lastAttemptAt': { $exists: false },
          completedAt: { $lt: stale },
        },
      ],
    })
    .limit(50)
    .toArray();

  // Handed over, holding a CV, and the CRM's copy of it not confirmed: either
  // never checked (everyone synced before `crmSync.cv` existed — which is how
  // the CVs lost before this fix are backfilled), or a failed upload due
  // another go. Fifty a sweep, so a backfill trickles rather than floods.
  const cvOutstanding = await recordsFor(undefined)
    .find({
      stage: 'REGISTRATION_COMPLETED',
      'crmSync.status': 'synced',
      'documents.cv.documentId': { $exists: true, $ne: null },
      $or: [
        { 'crmSync.cv': { $exists: false } },
        {
          'crmSync.cv.status': 'pending',
          'crmSync.cv.lastAttemptAt': { $lt: stale },
        },
      ],
    })
    .project<{ waId: string }>({ waId: 1 })
    .limit(50)
    .toArray();

  for (const candidate of pending) {
    await queue.enqueue('crm_sync', { waId: candidate.waId });
  }
  for (const candidate of cvOutstanding) {
    await queue.enqueue('crm_sync', { waId: candidate.waId, cvOnly: true });
  }

  if (pending.length || cvOutstanding.length) {
    logger.info(
      { count: pending.length, cvs: cvOutstanding.length },
      'requeued candidates for crm sync',
    );
  }
  return pending.length + cvOutstanding.length;
}
