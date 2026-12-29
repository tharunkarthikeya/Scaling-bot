/**
 * The conversation engine.
 *
 * One inbound message in, one turn out. The engine decides everything that
 * matters — which question comes next, what has been answered, whether a
 * document has actually arrived, when a person takes over. The model decides
 * one thing only: what a sentence meant.
 *
 * The shape of a turn:
 *
 *   1. Load the candidate and note they are still inside the 24-hour window.
 *   2. Take delivery of anything they sent — a file is stored and filed, a voice
 *      note is stored and transcribed where that is possible.
 *   3. Check the commands that work anywhere: UPDATE, DELETE, or route a typed
 *      staff request to the Other menu.
 *   4. Read their reply against the question we actually asked.
 *   5. Record it, with its source and their own wording.
 *   6. Ask the next question, or finish.
 *
 * Step 5 happens before step 6, so a candidate who stops replying has lost
 * nothing (§21), and a message delivered twice cannot ask twice (§1).
 */

import type { ObjectId } from 'mongodb';
import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  addUpload,
  appendTurn,
  supersedeAllUploads,
  b2bEnquiries,
  candidates,
  currentUpload,
  closeOpenSession,
  fileNear,
  refileConversation,
  findConversation,
  findConversationById,
  findTurn,
  findUpload,
  nextCandidateId,
  recordAudit,
  recordsFor,
  uploadsFor,
  CANDIDATE_ID_DIGITS,
  CANDIDATE_ID_PREFIX,
  ENQUIRY_ID_PREFIX,
  nextEnquiryId,
  type ApplicationStatus,
  type CandidateDoc,
  type CandidateStatus,
  type ConversationStage,
  type DocumentStatus,
  type FieldMeta,
  type UploadOcr,
  type MessageDoc,
  type OcrField,
  type StoredJobQuestion,
} from '../db/models.js';
import { fetchJobQuestions } from '../crm/taxonomy.js';
import {
  downloadMedia,
  send,
  sendReengagementTemplate,
  WhatsAppApiError,
  type Outbound,
} from '../whatsapp/client.js';
import { readFile, saveFile } from '../storage/index.js';
import { coalesceKey, queue, withCandidateLock } from '../queue/index.js';
import * as copy from './copy.js';
import {
  DOCUMENT_FALLBACKS,
  sectionFieldsFor,
  sectionStepsFor,
  inferTradeAnswers,
  inferTradePacks,
  activeTradePackIds,
  desiredJobForLevel,
  selectedJobForQuestions,
  MAX_JOB_QUESTIONS,
  nextStep,
  stepById,
  stepsFor,
  stepsInSection,
  wantsSgMy,
  type Answer,
  type FlowStep,
  type Section,
} from './flow.js';
import {
  aadhaarFullyRead,
  aadhaarSlotFor,
  attributeInboundDocument,
  documentNamedOrAsked,
  initialSlots,
  isResolved,
  looksLikeAdvert,
  looksLikeAdvertText,
  withMissingSlots,
} from './checklist.js';
import {
  asksForStatus,
  isSmallTalk,
  mannersOf,
  onlyAgrees,
  saysNo,
  saysNothingToChange,
  saysYes,
} from './courtesy.js';
import { dateFromReply, extractFromCv, normaliseDate, profileFromIdentityDocument } from './cv.js';
import {
  externalCandidateDeliveryBlocked,
  nationalityBlocked,
  nationalityCheckPending,
  nationalityDecision,
} from './eligibility.js';
import { recordOcrJob } from '../ingestion/ledger.js';
import { captureAttachment, ingestionForMessage } from '../ingestion/whatsapp.js';
import {
  detectGlobalCommand,
  interpret,
  resolveLocally,
  type Interpretation,
} from './interpret.js';
import { ModelUnavailableError } from './model.js';
import {
  askedSince,
  isQuiet,
  justShown,
  moreFilesComing,
  overtaken,
  shownSince,
  timesSaid,
  withRemark,
  type Reason,
} from './quiet.js';
import { answerFromFaq } from './faq.js';
import { endStaffPause, staffAreAnswering } from './staff-pause.js';
import { identifyFile, pagesOf, type FileKind, type FilePart } from './filetype.js';
import { explainWrongDocument, respondInContext, type RespondOutcome } from './respond.js';
import {
  acceptedChoices,
  choices as renderChoices,
  listPageTarget,
  message as renderMessage,
  renderRetry,
  renderStep,
} from './render.js';
import { ageFrom, buildProfileWrite, passportExpiryFlag } from './profile.js';
import { detectLanguage, languageWritten, type Choice, type Language, type Localised } from './language.js';
import { DOCUMENTS, requirementFor, TUNABLES } from './rules.js';
import { disambiguationFor, packById, type TradeQuestion } from './trades.js';
import { questionsForOccupation } from './tradeQuestions.js';
import { classifyJobLevel } from './jobLevel.js';
import { activeLineFor, logLineChange } from './lines.js';
import { transcribe } from './audio.js';
import { purgeCandidateData } from '../privacy/purge.js';
import { isSourcingWhatsAppNumber } from '../ats/sourcingGuard.js';
import { isBotSuppressedNumber } from '../crm/suppression.js';

/** Meta's customer service window. Outside it, only approved templates may be sent. */
const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Points in the conversation that are not flow questions: the menus, and what is
 * asked from them (an Application ID, a document to add). Stored in `currentStep`
 * like any other, so a reply is read against whatever asked for it.
 */
const MENU = {
  returning: 'menu:returning',
  /** The second menu, behind "Other" on the opening one (§2). */
  other: 'menu:other',
  update: 'menu:update',
  edit: 'menu:edit',
  delete: 'menu:delete',
  reminder: 'menu:reminder',
  resume: 'menu:resume',
  jobs: 'menu:jobs',
  certificate: 'ask:certificate',
  contact: 'ask:contact',
  trackId: 'ask:track_id',
  /** The identity check between the Application ID and the status (§25, §27). */
  trackDob: 'ask:track_dob',
  /**
   * The "I have lost my id" lookup (§25), offered after two ids have missed.
   *
   * The tracking check with its halves swapped: a mobile number and a date of
   * birth that between them name an id, instead of an id confirmed by a date.
   */
  forgotMobile: 'ask:forgot_mobile',
  forgotDob: 'ask:forgot_dob',
  /** "Would you like our staff to call you about this job?" (`answerJobPoster`). */
  poster: 'menu:poster',
} as const;

/**
 * Somebody saying they do not have their Application ID, in words (§25).
 *
 * The row is offered after two misses, but a candidate who has just been asked
 * for an id and types "I forgot it" has said the same thing, and reading that
 * as another wrong id would cost them one of the two.
 */
const FORGOT_ID_WORDS =
  /\b(?:forgot|forgotten|lost|don'?t\s+have|do\s+not\s+have|no)\b.{0,20}\b(?:id|number|reference)\b|\bid\b.{0,20}\b(?:forgot|forgotten|lost|missing)\b/i;

/** Suffix marking the free-text follow-up to an "Other" choice. */
const OTHER_SUFFIX = '#other';

/** Whether an open step is one of `MENU` rather than a question of the flow. */
const isPseudo = (step: string): boolean => step.startsWith('menu:') || step.startsWith('ask:');

/** "Start again" in words, half-way through a registration. */
const RESTART_WORDS =
  /^\s*(?:re-?start|start\s+(?:again|over|fresh|from\s+(?:the\s+)?(?:beginning|start|first)))\s*[.!]*\s*$/i;

/**
 * Documents whose acknowledgement waits for extraction rather than for arrival.
 * §5 wants the CV confirmed immediately but its questions skipped, and §14
 * forbids saying "Passport received" before the upload is known to be usable.
 *
 * Storage-only documents are deliberately absent: no extraction will return to
 * release them, so they are acknowledged on arrival instead.
 */
const GATED = new Set([
  'cv',
  'passport',
  'aadhaar',
]);

/* ─────────────────────────────────────────────────────────────────────────────
 * Candidate lifecycle
 * ───────────────────────────────────────────────────────────────────────────*/

function blankCandidate(params: {
  waId: string;
  phone: string;
  profileName?: string;
  phoneNumberId?: string;
  displayPhoneNumber?: string;
}): CandidateDoc {
  const now = new Date();
  return {
    waId: params.waId,
    phone: params.phone,
    profileName: params.profileName,
    // Which number they wrote to. Only ever read to decide where a reply leaves
    // from: both numbers run the same flow, and which questions this
    // conversation gets is decided later, from the destination it chooses
    // (`routeFor` in `flow.ts`).
    phoneNumberId: params.phoneNumberId,
    ...(params.displayPhoneNumber ? { linePhone: params.displayPhoneNumber } : {}),
    stage: 'NEW',
    status: 'new_enquiry',
    profile: {},
    fieldMeta: {},
    history: [],
    documents: initialSlots(),
    createdAt: now,
    updatedAt: now,
  };
}

export async function getOrCreateCandidate(params: {
  waId: string;
  phone: string;
  profileName?: string;
  /** The number it arrived on. It becomes the active outbound line. */
  phoneNumberId?: string;
  /** That number as people dial it, for the CRM. */
  displayPhoneNumber?: string;
}): Promise<{ candidate: CandidateDoc; created: boolean; lineChanged: boolean }> {
  // Both stores. A business contact's record has moved out of `candidates`, and
  // looking only there would create a second one for a number already on file.
  const existing = await findConversation(params.waId);

  if (existing) {
    const lineChanged = !!(
      existing.phoneNumberId &&
      params.phoneNumberId &&
      existing.phoneNumberId !== params.phoneNumberId
    );
    if (params.profileName && params.profileName !== existing.profileName) {
      await recordsFor(existing.enquiry).updateOne(
        { _id: existing._id },
        { $set: { profileName: params.profileName, updatedAt: new Date() } },
      );
      existing.profileName = params.profileName;
    }
    // One person remains one record, but the reply must leave from the number
    // they just messaged or it appears in another thread (and may be outside
    // that line's 24-hour customer-service window).
    logLineChange({
      waId: existing.waId,
      recorded: existing.phoneNumberId,
      arrivedOn: params.phoneNumberId,
    });
    const activeLine = activeLineFor(existing.phoneNumberId, params.phoneNumberId);
    // Kept in step with the line: a new line whose number is not known yet must
    // not go on carrying the old one's.
    const linePhone = params.phoneNumberId
      ? (params.displayPhoneNumber ?? (lineChanged ? undefined : existing.linePhone))
      : existing.linePhone;
    if (activeLine !== existing.phoneNumberId || linePhone !== existing.linePhone) {
      const updatedAt = new Date();
      await recordsFor(existing.enquiry).updateOne(
        { _id: existing._id },
        {
          $set: { phoneNumberId: activeLine, updatedAt, ...(linePhone ? { linePhone } : {}) },
          ...(linePhone ? {} : { $unset: { linePhone: '' } }),
        },
      );
      existing.phoneNumberId = activeLine;
      existing.linePhone = linePhone;
      existing.updatedAt = updatedAt;
    }

    // Backfill for records written before a field or document existed.
    existing.documents = withMissingSlots(existing.documents);
    existing.profile ??= {};
    existing.fieldMeta ??= {};
    existing.history ??= [];
    return { candidate: existing, created: false, lineChanged };
  }

  const doc = blankCandidate(params);

  try {
    const result = await candidates().insertOne(doc);
    doc._id = result.insertedId;
    return { candidate: doc, created: true, lineChanged: false };
  } catch (err) {
    // Lost a race with a concurrent first message. §2 is explicit that a number
    // already on file must never produce a second candidate.
    if ((err as { code?: number }).code === 11000) {
      const raced = await findConversation(params.waId);
      if (raced) {
        raced.documents = withMissingSlots(raced.documents);
        return { candidate: raced, created: false, lineChanged: false };
      }
    }
    throw err;
  }
}

/**
 * Atomically starts one new conversation and sends its welcome once.
 *
 * The per-candidate lock remains the normal ordering boundary, but the claim is
 * deliberately a conditional MongoDB update as well. That makes the invariant
 * survive two workers or instances that both loaded the record while it still
 * said `NEW`: exactly one changes `welcomeTriggeredAt` from missing/null to a
 * date, and only that caller is allowed to send.
 *
 * Returns true only for the winning caller. Losing first-message events have
 * already passed through attachment ingestion before reaching this function;
 * returning false therefore suppresses only the duplicate welcome, not a photo.
 */
export async function initializeConversationOnce(
  candidate: CandidateDoc,
  text: string,
  sent: Ingested = {},
): Promise<boolean> {
  const triggeredAt = new Date();
  const claimed = await recordsFor(candidate.enquiry).updateOne(
    {
      _id: candidate._id,
      stage: 'NEW',
      welcomeTriggeredAt: null,
    },
    { $set: { welcomeTriggeredAt: triggeredAt, updatedAt: triggeredAt } },
  );

  if (claimed.modifiedCount !== 1) return false;

  candidate.welcomeTriggeredAt = triggeredAt;
  candidate.updatedAt = triggeredAt;

  const detected = detectLanguage(text);
  // Only chooses the language of the welcome message; section 3 asks them to
  // confirm on the next turn, so a wrong guess costs nothing.
  if (detected && !candidate.language) await setState(candidate, { language: detected });

  // Somebody who opens with their CV is applying, and is not asked whether they
  // are. Only when the file was looked at: a guess is not a reason to skip it.
  const theirs = [sent.docType, ...(sent.also ?? [])].filter(
    (docType): docType is string => !!docType && WANTED_DOCUMENTS.has(docType),
  );
  const entry = stepById('entry');
  if (sent.seen && theirs.length && entry) {
    const applying: Answer = { ids: ['apply'], raw: 'sent their documents' };
    await handleSpecialStep(candidate, entry, applying);
    await recordAnswer(candidate, entry, applying);
    const items = await documentNames(candidate, theirs);
    await askNextQuestion(
      candidate,
      (await renderMessage(copy.WELCOME_WITH_FILES, candidate, { items })).body,
    );
    return true;
  }

  await askNextQuestion(
    candidate,
    sent.seen && sent.docType === 'job_poster' ? copy.JOB_POSTER_HELLO : undefined,
  );
  return true;
}

/**
 * Answers people in the language they write in.
 *
 * The language question is asked once, and people answer it with whatever comes
 * first, or say "hi" before it and are taken for English. What they go on to
 * write says it better. Anything that could be any language changes nothing
 * (`languageWritten`), and neither does a tap, whose words are ours, or a
 * forwarded advert, whose words are somebody else's.
 */
async function followLanguage(candidate: CandidateDoc, msg: MessageDoc, text: string): Promise<void> {
  if (msg.replyId || looksLikeAdvertText(text)) return;
  // They named a language we have no copy for. Its script may be one we know.
  if (candidate.language === 'other') return;

  const written = languageWritten(text);
  if (!written || written === candidate.language) return;
  // English is what people fall back on. It only undoes what this did.
  if (written === 'en' && candidate.language && !candidate.languageFollowed) return;

  logger.info(
    { waId: candidate.waId, from: candidate.language, to: written },
    'replying in the language they write in',
  );
  await setState(candidate, { language: written, languageFollowed: written !== 'en' });
}

/** Documents by name, in the candidate's language: "CV, passport, Aadhaar card". */
async function documentNames(candidate: CandidateDoc, docTypes: string[]): Promise<string> {
  const names = await Promise.all(
    docTypes.map(async (docType) => {
      const known = requirementFor(docType === 'aadhaar_back' ? 'aadhaar' : docType);
      return (await renderMessage(known?.label ?? copy.DOCUMENT_THIS_ONE, candidate)).body;
    }),
  );
  return [...new Set(names)].join(', ');
}

/**
 * Whether a finished registration may still be sent again.
 *
 * Yes once the CRM has it. Yes when the CRM refused it, provided there is
 * something new to say: for a missing CV that means a CV filed since the
 * refusal, because sending the same thing again only asks for the CV again.
 */
export function openToLaterSync(candidate: Pick<CandidateDoc, 'crmSync' | 'documents'>): boolean {
  const sync = candidate.crmSync;
  if (sync?.status === 'synced' || sync?.status === 'failed') return true;
  if (sync?.status !== 'needs_cv') return false;
  const cv = candidate.documents?.cv;
  return !!cv?.documentId && (!sync.lastAttemptAt || cv.updatedAt > sync.lastAttemptAt);
}

/**
 * Tells the CRM what has just changed, once the answers stop arriving.
 *
 * Called wherever the record actually changes — an answer recorded, a document
 * filed, an extraction merged — rather than at the end of a turn, because a
 * turn has a dozen ways to end early and a hook on one of them syncs some
 * changes and not others.
 *
 * Every call inside one window collapses into a single delivery (`coalesceKey`),
 * so a candidate tapping through six buttons produces one submission carrying
 * all six answers rather than six submissions carrying one each. The window is
 * therefore the CRM's worst-case lag behind the conversation, and nothing else.
 *
 * Nothing here can fail a turn. The enqueue is awaited only far enough to hand
 * the job over; a queue that will not take it is logged and the conversation
 * carries on, because a candidate answering questions must never be held up by
 * a second system's availability.
 */
export async function scheduleCrmSync(candidate: CandidateDoc): Promise<void> {
  if (!config.CRM_PARTIAL_SYNC) return;

  // §4 — nothing personal travels before consent, and the CRM is not an
  // exception to that. Checked here as well as in the worker: the cheapest
  // place to not send something is before it is queued.
  if (!candidate.consent?.given) return;

  // Hold candidate creation until CV/passport OCR can apply the India-only
  // eligibility decision. This also closes the partial-sync upload race.
  if (externalCandidateDeliveryBlocked(candidate)) return;

  // A business contact is not a candidate (§2), and a tracking lookup is not a
  // record. A staff enquiry is neither of those: it is somebody who gave their
  // name, their destination and the job they want so that a person could call
  // them back, and the CRM is where that person works. It syncs through the
  // partial path and is marked `enquiry: 'staff'` on the way (`crm/sync.ts`).
  if (candidate.enquiry === 'b2b' || candidate.enquiry === 'track') return;

  // Once the registration is finished, `completeRegistration` has queued the
  // real handover and its outcome is the one that is recorded. A partial
  // chasing it would race that handover under the same key.
  //
  // Once the handover has actually landed, a later change is not a race any
  // more — it is a document that arrived after the candidate was told they were
  // registered, or an answer they corrected. Those used to stop here and reach
  // the CRM never: `syncModeFor` now calls them an update, and this is the
  // guard that has to let them past to get there.
  //
  // And a handover the CRM turned down for want of a CV is not in flight either:
  // the candidate has been asked for it, and this may be it arriving. Stopping
  // here told them "CV received" and left the file, and them, out of the CRM.
  if (candidate.stage === 'REGISTRATION_COMPLETED' && !openToLaterSync(candidate)) return;

  try {
    await queue.enqueue(
      'crm_sync',
      { waId: candidate.waId, partial: true },
      {
        key: coalesceKey(
          'crm_sync',
          candidate.waId,
          config.CRM_PARTIAL_SYNC_DEBOUNCE_MS,
        ),
        delayMs: config.CRM_PARTIAL_SYNC_DEBOUNCE_MS,
      },
    );
  } catch (err) {
    logger.warn({ err, waId: candidate.waId }, 'could not schedule a partial crm sync');
  }
}

/** Applies a patch to the stored candidate and the in-memory copy together. */
async function setState(candidate: CandidateDoc, patch: Partial<CandidateDoc>): Promise<void> {
  const update = { ...patch, updatedAt: new Date() };
  Object.assign(candidate, update);
  // Routed on what the contact chose, so a B2B enquiry is never written back
  // into the candidate collection it was moved out of.
  await recordsFor(candidate.enquiry).updateOne({ _id: candidate._id }, { $set: update });
}

/** Removes list navigation state without leaving a BSON null behind. */
async function clearListPage(candidate: CandidateDoc): Promise<void> {
  if (!candidate.listPage) return;
  const now = new Date();
  delete candidate.listPage;
  candidate.updatedAt = now;
  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidate._id },
    { $unset: { listPage: '' }, $set: { updatedAt: now } },
  );
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Sending
 * ───────────────────────────────────────────────────────────────────────────*/

async function persistOutbound(
  candidate: CandidateDoc,
  body: string,
  results: Array<{ wamid?: string; shadowed: boolean }>,
  step?: string,
): Promise<void> {
  const now = new Date();
  // The last part, because it is the one with the buttons: a question too long
  // for an interactive message goes out as text first, and a tap refers back to
  // the part it was on.
  const wamid = results.at(-1)?.wamid;
  await appendTurn({
    waId: candidate.waId,
    direction: 'outbound',
    // Omitted rather than stored as null. Not every send comes back with one:
    // shadow mode has nothing to record, and a failed send never got an id.
    ...(wamid ? { wamid } : {}),
    type: 'text',
    text: body,
    ...(step ? { step } : {}),
    shadowed: results.some((r) => r.shadowed),
    at: now,
  });
  await setState(candidate, {
    lastOutboundAt: now,
    ...(step ? { stepShown: { step, at: now } } : {}),
  });
}

/**
 * Why the candidate conversation must not message this number, or undefined
 * when it may.
 *
 * `handleInboundMessage` already refuses both kinds of number before a turn
 * starts, but what is sent later (the §21 reminder, the answer to a document
 * that has been read) starts from a stored record. An agent who first wrote to
 * the public number as a candidate has such a record, and so does anyone
 * suppressed after they began, so the check sits on the send itself. Errors
 * throw: not knowing is not permission.
 */
async function candidateSendBlocked(
  phone: string,
): Promise<'bot_suppressed' | 'sourcing_contact' | undefined> {
  if (await isBotSuppressedNumber(phone)) return 'bot_suppressed';
  if (await isSourcingWhatsAppNumber(phone)) return 'sourcing_contact';
  return undefined;
}

/** Sends one message. A closed 24-hour window is recorded, not retried. */
async function reply(candidate: CandidateDoc, outbound: Outbound, step?: string): Promise<void> {
  const body = outbound.body.trim();
  if (!body) return;

  const blocked = await candidateSendBlocked(candidate.phone);
  if (blocked) {
    logger.info(
      { waId: candidate.waId, step, reason: blocked },
      'candidate message not sent: number is outside the candidate workflow',
    );
    return;
  }
  // Checked on the send as well as on the turn: a document read later, or a turn
  // that began before staff answered, ends up here.
  if (await staffAreAnswering(candidate.waId, candidate.phoneNumberId)) {
    logger.info({ waId: candidate.waId, step }, 'message not sent: staff are answering this chat');
    return;
  }

  try {
    // From the number this conversation belongs to. Sending from the other one
    // puts the reply in a thread the candidate never opened, under a number
    // whose 24-hour window they never opened either.
    const results = await send(candidate.phone, { ...outbound, body }, candidate.phoneNumberId);
    await persistOutbound(candidate, body, results, step);
  } catch (err) {
    if (err instanceof WhatsAppApiError && err.isOutsideWindow) {
      // The re-engagement template is the only way back in, and sending it is a
      // scheduled decision rather than something to do in the middle of a turn.
      logger.warn({ waId: candidate.waId }, 'reply dropped: outside the 24-hour window');
      await appendTurn({
        waId: candidate.waId,
        direction: 'outbound',
        type: 'text',
        text: body,
        error: 'outside_24h_window',
        at: new Date(),
      });
      return;
    }
    throw err;
  }
}

/** Sends one piece of copy. */
async function tell(
  candidate: CandidateDoc,
  text: Localised,
  vars?: Record<string, string | undefined>,
): Promise<void> {
  await reply(candidate, await renderMessage(text, candidate, vars));
}

/** Sends a question with options and remembers that it is the open question. */
async function ask(
  candidate: CandidateDoc,
  body: Localised,
  options: Choice[],
  step: string,
  vars?: Record<string, string | undefined>,
): Promise<void> {
  await reply(candidate, await renderChoices(body, options, candidate, vars), step);
  await setState(candidate, { currentStep: step });
}

/** Their name as a greeting carries it, or nothing when there is none worth using. */
function named(candidate: CandidateDoc, before = ', '): string {
  const name = (candidate.profile?.fullName ?? candidate.profileName ?? '')
    .replace(/[^\p{L}\p{M}\u200C\u200D\s.'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /\p{L}[\p{L}\p{M}]/u.test(name) && name.length <= 40 ? `${before}${name}` : '';
}

/** The line above a question, in their language. */
async function leadText(candidate: CandidateDoc, lead: Localised | string): Promise<string> {
  if (typeof lead === 'string') return lead;
  return (await renderMessage(lead, candidate, { name: named(candidate) })).body;
}

/** Leads that only say hello or carry on. The opening menu says hello itself. */
const OPENERS: ReadonlySet<Localised | string> = new Set<Localised | string>([
  copy.GREETING_CONTINUE,
  copy.WELCOME_BACK,
  copy.CONTINUE_BELOW,
]);

/** A question, under a line of explanation where there is one. Always one message. */
async function renderQuestion(
  candidate: CandidateDoc,
  step: FlowStep,
  lead?: Localised | string | null,
): Promise<Outbound> {
  if (!lead || (step.id === 'entry' && OPENERS.has(lead))) return renderStep(step, candidate);
  return renderRetry(step, candidate, await leadText(candidate, lead));
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Saying it again
 * ───────────────────────────────────────────────────────────────────────────*/

/** One inbound message, as the rest of the turn needs it. */
interface Turn {
  msg: MessageDoc;
  /** What they typed, or what their voice note says. */
  text: string;
  /** A voice note that could not be transcribed. */
  voiceNoteUnread: boolean;
  /**
   * Nothing in it the bot can read: a contact card, a location pin, a view-once
   * photo. Not an answer, and not a wrong answer either.
   */
  unreadable: boolean;
  /** Back after a quiet spell, or writing to another of the agency's numbers. */
  returning: boolean;
  /** Writing to another number, where the open question is not on screen. */
  movedLine: boolean;
  /** The queue is running this message again after a failure. */
  retried: boolean;
}

/**
 * Makes a remark about what is open, unless it is still in front of them.
 *
 * Everything that repeats a question or a menu goes through here, so that four
 * messages in a row get one reply. The remark is noted after it is sent: a send
 * that fails is tried again, and must not find itself marked as done.
 */
async function sayOnce(
  candidate: CandidateDoc,
  turn: Turn,
  step: string,
  reason: Reason,
  say: () => Promise<void>,
): Promise<void> {
  if (
    (!turn.movedLine && isQuiet(candidate, step, reason)) ||
    (await overtaken(turn.msg, step))
  ) {
    logger.info({ waId: candidate.waId, step, reason }, 'not repeated: it is still on their screen');
    return;
  }
  await say();
  await setState(candidate, { reasked: withRemark(candidate, step, reason) });
}

const LEADS: Partial<Record<Reason, Localised>> = {
  question: copy.OUT_OF_SCOPE,
  greeting: copy.GREETING_CONTINUE,
  file: copy.DOCUMENT_NEEDS_FILE,
  unreadable: copy.UNSUPPORTED_MESSAGE,
  voice: copy.VOICE_NOT_UNDERSTOOD,
  busy: copy.BUSY_TRY_AGAIN,
  saved: copy.FILE_SAVED,
  locked: copy.DOCUMENT_LOCKED,
  not_a_document: copy.FILE_NOT_A_DOCUMENT,
  late: copy.CONTINUE_BELOW,
};

/** What a welcome back says better: these replies only miss because they have been away. */
const FORGIVEN: ReadonlySet<Reason> = new Set<Reason>(['unclear', 'greeting', 'nudge', 'late']);

/** The line above a question that is repeated. */
function leadFor(
  candidate: CandidateDoc,
  turn: Turn,
  step: string,
  reason: Reason,
): Localised | undefined {
  if (turn.returning && FORGIVEN.has(reason)) return copy.WELCOME_BACK;
  // The same sentence twice reads as the bot not listening.
  if (reason === 'unclear') {
    return timesSaid(candidate, step, reason) ? copy.ANSWER_NOT_RIGHT : copy.UNCLEAR;
  }
  return LEADS[reason];
}

/** Puts a flow question to them again. `null` for the question alone. */
async function repeatQuestion(
  candidate: CandidateDoc,
  step: FlowStep,
  turn: Turn,
  reason: Reason,
  lead: Localised | string | null | undefined = leadFor(candidate, turn, step.id, reason),
): Promise<void> {
  await sayOnce(candidate, turn, step.id, reason, async () => {
    await reply(candidate, await renderQuestion(candidate, step, lead), step.id);
    if (candidate.currentStep !== step.id) await setState(candidate, { currentStep: step.id });
  });
}

/** The same for a menu, or for something asked from one. */
async function repeatMenu(
  candidate: CandidateDoc,
  menu: string,
  turn: Turn,
  reason: Reason,
  text: MenuText = { lead: leadFor(candidate, turn, menu, reason) },
): Promise<void> {
  await sayOnce(candidate, turn, menu, reason, () => showMenu(candidate, menu, text));
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Stage and status
 * ───────────────────────────────────────────────────────────────────────────*/

const STAGE_BY_SECTION: Record<Section, ConversationStage> = {
  start: 'LANGUAGE_PENDING',
  b2b: 'B2B_PENDING',
  language: 'LANGUAGE_PENDING',
  consent: 'CONSENT_PENDING',
  cv: 'CV_PENDING',
  personal: 'BASIC_DETAILS_PENDING',
  experience: 'BASIC_DETAILS_PENDING',
  job_preference: 'JOB_PREFERENCE_PENDING',
  /**
   * The destination, which is asked first now — straight after consent, because
   * it decides which route the conversation takes (§10).
   *
   * It was `JOB_PREFERENCE_PENDING` while it sat among the preferences. Left
   * there it would report a candidate who has answered one question as being at
   * the job preferences, and then walk the stage *backwards* through
   * `CV_PENDING` and `BASIC_DETAILS_PENDING` as the rest of registration
   * happened — visible on every CRM screen and in every mid-registration sync.
   *
   * `CV_PENDING` is where this question actually falls: consent given,
   * registration under way, the CV the next thing to come. The stage names a
   * phase rather than a question, and `statusForStage` reads this one as
   * `registration_started`, which is exactly what such a candidate is.
   */
  country: 'CV_PENDING',
  availability: 'JOB_PREFERENCE_PENDING',
  documents: 'DOCUMENTS_PENDING',
  confirm: 'CONFIRMATION_PENDING',
};

/** Statuses the bot may set on its own. Everything else belongs to staff (§26). */
const BOT_OWNED: ReadonlySet<CandidateStatus> = new Set<CandidateStatus>([
  'new_enquiry',
  'consent_pending',
  'registration_started',
  'profile_incomplete',
  'documents_pending',
  'documents_received',
]);

/**
 * The stage a question puts the conversation in.
 *
 * `STAGE_BY_SECTION` with one exception, and the exception is the staff
 * intake's country question. That flow has no CV in it at all, so `CV_PENDING`
 * on an enquiry that will never be asked for one would read, on a CRM screen,
 * as a document being chased from somebody nobody has asked.
 */
function stageForStep(candidate: CandidateDoc, section: Section): ConversationStage {
  if (candidate.enquiry === 'staff' && section === 'country') return 'BASIC_DETAILS_PENDING';
  return STAGE_BY_SECTION[section];
}

/**
 * Keeps the CRM-facing status in step with the conversation, without ever
 * dragging a candidate backwards. Someone staff have moved to `shortlisted` is
 * not reset to `profile_incomplete` by a stray reply.
 */
function statusForStage(stage: ConversationStage, current: CandidateStatus): CandidateStatus {
  if (!BOT_OWNED.has(current)) return current;

  switch (stage) {
    case 'NEW':
    case 'LANGUAGE_PENDING':
      return 'new_enquiry';
    case 'CONSENT_PENDING':
      return 'consent_pending';
    case 'CV_PENDING':
      return 'registration_started';
    // Not a candidate at all (§2). `profile_incomplete` would put a business
    // contact in the queue of people whose registration needs chasing.
    case 'B2B_PENDING':
      return 'new_enquiry';
    case 'B2B_COMPLETED':
      return 'manual_review';
    case 'DOCUMENTS_PENDING':
      return 'documents_pending';
    case 'REGISTRATION_COMPLETED':
      return 'profile_registered';
    default:
      return 'profile_incomplete';
  }
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Asking the next question
 * ───────────────────────────────────────────────────────────────────────────*/

/**
 * Works out the next question and asks it, or finishes.
 *
 * Recomputed from current state every time rather than read from a stored
 * cursor. That is what makes "never ask twice" (§1) and "resume where you
 * stopped" (§21) one mechanism rather than two that can disagree.
 */
/**
 * Writes the trade questions for a job no hand-written pack covers (§8).
 *
 * Runs once per candidate per selected job, and only where the packs came up
 * empty — a welder, a fabricator, a driver, a machinist and an NDT technician
 * all keep the questions a person wrote for them. Everyone else used to be
 * asked nothing at all about that job: a recruiter opening an electrician's
 * profile learned that he was an electrician and nothing further.
 *
 * The result is stored either way, empty included. An empty list is an answer —
 * "there is nothing useful to ask about this selected job" — and
 * storing it is what stops a model call on every turn for the rest of the
 * registration.
 */
async function ensureTradeQuestions(candidate: CandidateDoc): Promise<void> {
  // Nobody in the staff intake is asked specialist questions, so there is nothing to
  // write questions about.
  if (candidate.enquiry === 'staff') return;

  const profile = candidate.profile ?? {};

  const jobId = profile.jobCategory as string | undefined;
  if (!jobId) return;
  if (activeTradePackIds(candidate).length) return;
  if (disambiguationFor(jobId)) return;
  // Always use the job being applied for. The candidate's current occupation
  // may be unrelated and is never the subject of generated follow-ups.
  const occupation = selectedJobForQuestions(candidate);
  if (!occupation) return;
  if (profile.tradeQuestionsFor === occupation) return;

  let questions;
  try {
    questions = await questionsForOccupation({
      occupation,
      language: candidate.language,
      languageOther: candidate.languageOther,
    });
  } catch (err) {
    // The model was unreachable. Writing what comes next would store an empty
    // list *and* the occupation it was computed for, and the pair of them is
    // what stops this ever running again — so a two-second outage would record
    // "this candidate has no trade questions" for good. Leave it unset; the
    // next turn asks again.
    if (err instanceof ModelUnavailableError) {
      logger.warn(
        { waId: candidate.waId, occupation },
        'trade questions deferred: the model was unavailable, nothing recorded',
      );
      return;
    }
    throw err;
  }

  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidate._id },
    {
      $set: {
        'profile.tradeQuestions': questions,
        'profile.tradeQuestionsFor': occupation,
        updatedAt: new Date(),
      },
    },
  );
  candidate.profile.tradeQuestions = questions;
  candidate.profile.tradeQuestionsFor = occupation;
}

/**
 * Reads the screening questions an admin attached to the job this candidate
 * chose, and stores them so the flow can ask them.
 *
 * The counterpart of `ensureTradeQuestions`, and it runs in the same place for
 * the same reason: the scheduler is a synchronous walk over stored state, so
 * anything a step's guard needs has to be on the record before it is consulted.
 * The questions live in the CRM's `job_questions` table, which the bot reaches
 * over HTTP — that read cannot happen inside `nextStep`.
 *
 * Stored rather than read per turn, which is what makes an admin's edit safe.
 * A question reworded, reordered or retired half way through one candidate's
 * registration changes nothing they are being asked and nothing their answers
 * are filed against; the next candidate gets the new set. The CRM keeps its own
 * copy of the text for exactly this reason, and this is the other half of it.
 *
 * Once per candidate per job. An empty list is stored like any other answer —
 * "this job has no screening questions" — and that stored pair is what stops a
 * request on every turn for the rest of the registration.
 */
async function ensureJobQuestions(candidate: CandidateDoc): Promise<void> {
  // The staff intake is nine questions somebody already asked to be called
  // about (§24). It has no trade questions for the same reason.
  if (candidate.enquiry === 'staff') return;

  const profile = candidate.profile ?? {};
  const jobId = profile.jobCategory as string | undefined;

  // Nothing chosen yet, or a job that is not one of the CRM's — "Other" is the
  // row for a job the agency has no designation for, so there is nothing for a
  // client to have attached questions to.
  if (!jobId || jobId === 'other') return;
  if (profile.jobQuestionsFor === jobId) return;

  const questions = await fetchJobQuestions(jobId);

  // The CRM could not be asked. Writing what comes next would store an empty
  // list *and* the job it was fetched for, and that pair is what stops this ever
  // running again — so a two-second outage would record "this job has no
  // questions" for this candidate permanently. Leave it unset and try next turn.
  if (!questions) {
    logger.warn({ waId: candidate.waId, jobId }, 'job questions deferred: the CRM did not answer');
    return;
  }

  const askedAt = new Date().toISOString();
  const stored: StoredJobQuestion[] = questions.slice(0, MAX_JOB_QUESTIONS).map((question) => ({
    id: question.id,
    jobId,
    question: question.text,
    kind: question.kind,
    choices: question.choices,
    required: question.required,
    askedAt,
  }));

  if (questions.length > MAX_JOB_QUESTIONS) {
    logger.warn(
      { jobId, attached: questions.length, asked: MAX_JOB_QUESTIONS },
      'more screening questions on this job than the flow will ask; the rest are not put to candidates',
    );
  }

  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidate._id },
    {
      $set: {
        'profile.jobQuestions': stored,
        'profile.jobQuestionsFor': jobId,
        updatedAt: new Date(),
      },
    },
  );
  candidate.profile.jobQuestions = stored;
  candidate.profile.jobQuestionsFor = jobId;

  if (stored.length) {
    logger.info(
      { waId: candidate.waId, jobId, questions: stored.length },
      'screening questions loaded for the job this candidate chose',
    );
  }
}

/**
 * Works out how much a CV would add for the job this candidate wants (§5).
 *
 * Only for a candidate bound for Singapore or Malaysia, where it decides one
 * thing: whether the CV step is asked at all. For every other destination it
 * does nothing, because there the CV is asked of everyone — and asked before
 * this could run — so there is nothing to decide.
 *
 * Runs before `nextStep`, for the same reason `ensureTradeQuestions` does: the
 * scheduler is a synchronous walk over stored state, so anything a step's guard
 * needs has to be on the record by the time it is consulted.
 *
 * Computed once and stored. Recomputing per turn would spend a model call on
 * every message and could change its mind mid-conversation, which on this route
 * means a CV question that appears and disappears. It is recomputed only when
 * the job it was computed for changes — an edit of the job preferences, which
 * clears `desiredOccupation` and friends, produces a different job here and a
 * fresh classification.
 */
async function ensureJobLevel(candidate: CandidateDoc): Promise<void> {
  // Read from the destination they chose, not from the number they wrote to.
  // A candidate who edits §10 away from Singapore or Malaysia (§22) stops
  // being one of these on the same turn, and is asked for a CV like anybody
  // else — the level stays on the record and nothing reads it.
  if (!wantsSgMy(candidate)) return;
  if (candidate.enquiry === 'b2b' || candidate.enquiry === 'staff') return;

  const job = desiredJobForLevel(candidate);
  // Nothing to classify yet — the job preferences are still ahead of us. The
  // CV step sits behind them in this flow, so it cannot be reached first.
  if (!job) return;
  if (candidate.profile?.jobLevelFor === job) return;

  let level;
  try {
    level = await classifyJobLevel({ job });
  } catch (err) {
    // Unreachable, not undecided. Writing `unknown` here would store it beside
    // the job it was computed for, and the pair is what stops this running
    // again — so a two-second outage would settle the question permanently on
    // a non-answer. Left unset, which asks for the CV, and retried next turn.
    if (err instanceof ModelUnavailableError) {
      logger.warn(
        { waId: candidate.waId, job },
        'job level deferred: the model was unavailable, nothing recorded',
      );
      return;
    }
    throw err;
  }

  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidate._id },
    {
      $set: {
        'profile.jobLevel': level,
        'profile.jobLevelFor': job,
        updatedAt: new Date(),
      },
    },
  );
  candidate.profile.jobLevel = level;
  candidate.profile.jobLevelFor = job;

  logger.info(
    { waId: candidate.waId, job, level, cvAsked: level !== 'low_skill' },
    'job level recorded for the Singapore/Malaysia CV question',
  );
}

interface Asking {
  /**
   * The lead says something by itself ("Passport received"), so it is worth
   * sending even where no question follows it.
   */
  ack?: boolean;
  /** When the file came in. A question that has gone up since is not repeated. */
  since?: Date;
}

/**
 * Asks the first question that applies and is not already answered.
 *
 * `lead` prefixes it in the same message, for callers that have something to
 * say first: "Passport received", "No problem, send it later". One bubble, not
 * two: on a phone the question can otherwise arrive above the sentence
 * explaining it.
 */
async function askNextQuestion(
  candidate: CandidateDoc,
  lead?: Localised | string,
  { ack = false, since }: Asking = {},
): Promise<void> {
  // If the selected job and supporting evidence decide its specialist questions,
  // record that now so the disambiguation question is skipped entirely (§8).
  const packs = inferTradePacks(candidate);
  if (packs) {
    const jobId = candidate.profile.jobCategory as string;
    await recordsFor(candidate.enquiry).updateOne(
      { _id: candidate._id },
      {
        $set: {
          'profile.tradePacks': packs,
          'profile.tradePacksFor': jobId,
          updatedAt: new Date(),
        },
      },
    );
    candidate.profile.tradePacks = packs;
    candidate.profile.tradePacksFor = jobId;
  }

  await ensureTradeQuestions(candidate);

  // And the questions an admin attached to the job they picked, which are read
  // from the CRM rather than written here.
  await ensureJobQuestions(candidate);

  // Whether this candidate is asked for a CV at all, on the route where that is
  // a question. A no-op for every other destination.
  await ensureJobLevel(candidate);

  // And the answers those questions already have, from the same evidence (§1).
  // Recorded with their source, so a recruiter can see the candidate never said
  // this out loud — it was read off their CV, and CV data is never verified
  // information (§27).
  const inferred = inferTradeAnswers(candidate);
  if (inferred) {
    const merged = { ...(candidate.profile.tradeAnswers ?? {}), ...inferred };
    const now = new Date();
    const meta: Record<string, FieldMeta> = { ...(candidate.fieldMeta ?? {}) };
    for (const key of Object.keys(inferred)) {
      meta[`tradeAnswers.${key}`] = { source: 'cv', at: now, confidence: null };
    }

    await recordsFor(candidate.enquiry).updateOne(
      { _id: candidate._id },
      { $set: { 'profile.tradeAnswers': merged, fieldMeta: meta, updatedAt: now } },
    );
    candidate.profile.tradeAnswers = merged;
    candidate.fieldMeta = meta;

    logger.info(
      { waId: candidate.waId, questions: Object.keys(inferred) },
      'trade answers taken from the CV rather than asked',
    );
  }

  const step = nextStep(candidate);

  if (!step) {
    await finish(candidate, lead, ack);
    return;
  }

  if (
    since &&
    candidate.currentStep === step.id &&
    candidate.stepShown?.step === step.id &&
    candidate.stepShown.at > since
  ) {
    if (lead) await reply(candidate, { kind: 'text', body: await leadText(candidate, lead) });
    return;
  }

  // A list page belongs only to the open taxonomy question. Once the flow has
  // moved on it must not affect a later edit or a fresh registration pass.
  if (candidate.listPage && candidate.listPage.step !== step.id) {
    await clearListPage(candidate);
  }

  await reply(candidate, await renderQuestion(candidate, step, lead), step.id);

  const patch: Partial<CandidateDoc> = { currentStep: step.id };
  // Whatever a menu was opened over has been overtaken by this question.
  if (candidate.resumeStep) patch.resumeStep = undefined;

  // Stage tracks how far registration got, and a registered candidate editing
  // one section has not become unregistered. §18 and §22 both say an edit opens
  // the chosen section and does not restart registration — letting the stage
  // fall back to JOB_PREFERENCE_PENDING would restart it as far as every CRM
  // screen and every sweep is concerned.
  if (!candidate.completedAt) {
    const stage = stageForStep(candidate, step.section);
    patch.stage = stage;
    patch.status = statusForStage(stage, candidate.status);
  }

  // A half-finished multi-select left behind would have the next question's taps
  // land on the previous one.
  if (candidate.pendingMulti && candidate.pendingMulti.step !== step.id) {
    patch.pendingMulti = undefined;
  }

  if (step.document) {
    const slots = withMissingSlots(candidate.documents);
    const slot = slots[step.document]!;
    slots[step.document] = {
      ...slot,
      askedCount: slot.askedCount + 1,
      lastAskedAt: new Date(),
      updatedAt: new Date(),
    };
    patch.documents = slots;
  }

  await setState(candidate, patch);
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Endings
 * ───────────────────────────────────────────────────────────────────────────*/

/** Nothing left to ask: the enquiry is filed, the registration done, or the update saved. */
async function finish(
  candidate: CandidateDoc,
  lead: Localised | string | undefined,
  ack: boolean,
): Promise<void> {
  if (candidate.enquiry === 'b2b') {
    await completeB2bEnquiry(candidate, lead);
    return;
  }

  // Staff who hand a finished enquiry back to the bot have dealt with it. Filing
  // it again would thank the candidate again and pause the bot again.
  const dealtWith = !!candidate.completedAt && !!candidate.humanHandoff?.returnedAt;
  if (candidate.enquiry === 'staff' && !dealtWith) {
    await completeStaffEnquiry(candidate);
    return;
  }

  if (candidate.stage !== 'REGISTRATION_COMPLETED') {
    await completeRegistration(candidate);
    return;
  }

  // Already registered: this is the tail of an update or a document sent in
  // afterwards, not a second registration. A document is only acknowledged.
  const parts = [
    ...(lead ? [await leadText(candidate, lead)] : []),
    ...(ack ? [] : [await leadText(candidate, copy.UPDATE_SAVED)]),
  ];
  if (parts.length) await reply(candidate, { kind: 'text', body: parts.join('\n\n') });

  // A menu that was open when the document came in stays open.
  const open = candidate.currentStep ?? '';
  if (ack && isPseudo(open) && open !== MENU.certificate) return;
  await setState(candidate, { currentStep: undefined, resumeStep: undefined, editQueue: [] });
}

/**
 * §24. The only function allowed to pause automation for staff. It is called
 * only after the intake reached through Other → Talk to staff is complete.
 */
async function completeRequestedStaffHandoff(
  candidate: CandidateDoc,
  reason: string,
): Promise<void> {
  await setState(candidate, {
    stage: 'HUMAN_HANDOFF',
    humanHandoff: { reason, at: new Date() },
    currentStep: undefined,
  });
  await recordAudit({
    waId: candidate.waId,
    candidateId: candidate.candidateId,
    event: 'handoff_requested',
    detail: reason,
  });
  logger.warn({ waId: candidate.waId, reason }, 'conversation handed to staff');
}

/* ─────────────────────────────────────────────────────────────────────────────
 * The B2B branch (§2)
 * ───────────────────────────────────────────────────────────────────────────*/

/**
 * Opens the branch: `enquiry` is what makes `nextStep` walk the B2B questions
 * instead of registration, so it is written before anything is asked.
 *
 * The greeting rides on the first question rather than arriving as its own
 * bubble — the same rule the rest of the bot follows for a lead line.
 */
async function startB2bEnquiry(candidate: CandidateDoc): Promise<void> {
  if (candidate.stage === 'B2B_COMPLETED') {
    await completeB2bEnquiry(candidate);
    return;
  }

  // Moves the record out of `candidates` and into `b2b_enquiries` first, so
  // every write from here on — the name, the document slots, the stage — lands
  // in the B2B collection and nothing of theirs is left behind in the other.
  await refileConversation(candidate, 'b2b');
  await setState(candidate, { currentStep: undefined, unclearCount: 0 });
  await recordAudit({ waId: candidate.waId, event: 'b2b_enquiry_started' });
  await askNextQuestion(candidate, copy.B2B_WELCOME);
}

/**
 * Closes it: everything asked for is in and CRM review can begin.
 *
 * Not `completeRegistration` — a business contact has no application, so there
 * is no Application ID to issue and nothing for §25 tracking to read. They
 * receive a neutral submission confirmation. Approval and Sourcing Hub export
 * remain CRM actions; this does not pause their chat for staff.
 */
async function completeB2bEnquiry(
  candidate: CandidateDoc,
  lead?: Localised | string,
): Promise<void> {
  const opening = lead ? await leadText(candidate, lead) : undefined;

  if (candidate.stage === 'B2B_COMPLETED') {
    const body = opening ?? (await leadText(candidate, copy.B2B_ALREADY_SUBMITTED));
    await reply(candidate, { kind: 'text', body });
    await setState(candidate, { currentStep: undefined });
    return;
  }
  const completedAt = candidate.completedAt ?? new Date();
  await setState(candidate, {
    stage: 'B2B_COMPLETED',
    completedAt,
    status: 'manual_review',
    b2bReview: candidate.b2bReview ?? { status: 'pending', submittedAt: completedAt },
    currentStep: undefined,
    sessionEndedAt: completedAt,
  });
  await recordAudit({ waId: candidate.waId, event: 'b2b_enquiry_completed' });
  const done = await leadText(candidate, copy.B2B_COMPLETE);
  await reply(candidate, { kind: 'text', body: opening ? `${opening}\n\n${done}` : done });

  // The completed row is now visible in the CRM B2B review endpoint. Sourcing
  // export is deliberately not queued here: only CRM approval may do that.
  await closeOpenSession(candidate.waId);
  logger.info({ waId: candidate.waId }, 'b2b enquiry collected for CRM review');
}

/** Staff returning the conversation to the bot (§24). */
export async function returnConversationToBot(waId: string): Promise<boolean> {
  const candidate = await findConversation(waId);
  if (!candidate || candidate.stage !== 'HUMAN_HANDOFF') return false;

  candidate.documents = withMissingSlots(candidate.documents);
  candidate.profile ??= {};
  candidate.fieldMeta ??= {};

  await setState(candidate, {
    stage: candidate.completedAt
      ? 'REGISTRATION_COMPLETED'
      : // A business contact handed back mid-branch resumes the B2B questions,
        // not registration — they have none to be part-way through.
        candidate.enquiry === 'b2b'
        ? 'B2B_PENDING'
        : 'BASIC_DETAILS_PENDING',
    humanHandoff: { ...candidate.humanHandoff!, returnedAt: new Date() },
    unclearCount: 0,
  });
  await endStaffPause(candidate.waId, candidate.phoneNumberId);

  await recordAudit({ waId, candidateId: candidate.candidateId, event: 'handoff_returned' });
  // Something already finished leaves nothing to ask, and so nothing to send.
  if (candidate.completedAt && !nextStep(candidate)) return true;
  await askNextQuestion(candidate);
  return true;
}

/**
 * Releases handoffs created by versions that automatically paused on unrelated
 * answers, job-opening questions, B2B completion, eligibility checks, or typed
 * staff phrases. A completed staff enquiry is the one historical handoff that
 * came through the intended intake, so it remains paused until CRM returns it.
 */
async function releaseLegacyAutomaticHandoff(candidate: CandidateDoc): Promise<boolean> {
  if (candidate.stage !== 'HUMAN_HANDOFF') return false;
  if (candidate.enquiry === 'staff' && candidate.completedAt) return false;

  const now = new Date();
  const stage: ConversationStage = candidate.ageFlagged
    ? 'NOT_ELIGIBLE'
    : candidate.enquiry === 'b2b' && candidate.completedAt
      ? 'B2B_COMPLETED'
      : candidate.completedAt
        ? 'REGISTRATION_COMPLETED'
        : candidate.enquiry === 'b2b'
          ? 'B2B_PENDING'
          : 'BASIC_DETAILS_PENDING';

  await setState(candidate, {
    stage,
    status: stage === 'NOT_ELIGIBLE' ? 'not_eligible' : statusForStage(stage, candidate.status),
    humanHandoff: candidate.humanHandoff
      ? { ...candidate.humanHandoff, returnedAt: now }
      : undefined,
    unclearCount: 0,
  });
  await recordAudit({
    waId: candidate.waId,
    candidateId: candidate.candidateId,
    event: 'handoff_returned',
    detail: 'legacy automatic handoff released by the explicit-Other-only rule',
  });
  logger.info(
    { waId: candidate.waId, oldReason: candidate.humanHandoff?.reason, stage },
    'legacy automatic staff handoff released',
  );
  return true;
}

async function completeRegistration(candidate: CandidateDoc): Promise<void> {
  if (nationalityBlocked(candidate)) return;
  // A queued CV/passport satisfies its document slot, but nationality has not
  // been decided yet. OCR completion resumes the flow.
  if (nationalityCheckPending(candidate)) {
    await tell(candidate, copy.CHECKING_DOCUMENT);
    return;
  }

  const candidateId = candidate.candidateId ?? (await nextCandidateId());
  const now = new Date();

  await setState(candidate, {
    candidateId,
    stage: 'REGISTRATION_COMPLETED',
    status: BOT_OWNED.has(candidate.status) ? 'profile_registered' : candidate.status,
    completedAt: candidate.completedAt ?? now,
    // Seeded once and never touched again by the bot. Everything after this is
    // an admin decision in the CRM — the bot has no authority to move an
    // application to completed or rejected (§27).
    application: candidate.application ?? { status: 'pending', updatedAt: now },
    currentStep: undefined,
    editQueue: [],
    unclearCount: 0,
    // The conversation is finished. A later message opens the returning menu
    // (§20) rather than resuming a registration that has nothing left to ask.
    sessionEndedAt: now,
  });

  await tell(candidate, copy.COMPLETED, { candidateId });
  // The last thing said in this sitting has been said. Close the transcript so
  // `endedAt` records when it actually ended rather than when it lapsed.
  await closeOpenSession(candidate.waId);
  await recordAudit({ waId: candidate.waId, candidateId, event: 'registration_completed' });
  logger.info({ waId: candidate.waId, candidateId }, 'registration completed');

  // Hand the finished profile to the CRM, which owns everything that happens to
  // a candidate from here — assignment, evaluation, the SLA clock, the hiring
  // decision. None of that is reimplemented on this side.
  //
  // Queued rather than awaited, and queued *after* the candidate has been told
  // they are registered. They are: the record is written and complete. Whether
  // the CRM happens to be reachable this second is our problem to retry, not a
  // reason to leave someone staring at a half-finished conversation — and a
  // failed delivery keeps the candidate on file either way.
  //
  // B2B enquiries are not candidates and have no place in a candidate CRM (§2).
  if (candidate.enquiry !== 'b2b') {
    // The CRM usually has a record from the answers so far. Forgetting its id here
    // made this person look unknown to it from the moment they finished.
    await setState(candidate, {
      crmSync: { ...candidate.crmSync, status: 'pending', attempts: 0 },
    });
    await queue.enqueue('crm_sync', { waId: candidate.waId });
  }

  // And into the ATS database, which is a copy rather than a handover: the
  // record stays here, and `resume_ats` is what a recruiter reads.
  await queue.enqueue('ats_export', { waId: candidate.waId });
}

/**
 * Asks again for a CV the CRM's policy turned out to require.
 *
 * Reached only from the sync worker, when a submission comes back refused
 * because the destination and job need a CV this candidate has not sent. That
 * is not a failure worth retrying — the request was well formed and the
 * candidate is incomplete — so the honest response is to go back and ask.
 *
 * The registration is *not* reopened. `stage` stays REGISTRATION_COMPLETED and
 * the candidate keeps their Application ID: they answered every question and
 * were told they were done, and taking that back because two services disagreed
 * about a document would be the bot's mistake charged to them. Only the CV slot
 * is reopened, and the same submission goes out again — under the same
 * idempotency key — once the file lands.
 */
export async function reopenCvForCrm(candidate: CandidateDoc): Promise<void> {
  const slots = withMissingSlots(candidate.documents);
  const cv = slots.cv!;

  slots.cv = { ...cv, status: 'pending', note: undefined, updatedAt: new Date() };

  await setState(candidate, {
    documents: slots,
    currentStep: 'cv',
    // The flow no longer gates the CV on this — it is asked of everyone — so
    // this no longer changes which question comes next. It is still written,
    // because it is the CRM’s own ruling for this candidate and `toCrmPayload`
    // sends it back as `cv_required_claim`: dropping it would have the next
    // submission repeat the claim the CRM has just corrected.
    profile: { ...candidate.profile, cvRequired: true },
  });

  await ask(candidate, copy.CRM_NEEDS_CV, [], 'cv');
  logger.info({ waId: candidate.waId }, 'cv re-requested at the crm policy’s insistence');
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Application tracking
 *
 * Reads back a decision staff recorded in the CRM. The bot contributes nothing
 * to it — it seeds `pending` at completion and from then on only reports.
 * ───────────────────────────────────────────────────────────────────────────*/

const TRACK_COPY: Record<ApplicationStatus, Localised> = {
  pending: copy.TRACK_PENDING,
  completed: copy.TRACK_COMPLETED,
  rejected: copy.TRACK_REJECTED,
};

/**
 * Rebuilds an application id from whatever the candidate typed.
 *
 * They read these out over the phone and type them back from memory, so
 * "ADR-00042", "adr 42" and "42" all have to reach the same record. Only the
 * digits are load-bearing; the prefix is reattached here.
 */
export function normaliseApplicationId(typed: string): string | undefined {
  const compact = typed.replace(/\s+/g, '');
  const digits = /(\d{1,10})/.exec(compact);
  if (!digits) return undefined;

  // The prefix they typed, where they typed one. A staff enquiry's reference is
  // `ENQ-00007` and rebuilding it as `ADR-00007` would look up a different
  // record — or somebody else's — from the same digits.
  const prefix = new RegExp(`^${ENQUIRY_ID_PREFIX}`, 'i').test(compact)
    ? ENQUIRY_ID_PREFIX
    : CANDIDATE_ID_PREFIX;

  return `${prefix}-${digits[1]!.padStart(CANDIDATE_ID_DIGITS, '0')}`;
}

/**
 * Both readings of a bare number, for the lookup.
 *
 * "42" at the tracking question is an application id with the prefix left off,
 * and there are two series it could belong to. Trying both is what stops
 * somebody with `ENQ-00042` being told their own reference does not exist —
 * still scoped to the number that sent it, so it widens nothing.
 */
function applicationIdsToTry(typed: string): string[] {
  const normalised = normaliseApplicationId(typed);
  if (!normalised) return [];

  const compact = typed.replace(/\s+/g, '');
  const typedAPrefix = new RegExp(`^(${CANDIDATE_ID_PREFIX}|${ENQUIRY_ID_PREFIX})`, 'i').test(
    compact,
  );
  if (typedAPrefix) return [normalised];

  const digits = normalised.slice(normalised.indexOf('-') + 1);
  return [`${CANDIDATE_ID_PREFIX}-${digits}`, `${ENQUIRY_ID_PREFIX}-${digits}`];
}

/**
 * Whether a message is someone quoting their application id at us.
 *
 * The prefix is required. A bare number is how candidates pick an option from a
 * list — "2" means the second row — and treating that as an application id
 * would hijack every numbered answer in the flow.
 */
const APPLICATION_ID_PATTERN = new RegExp(
  `\\b(?:${CANDIDATE_ID_PREFIX}|${ENQUIRY_ID_PREFIX})[\\s-]?\\d{1,10}\\b`,
  'i',
);

export function looksLikeApplicationId(text: string | undefined): boolean {
  return !!text && APPLICATION_ID_PATTERN.test(text);
}

async function reportApplicationStatus(
  candidate: CandidateDoc,
  record: CandidateDoc,
): Promise<void> {
  const status: ApplicationStatus = record.application?.status ?? 'pending';
  await tell(candidate, TRACK_COPY[status], { candidateId: record.candidateId });
  await setState(candidate, { currentStep: undefined });
  logger.info({ waId: candidate.waId, candidateId: record.candidateId, status }, 'status reported');
}

/**
 * Starts the tracking flow.
 *
 * The Application ID is always asked for, including from a candidate registered
 * on this very number whose record we could simply have read. That is the
 * point: a status is something §27 says we owe to the candidate and to nobody
 * else, and "this message came from the right handset" is not the same claim as
 * "this is the right person". Phones are shared, lent and left on tables. So
 * the id names the application and the date of birth on it confirms who is
 * asking, and the two questions are asked of everyone.
 */
async function startTracking(candidate: CandidateDoc): Promise<void> {
  // Mid-registration on this very number: they have no id yet, and asking them
  // to type one they were never given is a dead end. Consent is the marker —
  // nothing is recorded before it, so someone who has given it is partway
  // through, whereas a first-time contact may well be tracking a registration
  // made on another number and does need to be asked.
  if (!candidate.candidateId && candidate.consent?.given) {
    await openMenu(candidate, MENU.resume, { body: copy.TRACK_NOT_REGISTERED });
    return;
  }

  await openMenu(candidate, MENU.trackId);
  // Any half-finished check from a previous attempt goes: a fresh lookup starts
  // with a fresh id, and inheriting someone else's attempt count would be both
  // confusing and wrong.
  await setState(candidate, { tracking: undefined });
}

/**
 * Looks up an id the candidate typed, and opens the identity check on it.
 *
 * Scoped to the number that sent it. Ids are short and sequential, so answering
 * for any id at all would hand one candidate's status — and the fact that their
 * record exists — to anyone who guessed a number (§27). A miss is reported the
 * same way whether the id is unknown or belongs to somebody else.
 *
 * Nothing about the application is said here. Finding the record only earns the
 * candidate the date-of-birth question; the status waits behind it.
 */
async function lookUpApplication(candidate: CandidateDoc, typed: string): Promise<void> {
  const ids = applicationIdsToTry(typed);
  const record = ids.length
    ? // Only ever a candidate: a business enquiry has no Application ID to quote.
      await candidates().findOne({ candidateId: { $in: ids }, waId: candidate.waId })
    : null;

  if (record) {
    // A record with no date of birth cannot be checked, and a check that cannot
    // be performed is not a check that passed. Staff take it from here.
    if (!record.profile?.dateOfBirth) {
      logger.warn(
        { waId: candidate.waId, candidateId: record.candidateId },
        'tracking blocked: no date of birth on the application to verify against',
      );
      // No option attached: the staff row is gone from everywhere but the
      // opening menu. The id question stays open, so another id can be tried.
      await tell(candidate, copy.TRACK_CANNOT_VERIFY);
      await setState(candidate, { currentStep: MENU.trackId, tracking: undefined });
      return;
    }

    await setState(candidate, {
      tracking: { candidateId: record.candidateId!, attempts: 0, startedAt: new Date() },
    });
    await openMenu(candidate, MENU.trackDob);
    return;
  }

  // Their own registration simply is not finished. Saying "not found" would be
  // technically true and useless — offer to carry on instead.
  if (!candidate.candidateId) {
    await openMenu(candidate, MENU.resume, { body: copy.TRACK_NOT_REGISTERED });
    return;
  }

  // A miss. Two of them are a typo; the third is somebody who does not have
  // their id, and that is when the lookup is worth offering (§25).
  const idAttempts = (candidate.tracking?.idAttempts ?? 0) + 1;
  const tracking = {
    ...(candidate.tracking ?? { attempts: 0, startedAt: new Date() }),
    idAttempts,
  };

  if (idAttempts >= TUNABLES.maxTrackingIdAttempts) {
    await ask(candidate, copy.TRACK_NOT_FOUND_FORGOT, [copy.CHOICE_FORGOT_ID], MENU.trackId);
    await setState(candidate, { tracking });
    return;
  }

  await ask(candidate, copy.TRACK_NOT_FOUND, [], MENU.trackId);
  await setState(candidate, { tracking });
}

/**
 * Checks a typed date of birth against the application it was claimed for.
 *
 * Three chances, counted on the record rather than in memory — the attempts are
 * the whole point of the check, and a counter that resets when the candidate
 * messages again is not a counter.
 *
 * A date we could not parse at all does not cost an attempt. "1994", or "May",
 * is someone who has not understood the format rather than someone guessing,
 * and burning one of three chances on a misunderstanding would punish the
 * candidate this check exists to protect.
 */
async function verifyTrackingDob(candidate: CandidateDoc, turn: Turn): Promise<void> {
  const tracking = candidate.tracking;
  if (!tracking?.candidateId) {
    // The check was cleared underneath us — a restart, a deletion, a staff
    // takeover. Start again rather than compare against nothing.
    await startTracking(candidate);
    return;
  }

  const supplied = dateFromReply(turn.text);
  if (!supplied) {
    await askForReadableDate(candidate, turn, MENU.trackDob);
    return;
  }

  const record = await candidates().findOne({
    candidateId: tracking.candidateId,
    waId: candidate.waId,
  });

  // Re-read rather than trusted from the earlier lookup: the record is fetched
  // again at the moment of the comparison, so a profile deleted (§23) or
  // refiled between the two questions cannot be reported from a stale copy.
  const onFile = record?.profile?.dateOfBirth
    ? normaliseDate(record.profile.dateOfBirth)
    : undefined;

  if (record && onFile && onFile === supplied) {
    await setState(candidate, { tracking: undefined });
    await reportApplicationStatus(candidate, record);
    logger.info(
      { waId: candidate.waId, candidateId: tracking.candidateId },
      'application status released after a successful identity check',
    );
    return;
  }

  const attempts = tracking.attempts + 1;
  const remaining = TUNABLES.maxTrackingDobAttempts - attempts;

  if (remaining <= 0) {
    // Out of chances. No hint about what the right answer was, and no status.
    logger.warn(
      { waId: candidate.waId, candidateId: tracking.candidateId, attempts },
      'tracking identity check exhausted; sending the candidate to staff',
    );
    await setState(candidate, { tracking: undefined, currentStep: MENU.trackId });
    await tell(candidate, copy.TRACK_DOB_EXHAUSTED);
    return;
  }

  await setState(candidate, { tracking: { ...tracking, attempts } });
  await ask(candidate, copy.TRACK_DOB_WRONG, [], MENU.trackDob, { remaining: String(remaining) });
}

/**
 * Asks for a date again after one we could not read. Every attempt deserves to
 * be told, unless the next one is already here.
 */
async function askForReadableDate(
  candidate: CandidateDoc,
  turn: Turn,
  step: string,
): Promise<void> {
  if (await overtaken(turn.msg, step)) return;
  await ask(candidate, copy.TRACK_DOB_UNREADABLE, [], step);
}

/* ─────────────────────────────────────────────────────────────────────────────
 * §24  The staff intake
 * ───────────────────────────────────────────────────────────────────────────*/

/**
 * "Other → Talk to staff", which no longer hands over on the spot.
 *
 * The intake questions in `STAFF_STEPS` run first, so the member of staff who
 * picks the conversation up has a name, a destination and the requested documents
 * rather than a phone number. `nextStep` switches lists on `enquiry`, exactly
 * as it does for a business contact, so nothing below has to know which branch
 * it is on.
 *
 * The record stays in `candidates`: this is a person, their Aadhaar and their
 * passport, and `documentCollectionFor` files those uploads where every other
 * candidate's go. Only the B2B branch is filed apart, and only because a
 * business contact is not a person applying for anything.
 */
async function startStaffEnquiry(candidate: CandidateDoc): Promise<void> {
  // Their enquiry is with staff already, in the list it is reviewed from.
  if (candidate.stage === 'B2B_COMPLETED') {
    await completeB2bEnquiry(candidate);
    return;
  }

  // A business contact's record is kept apart. This one belongs with the rest.
  await refileConversation(candidate, 'staff');
  await setState(candidate, {
    enquiry: 'staff',
    currentStep: undefined,
    resumeStep: undefined,
    unclearCount: 0,
    // A fresh request, whatever became of an earlier one.
    humanHandoff: undefined,
  });
  await recordAudit({
    waId: candidate.waId,
    event: 'staff_enquiry_started',
    detail: 'asked to speak to a person; collecting details first',
  });

  await askNextQuestion(candidate, copy.STAFF_INTAKE_START);
}

/**
 * The end of the intake: a reference number, a promise of a call, and a person.
 *
 * The id is an `ENQ`, not an `ADR`. They have not registered for work and a
 * recruiter opening an ADR expects somebody who has — but they have given us
 * their documents and they need something to quote when they ring back, which
 * is what a reference number is for.
 *
 * `application` is seeded `pending` for the same reason it is on a finished
 * registration: it is the field staff record an outcome in, and the bot never
 * writes another value into it (§26, §27).
 *
 * Nothing is sent to the CRM. That is for candidates, and this is a call-back
 * request.
 */
async function completeStaffEnquiry(candidate: CandidateDoc): Promise<void> {
  const enquiryId = candidate.candidateId ?? (await nextEnquiryId());
  const now = new Date();

  await setState(candidate, {
    candidateId: enquiryId,
    application: candidate.application ?? { status: 'pending', updatedAt: now },
    completedAt: candidate.completedAt ?? now,
    currentStep: undefined,
    editQueue: [],
    unclearCount: 0,
    sessionEndedAt: now,
  });

  await tell(candidate, copy.STAFF_INTAKE_COMPLETE, { enquiryId });
  await closeOpenSession(candidate.waId);
  await recordAudit({
    waId: candidate.waId,
    candidateId: enquiryId,
    event: 'staff_enquiry_completed',
  });
  logger.info({ waId: candidate.waId, enquiryId }, 'staff enquiry collected; handing over');

  // Filed with the candidates, as asked: they gave the same name and the same
  // documents, and a recruiter opening the record should not have to know which
  // menu brought them in. Enqueued before the handover, so the export does not
  // depend on staff doing anything.
  await queue.enqueue('ats_export', { waId: candidate.waId });

  // And into the CRM, where whoever picks this up actually works. The last
  // answer already scheduled one of these and this coalesces with it, which is
  // the point: what goes out is the finished intake, carrying the enquiry id
  // this function has just minted rather than the state before it.
  //
  // Not `completeRegistration`'s handover, and deliberately so. There is no
  // registration here to complete, no CV policy to satisfy and no Application
  // ID — the record says `enquiry: 'staff'`, `complete: false`, and
  // `assignable: true`, which is the whole truth about it.
  await scheduleCrmSync(candidate);

  await completeRequestedStaffHandoff(
    candidate,
    'Other → Talk to staff intake: details and documents collected',
  );
}

/* ─────────────────────────────────────────────────────────────────────────────
 * §25  "I have lost my Application ID"
 * ───────────────────────────────────────────────────────────────────────────*/

/** Opens the lookup: for somebody who says they lost the id, or who has missed it twice. */
async function startForgotIdLookup(
  candidate: CandidateDoc,
  lead?: Localised | string,
): Promise<void> {
  await setState(candidate, {
    tracking: {
      ...(candidate.tracking ?? { attempts: 0, startedAt: new Date() }),
      forgotMobile: undefined,
    },
  });
  await openMenu(candidate, MENU.forgotMobile, { lead });
}

/** Holds the mobile number and asks for the date that has to go with it. */
async function receiveForgotMobile(candidate: CandidateDoc, digits: string): Promise<void> {
  await setState(candidate, {
    tracking: {
      ...(candidate.tracking ?? { attempts: 0, startedAt: new Date() }),
      forgotMobile: digits,
    },
  });
  await openMenu(candidate, MENU.forgotDob);
}

/**
 * Matches a mobile number and a date of birth against this number's records.
 *
 * Scoped to `waId` like every other read in the tracking flow, and for the same
 * reason: an id is short and sequential, and a lookup that answered for any
 * number would hand one person's reference — and the fact that their record
 * exists — to anybody who guessed a phone number (§27).
 *
 * Which means the mobile number is a second factor rather than the search key.
 * It is checked against the number they are messaging from and against the one
 * recorded on the profile, because a candidate whose CV gave a different number
 * has both on file and may quote either.
 */
async function verifyForgotIdentity(candidate: CandidateDoc, turn: Turn): Promise<void> {
  const tracking = candidate.tracking;
  const mobile = tracking?.forgotMobile;
  if (!mobile) {
    // The lookup was cleared underneath us — a restart, a deletion, a takeover.
    await startForgotIdLookup(candidate);
    return;
  }

  const supplied = dateFromReply(turn.text);
  if (!supplied) {
    await askForReadableDate(candidate, turn, MENU.forgotDob);
    return;
  }

  const record = await candidates().findOne({
    waId: candidate.waId,
    candidateId: { $exists: true },
  });

  const last = (value: string | undefined): string => (value ?? '').replace(/\D/g, '').slice(-10);
  const mobileMatches =
    !!record &&
    [record.profile?.mobileNumber, record.phone, record.waId].some(
      (known) => last(known) && last(known) === last(mobile),
    );
  const onFile = record?.profile?.dateOfBirth ? normaliseDate(record.profile.dateOfBirth) : undefined;

  if (record?.candidateId && mobileMatches && onFile && onFile === supplied) {
    await setState(candidate, { tracking: undefined, currentStep: undefined });
    await tell(candidate, copy.TRACK_FORGOT_FOUND, { candidateId: record.candidateId });
    logger.info(
      { waId: candidate.waId, candidateId: record.candidateId },
      'application id returned after a successful mobile and date-of-birth check',
    );
    return;
  }

  const attempts = (tracking?.forgotAttempts ?? 0) + 1;
  const remaining = TUNABLES.maxTrackingDobAttempts - attempts;

  if (remaining <= 0) {
    logger.warn(
      { waId: candidate.waId, attempts },
      'forgotten-id lookup exhausted; nothing released',
    );
    await setState(candidate, { tracking: undefined, currentStep: undefined });
    await tell(candidate, copy.TRACK_DOB_EXHAUSTED);
    return;
  }

  // Back to the start of the pair. A date that did not match may have been the
  // wrong date or the wrong number, and there is no way to tell which, so both
  // are asked again — leaving `currentStep` on the date would have their next
  // message read as a second date against a number already known to be wrong.
  await setState(candidate, {
    tracking: { ...(tracking ?? { attempts: 0, startedAt: new Date() }), forgotAttempts: attempts },
  });
  const missed = await renderMessage(copy.TRACK_FORGOT_NO_MATCH, candidate, {
    remaining: String(remaining),
  });
  await startForgotIdLookup(candidate, missed.body);
}

/**
 * §23. The profile is tombstoned rather than dropped: consent is withdrawn, job
 * messages stop, personal data goes, and a minimal audit record survives — which
 * is what "keep only the minimum legally required audit record" means here.
 */
async function deleteProfile(candidate: CandidateDoc): Promise<void> {
  const now = new Date();

  await recordAudit({
    waId: candidate.waId,
    candidateId: candidate.candidateId,
    event: 'deletion_requested',
    detail: 'requested by the candidate over WhatsApp',
  });

  // Every upload in every section is marked superseded. Nothing is removed —
  // the files and their history stay for the audit record §23 requires.
  await supersedeAllUploads(candidate.waId, now);

  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidate._id },
    {
      $set: {
        stage: 'DELETED' as ConversationStage,
        status: 'consent_withdrawn' as CandidateStatus,
        consent: {
          given: false,
          at: candidate.consent?.at ?? now,
          source: candidate.consent?.source ?? 'whatsapp_chat',
          withdrawnAt: now,
        },
        deletion: { requestedAt: now, completedAt: now, by: 'candidate' as const },
        profile: {},
        fieldMeta: {},
        history: [],
        documents: initialSlots(),
        editQueue: [],
        updatedAt: now,
      },
      $unset: { pendingMulti: '', currentStep: '', resumeStep: '' },
    },
  );

  Object.assign(candidate, {
    stage: 'DELETED' as ConversationStage,
    profile: {},
    fieldMeta: {},
    currentStep: undefined,
    resumeStep: undefined,
  });

  await tell(candidate, copy.DELETED);
  await recordAudit({
    waId: candidate.waId,
    candidateId: candidate.candidateId,
    event: 'deletion_completed',
  });
  logger.warn({ waId: candidate.waId }, 'candidate profile deleted on request');
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Inbound media
 * ───────────────────────────────────────────────────────────────────────────*/

interface Ingested {
  docType?: string;
  /** Set when the file could not be fetched from Meta. */
  failed?: boolean;
  /**
   * Set when the reason was its size, which changes what the candidate is told.
   * "Send it once more" is right for a download that dropped and wrong for a
   * file over `MEDIA_MAX_BYTES` — resending produces the identical refusal.
   */
  tooLarge?: boolean;
  /**
   * Set when the slot was already waiting on a file sent moments earlier — the
   * second photo of a passport, the back of an Aadhaar. "One minute, I am
   * looking at the pages" has just been said about the first, and saying it
   * again for every page is the bot talking over itself.
   */
  joinedBurst?: boolean;
  /** The document that was wanted, when the file is something else entirely. */
  insteadOf?: string;
  /** Too blurred to say what it is, and nothing says what it was meant to be. */
  unclear?: boolean;
  /** Nothing can be read from it, whatever it was meant to be. */
  problem?: 'locked' | 'not_a_document';
  /** What else was in the same file, and has been filed on its own. */
  also?: string[];
  /** The file was looked at, so `docType` is what it is and not a guess. */
  seen?: boolean;
}

/** One document of a file, and where it goes. */
interface Filing {
  docType: string;
  pages: number[];
}

interface Decision extends Pick<Ingested, 'insteadOf' | 'unclear' | 'seen' | 'problem'> {
  docType: string;
  /** Pages of it, when the file holds something else as well. */
  pages?: number[];
  /** Keep the file whole all the same. */
  whole?: boolean;
  also?: Filing[];
}

/** The documents the flow asks for, and so can be sent something else instead of. */
const WANTED_DOCUMENTS: ReadonlySet<string> = new Set(['cv', 'passport', 'aadhaar', 'aadhaar_back']);

/** Files that cannot be a document. A video was once filed as somebody's CV. */
const NOT_A_DOCUMENT = /^(video|audio)\/|zip|rar|7z|spreadsheet|ms-excel|presentation|powerpoint|android/i;

/**
 * Decides what an inbound file is, by looking at it.
 *
 * What it shows comes before what it is called and before what was asked for:
 * people answer the passport question with their CV, forward a job poster, or
 * send the same file twice. The caption, the filename and the open question
 * decide only when the file could not be looked at (`filetype.ts`).
 */
async function decideDocType(
  candidate: CandidateDoc,
  msg: MessageDoc,
  file: { storageKey: string; mimeType: string },
): Promise<Decision> {
  // A forwarded job advert asks for that job. Filed as a document it became
  // somebody's passport, and they were told it was not clear enough to read. It
  // is kept with the job posters instead, and never read (`answerJobPoster`).
  if (msg.type === 'image' && looksLikeAdvert(msg.text) && candidate.enquiry !== 'b2b') {
    return { docType: 'job_poster', seen: true };
  }

  const step = candidate.currentStep ? stepById(candidate.currentStep) : undefined;
  const hints = {
    caption: msg.text,
    filename: msg.filename,
    mimeType: file.mimeType,
    expecting: candidate.currentStep === MENU.certificate ? 'certificate' : step?.document,
  };
  const guess = attributeInboundDocument(candidate, hints);

  // A business contact's files are for a person to look at, and go to nobody else.
  if (!TUNABLES.identifyFiles || candidate.enquiry === 'b2b') return { docType: guess };

  const wanted = documentNamedOrAsked(candidate, hints);

  // A video of their work is welcome. It is only a problem where it was sent for
  // a document.
  if (msg.type === 'video' || NOT_A_DOCUMENT.test(file.mimeType)) {
    const instead = wanted && WANTED_DOCUMENTS.has(wanted);
    return { docType: 'certificate', ...(instead ? { problem: 'not_a_document' } : {}) };
  }

  const bytes = await readFile(file.storageKey).catch((err: unknown) => {
    logger.warn({ err, waId: candidate.waId }, 'a stored file could not be opened to say what it is');
    return undefined;
  });
  const parts =
    bytes &&
    (await identifyFile({
      bytes,
      mimeType: file.mimeType,
      filename: msg.filename,
      caption: msg.text,
    }));
  logger.info({ waId: candidate.waId, parts, wanted, guess }, 'looked at a file to say what it is');

  // Kept beside the slot and not in it: a card that was read already stays the
  // card on file, and one that was asked for is still asked for.
  if (parts === 'locked') return { docType: 'certificate', problem: 'locked' };
  if (parts && parts.length > 1) return decideBundle(candidate, parts, wanted);
  const kind = parts?.[0]?.kind;

  switch (kind) {
    case undefined:
      return { docType: guess };
    case 'unsure':
      // Its own reader may still make something of it. With nothing to say which
      // reader that is, it is kept and asked for again.
      return wanted ? { docType: wanted } : { docType: 'certificate', unclear: true };
    case 'aadhaar':
      return { docType: aadhaarSlotFor(candidate, wanted), seen: true };
    case 'other':
      return {
        docType: 'certificate',
        ...(wanted && WANTED_DOCUMENTS.has(wanted) ? { insteadOf: wanted } : {}),
      };
    default:
      return { docType: kind, seen: true };
  }
}

/**
 * One file with several documents in it: a CV with the passport and the Aadhaar
 * scanned in behind it, or two cards in one photo.
 *
 * Each is filed where it belongs and read by its own reader. A CV keeps the whole
 * file, certificates and all, as it was sent. The others get their own pages, so
 * that a passport on file is a passport and not somebody's CV as well.
 */
function decideBundle(
  candidate: CandidateDoc,
  parts: FilePart[],
  wanted: string | undefined,
): Decision {
  const slots = withMissingSlots(candidate.documents);
  const slotFor = (kind: FileKind): string =>
    kind === 'aadhaar' ? aadhaarSlotFor(candidate, wanted) : kind;
  const [main, ...rest] = parts;
  const withCv = main!.kind === 'cv';

  const also = rest
    .filter(({ kind }) => kind !== 'job_poster')
    .map(({ kind, pages }) => ({ docType: slotFor(kind), pages }))
    .filter(({ docType }) => {
      if (!withCv) return true;
      // A passport or an Aadhaar sent by itself is not replaced by a copy found
      // behind a CV, and the CV has the certificates in it already.
      const slot = slots[docType];
      return WANTED_DOCUMENTS.has(docType) && !(slot?.documentId && isResolved(slot));
    });

  return {
    docType: slotFor(main!.kind),
    pages: main!.pages,
    whole: withCv,
    also,
    seen: true,
  };
}

/**
 * Stores an inbound file, files it against a slot, and queues extraction.
 *
 * A new upload for a slot that already holds one supersedes it rather than
 * replacing it — §22 forbids destroying an old document without a version
 * history.
 */
async function ingestDocument(candidate: CandidateDoc, msg: MessageDoc): Promise<Ingested> {
  if (!msg.mediaId) return {};

  // The bytes are already on disk: they were fetched and stored at the webhook,
  // before it was acknowledged, and the ledger row says where they went
  // (`ingestion/whatsapp.ts`). Downloading again here would be a second copy of
  // a file we hold, fetched over a media URL that may no longer resolve.
  //
  // The capture is retried inline when the row has no source object — a message
  // that arrived before this path existed, or one whose first attempt failed.
  // Either way what comes back is a row, and a row without a `storageKey` is an
  // attachment we could not get, which the candidate is told about and the
  // reconciler keeps working on.
  //
  // `wamid` is optional on the type because outbound rows have none; every
  // inbound row carries one, and the media id stands in rather than throwing if
  // one ever does not — the ledger key only has to be unique, and it still is.
  const wamid = msg.wamid ?? msg.mediaId;

  let row = await ingestionForMessage(wamid, msg.mediaId);

  if (!row?.storageKey) {
    row = await captureAttachment({
      waId: candidate.waId,
      wamid,
      mediaId: msg.mediaId,
      mimeType: msg.mimeType,
      filename: msg.filename,
      receivedAt: msg.at,
    });
  }

  if (!row.storageKey || !row.sha256) {
    logger.error(
      { mediaId: msg.mediaId, waId: candidate.waId, error: row.lastError, kind: row.failureKind },
      'media unavailable; the ingestion row is retained for the reconciler',
    );
    return { failed: true, tooLarge: row.failureKind === 'too_large' };
  }

  const stored = {
    storageKey: row.storageKey,
    sha256: row.sha256,
    byteSize: row.byteSize ?? 0,
  };
  const media = { mimeType: row.mimeType ?? msg.mimeType ?? 'application/octet-stream' };

  const {
    docType,
    pages,
    whole,
    also = [],
    insteadOf,
    unclear,
    problem,
    seen,
  } = await decideDocType(candidate, msg, {
    storageKey: stored.storageKey,
    mimeType: media.mimeType,
  });
  const bundled = also.length > 0;
  const own = bundled && pages && !whole ? await cutOut(candidate, stored, media.mimeType, docType, pages) : stored;

  const now = new Date();
  const requirement = requirementFor(docType);
  const willOcr = !!requirement && requirement.ocr !== 'none';

  // Files it into its section and marks whatever it replaces as a previous
  // version — never removing it, because §22 forbids destroying an upload a
  // candidate has not withdrawn.
  const uploadId = await addUpload({
    waId: candidate.waId,
    candidateId: candidate._id!,
    docType,
    upload: {
      mediaId: msg.mediaId,
      // The message it arrived on. Carried so the OCR job can build its
      // idempotency key and find the ingestion row without a scan.
      wamid,
      storageKey: own.storageKey,
      mimeType: media.mimeType,
      byteSize: own.byteSize,
      sha256: own.sha256,
      originalFilename: msg.filename,
      caption: msg.text,
      ...(bundled ? { fromBundle: true } : {}),
      ...(whole && pages?.length ? { pages } : {}),
      ocr: { status: willOcr ? 'queued' : 'skipped' },
    },
  });

  const slots = withMissingSlots(candidate.documents);
  const previous = slots[docType]!;

  // Another page of something already being read: the slot was filled moments
  // ago by a file that has not had its verdict yet.
  const joinedBurst =
    willOcr &&
    previous.status === 'ocr_queued' &&
    now.getTime() - previous.updatedAt.getTime() <= TUNABLES.uploadAckQuietSeconds * 1000;

  slots[docType] = {
    ...previous,
    status: willOcr ? 'ocr_queued' : 'received',
    documentId: uploadId,
    note: undefined,
    previousDocumentIds: previous.documentId
      ? [...(previous.previousDocumentIds ?? []), previous.documentId]
      : previous.previousDocumentIds,
    updatedAt: now,
  };

  // The rest of the file. All of it is filed before any of it is read: the CV's
  // reader looks for a passport behind the CV, and must find it here already.
  const reading = willOcr ? [{ docType, uploadId }] : [];
  for (const part of also) {
    const cut = await cutOut(candidate, stored, media.mimeType, part.docType, part.pages);
    const reads = (requirementFor(part.docType)?.ocr ?? 'none') !== 'none';
    const partId = await addUpload({
      waId: candidate.waId,
      candidateId: candidate._id!,
      docType: part.docType,
      upload: {
        mediaId: msg.mediaId,
        wamid,
        storageKey: cut.storageKey,
        mimeType: media.mimeType,
        byteSize: cut.byteSize,
        sha256: cut.sha256,
        caption: `${part.docType} found in a file with other documents`,
        fromBundle: true,
        ocr: { status: reads ? 'queued' : 'skipped' },
      },
    });
    const before = slots[part.docType]!;
    slots[part.docType] = {
      ...before,
      status: reads ? 'ocr_queued' : 'received',
      documentId: partId,
      note: undefined,
      previousDocumentIds: before.documentId
        ? [...(before.previousDocumentIds ?? []), before.documentId]
        : before.previousDocumentIds,
      updatedAt: now,
    };
    if (reads) reading.push({ docType: part.docType, uploadId: partId });
  }

  await setState(candidate, { documents: slots });

  // The file is on disk and filed, so the CRM can be told about it now rather
  // than after extraction. A recruiter seeing "CV received" while Veris is
  // still reading it is the truth; waiting for the read would hide the arrival
  // for as long as the queue is deep.
  await scheduleCrmSync(candidate);

  // The job carries where the upload lives, not just which one it is: an upload
  // inside a section cannot be found by id alone.
  for (const job of reading) {
    await queue.enqueue('ocr', {
      waId: candidate.waId,
      docType: job.docType,
      uploadId: job.uploadId.toHexString(),
    });
  }

  logger.info(
    { waId: candidate.waId, docType, also: also.map((part) => part.docType), storageKey: stored.storageKey, joinedBurst },
    'document ingested',
  );
  return {
    docType,
    joinedBurst: joinedBurst && !bundled,
    insteadOf,
    unclear,
    problem,
    seen,
    ...(bundled ? { also: also.map((part) => part.docType) } : {}),
  };
}

/**
 * One document's pages out of a file that holds several, stored on their own.
 *
 * The file itself when it has no pages to cut or will not be cut. Its reader is
 * then given all of it, which it can usually still make something of.
 */
async function cutOut(
  candidate: CandidateDoc,
  whole: { storageKey: string; sha256: string; byteSize: number },
  mimeType: string,
  docType: string,
  pages: number[],
): Promise<{ storageKey: string; sha256: string; byteSize: number }> {
  if (!/^application\/pdf\b/i.test(mimeType)) return whole;
  const part = await pagesOf(await readFile(whole.storageKey), pages);
  if (!part) return whole;
  return saveFile({ waId: candidate.waId, docType, buffer: part, mimeType: 'application/pdf' });
}

/**
 * Which apology a failed upload earns.
 *
 * Two failures, two different things to say. A download that dropped is worth
 * asking about again; a file over the limit is not, and telling someone to
 * resend it sends them round the same refusal with no more information than
 * they had the first time.
 */
function fileFailureCopy(ingested: Ingested): {
  text: Localised;
  vars?: Record<string, string | undefined>;
} {
  if (!ingested.tooLarge) return { text: copy.FILE_FAILED };
  return {
    text: copy.FILE_TOO_LARGE,
    vars: { limit: String(Math.floor(config.MEDIA_MAX_BYTES / (1024 * 1024))) },
  };
}

/**
 * Stores a voice note and transcribes it where a provider is configured (§3).
 *
 * The audio is kept either way so staff can listen to it. A transcript is
 * returned so the rest of the turn treats it exactly as if it had been typed.
 */
async function ingestVoiceNote(
  candidate: CandidateDoc,
  msg: MessageDoc,
): Promise<string | undefined> {
  if (!msg.mediaId) return undefined;

  let media;
  try {
    media = await downloadMedia(msg.mediaId, undefined, candidate.phoneNumberId);
  } catch (err) {
    logger.error({ err, waId: candidate.waId }, 'voice note download failed');
    return undefined;
  }

  await saveFile({
    waId: candidate.waId,
    docType: 'voice',
    buffer: media.buffer,
    mimeType: media.mimeType,
  });

  const text = await transcribe({
    buffer: media.buffer,
    mimeType: media.mimeType,
    language: candidate.language,
  });

  if (text) {
    logger.info({ waId: candidate.waId, chars: text.length }, 'voice note transcribed');
    // §3 — what a candidate says by voice becomes structured text on the record,
    // not an audio file nobody has listened to.
    await appendTurn({
      waId: candidate.waId,
      direction: 'inbound',
      type: 'text',
      text: `[voice note] ${text}`,
      at: new Date(),
    });
  }

  return text;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Recording answers
 * ───────────────────────────────────────────────────────────────────────────*/

async function recordAnswer(
  candidate: CandidateDoc,
  step: FlowStep,
  answer: Answer,
): Promise<void> {
  const patch = step.apply?.(answer, candidate) ?? {};
  if (!Object.keys(patch).length) return;

  const editing = (candidate.editQueue ?? []).includes(step.id);
  const write = buildProfileWrite(candidate, patch, {
    source: 'chat',
    raw: answer.raw,
    // An edit is a deliberate correction, so it overrides what is already there.
    overwrite: editing,
  });

  if (!Object.keys(write.set).length) return;

  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidate._id },
    {
      $set: { ...write.set, updatedAt: new Date() },
      $push: { history: { $each: write.changes } },
    },
  );

  await scheduleCrmSync(candidate);
}

async function markSlot(
  candidate: CandidateDoc,
  docType: string,
  status: 'promised' | 'unavailable' | 'incomplete',
  note?: string,
): Promise<void> {
  const slots = withMissingSlots(candidate.documents);
  slots[docType] = { ...slots[docType]!, status, note, updatedAt: new Date() };
  await setState(candidate, { documents: slots });
  await scheduleCrmSync(candidate);
}

/** Removes a step from the edit queue once it has been answered. */
async function drainEditQueue(candidate: CandidateDoc, stepId: string): Promise<void> {
  if (!(candidate.editQueue ?? []).includes(stepId)) return;
  await setState(candidate, { editQueue: candidate.editQueue!.filter((id) => id !== stepId) });
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Steps with effects beyond a profile field
 * ───────────────────────────────────────────────────────────────────────────*/

/**
 * What is left of the turn: nothing, or the next question, with a line above it
 * where there is something to say first.
 */
type SpecialOutcome = 'handled' | { lead?: Localised };

/**
 * Handles steps whose answer changes something other than a profile field —
 * consent, language, the confirmation, and the answers that end a conversation.
 */
async function handleSpecialStep(
  candidate: CandidateDoc,
  step: FlowStep,
  answer: Answer,
): Promise<SpecialOutcome> {
  const chosen = answer.ids?.[0];

  switch (step.id) {
    // The opening menu (§2). Two of the three answers end the turn here and
    // never reach the registration flow at all.
    case 'entry':
      switch (chosen) {
        case 'other':
          // Neither of the two things behind this is a job application, so
          // nothing is recorded yet — the second menu decides which it is.
          await openMenu(candidate, MENU.other);
          return 'handled';

        case 'track':
          await setState(candidate, { enquiry: 'track' });
          await startTracking(candidate);
          return 'handled';

        case 'no':
          await tell(candidate, copy.NOT_LOOKING);
          await setState(candidate, { status: 'not_interested', currentStep: undefined });
          return 'handled';

        default:
          await setState(candidate, { enquiry: 'apply' });
          return {};
      }

    case 'language':
      // `languageChosen` is what marks §3 answered — the engine's own guess
      // never sets it, so the question is asked exactly once, by choice.
      await setState(candidate, {
        language: chosen as Language,
        languageChosen: true,
        languageFollowed: false,
      });
      return {};

    case 'language_other':
      await setState(candidate, { languageOther: answer.value });
      return {};

    case 'consent':
      if (chosen === 'no') {
        // §4 — stop collecting personal information the moment consent is refused.
        await tell(candidate, copy.CONSENT_DECLINED);
        await setState(candidate, {
          stage: 'CONSENT_REFUSED',
          status: 'not_interested',
          currentStep: undefined,
        });
        await recordAudit({ waId: candidate.waId, event: 'consent_refused' });
        return 'handled';
      }
      await setState(candidate, {
        consent: { given: true, at: new Date(), source: 'whatsapp_chat' },
        status: 'registration_started',
      });
      await recordAudit({
        waId: candidate.waId,
        event: 'consent_given',
        detail: 'confirmed in WhatsApp chat',
      });
      // Documents sent ahead of this question have been waiting for the answer.
      if (Object.values(candidate.documents ?? {}).some((slot) => slot?.documentId)) {
        await scheduleCrmSync(candidate);
      }
      return {};

    case 'cv':
      if (chosen === 'upload_cv') {
        const cv = withMissingSlots(candidate.documents).cv;
        // Their CV is already here. While it is being read the next question is
        // on its way, so there is nothing to add.
        if (cv?.documentId) {
          if (cv.status !== 'ocr_queued') await askNextQuestion(candidate);
          return 'handled';
        }
        // A button cannot open a file picker; all it can do is say "go ahead".
        await tell(candidate, copy.GO_AHEAD);
        return 'handled';
      }
      if (chosen === 'no_cv' || chosen === 'dont_have') {
        await markSlot(candidate, 'cv', 'unavailable');
        // Somebody already registered has no details left to be asked for.
        return { lead: candidate.completedAt ? copy.NOTED : copy.NO_CV_OK };
      }
      if (chosen === 'later') {
        await markSlot(candidate, 'cv', 'promised');
        return { lead: copy.WILL_WAIT };
      }
      return {};

    case 'confirm':
      if (chosen === 'correct') {
        // The same question ends two different things. A staff enquiry has no
        // registration to complete and nothing to hand to the CRM.
        if (candidate.enquiry === 'staff') await completeStaffEnquiry(candidate);
        else await completeRegistration(candidate);
        return 'handled';
      }
      if (chosen === 'edit') {
        await openMenu(candidate, MENU.edit);
        return 'handled';
      }
      return {};

    default:
      // A document step answered in words rather than with a file.
      if (step.document && (chosen === 'later' || chosen === 'dont_have')) {
        const promised = chosen === 'later';
        await markSlot(candidate, step.document, promised ? 'promised' : 'unavailable');
        return { lead: promised ? copy.WILL_WAIT : copy.NOTED };
      }
      return {};
  }
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Multi-select and "Other"
 * ───────────────────────────────────────────────────────────────────────────*/

type MultiOutcome =
  /** Still collecting — re-render the question with what is chosen so far. */
  | 'waiting'
  /** Finished and the answer is recorded; carry on to the next question. */
  | 'recorded'
  /** Finished, but something else has taken over the turn. */
  | 'handled';

/**
 * Adds taps to a multi-select and reports where it got to.
 *
 * A tap adds to the selection and waits for more, because that is what tapping
 * one row of a list means. Typed text finishes the answer, because someone who
 * writes "factory and packing" has said everything they mean to say and should
 * not have to confirm it.
 */
async function accumulateMultiSelect(
  candidate: CandidateDoc,
  step: FlowStep,
  ids: string[],
  wasTapped: boolean,
): Promise<MultiOutcome> {
  const pending =
    candidate.pendingMulti?.step === step.id ? [...candidate.pendingMulti.selected] : [];

  const tappedDone = ids.includes('__done');
  for (const id of ids) {
    if (id !== '__done' && !pending.includes(id)) pending.push(id);
  }

  if (!tappedDone && wasTapped) {
    await setState(candidate, { pendingMulti: { step: step.id, selected: pending } });
    return 'waiting';
  }

  await setState(candidate, { pendingMulti: undefined });

  // Tapped Done without choosing anything — ask again rather than record nothing.
  if (!pending.length) return 'waiting';

  const answer: Answer = { ids: pending, raw: pending.join(', '), tapped: wasTapped };

  if ((await handleSpecialStep(candidate, step, answer)) === 'handled') return 'handled';
  await recordAnswer(candidate, step, answer);
  if (pending.includes('other') && (await askForOtherText(candidate, step))) return 'handled';

  return 'recorded';
}

function tradeQuestionFor(step: FlowStep): TradeQuestion | undefined {
  if (!step.id.startsWith('trade:')) return undefined;
  const [, packId, questionId] = step.id.split(':');
  return packId ? packById(packId)?.questions.find((q) => q.id === questionId) : undefined;
}

/** Asks for the free text behind an "Other" choice, where the step defines one. */
async function askForOtherText(
  candidate: CandidateDoc,
  step: FlowStep,
  lead?: Localised,
): Promise<boolean> {
  const question = tradeQuestionFor(step);
  if (!question?.otherPrompt) return false;

  const open = `${step.id}${OTHER_SUFFIX}`;
  const prompt = await renderMessage(question.otherPrompt, candidate);
  const body = lead ? `${await leadText(candidate, lead)}\n\n${prompt.body}` : prompt.body;
  await reply(candidate, { ...prompt, body }, open);
  await setState(candidate, { currentStep: open });
  return true;
}

/** Records the typed "Other" value in place of the bare `other` marker. */
async function appendOtherAnswer(
  candidate: CandidateDoc,
  step: FlowStep,
  value: string,
): Promise<void> {
  const question = tradeQuestionFor(step);
  if (!question) return;

  const answers = { ...(candidate.profile.tradeAnswers ?? {}) };
  answers[question.id] = [...(answers[question.id] ?? []).filter((v) => v !== 'other'), value];

  const write = buildProfileWrite(
    candidate,
    { tradeAnswers: answers },
    { source: 'chat', raw: value, overwrite: true },
  );

  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidate._id },
    {
      $set: { ...write.set, updatedAt: new Date() },
      $push: { history: { $each: write.changes } },
    },
  );

  // The candidate's own words for a trade no option covered — which is the
  // most specific thing on their profile, and would otherwise be the one
  // answer that never reached the CRM, because this is the only place that
  // writes it.
  await scheduleCrmSync(candidate);
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Menus
 * ───────────────────────────────────────────────────────────────────────────*/

const MENU_CHOICES: Record<string, Choice[]> = {
  [MENU.returning]: copy.RETURNING_CHOICES,
  [MENU.other]: copy.OTHER_CHOICES,
  [MENU.update]: copy.UPDATE_CHOICES,
  [MENU.edit]: copy.EDIT_CHOICES,
  [MENU.delete]: copy.DELETE_CHOICES,
  [MENU.reminder]: copy.REMINDER_CHOICES,
  [MENU.resume]: copy.RESUME_CHOICES,
  [MENU.poster]: copy.JOB_POSTER_CHOICES,
  [MENU.jobs]: [
    { id: 'yes', label: copy.YES },
    { id: 'no', label: copy.NO },
  ],
};

const MENU_PROMPTS: Record<string, Localised> = {
  [MENU.returning]: copy.RETURNING_NO_ID,
  [MENU.other]: copy.OTHER_PROMPT,
  [MENU.update]: copy.UPDATE_PROMPT,
  [MENU.edit]: copy.EDIT_PROMPT,
  [MENU.delete]: copy.DELETE_CONFIRM,
  [MENU.reminder]: copy.REMINDER,
  [MENU.resume]: copy.RESUME_PROMPT,
  [MENU.jobs]: copy.JOBS_ANSWER,
  [MENU.certificate]: copy.SEND_CERTIFICATE,
  [MENU.contact]: copy.CONTACT_PROMPT,
  [MENU.trackId]: copy.TRACK_ASK_ID,
  [MENU.trackDob]: copy.TRACK_ASK_DOB,
  [MENU.forgotMobile]: copy.TRACK_FORGOT_ASK_MOBILE,
  [MENU.forgotDob]: copy.TRACK_FORGOT_ASK_DOB,
  [MENU.poster]: copy.JOB_POSTER_REGISTERED,
};

/** Menus that say hello themselves, so nothing above them should. */
const GREETS: ReadonlySet<string> = new Set<string>([MENU.returning, MENU.resume, MENU.reminder]);

/** Anything a menu says differently this time. */
interface MenuText {
  /** In place of the menu's own text. */
  body?: Localised;
  /** A line above it, in the same message. */
  lead?: Localised | string;
  /** In place of the menu's own rows. */
  choices?: Choice[];
}

/** A menu dressed as a step, so the interpreter takes the same input everywhere. */
function pseudoStep(menu: string): FlowStep {
  return {
    id: menu,
    section: 'confirm',
    prompt: MENU_PROMPTS[menu] ?? copy.UNCLEAR,
    input: 'choice',
    choices: MENU_CHOICES[menu] ?? [],
    satisfied: () => false,
  };
}

/** Puts up a menu, or asks for something from one. It is the open step from here. */
async function showMenu(
  candidate: CandidateDoc,
  menu: string,
  { body, lead, choices = MENU_CHOICES[menu] ?? [] }: MenuText = {},
): Promise<void> {
  const own =
    menu === MENU.returning && candidate.candidateId ? copy.RETURNING : MENU_PROMPTS[menu];
  const shape = await renderChoices(body ?? own ?? copy.UNCLEAR, choices, candidate, {
    name: named(candidate, menu === MENU.reminder ? ' ' : ', '),
    candidateId: candidate.candidateId,
  });

  const above =
    lead && !(GREETS.has(menu) && OPENERS.has(lead)) ? await leadText(candidate, lead) : undefined;
  await reply(
    candidate,
    above ? { ...shape, body: `${above}\n\n${shape.body}` } : shape,
    menu,
  );
  if (candidate.currentStep !== menu) await setState(candidate, { currentStep: menu });
}

/**
 * Opens a menu over whatever was being asked, and remembers the question so that
 * "Continue", or an answer typed past the menu, goes back to exactly that one.
 * Another menu is not remembered: nobody comes back for a menu.
 */
async function openMenu(candidate: CandidateDoc, menu: string, text?: MenuText): Promise<void> {
  const open = candidate.currentStep;
  if (open && !isPseudo(open)) await setState(candidate, { resumeStep: open });
  await showMenu(candidate, menu, text);
}

/** Maps the edit and update menus onto flow sections (§18, §22). */
const SECTION_BY_MENU_CHOICE: Record<string, Section> = {
  personal: 'personal',
  experience: 'experience',
  new_experience: 'experience',
  job_preference: 'job_preference',
  country: 'country',
  availability: 'availability',
  documents: 'documents',
};

/**
 * Opens one section for editing.
 *
 * §18 is explicit that this opens the chosen section and does not restart
 * registration, which is why only that section's fields are forgotten.
 */
async function startEdit(candidate: CandidateDoc, section: Section): Promise<void> {
  // This conversation's questions — its route and its branch. The staff
  // intake's `personal` section is one question where registration's is five,
  // and its `country` section is one where registration's is three. Resolving
  // by anything less would clear an answer this conversation never gave and
  // then queue the question that gave it.
  const steps = sectionStepsFor(candidate, section);

  if (!steps.length) {
    // Nothing in this section belongs to this conversation. Offered by a fixed
    // menu that does not know which branch it is on; the honest answer is to go
    // back to what was on screen rather than to clear nothing and say nothing.
    logger.info(
      { waId: candidate.waId, section, enquiry: candidate.enquiry },
      'edit asked for a section this conversation does not have',
    );
    await askNextQuestion(candidate);
    return;
  }

  // What was read off a passport we hold goes when the next one is read. Cleared
  // here, it was gone for good: with a passport on file nothing asks for it.
  const keep = section === 'documents' && !!candidate.documents?.passport?.documentId;
  const unset: Record<string, ''> = {};
  for (const field of keep ? [] : sectionFieldsFor(candidate, section)) {
    unset[`profile.${field}`] = '';
    delete candidate.profile[field];
  }

  if (Object.keys(unset).length) {
    await recordsFor(candidate.enquiry).updateOne({ _id: candidate._id }, { $unset: unset });
  }

  const ids = steps.map((s) => s.id);
  await setState(candidate, {
    // Added to whatever an earlier edit still has to ask: its answers have been
    // cleared as well.
    editQueue: [...new Set([...(candidate.editQueue ?? []), ...ids])],
    unclearCount: 0,
  });

  // Every document question already has its answer, so a new file is the change.
  if (section === 'documents' && !ids.includes(nextStep(candidate)?.id ?? '')) {
    await setState(candidate, {
      editQueue: (candidate.editQueue ?? []).filter((id) => !ids.includes(id)),
    });
    await openMenu(candidate, MENU.certificate, { body: copy.SEND_DOCUMENTS });
    return;
  }

  await askNextQuestion(candidate);
}

async function handleMenuAnswer(
  candidate: CandidateDoc,
  menu: string,
  choiceId: string,
): Promise<void> {
  switch (menu) {
    // "Other" (§2). This is the only menu that can start a staff intake.
    case MENU.other:
      // Opening the business branch moves the record out of `candidates`, which
      // is no place to take somebody's registration. Staff can help them instead.
      if (choiceId === 'b2b' && !candidate.candidateId) await startB2bEnquiry(candidate);
      else if (choiceId === 'b2b' || choiceId === 'staff') await startStaffEnquiry(candidate);
      else await showMenu(candidate, menu);
      return;

    case MENU.returning:
      switch (choiceId) {
        case 'track':
          await startTracking(candidate);
          return;
        case 'check_jobs':
          await tell(candidate, copy.JOBS_ANSWER);
          await setState(candidate, { currentStep: undefined });
          return;
        case 'update':
          await openMenu(candidate, MENU.update);
          return;
        case 'upload_documents':
          await openMenu(candidate, MENU.certificate, { body: copy.SEND_DOCUMENTS });
          return;
        case 'delete':
          await openMenu(candidate, MENU.delete);
          return;
        default:
          await showMenu(candidate, MENU.returning);
          return;
      }

    case MENU.poster:
      if (choiceId === 'staff') {
        await startStaffEnquiry(candidate);
        return;
      }
      await tell(candidate, copy.NOTED);
      await setState(candidate, { currentStep: undefined });
      return;

    case MENU.jobs:
      // Compatibility for a yes/no jobs prompt sent by an older deployment.
      // Neither answer may initiate a handoff now.
      await showMenu(candidate, MENU.returning);
      return;

    case MENU.update:
    case MENU.edit: {
      const section = SECTION_BY_MENU_CHOICE[choiceId];
      if (section) await startEdit(candidate, section);
      else if (choiceId === 'new_certificate') await openMenu(candidate, MENU.certificate);
      else if (choiceId === 'contact') await openMenu(candidate, MENU.contact);
      else await showMenu(candidate, menu);
      return;
    }

    case MENU.delete:
      if (choiceId === 'delete_yes') {
        await deleteProfile(candidate);
        return;
      }
      // Half-way through a registration, that is where they go back to.
      if (RESUMABLE_STAGES.has(candidate.stage)) {
        await continueSession(candidate, copy.DELETE_CANCELLED);
        return;
      }
      await tell(candidate, copy.DELETE_CANCELLED);
      await setState(candidate, { currentStep: undefined });
      return;

    // §21's reminder and "start again?" offer the same things, so they answer to
    // the same code. Only the wording that opened them differs.
    case MENU.reminder:
    case MENU.resume:
      switch (choiceId) {
        case 'continue':
          await continueSession(candidate);
          return;
        case 'restart':
          await restartRegistration(candidate);
          return;
        case 'not_interested':
          await tell(candidate, copy.REMINDER_NOT_INTERESTED);
          await setState(candidate, { status: 'not_interested', currentStep: undefined });
          return;
        default:
          // `resumeStep` stays: what they write next may well be the answer.
          await tell(candidate, copy.REMINDER_LATER);
          await setState(candidate, { currentStep: undefined });
          return;
      }

    default:
      await askNextQuestion(candidate);
  }
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Idle sessions and starting over
 * ───────────────────────────────────────────────────────────────────────────*/

/**
 * Stages a half-finished registration can be sitting in.
 *
 * Deliberately not the same list as the §21 reminder sweep: this one includes
 * LANGUAGE_PENDING, because someone who tapped "Apply" and then went quiet at
 * the language question has an open session worth closing, even though §21 does
 * not want them chased with a reminder.
 */
const RESUMABLE_STAGES: ReadonlySet<ConversationStage> = new Set<ConversationStage>([
  'LANGUAGE_PENDING',
  'CONSENT_PENDING',
  'CV_PENDING',
  'BASIC_DETAILS_PENDING',
  'JOB_PREFERENCE_PENDING',
  'DOCUMENTS_PENDING',
  'CONFIRMATION_PENDING',
  'B2B_PENDING',
]);

function sessionTimedOut(lastInboundAt: Date | undefined, now = new Date()): boolean {
  if (!lastInboundAt) return false;
  return now.getTime() - lastInboundAt.getTime() > TUNABLES.sessionTimeoutMinutes * 60_000;
}

/**
 * Reopens a closed session.
 *
 * `$unset` rather than setting the field to undefined: through `$set` that
 * writes a BSON null, which still satisfies `$exists`, and the sweep would
 * never close this candidate's session again.
 */
async function reopenSession(candidate: CandidateDoc): Promise<void> {
  if (candidate.sessionEndedAt === undefined) return;
  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidate._id },
    { $unset: { sessionEndedAt: '' }, $set: { updatedAt: new Date() } },
  );
  candidate.sessionEndedAt = undefined;
}

/**
 * Fields a restart removes from the record entirely.
 *
 * `$unset` rather than setting them to undefined: through `$set` that writes a
 * BSON null, which still satisfies `$exists`, and a stale `currentStep` left
 * behind would have the candidate's next tap answer the question they just
 * abandoned. `languageChosen` and `languageOther` go too, so the language
 * question is asked again with the rest.
 */
export const RESTART_UNSETS = [
  'currentStep',
  'resumeStep',
  'pendingMulti',
  'listPage',
  'sessionEndedAt',
  'languageChosen',
  'languageOther',
] as const;

/**
 * What "Start again" resets.
 *
 * A restart is a fresh session: every question is asked again from the first
 * one, documents included. Answers (`profile`, `fieldMeta`) and document slots
 * are emptied; the uploads themselves stay in the documents record, where the
 * next upload to each slot supersedes the old one with its history kept (§22).
 *
 * Kept: `consent` (a recorded agreement, not an answer), `language` (the
 * question is re-asked, but messages stay readable until it is), `history`,
 * `reminderSentAt`, the application id and the enquiry.
 */
export function restartPatch(candidate: CandidateDoc): Partial<CandidateDoc> {
  return {
    stage: 'NEW',
    status: BOT_OWNED.has(candidate.status) ? 'new_enquiry' : candidate.status,
    profile: {},
    fieldMeta: {},
    documents: {},
    editQueue: [],
    unclearCount: 0,
  };
}

/**
 * "Start again" — every question again, from the first one.
 *
 * `askNextQuestion` recomputes from `STEPS[0]` every time it runs, so emptying
 * the answers and the position *is* the restart.
 */
async function restartRegistration(candidate: CandidateDoc): Promise<void> {
  await recordAudit({
    waId: candidate.waId,
    candidateId: candidate.candidateId,
    event: 'registration_restarted',
    detail: 'candidate chose to start from the beginning; answers cleared, uploads kept as history',
  });

  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidate._id },
    { $unset: Object.fromEntries(RESTART_UNSETS.map((key) => [key, ''])) },
  );

  await setState(candidate, restartPatch(candidate));

  Object.assign(candidate, {
    currentStep: undefined,
    resumeStep: undefined,
    pendingMulti: undefined,
    listPage: undefined,
    sessionEndedAt: undefined,
    languageChosen: undefined,
    languageOther: undefined,
  });

  logger.info({ waId: candidate.waId }, 'registration restarted from the first question');

  await askNextQuestion(candidate, copy.RESTARTED);
}

/**
 * Back to the exact question that was interrupted, under a line of its own where
 * there is one.
 *
 * That is the open question, or the one the open menu covers (`openMenu`). Falls
 * through to the ordinary scheduler whenever it is no longer a question — it was
 * answered by a document that arrived in the meantime, or a step it depends on
 * changed and `when` now excludes it — and for anybody who had none open.
 */
async function continueSession(candidate: CandidateDoc, lead?: Localised): Promise<void> {
  await reopenSession(candidate);

  const open = candidate.currentStep;
  const at = open && !isPseudo(open) ? open : candidate.resumeStep;

  if (at?.endsWith(OTHER_SUFFIX)) {
    // The words behind an "Other" choice. The base step is satisfied — they did
    // answer it — so `nextStep` would walk straight past it and the words would
    // never be collected.
    const base = stepById(at.slice(0, -OTHER_SUFFIX.length));
    if (base && (await askForOtherText(candidate, base, lead))) {
      await setState(candidate, { resumeStep: undefined, unclearCount: 0 });
      return;
    }
  }

  const step = at ? stepById(at) : undefined;
  if (step && (!step.when || step.when(candidate)) && !step.satisfied(candidate)) {
    await reply(candidate, await renderQuestion(candidate, step, lead), step.id);
    await setState(candidate, { currentStep: step.id, resumeStep: undefined, unclearCount: 0 });
    return;
  }

  if (candidate.unclearCount) await setState(candidate, { unclearCount: 0 });
  await askNextQuestion(candidate, lead);
}

/**
 * Closes sessions that have gone quiet. Nothing is sent.
 *
 * The close is recorded, so the CRM can see where registrations are left. The
 * candidate is not told: their place is kept and the question is still on their
 * screen. Their next message reopens it (`handleInboundTurn`), and §21's one
 * reminder goes to those who do not send one.
 */
export async function endIdleSessions(limit = 200): Promise<number> {
  const cutoff = new Date(Date.now() - TUNABLES.sessionTimeoutMinutes * 60_000);

  const query = {
    sessionEndedAt: { $exists: false },
    lastInboundAt: { $lt: cutoff },
    stage: { $in: [...RESUMABLE_STAGES] },
  };

  // Both stores: a business contact who goes quiet part-way through the B2B
  // branch has an open sitting worth closing, exactly like a candidate does.
  const stale = (
    await Promise.all([
      candidates().find(query).limit(limit).toArray(),
      b2bEnquiries().find(query).limit(limit).toArray(),
    ])
  )
    .flat()
    .slice(0, limit);

  let ended = 0;

  for (const row of stale) {
    // The same lock the queue holds, so a session is never closed in the middle
    // of a turn.
    //
    // Caught per candidate, because the lock can refuse. It is a Redis key
    // rather than a local map, so a candidate mid-turn on another instance
    // holds it and `withCandidateLock` throws once it has waited its timeout
    // out. Letting that propagate would abandon the rest of this sweep over one
    // busy candidate, who has not gone quiet. The next tick will find them if
    // they really did.
    try {
      ended += await withCandidateLock(row.waId, async () => {
        // Re-read under the lock: they may have replied while we queued behind
        // their own turn, and the row in hand is a snapshot from before that.
        const candidate = await recordsFor(row.enquiry).findOne({ _id: row._id });
        if (!candidate) return 0;
        if (candidate.sessionEndedAt != null) return 0;
        if (!RESUMABLE_STAGES.has(candidate.stage)) return 0;
        if (!sessionTimedOut(candidate.lastInboundAt)) return 0;

        const claimed = await recordsFor(candidate.enquiry).updateOne(
          { _id: candidate._id, sessionEndedAt: { $exists: false } },
          { $set: { sessionEndedAt: new Date(), updatedAt: new Date() } },
        );
        if (!claimed.modifiedCount) return 0;

        await recordAudit({
          waId: candidate.waId,
          candidateId: candidate.candidateId,
          event: 'session_timed_out',
          detail: `idle at "${candidate.currentStep ?? 'unknown step'}"`,
        });
        await closeOpenSession(candidate.waId);
        return 1;
      });
    } catch (err) {
      logger.warn(
        { err, waId: row.waId },
        'skipped a candidate in the idle-session sweep: their lock was held elsewhere',
      );
    }
  }

  if (ended) logger.info({ ended }, 'idle sessions closed');
  return ended;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Taking a message in
 * ───────────────────────────────────────────────────────────────────────────*/

interface InboundPayload {
  waId: string;
  wamid: string;
  profileName?: string;
  /** Which of the agency's numbers it arrived on (`conversation/lines.ts`). */
  phoneNumberId?: string;
  displayPhoneNumber?: string;
  /** Already held back once (`heldForAFile`). */
  waited?: boolean;
}

/**
 * Whether an `unsupported` message needs no answer, or not yet.
 *
 * Meta reports one a second or two before some photos. Answered at once, people
 * were told we could not open what they had sent just as it arrived. So it waits
 * a moment, and says nothing if a file has come in beside it.
 */
async function heldForAFile(payload: InboundPayload, msg: MessageDoc): Promise<boolean> {
  if (!payload.waited) {
    await queue.enqueue(
      'inbound_message',
      { ...payload, waited: true },
      { delayMs: TUNABLES.unsupportedWaitSeconds * 1000 },
    );
    return true;
  }
  if (!(await fileNear(msg, TUNABLES.unsupportedFileSeconds))) return false;
  logger.info({ waId: payload.waId, wamid: payload.wamid }, 'unsupported message came with a file');
  return true;
}

export async function handleInboundMessage(payload: InboundPayload): Promise<void> {
  const msg = await findTurn(payload.wamid, 'inbound');
  if (!msg) {
    logger.warn({ wamid: payload.wamid }, 'inbound job for unknown message');
    return;
  }

  // A reaction is a thumbs-up on a message already in the chat. It answers
  // nothing and asks nothing, and it used to arrive here as an empty message,
  // be read as an empty answer, and earn "Sorry, I could not use that as an
  // answer" plus the question again. Nothing is the right reply, and nothing
  // about the conversation changes: not the session clock, not the open step.
  if (msg.rawType === 'reaction') {
    logger.info({ waId: payload.waId, wamid: payload.wamid }, 'reaction ignored: nothing to reply to');
    return;
  }

  // Re-check queued work: the administrator may have added this number after
  // the webhook accepted it but before a worker began the conversation.
  if (await isBotSuppressedNumber(payload.waId)) {
    logger.info(
      { waId: payload.waId, wamid: payload.wamid },
      'queued CRM bot-suppressed inbound ignored before bot workflow',
    );
    return;
  }

  // The webhook performs this before it stores or queues anything. Keep the
  // same guard here for jobs that were already queued when a number was added
  // to Sourcing Hub, or when a deployment changed underneath the queue.
  if (await isSourcingWhatsAppNumber(payload.waId)) {
    logger.info(
      { waId: payload.waId, wamid: payload.wamid },
      'queued sourcing contact inbound ignored before bot workflow',
    );
    return;
  }

  if (msg.rawType === 'unsupported' && (await heldForAFile(payload, msg))) return;

  const { candidate, created, lineChanged } = await getOrCreateCandidate({
    waId: payload.waId,
    phone: msg.waId,
    profileName: payload.profileName,
    phoneNumberId: payload.phoneNumberId,
    displayPhoneNumber: payload.displayPhoneNumber,
  });

  // Read before it is overwritten: the gap since their last message is what
  // decides whether the session they were in is still open.
  //
  // And read from the mark when this is a retry of the same message. The two
  // writes that follow — `lastInboundAt` here, the sending line inside
  // `getOrCreateCandidate` — are exactly what "have they been away?" and "did
  // they change number?" are decided from further down. A turn that failed
  // after them (a send Meta refused, a timeout) is run again by the queue, and
  // the second run would find a record saying a message had arrived one second
  // ago on this very line.
  const retried = candidate.inboundMark?.wamid === payload.wamid;
  const previousInboundAt = retried
    ? candidate.inboundMark!.previousInboundAt ?? undefined
    : candidate.lastInboundAt;
  const movedLine = retried ? candidate.inboundMark!.lineChanged : lineChanged;

  const now = new Date();
  await setState(candidate, {
    lastInboundAt: now,
    windowExpiresAt: new Date(now.getTime() + WINDOW_MS),
    inboundMark: {
      wamid: payload.wamid,
      ...(previousInboundAt ? { previousInboundAt } : {}),
      lineChanged: movedLine,
    },
  });

  // §24 — only an explicitly requested staff intake may keep automation paused.
  if (candidate.stage === 'HUMAN_HANDOFF') {
    const released = await releaseLegacyAutomaticHandoff(candidate);
    if (!released) {
      logger.info({ waId: candidate.waId }, 'inbound left for staff: the bot is paused');
      return;
    }
  }

  // Meta says only that something arrived, not what: a deleted message, a poll, a
  // call. Staff see nothing in the chat, so an answer looks like the bot talking
  // to itself. Somebody registered is not in the middle of sending us anything,
  // unless they were just asked for a file or are changing an answer.
  if (
    msg.rawType === 'unsupported' &&
    candidate.stage === 'REGISTRATION_COMPLETED' &&
    candidate.currentStep !== MENU.certificate &&
    (!candidate.currentStep || isPseudo(candidate.currentStep))
  ) {
    logger.info({ waId: candidate.waId }, 'unsupported message from somebody registered; no reply');
    return;
  }

  // A deleted candidate messaging again is starting over, not resuming (§23).
  if (candidate.stage === 'DELETED') {
    // Back to a blank conversation, which means back to the collection blank
    // conversations live in: they get the opening menu again, and what they
    // choose this time decides where the record is filed.
    await refileConversation(candidate, undefined);
    await setState(candidate, {
      enquiry: undefined,
      stage: 'NEW',
      status: 'new_enquiry',
      profile: {},
      fieldMeta: {},
      history: [],
      documents: initialSlots(),
      consent: undefined,
      candidateId: undefined,
      completedAt: undefined,
      deletion: undefined,
      currentStep: undefined,
      resumeStep: undefined,
      stepShown: undefined,
      reasked: undefined,
      lastTap: undefined,
      reminderSentAt: undefined,
      // Starting over means picking a language again, not inheriting the one
      // attached to a profile that no longer exists.
      languageChosen: undefined,
      // A deleted record starts a new conversation. Null is intentional: the
      // atomic welcome filter treats missing/null as unclaimed.
      welcomeTriggeredAt: null,
    });
    await reopenSession(candidate);
    await clearListPage(candidate);
  }

  /* ---- staff are answering by hand ---- */

  if (await staffAreAnswering(candidate.waId, candidate.phoneNumberId)) {
    if (msg.replyId) {
      // Our button, so it is us they are answering.
      await endStaffPause(candidate.waId, candidate.phoneNumberId);
    } else {
      // Their words are for the person they are talking to. A file is kept
      // whoever it was for, and nothing is said about it.
      if (
        candidate.stage !== 'NOT_ELIGIBLE' &&
        msg.mediaId &&
        ['image', 'document', 'video'].includes(msg.type)
      ) {
        await ingestDocument(candidate, msg);
      }
      logger.info({ waId: candidate.waId }, 'inbound left for staff: they are answering this chat');
      return;
    }
  }

  /* ---- take delivery of whatever they sent ---- */

  let text = msg.text ?? '';
  let voiceNoteUnread = false;
  let ingested: Ingested = {};

  if (msg.mediaId && msg.type === 'audio') {
    const transcript = await ingestVoiceNote(candidate, msg);
    if (transcript) text = transcript;
    else voiceNoteUnread = true;
  } else if (
    candidate.stage !== 'NOT_ELIGIBLE' &&
    msg.mediaId &&
    ['image', 'document', 'video'].includes(msg.type)
  ) {
    ingested = await ingestDocument(candidate, msg);
  }

  await followLanguage(candidate, msg, text);
  // Asked for their language, a sentence written in one of them is the answer.
  const written = candidate.currentStep === 'language' && !msg.replyId && languageWritten(text);
  if (written && written !== 'en' && text.trim().split(/\s+/).length > 1) {
    text = stepById('language')?.choices?.find((c) => c.id === written)?.label.en ?? text;
  }

  /* ---- the opening turn (§2) ---- */

  if (created || candidate.stage === 'NEW') {
    await initializeConversationOnce(candidate, text, ingested);
    return;
  }

  /* ---- everybody else ---- */

  const resumable = RESUMABLE_STAGES.has(candidate.stage);
  const turn: Turn = {
    msg,
    text,
    voiceNoteUnread,
    unreadable:
      !text.trim() && !msg.replyId && !voiceNoteUnread && msg.rawType !== 'sticker',
    // `!= null` rather than `!== undefined` because clearing a field through
    // `$set` writes BSON null, not absence.
    returning:
      movedLine ||
      (resumable && candidate.sessionEndedAt != null) ||
      sessionTimedOut(previousInboundAt, now),
    movedLine,
    retried,
  };

  if (candidate.stage === 'NOT_ELIGIBLE') {
    await answerNotEligible(candidate, turn);
    return;
  }

  // Coming back needs no question of its own. An answer is an answer however
  // long it took, and anything else gets the open question under "welcome back".
  if (resumable) await reopenSession(candidate);

  if (await leaveOldSummary(candidate, turn)) return;
  if (await handleLateTap(candidate, turn)) return;

  if (ingested.failed) {
    const failure = fileFailureCopy(ingested);
    await tell(candidate, failure.text, failure.vars);
    return;
  }
  if (ingested.docType) {
    await acknowledgeDocument(candidate, turn, { ...ingested, docType: ingested.docType });
    return;
  }

  await answer(candidate, turn);
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Buttons further up the chat
 *
 * WhatsApp keeps every button it has ever shown alive. Meta says which message
 * a tap was on, so a tap on anything but the open question is recognised here,
 * before it can be read as an answer to that question.
 * ───────────────────────────────────────────────────────────────────────────*/

/** Two taps on the same button this close together are one tap. */
const SAME_TAP_MS = 2 * 60_000;

/** Asked before anything about a person may be recorded (§4). */
const OPENING_STEPS: ReadonlySet<string> = new Set([
  'entry',
  'language',
  'language_other',
  'consent',
]);

/** Whether a document is still with the extractor. The next question follows it. */
function beingRead(candidate: CandidateDoc, step: FlowStep | undefined): boolean {
  const slot = step?.document ? candidate.documents?.[step.document] : undefined;
  return (
    slot?.status === 'ocr_queued' &&
    Date.now() - new Date(slot.updatedAt).getTime() < TUNABLES.uploadAckQuietSeconds * 1000
  );
}

/** Puts whatever is open back on their screen: the menu, the question, or the place they left. */
async function showOpen(candidate: CandidateDoc, lead?: Localised): Promise<void> {
  const open = candidate.currentStep ?? '';
  if (isPseudo(open)) await showMenu(candidate, open, { lead });
  else if (!open && candidate.stage === 'REGISTRATION_COMPLETED') {
    await showMenu(candidate, MENU.returning, { lead });
  } else await continueSession(candidate, lead);
}

async function repeatOpen(candidate: CandidateDoc, turn: Turn, reason: Reason): Promise<void> {
  if (candidate.stage === 'B2B_COMPLETED' && !candidate.currentStep) {
    await answerSubmitted(candidate, turn);
    return;
  }
  const open =
    candidate.currentStep ??
    (candidate.stage === 'REGISTRATION_COMPLETED' ? MENU.returning : nextStep(candidate)?.id);
  if (!open) return;
  await sayOnce(candidate, turn, open, reason, () =>
    showOpen(candidate, leadFor(candidate, turn, open, reason)),
  );
}

/** Answers a tap that changes nothing with what is open, unless that is already in view. */
async function remind(candidate: CandidateDoc, turn: Turn): Promise<void> {
  const open = candidate.currentStep;
  const inView = open
    ? justShown(candidate, open) || beingRead(candidate, stepById(open))
    : Date.now() - (candidate.lastOutboundAt?.getTime() ?? 0) <
      TUNABLES.repeatQuietMinutes * 60_000;
  if (!inView) await repeatOpen(candidate, turn, 'late');
}

/** Whether a question further up the chat still wants an answer. */
function stillWaiting(candidate: CandidateDoc, step: FlowStep): boolean {
  if (step.when && !step.when(candidate)) return false;
  if ((candidate.editQueue ?? []).includes(step.id)) return true;
  if (candidate.stage === 'REGISTRATION_COMPLETED' || step.satisfied(candidate)) return false;
  if (!stepsFor(candidate).includes(step)) return false;

  const next = nextStep(candidate);
  return next === step || !next || !OPENING_STEPS.has(next.id);
}

/**
 * Deals with a tap on an earlier message. False when the tap should be read like
 * any other reply, because it was on the open question or reopened its own.
 */
async function handleLateTap(candidate: CandidateDoc, turn: Turn): Promise<boolean> {
  const { msg } = turn;
  if (!msg.replyId) return false;

  const before = candidate.lastTap;
  if (!turn.retried) {
    const now = new Date();
    await setState(candidate, {
      lastTap: {
        wamid: msg.wamid ?? '',
        ...(msg.contextWamid ? { contextWamid: msg.contextWamid } : {}),
        replyId: msg.replyId,
        at: now,
      },
    });
    if (
      before?.contextWamid &&
      before.contextWamid === msg.contextWamid &&
      before.replyId === msg.replyId &&
      now.getTime() - before.at.getTime() < SAME_TAP_MS &&
      (candidate.lastOutboundAt?.getTime() ?? 0) >= before.at.getTime()
    ) {
      logger.info({ waId: candidate.waId, tapped: msg.replyId }, 'the same button tapped twice');
      return true;
    }
  }

  const asked = msg.contextWamid ? await findTurn(msg.contextWamid, 'outbound') : undefined;
  if (!asked?.step || asked.step === candidate.currentStep) return false;

  logger.info(
    { waId: candidate.waId, tapped: msg.replyId, from: asked.step, now: candidate.currentStep },
    'a button on an earlier message was tapped',
  );
  return isPseudo(asked.step)
    ? lateMenuTap(candidate, turn, asked.step, msg.replyId)
    : lateAnswer(candidate, turn, asked.step, msg.replyId);
}

/** A tap on a question that is not the open one. */
async function lateAnswer(
  candidate: CandidateDoc,
  turn: Turn,
  stepId: string,
  tapped: string,
): Promise<boolean> {
  const step = stepById(stepId);
  const registered = candidate.stage === 'REGISTRATION_COMPLETED';
  const b2b = candidate.enquiry === 'b2b';

  if (stepId === 'confirm') {
    if (registered && tapped === 'edit') {
      await openMenu(candidate, MENU.update);
      return true;
    }
    // Never with an edit half done: the summary above is not what is on record.
    if (nextStep(candidate)?.id === 'confirm') {
      await setState(candidate, { currentStep: 'confirm', resumeStep: undefined });
      return false;
    }
  } else if (stepId === 'entry' && step && !b2b) {
    // The welcome stays a way to get to each of these things, at any time.
    if (tapped === 'other') {
      await openMenu(candidate, MENU.other);
      return true;
    }
    if (tapped === 'track') {
      await startTracking(candidate);
      return true;
    }
    if (!registered && (!step.satisfied(candidate) || candidate.enquiry !== 'apply')) {
      await takeAnswer(candidate, turn, step, {
        kind: 'matched',
        ids: [tapped],
        raw: turn.text || tapped,
      });
      return true;
    }
  } else if (stepId === 'language' && candidate.languageChosen) {
    const named = step?.choices?.some((c) => c.id === tapped) && tapped !== candidate.language;
    if (named && tapped !== 'other') {
      await setState(candidate, { language: tapped as Language, languageFollowed: false });
      await showOpen(candidate);
      return true;
    }
    if (named && !registered && !b2b) {
      await setState(candidate, { language: 'other', languageOther: undefined });
      await askNextQuestion(candidate);
      return true;
    }
  } else if (stepId === 'consent' && tapped === 'no' && candidate.consent?.given) {
    await openMenu(candidate, MENU.delete);
    return true;
  } else if (step && stillWaiting(candidate, step)) {
    await setState(candidate, { currentStep: step.id, resumeStep: undefined });
    return false;
  }

  await remind(candidate, turn);
  return true;
}

/** A tap on a menu that is not the open one. */
async function lateMenuTap(
  candidate: CandidateDoc,
  turn: Turn,
  menu: string,
  tapped: string,
): Promise<boolean> {
  const registered = candidate.stage === 'REGISTRATION_COMPLETED';

  switch (menu) {
    case MENU.delete:
      // Asked again rather than done: the question is no longer in front of them.
      if (tapped === 'delete_yes') await openMenu(candidate, MENU.delete);
      return true;

    case MENU.other:
      if (candidate.stage === 'B2B_COMPLETED') break;
      if (tapped === 'staff') {
        if (candidate.enquiry === 'staff' && !candidate.completedAt) break;
        await startStaffEnquiry(candidate);
        return true;
      }
      if (candidate.enquiry === 'b2b') break;
      // Half-way through a registration it is worth a second tap: it would leave
      // everything they have answered behind.
      if (candidate.consent?.given) await openMenu(candidate, MENU.other);
      else await startB2bEnquiry(candidate);
      return true;

    case MENU.returning:
    case MENU.update:
    case MENU.edit:
      // Old menus go on working for anybody with a profile to use them on.
      if (!candidate.consent?.given) break;
      await handleMenuAnswer(candidate, menu, tapped);
      return true;

    case MENU.reminder:
    case MENU.resume:
      if (tapped === 'later') return true;
      // After a "later", there is nothing on their screen to point back to.
      if (tapped === 'continue' && !candidate.currentStep && !registered) {
        await continueSession(candidate);
        return true;
      }
      // It clears every answer, so an old button only brings the question back.
      if (tapped === 'restart' && RESUMABLE_STAGES.has(candidate.stage)) {
        await openMenu(candidate, MENU.resume);
        return true;
      }
      break;

    case MENU.trackId:
      if (tapped !== copy.CHOICE_FORGOT_ID.id || !registered) break;
      await startForgotIdLookup(candidate);
      return true;
  }

  await remind(candidate, turn);
  return true;
}

/**
 * Frees a registered candidate who is still at the summary.
 *
 * An update used to end there, at a question already answered by their being
 * registered, so nothing they tapped had any effect. Returns true when their
 * reply to it is dealt with.
 */
async function leaveOldSummary(candidate: CandidateDoc, turn: Turn): Promise<boolean> {
  if (candidate.stage !== 'REGISTRATION_COMPLETED' || candidate.currentStep !== 'confirm') {
    return false;
  }
  await setState(candidate, { currentStep: undefined, resumeStep: undefined, editQueue: [] });

  const { msg, text } = turn;
  if (msg.replyId ? msg.replyId !== 'correct' : !saysYes(text)) return false;
  await tell(candidate, copy.UPDATE_SAVED);
  return true;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Answering
 * ───────────────────────────────────────────────────────────────────────────*/

/** The steps that check who is asking about an application. */
const TRACKING: ReadonlySet<string> = new Set<string>([
  MENU.trackId,
  MENU.trackDob,
  MENU.forgotMobile,
  MENU.forgotDob,
]);

/** Reads a message against whatever is open, and replies where there is something to say. */
async function answer(candidate: CandidateDoc, turn: Turn): Promise<void> {
  const { msg, text } = turn;
  const typed = msg.replyId ? '' : text;
  const open = candidate.currentStep ?? '';
  const registered = candidate.stage === 'REGISTRATION_COMPLETED';
  const resumable = RESUMABLE_STAGES.has(candidate.stage);

  /* ---- what works anywhere (§22, §23, §24) ---- */

  const command = detectGlobalCommand(text, msg.replyId);

  if (command === 'delete') {
    await openMenu(candidate, MENU.delete);
    return;
  }
  // Not offered before consent — there is nothing recorded yet to update.
  if (command === 'update' && candidate.consent?.given) {
    await openMenu(candidate, MENU.update);
    return;
  }
  if (candidate.stage === 'B2B_COMPLETED' && !open) {
    await answerSubmitted(candidate, turn);
    return;
  }
  // Typing a request is not itself a handoff. They select the one staff option,
  // which is in the Other menu; with that menu open the words select it.
  if (command === 'staff' && open !== MENU.other) {
    await openMenu(candidate, MENU.other);
    return;
  }

  // An application id sent unprompted, at any point in the conversation. It is
  // only ever one question — "where has my application got to?" — and it is
  // answered wherever it arrives rather than being read as an answer to
  // whatever was last asked.
  if (looksLikeApplicationId(text)) {
    await lookUpApplication(candidate, text);
    return;
  }
  if (registered && !TRACKING.has(open) && asksForStatus(typed)) {
    await startTracking(candidate);
    return;
  }
  if (
    resumable &&
    open !== MENU.resume &&
    open !== MENU.reminder &&
    RESTART_WORDS.test(typed)
  ) {
    await openMenu(candidate, MENU.resume);
    return;
  }

  /* ---- writing to another of the agency's numbers ---- */

  // Progress belongs to the candidate, not to one of the sending numbers. The
  // open question is in the other chat though, so it is asked here as well, and
  // their first words are never taken as the answer to it.
  if (turn.movedLine && resumable && !msg.replyId) {
    if (turn.retried && open && (await shownSince(msg, open))) return;
    await continueSession(candidate, copy.WELCOME_BACK);
    return;
  }

  /* ---- what is open ---- */

  if (registered && (!open || open === MENU.returning)) {
    await answerRegistered(candidate, turn);
  } else if (isPseudo(open)) {
    await answerMenu(candidate, turn, open);
  } else if (open.endsWith(OTHER_SUFFIX)) {
    await answerOther(candidate, turn, open);
  } else {
    const step = stepById(open);
    if (step) await answerQuestion(candidate, turn, step);
    else await answerIdle(candidate, turn);
  }
}

/** What a message means at one question or menu. */
async function readReply(
  turn: Turn,
  step: FlowStep,
  options: Choice[],
): Promise<Interpretation> {
  const { msg, text } = turn;
  const said: Interpretation =
    msg.rawType === 'sticker' && !text.trim()
      ? { kind: 'courtesy', raw: '' }
      : await interpret({ step, choices: options, text, replyId: msg.replyId });

  // "Ok" from somebody who has been away is them coming back, not small talk.
  return said.kind === 'courtesy' && turn.returning && (!text.trim() || onlyAgrees(text))
    ? { kind: 'greeting', raw: said.raw }
    : said;
}

/**
 * An approved answer to what somebody asked, where there is one.
 *
 * §27 survives this: `faq.ts` writes only from the approved list and its output
 * is guard-checked, so no promise about a salary, a visa or a selection can
 * reach a candidate. With strict replies on, the model writes a sentence of its
 * own only about a remark on the question we asked.
 */
async function answerFor(
  candidate: CandidateDoc,
  said: { kind: Interpretation['kind']; raw: string },
  question: string,
  options: Choice[],
  context?: string,
): Promise<RespondOutcome> {
  const { language, languageOther } = candidate;

  if (said.kind === 'unrelated') {
    const approved = await answerFromFaq({ question: said.raw, language, languageOther });
    if (approved.kind !== 'no_answer') return approved;
  }
  if (TUNABLES.strictReplies && said.kind !== 'related') return { kind: 'no_answer' };

  return respondInContext({
    question,
    options: options.map((o) => o.label.en),
    context,
    message: said.raw,
    language,
    languageOther,
  });
}

/* ---- a question of the flow ---- */

/** Something that can be recorded, as opposed to everything else a reply can be. */
type Answered = Extract<Interpretation, { kind: 'matched' | 'value' | 'structured' }>;

const isAnswer = (said: Interpretation): said is Answered =>
  said.kind === 'matched' || said.kind === 'value' || said.kind === 'structured';

/**
 * A step that takes a file and shows nothing to tap. Words get what it needs
 * rather than "that is not an answer" — where "later" and "I do not have it" are
 * accepted, because `DOCUMENT_NEEDS_FILE` offers both by name.
 */
function wantsFileOnly(step: FlowStep): boolean {
  return (
    step.input === 'document' &&
    !(step.choices?.length ?? 0) &&
    ['later', 'dont_have'].every((id) => (step.hiddenChoices ?? []).some((c) => c.id === id))
  );
}

async function answerQuestion(
  candidate: CandidateDoc,
  turn: Turn,
  step: FlowStep,
): Promise<void> {
  // A deployed flow change or a corrected job can leave `currentStep` pointing
  // at a specialist question that no longer applies. Never accept an answer to
  // it; resume from the first currently valid question instead.
  if (step.when && !step.when(candidate)) {
    logger.info(
      { waId: candidate.waId, step: step.id },
      'skipped an open question that no longer applies',
    );
    await askNextQuestion(candidate);
    return;
  }

  // An answered question stays answered: `recordAnswer` would write over it. An
  // edit is the exception, and the queue is what says so.
  if (!(candidate.editQueue ?? []).includes(step.id) && step.satisfied(candidate)) {
    await answerSettled(candidate, turn, step);
    return;
  }

  if (turn.voiceNoteUnread || turn.unreadable) {
    await repeatQuestion(candidate, step, turn, turn.voiceNoteUnread ? 'voice' : 'unreadable');
    return;
  }

  const options = acceptedChoices(step, candidate);
  const said = await readReply(turn, step, options);

  if (!isAnswer(said)) {
    await react(candidate, turn, step, options, said);
    return;
  }

  if (said.kind === 'matched') {
    // Back/More are navigation, not profile answers. They are ordinary rows so
    // tapping their id, typing their label, or replying with their row number all
    // resolve through the same interpreter path. Only this branch consumes them.
    const page = listPageTarget(step.id, said.ids);
    if (page) {
      await setState(candidate, { listPage: page, unclearCount: 0 });
      await reply(candidate, await renderStep(step, candidate), step.id);
      return;
    }

    // "Yes", "yes sir": the second was written before this question went up. So
    // is a "2" that would now pick a row they have not seen.
    const short = !!mannersOf(turn.text) || /^\s*\d+\s*$/.test(turn.text);
    if (!turn.msg.replyId && short && (await askedSince(turn.msg, step.id))) {
      logger.info({ waId: candidate.waId, step: step.id }, 'written before this question went up');
      return;
    }
  }

  await takeAnswer(candidate, turn, step, said);
}

/** Replies that answer nothing. The question stays open under all of them. */
async function react(
  candidate: CandidateDoc,
  turn: Turn,
  step: FlowStep,
  options: Choice[],
  said: Exclude<Interpretation, Answered>,
): Promise<void> {
  switch (said.kind) {
    case 'courtesy':
      return;

    case 'greeting':
      // The welcome has just said hello.
      if (step.id === 'entry' && justShown(candidate, step.id)) return;
      await repeatQuestion(candidate, step, turn, 'greeting');
      return;

    case 'nudge':
      await repeatQuestion(candidate, step, turn, 'nudge');
      return;

    case 'unavailable':
      // Not a reply we could not use: the model could not be asked at all.
      await repeatQuestion(candidate, step, turn, 'busy');
      return;

    case 'staff':
      await openMenu(candidate, MENU.other);
      return;

    case 'command':
      if (said.command === 'delete') await openMenu(candidate, MENU.delete);
      else if (candidate.consent?.given) await openMenu(candidate, MENU.update);
      else await repeatQuestion(candidate, step, turn, 'nudge');
      return;

    default: {
      const answered = await answerFor(
        candidate,
        said,
        step.prompt.en,
        options,
        step.expects?.context,
      );
      if (answered.kind === 'staff') {
        await openMenu(candidate, MENU.other);
        return;
      }
      if (answered.kind === 'answered') {
        // One message, so their screen shows an exchange rather than a rebuff,
        // and the question underneath keeps their place.
        await reply(candidate, await renderQuestion(candidate, step, answered.text), step.id);
        return;
      }

      if (said.kind === 'unclear') {
        // Counted, logged, and never escalated. A step that is misread by
        // everybody is a step whose wording is wrong, and this is the only
        // number that would show it.
        const count = (candidate.unclearCount ?? 0) + 1;
        await setState(candidate, { unclearCount: count });
        if (count >= TUNABLES.maxAsksPerStep) {
          logger.warn(
            { waId: candidate.waId, step: step.id, count },
            'a reply could not be read; re-asking rather than handing over',
          );
        }
      }

      await repeatQuestion(
        candidate,
        step,
        turn,
        // A question we have no approved answer for was still a readable
        // question, and it is told so whatever the step is waiting for.
        said.kind === 'unrelated' ? 'question' : wantsFileOnly(step) ? 'file' : 'unclear',
      );
    }
  }
}

/** Records an answer and moves on to the next question. */
async function takeAnswer(
  candidate: CandidateDoc,
  turn: Turn,
  step: FlowStep,
  said: Answered,
): Promise<void> {
  // Page number is presentation state and must never follow the candidate into
  // the next question or a later edit.
  if (candidate.listPage?.step === step.id) await clearListPage(candidate);
  if (candidate.unclearCount) await setState(candidate, { unclearCount: 0 });

  // `tapped` distinguishes an option the candidate actually pressed from one
  // the interpreter chose on their behalf. Both arrive as ids; only the first
  // is a statement that they are in that category and nothing more.
  const tapped = !!turn.msg.replyId;
  let lead: Localised | undefined;

  if (step.input === 'multi_choice' && said.kind === 'matched') {
    const outcome = await accumulateMultiSelect(candidate, step, said.ids, tapped);
    if (outcome === 'handled') return;
    if (outcome === 'waiting') {
      // The list goes up again with what they have so far, once for several
      // quick taps.
      if (!(await overtaken(turn.msg))) {
        await reply(candidate, await renderStep(step, candidate), step.id);
      }
      return;
    }
  } else {
    const given: Answer =
      said.kind === 'matched'
        ? { ids: said.ids, raw: said.raw, tapped }
        : said.kind === 'structured'
          ? { fields: said.fields, raw: said.raw, tapped }
          : { value: said.value, raw: said.raw, tapped };

    const outcome = await handleSpecialStep(candidate, step, given);
    if (outcome === 'handled') return;
    lead = outcome.lead;
    await recordAnswer(candidate, step, given);

    // "Other" on a trade question needs the candidate's own words before moving on.
    if (given.ids?.includes('other') && (await askForOtherText(candidate, step, lead))) return;
  }

  // Understood, but it did not settle the question: `total_experience` given
  // "about six" with no band, or words ahead of a photo. Asked again rather than
  // handed to a person, who the candidate has not asked for.
  if ((!step.when || step.when(candidate)) && !step.satisfied(candidate)) {
    const count = (candidate.unclearCount ?? 0) + 1;
    await setState(candidate, { unclearCount: count });
    logger.warn({ waId: candidate.waId, step: step.id, count }, 'answer left the step unsatisfied');

    if (wantsFileOnly(step)) await repeatQuestion(candidate, step, turn, 'file');
    else await repeatQuestion(candidate, step, turn, 'unclear', copy.ANSWER_NOT_RIGHT);
    return;
  }

  await drainEditQueue(candidate, step.id);
  await askNextQuestion(candidate, lead, { ack: !!lead });
}

/**
 * A reply to a question that has its answer already.
 *
 * `currentStep` is a pointer, and pointers go stale: the next question failed to
 * send, or a document is being read and the question after it has not been asked
 * yet.
 */
async function answerSettled(
  candidate: CandidateDoc,
  turn: Turn,
  step: FlowStep,
): Promise<void> {
  const { msg, text } = turn;
  logger.info(
    { waId: candidate.waId, step: step.id, tapped: msg.replyId },
    'a reply to a question that is already answered',
  );

  // The next question follows the document by itself. A question of their own
  // can be answered in the meantime.
  if (beingRead(candidate, step)) {
    if (msg.replyId || turn.unreadable || turn.voiceNoteUnread) return;
    const said = await readReply(turn, step, acceptedChoices(step, candidate));
    if (said.kind === 'staff') await openMenu(candidate, MENU.other);
    if (said.kind !== 'unrelated') return;
    const answered = await answerFor(candidate, said, step.prompt.en, []);
    if (answered.kind === 'answered') await reply(candidate, { kind: 'text', body: answered.text });
    return;
  }

  const next = nextStep(candidate);

  if (!next && candidate.stage === 'REGISTRATION_COMPLETED') {
    await setState(candidate, { currentStep: undefined });
    await answerRegistered(candidate, turn);
    return;
  }

  // Already up, on the first run of this message or a moment before this tap.
  if (
    next &&
    ((turn.retried && (await shownSince(msg, next.id))) ||
      (msg.replyId && justShown(candidate, next.id)))
  ) {
    await setState(candidate, { currentStep: next.id });
    return;
  }

  // Nothing was wrong with what they wrote: there was nothing left for it to
  // answer. They get the question that is open, introduced as exactly that.
  const plain = !!msg.replyId || turn.retried || msg.rawType === 'sticker' || !!mannersOf(text);
  await askNextQuestion(
    candidate,
    turn.unreadable
      ? copy.UNSUPPORTED_MESSAGE
      : turn.voiceNoteUnread
        ? copy.VOICE_NOT_UNDERSTOOD
        : plain
          ? undefined
          : turn.returning
            ? copy.WELCOME_BACK
            : copy.CONTINUE_BELOW,
  );
}

/** The candidate's own words behind an "Other" choice. */
async function answerOther(candidate: CandidateDoc, turn: Turn, open: string): Promise<void> {
  const step = stepById(open.slice(0, -OTHER_SUFFIX.length));
  if (!step) {
    await askNextQuestion(candidate);
    return;
  }

  const text = turn.msg.replyId ? '' : turn.text.trim();
  const manners = mannersOf(text);

  if (!text || manners) {
    const reason: Reason = turn.voiceNoteUnread
      ? 'voice'
      : turn.unreadable
        ? 'unreadable'
        : turn.returning || manners?.has('greeting')
          ? 'greeting'
          : 'nudge';
    // "Ok" and "thanks" do not say what work they do, and need no reply either.
    if (reason === 'nudge' && !turn.msg.replyId && (!text || isSmallTalk(text))) return;

    await sayOnce(candidate, turn, open, reason, async () => {
      await askForOtherText(candidate, step, leadFor(candidate, turn, open, reason));
    });
    return;
  }

  await appendOtherAnswer(candidate, step, text);
  await setState(candidate, { currentStep: step.id, unclearCount: 0 });
  await drainEditQueue(candidate, step.id);
  await askNextQuestion(candidate);
}

/* ---- a menu, or something asked from one ---- */

/** A month in a typed date, in the spelling it is usually given. */
const MONTH_NAME =
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i;

const digitsIn = (text: string): string => text.replace(/\D/g, '');

/** What the `ask:` steps wait for. False when the message does not have it. */
async function takeTyped(candidate: CandidateDoc, turn: Turn, menu: string): Promise<boolean> {
  const { msg } = turn;
  const text = turn.text.trim();
  const digits = digitsIn(text);

  // "Wait 5 minutes" is not application number 5.
  if (!msg.replyId && isSmallTalk(text)) return false;

  switch (menu) {
    case MENU.trackId:
      // The row offered after two misses, or the same thing in words. Read
      // before the id: "I lost my id 2 months ago" has a number in it.
      if (msg.replyId === copy.CHOICE_FORGOT_ID.id || FORGOT_ID_WORDS.test(text)) {
        await startForgotIdLookup(candidate);
        return true;
      }
      if (!digits || text.length > 40) return false;
      await lookUpApplication(candidate, text);
      return true;

    case MENU.forgotMobile:
      if (digits.length < 6) return false;
      await receiveForgotMobile(candidate, digits);
      return true;

    case MENU.trackDob:
      if (!digits && !MONTH_NAME.test(text)) return false;
      await verifyTrackingDob(candidate, turn);
      return true;

    case MENU.forgotDob:
      if (!digits && !MONTH_NAME.test(text)) return false;
      await verifyForgotIdentity(candidate, turn);
      return true;

    case MENU.contact: {
      const email = /[^\s@<>(),;:]+@[^\s@<>(),;:]+\.[^\s@<>(),;:]+/.exec(text)?.[0];
      const number = /\+?\d[\d\s().-]{4,}\d/.exec(text)?.[0].trim();
      if (!email && digitsIn(number ?? '').length < 6) return false;
      const write = buildProfileWrite(
        candidate,
        email ? { email } : { alternateNumber: number },
        { source: 'chat', raw: text, overwrite: true },
      );
      await recordsFor(candidate.enquiry).updateOne(
        { _id: candidate._id },
        {
          $set: { ...write.set, updatedAt: new Date() },
          $push: { history: { $each: write.changes } },
        },
      );
      await scheduleCrmSync(candidate);
      await closeMenu(candidate, copy.UPDATE_SAVED);
      return true;
    }

    default:
      return false;
  }
}

/** Leaves a menu for whatever came before it, or for nothing once registered. */
async function closeMenu(candidate: CandidateDoc, lead?: Localised): Promise<void> {
  if (RESUMABLE_STAGES.has(candidate.stage)) {
    await continueSession(candidate, lead);
    return;
  }
  if (lead) await tell(candidate, lead);
  await setState(candidate, { currentStep: undefined });
}

/**
 * What somebody can say at a menu besides the rows it shows: the menu it was
 * opened from. Not at the one that deletes a profile, where only a plain yes or
 * no will do.
 */
function optionsBehind(candidate: CandidateDoc, menu: string): Choice[] {
  if (menu === MENU.delete) return [];
  const rows =
    candidate.stage === 'REGISTRATION_COMPLETED'
      ? copy.RETURNING_CHOICES
      : (candidate.resumeStep ?? nextStep(candidate)?.id) === 'entry'
        ? copy.ENTRY_CHOICES.filter((c) => c.id !== 'other')
        : [];
  const files = menu === MENU.certificate ? DOCUMENT_FALLBACKS : [];
  return [...rows, ...files].map((c) => ({ ...c, hidden: true }));
}

/**
 * Takes a message as a reply to the question a menu covers, which is open again
 * from here.
 */
async function answerUnderneath(candidate: CandidateDoc, turn: Turn): Promise<void> {
  const at = candidate.resumeStep ?? nextStep(candidate)?.id;
  const step = at ? stepById(at) : undefined;
  const back: Turn = { ...turn, returning: true };

  // Consent is only ever given to the question itself, with its text in view.
  if (!at || at === 'consent' || !(step || at.endsWith(OTHER_SUFFIX))) {
    await continueSession(candidate, copy.WELCOME_BACK);
    return;
  }
  await setState(candidate, { currentStep: at, resumeStep: undefined });
  if (step) await answerQuestion(candidate, back, step);
  else await answerOther(candidate, back, at);
}

/** "Continue, later or start again?", under a reminder or before a restart. */
async function answerResume(candidate: CandidateDoc, turn: Turn, menu: string): Promise<void> {
  const { msg, text } = turn;

  // Its own rows and a plain yes or no, and nothing else. No model: the question
  // underneath may be the consent, and a "yes" said here is not a yes to that.
  // A number is left alone too, because it may be years of experience.
  const said =
    msg.replyId || !/^\s*\d+\s*$/.test(text)
      ? resolveLocally({
          step: pseudoStep(menu),
          choices: MENU_CHOICES[menu] ?? [],
          text,
          replyId: msg.replyId,
        })
      : undefined;

  if (said?.kind === 'matched') {
    await handleMenuAnswer(candidate, menu, said.ids[0]!);
  } else if (!msg.replyId && RESTART_WORDS.test(text)) {
    await handleMenuAnswer(candidate, menu, 'restart');
  } else if (!msg.replyId && saysNo(text)) {
    // "No" to "would you like to continue?", where no row says "later".
    await handleMenuAnswer(candidate, menu, 'later');
  } else if (said?.kind !== 'courtesy') {
    await answerUnderneath(candidate, turn);
  }
}

async function answerMenu(candidate: CandidateDoc, turn: Turn, menu: string): Promise<void> {
  const { msg, text } = turn;
  const registered = candidate.stage === 'REGISTRATION_COMPLETED';
  // An id asked for a second time comes with the way out for who has lost it.
  const choices =
    menu === MENU.trackId && candidate.candidateId
      ? [copy.CHOICE_FORGOT_ID]
      : (MENU_CHOICES[menu] ?? []);
  const again = (reason: Reason, other: MenuText = {}): Promise<void> =>
    repeatMenu(candidate, menu, turn, reason, {
      lead: leadFor(candidate, turn, menu, reason),
      choices,
      ...other,
    });

  if (turn.voiceNoteUnread || turn.unreadable) {
    await again(turn.voiceNoteUnread ? 'voice' : 'unreadable');
    return;
  }
  if (menu === MENU.resume || menu === MENU.reminder) {
    await answerResume(candidate, turn, menu);
    return;
  }
  if (await takeTyped(candidate, turn, menu)) return;

  const closes = menu === MENU.edit || menu === MENU.update || menu.startsWith('ask:');
  if (closes && !msg.replyId && saysNothingToChange(text)) {
    await closeMenu(candidate, registered ? copy.NOTED : undefined);
    return;
  }

  // An answer to the question underneath, typed past a menu nobody asked for.
  const under = candidate.resumeStep ? stepById(candidate.resumeStep) : undefined;
  if (menu === MENU.other && under && !msg.replyId && !mannersOf(text)) {
    const meant = resolveLocally({ step: under, choices: acceptedChoices(under, candidate), text });
    if (meant?.kind === 'matched') {
      await answerUnderneath(candidate, turn);
      return;
    }
  }

  const said = await readReply(turn, pseudoStep(menu), [
    ...choices,
    ...optionsBehind(candidate, menu),
  ]);

  switch (said.kind) {
    case 'matched': {
      const id = said.ids[0]!;
      const entry = stepById('entry');
      if (choices.some((c) => c.id === id)) await handleMenuAnswer(candidate, menu, id);
      else if (DOCUMENT_FALLBACKS.some((c) => c.id === id)) {
        await closeMenu(candidate, id === 'later' ? copy.WILL_WAIT : copy.NOTED);
      } else if (registered) await handleMenuAnswer(candidate, MENU.returning, id);
      else if (entry) await takeAnswer(candidate, turn, entry, said);
      return;
    }

    case 'courtesy':
      return;

    case 'greeting':
      if (registered) await repeatMenu(candidate, MENU.returning, turn, 'greeting', {});
      else if (turn.returning || menu.startsWith('ask:')) {
        await continueSession(candidate, turn.returning ? copy.WELCOME_BACK : copy.GREETING_CONTINUE);
      } else await again('greeting');
      return;

    case 'nudge':
      await again('nudge');
      return;

    case 'unavailable':
      await again('busy');
      return;

    case 'staff':
      await openMenu(candidate, MENU.other);
      return;

    case 'command':
      if (said.command === 'delete') await openMenu(candidate, MENU.delete);
      else if (candidate.consent?.given) await openMenu(candidate, MENU.update);
      else await again('nudge');
      return;

    default: {
      const answered = await answerFor(candidate, said, pseudoStep(menu).prompt.en, choices);
      if (answered.kind === 'staff') await openMenu(candidate, MENU.other);
      else if (answered.kind === 'answered') {
        await showMenu(candidate, menu, { lead: answered.text, choices });
      } else if (menu === MENU.certificate) await again('file', { lead: undefined });
      // "You can choose one of these" needs something to choose from.
      else if (said.kind === 'unrelated' && choices.length && menu !== MENU.trackId) {
        await again(
          'question',
          menu === MENU.other
            ? { body: copy.CANNOT_ANSWER, lead: undefined }
            : { lead: copy.CANNOT_ANSWER },
        );
      } else await again('unclear');
    }
  }
}

/* ---- nothing open ---- */

/** Somebody already registered, with nothing open but their menu (§20). */
async function answerRegistered(candidate: CandidateDoc, turn: Turn): Promise<void> {
  const { msg, text } = turn;
  const again = (reason: Reason, other: MenuText = {}): Promise<void> =>
    repeatMenu(candidate, MENU.returning, turn, reason, other);

  if (turn.voiceNoteUnread || turn.unreadable) {
    await again(turn.voiceNoteUnread ? 'voice' : 'unreadable', {
      body: turn.voiceNoteUnread ? copy.VOICE_NOT_UNDERSTOOD : copy.UNSUPPORTED_MESSAGE,
    });
    return;
  }
  // Nothing has been asked, so a yes or a no is only manners.
  if (!msg.replyId && (saysYes(text) || saysNothingToChange(text))) return;

  // "2" means a row only while the rows are on their screen.
  const open = candidate.currentStep === MENU.returning;
  const said = await readReply(
    { ...turn, returning: false },
    pseudoStep(MENU.returning),
    open ? copy.RETURNING_CHOICES : copy.RETURNING_CHOICES.map((c) => ({ ...c, hidden: true })),
  );

  switch (said.kind) {
    case 'matched':
      await handleMenuAnswer(candidate, MENU.returning, said.ids[0]!);
      return;

    case 'courtesy':
      return;

    case 'greeting':
    case 'nudge':
      // On another number the menu is not in front of them, however recent it is.
      if (turn.movedLine || !justShown(candidate, MENU.returning)) await again(said.kind);
      return;

    case 'staff':
      await openMenu(candidate, MENU.other);
      return;

    case 'command':
      await openMenu(candidate, said.command === 'delete' ? MENU.delete : MENU.update);
      return;

    case 'unavailable':
      await again('busy', { body: copy.BUSY_TRY_AGAIN });
      return;

    default: {
      const answered = await answerFor(
        candidate,
        said,
        copy.RETURNING_NO_ID.en.replace('{{name}}', ''),
        copy.RETURNING_CHOICES,
      );
      if (answered.kind === 'staff') await openMenu(candidate, MENU.other);
      else if (answered.kind === 'answered') {
        await reply(candidate, { kind: 'text', body: answered.text });
      } else await again('aside', { body: copy.CANNOT_ANSWER });
    }
  }
}

/**
 * Somebody with nothing open who is not registered: they said "later" to a
 * reminder, declined, or have just been told where an application stands.
 */
async function answerIdle(candidate: CandidateDoc, turn: Turn): Promise<void> {
  const { msg, text } = turn;

  // "Thanks" and "no" end a conversation that has stopped already.
  if (!msg.replyId && (msg.rawType === 'sticker' || saysNo(text) || isSmallTalk(text))) return;

  if (turn.voiceNoteUnread || turn.unreadable) {
    await repeatOpen(candidate, turn, turn.voiceNoteUnread ? 'voice' : 'unreadable');
    return;
  }

  // The welcome, or a question put aside with "later": it can be answered as if
  // it had been asked again.
  if (candidate.resumeStep || nextStep(candidate)?.id === 'entry') {
    await answerUnderneath(candidate, turn);
    return;
  }
  await continueSession(candidate, copy.WELCOME_BACK);
}

/** A business contact whose enquiry is in. They are told so once, not every time. */
async function answerSubmitted(candidate: CandidateDoc, turn: Turn): Promise<void> {
  const manners = mannersOf(turn.text);
  // "Hi" and a lone "sir" are somebody trying to get our attention. "Ok sir" is not.
  const speaksUp =
    !isSmallTalk(turn.text) &&
    (['greeting', 'hai', 'address', 'lost'] as const).some((manner) => manners?.has(manner));
  if (turn.msg.rawType === 'sticker' || (manners && !speaksUp)) return;
  await sayOnce(candidate, turn, 'b2b', 'submitted', () =>
    tell(candidate, copy.B2B_ALREADY_SUBMITTED),
  );
}

/**
 * Eligibility is final (§12, the minimum age). Deleting the profile stays
 * available for privacy; registration, updates and new files do not.
 */
async function answerNotEligible(candidate: CandidateDoc, turn: Turn): Promise<void> {
  const { msg, text } = turn;

  if (detectGlobalCommand(text, msg.replyId) === 'delete') {
    await openMenu(candidate, MENU.delete);
    return;
  }
  if (candidate.currentStep !== MENU.delete) {
    logger.info({ waId: candidate.waId }, 'inbound ignored: candidate is not eligible');
    return;
  }

  const said = await readReply(turn, pseudoStep(MENU.delete), copy.DELETE_CHOICES);
  if (said.kind === 'matched') await handleMenuAnswer(candidate, MENU.delete, said.ids[0]!);
  else if (said.kind !== 'courtesy') await repeatMenu(candidate, MENU.delete, turn, 'nudge', {});
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Documents, after extraction
 * ───────────────────────────────────────────────────────────────────────────*/

/**
 * Tells the candidate the file they sent is not the document that was asked for.
 *
 * Written by `respond.ts` rather than taken from `copy.ts`, because the useful
 * sentence names both halves — "that looks like your Aadhaar card, could you
 * send your CV?" — and fixed copy cannot name something the engine only found
 * out at runtime. It is fenced and guard-checked there, and it decides nothing:
 * the slot, the verdict and the next question are all settled before it is
 * called. When it declines, or the model call fails, the fixed copy says the
 * same thing in fewer words and in all three languages.
 */
async function wrongDocumentLead(
  candidate: CandidateDoc,
  docType: string,
  looksLike?: string,
): Promise<string> {
  const name = (
    await renderMessage(requirementFor(docType)?.label ?? copy.DOCUMENT_THIS_ONE, candidate)
  ).body;

  const appearsToBe = looksLike
    ? (await renderMessage(requirementFor(looksLike)?.label ?? copy.DOCUMENT_THIS_ONE, candidate))
        .body
    : undefined;

  const written = await explainWrongDocument({
    expected: name,
    appearsToBe,
    language: candidate.language,
    languageOther: candidate.languageOther,
  });

  if (written.kind === 'answered') return written.text;

  // `DOCUMENT_WRONG_TYPE` claims to know what the file is not; without an
  // identification the honest fixed line is the one that only says it could not
  // be read.
  return (
    await renderMessage(
      looksLike ? copy.DOCUMENT_WRONG_TYPE : copy.DOCUMENT_NOT_READ,
      candidate,
      { document: name },
    )
  ).body;
}

/**
 * What to say about an upload that could not be used, in the contact's language.
 *
 * Returned rather than sent, so the caller can put it on the same message as the
 * question it belongs to. What went wrong decides the wording: telling someone
 * to "resend all pages" when the extractor got nothing at all — or when they
 * sent the wrong card — is advice they cannot act on, and they send the same
 * file again.
 */
async function unusableUploadLead(
  candidate: CandidateDoc,
  docType: string,
  outcome: DocumentOutcome,
): Promise<string> {
  if (outcome.verdict === 'wrong_document') {
    return wrongDocumentLead(candidate, docType, outcome.looksLike);
  }

  if (outcome.verdict === 'locked') {
    return (await renderMessage(copy.DOCUMENT_LOCKED, candidate)).body;
  }

  if (outcome.verdict === 'unreadable') {
    return (await renderMessage(copy.DOCUMENT_UNREADABLE, candidate)).body;
  }

  const documentName = (
    await renderMessage(requirementFor(docType)?.label ?? copy.DOCUMENT_THIS_ONE, candidate)
  ).body;

  if (outcome.verdict === 'empty') {
    return (await renderMessage(copy.DOCUMENT_NOT_READ, candidate, { document: documentName })).body;
  }

  const detail = outcome.missingPages?.length
    ? (
        await renderMessage(copy.DOCUMENT_PAGES, candidate, {
          pages: outcome.missingPages.join(', '),
        })
      ).body
    : (await renderMessage(copy.DOCUMENT_ALL_PAGES, candidate)).body;

  return (await renderMessage(copy.DOCUMENT_INCOMPLETE, candidate, { detail })).body;
}

/** Says that a file arrived, or leaves that to whoever reads it. */
async function acknowledgeDocument(
  candidate: CandidateDoc,
  turn: Turn,
  { docType, joinedBurst, insteadOf, unclear, problem, also }: Ingested & { docType: string },
): Promise<void> {
  // A further page of a document that is already being read.
  if (joinedBurst && GATED.has(docType)) {
    logger.info(
      { waId: candidate.waId, docType },
      'further page of a document already being read; not acknowledged a second time',
    );
    return;
  }

  // Ahead of the questions that come before files. It is kept, and the question
  // on their screen is still the one to answer.
  if (!candidate.consent?.given && candidate.enquiry !== 'b2b') {
    await repeatOpen(candidate, turn, problem ?? 'saved');
    return;
  }

  if (docType === 'job_poster') {
    await answerJobPoster(candidate);
    return;
  }

  // Not one of their documents at all, or nobody can tell. It is kept, and they
  // are told so with the question that is still waiting.
  if (insteadOf || unclear || problem) {
    const reason = problem ?? 'wrong_file';
    const lead = problem
      ? (await renderMessage(LEADS[problem]!, candidate)).body
      : insteadOf
      ? (
          await renderMessage(copy.DOCUMENT_WRONG_TYPE, candidate, {
            document: (
              await renderMessage(requirementFor(insteadOf)?.label ?? copy.DOCUMENT_THIS_ONE, candidate)
            ).body,
          })
        ).body
      : (await renderMessage(copy.DOCUMENT_UNREADABLE, candidate)).body;
    const open = candidate.currentStep ?? '';
    const step = stepById(open);
    if (step) await repeatQuestion(candidate, step, turn, reason, lead);
    else {
      await sayOnce(candidate, turn, open, reason, () =>
        reply(candidate, { kind: 'text', body: lead }),
      );
    }
    return;
  }

  // Several documents in one file, named together. Each is still read, and only
  // something wrong with one of them is mentioned after this.
  if (also?.length) {
    await tell(candidate, copy.FILES_FOUND, {
      items: await documentNames(candidate, [docType, ...also]),
    });
    return;
  }

  // §5 wants the CV confirmed at once. The questions it answers wait for it.
  if (docType === 'cv') {
    await tell(candidate, candidate.completedAt ? copy.CV_UPDATED : copy.CV_RECEIVED);
    return;
  }

  // §14 forbids "received" before it is known to be usable. Most are read in a
  // few seconds and get one message that says so; `noteSlowDocument` is for the
  // ones that are not.
  if (GATED.has(docType)) {
    await queue.enqueue(
      'document_note',
      { waId: candidate.waId, docType, since: Date.now() },
      { delayMs: TUNABLES.checkingNoteSeconds * 1000 },
    );
    return;
  }

  // Nothing is read from this one, so the next question follows in the same
  // message. Several files sent together are acknowledged once, by the last.
  if (candidate.enquiry !== 'b2b' && (await moreFilesComing(turn.msg))) return;
  await askNextQuestion(candidate, copy.DOCUMENT_RECEIVED, { ack: true });
}

/**
 * Says that a document is still being read, when that takes long enough for
 * them to wonder. Queued as the file arrives; anything said since stands in
 * for it.
 */
export async function noteSlowDocument(note: {
  waId: string;
  docType: string;
  since: number;
}): Promise<void> {
  const candidate = await findConversation(note.waId);
  if (!candidate) return;
  if (['HUMAN_HANDOFF', 'DELETED', 'NOT_ELIGIBLE'].includes(candidate.stage)) return;
  if (!candidate.consent?.given && candidate.enquiry !== 'b2b') return;
  if (candidate.documents?.[note.docType]?.status !== 'ocr_queued') return;
  if ((candidate.lastOutboundAt?.getTime() ?? 0) > note.since) return;

  await tell(candidate, copy.CHECKING_DOCUMENT);
}

/**
 * Answers a job poster once it is known to be one.
 *
 * Called by the OCR worker when a photo filed as a passport or an Aadhaar turns
 * out to be a poster (`ocr/veris.ts`), under the candidate's lock.
 */
export async function acknowledgeJobPoster(candidateId: ObjectId, since?: Date): Promise<void> {
  const candidate = await findConversationById(candidateId);
  if (!candidate) return;
  await answerJobPoster(candidate, since);
}

/**
 * What a job poster is answered with.
 *
 * Somebody registered is asked whether staff should call them about it, which
 * is the one way a poster reaches a person. Anybody else has it saved and is
 * taken back to the question they are on. Several posters sent together get one
 * reply, and none gets a reply before the consent, which has already said that
 * the file was saved.
 */
async function answerJobPoster(candidate: CandidateDoc, since?: Date): Promise<void> {
  candidate.documents = withMissingSlots(candidate.documents);
  candidate.profile ??= {};
  candidate.fieldMeta ??= {};
  candidate.history ??= [];

  const now = new Date();
  const toldAt = candidate.jobPosters?.toldAt;
  const answered =
    !!toldAt && now.getTime() - new Date(toldAt).getTime() < TUNABLES.asideQuietMinutes * 60_000;
  const speaks =
    !answered &&
    !!candidate.consent?.given &&
    !['HUMAN_HANDOFF', 'DELETED', 'NOT_ELIGIBLE'].includes(candidate.stage);

  await setState(candidate, {
    jobPosters: {
      count: (candidate.jobPosters?.count ?? 0) + 1,
      lastAt: now,
      ...(speaks ? { toldAt: now } : toldAt ? { toldAt } : {}),
    },
  });
  await recordAudit({
    waId: candidate.waId,
    candidateId: candidate.candidateId,
    event: 'job_poster_received',
    detail: speaks ? 'answered' : 'kept without a reply',
  });
  if (!speaks) return;

  if (candidate.completedAt && candidate.candidateId) {
    await openMenu(candidate, MENU.poster);
    return;
  }
  await askNextQuestion(
    candidate,
    candidate.enquiry === 'apply' ? copy.JOB_POSTER_APPLY : copy.JOB_POSTER_SAVED,
    { ack: true, since },
  );
}

export interface DocumentOutcome {
  complete: boolean;
  /**
   * What was wrong with the upload, which decides which re-ask is sent.
   * Optional so callers with nothing to report (a skipped extraction) can omit
   * it; absent behaves as the generic "pages missing or unclear" re-ask.
   */
  verdict?: 'ok' | 'pages' | 'unreadable' | 'empty' | 'wrong_document' | 'locked' | 'for_staff';
  /** Plain-language problems, for the candidate-facing re-ask. */
  problems: string[];
  missingPages?: number[];
  /** On `wrong_document`: which document the upload appears to be, if known. */
  looksLike?: string;
}

/** Records the extraction verdict against the slot. Called by the OCR worker. */
export async function markSlotFromOcr(
  candidateId: ObjectId,
  docType: string,
  status: 'ocr_queued' | 'ocr_done' | 'ocr_failed' | 'needs_review' | 'incomplete',
  uploadId?: ObjectId,
): Promise<void> {
  const record = await findConversationById(candidateId);
  if (!record) return;

  await recordsFor(record.enquiry).updateOne(
    { _id: candidateId },
    {
      $set: {
        [`documents.${docType}.status`]: status,
        ...(uploadId ? { [`documents.${docType}.documentId`]: uploadId } : {}),
        updatedAt: new Date(),
      },
    },
  );
}

/**
 * Puts a slot back in step with the uploads it actually holds.
 *
 * Called after an upload is moved out of a slot it never belonged in. The slot
 * status was set from the file that has just left, so it says `ocr_done` about
 * an extraction of somebody's Aadhaar under the résumé extractor — and the flow
 * reads that as "the CV is on file" and never asks again.
 *
 * The status is derived from whatever upload is current now, rather than
 * remembered, because the slot has just changed underneath and remembering is
 * what got it wrong in the first place. An empty slot goes back to `pending`,
 * which is what makes the question askable again.
 */
/**
 * The status a slot should have, given the extraction state of the upload it
 * holds.
 *
 * Its own function because it is derived in one place and asserted in another,
 * and because the mapping is where this is most likely to go quietly wrong: a
 * slot claiming `ocr_done` about a document that has left is a slot the flow
 * reads as answered, and the question is never asked again.
 *
 * No upload means `pending`, which is what makes the question askable again —
 * the point of re-deriving at all.
 */
export function slotStatusFor(ocr: UploadOcr | undefined): DocumentStatus {
  if (!ocr) return 'pending';
  if (ocr.status === 'queued' || ocr.status === 'running') return 'ocr_queued';
  if (ocr.status === 'failed') return ocr.completeness?.complete === false ? 'incomplete' : 'ocr_failed';
  if (ocr.status === 'skipped') return 'received';
  if (ocr.completeness && !ocr.completeness.complete) return 'incomplete';
  if (ocr.needsReview) return 'needs_review';
  return ocr.status === 'done' ? 'ocr_done' : 'received';
}

export async function resyncSlotFromUploads(
  candidateId: ObjectId,
  docType: string,
): Promise<void> {
  const candidate = await findConversationById(candidateId);
  if (!candidate) return;

  const upload = await currentUpload(candidate.waId, docType);
  const slots = withMissingSlots(candidate.documents);
  const slot = slots[docType]!;
  const status = slotStatusFor(upload?.ocr);

  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidateId },
    {
      $set: {
        [`documents.${docType}`]: {
          ...slot,
          status,
          documentId: upload?.uploadId,
          // The note belonged to the file that has gone. Keeping it would have
          // the candidate re-asked with a complaint about a document that is
          // no longer in this slot.
          note: undefined,
          updatedAt: new Date(),
        },
        updatedAt: new Date(),
      },
    },
  );

  logger.info({ waId: candidate.waId, docType, status }, 'document slot re-derived from its uploads');
}

/**
 * Records which of the Aadhaar's four core fields an upload gave up (§15).
 *
 * The union across every Aadhaar this candidate has sent, because a front and a
 * back are two files and one card. What it decides is whether the back page is
 * asked for at all: a card sent as a PDF, as two images at once, or as one photo
 * of both sides yields all four in a single upload, and asking for "the other
 * side" then is asking for something already on file (§1).
 *
 * Written straight rather than through `buildProfileWrite`. That function weighs
 * provenance and refuses a weaker source, which is exactly right for a name and
 * exactly wrong for a set that has to grow as more of the card is read.
 */
export async function recordAadhaarCoverage(
  candidateId: ObjectId,
  docType: string,
  fields: OcrField[],
): Promise<void> {
  if (!AADHAAR_KINDS.has(docType)) return;

  const candidate = await findConversationById(candidateId);
  if (!candidate) return;

  const read = new Set(candidate.profile?.aadhaarFieldsRead ?? []);
  const before = read.size;

  for (const key of TUNABLES.aadhaarRequiredFields) {
    const found = fields.find((f) => f.key === key && f.value.trim().length > 0);
    if (found) read.add(key);
  }

  if (read.size === before) return;

  const merged = [...read];
  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidateId },
    { $set: { 'profile.aadhaarFieldsRead': merged, updatedAt: new Date() } },
  );

  logger.info(
    { waId: candidate.waId, docType, read: merged },
    'aadhaar fields read so far',
  );
}

/** Candidate Aadhaar slots. B2B identity files are intentionally never read. */
const AADHAAR_KINDS = new Set(['aadhaar', 'aadhaar_back']);


/**
 * Merges what a document yielded into the profile (§5).
 *
 * Everything written here is marked as coming from the document and unverified.
 * §27 is explicit that extracted data is not verified identity information, and
 * `buildProfileWrite` will not let it overwrite anything the candidate typed.
 */
export async function mergeExtractedProfile(
  candidateId: ObjectId,
  patch: Record<string, unknown>,
  source: 'cv' | 'document',
  confidence: number | null,
  nationalitySource?: 'cv' | 'passport',
): Promise<void> {
  const candidate = await findConversationById(candidateId);
  if (!candidate) return;

  candidate.profile ??= {};
  candidate.fieldMeta ??= {};

  const write = buildProfileWrite(candidate, patch, { source, confidence });
  if (Object.keys(write.set).length) {
    await recordsFor(candidate.enquiry).updateOne(
      { _id: candidateId },
      {
        $set: { ...write.set, updatedAt: new Date() },
        $push: { history: { $each: write.changes } },
      },
    );

    logger.info(
      { waId: candidate.waId, source, fields: Object.keys(patch).length },
      'profile updated from an extracted document',
    );
  }

  // This is an eligibility fact even when provenance rules keep a stronger
  // chat-entered nationality as the profile's display value.
  if (
    nationalitySource &&
    (await stopIfNonIndianNationality(candidate, patch.nationality, nationalitySource))
  ) return;

  // §27 — an automated overseas-work registration is not the right thing to run
  // with a minor, and this is now the only place a date of birth comes from.
  //
  // The flow stopped asking for one: it is on the Aadhaar and it is on the
  // passport, both of which are read, and a date typed from memory is the least
  // reliable thing on a record. That moved the age check here with it. Checked
  // against what was written rather than what was extracted, so a date the
  // profile refused — a weaker source than one already on file — cannot trigger
  // it.
  const written = write.set['profile.dateOfBirth'];
  if (typeof written === 'string') await stopIfUnderAge(candidate, written, source);

}

async function stopIfNonIndianNationality(
  candidate: CandidateDoc,
  nationality: unknown,
  source: 'cv' | 'passport',
): Promise<boolean> {
  if (nationalityBlocked(candidate)) {
    await purgeCandidateData(candidate.waId);
    return true;
  }

  const decision = nationalityDecision(nationality);
  if (decision === 'unknown') return false;

  // Passport is the authoritative nationality document. A later CV extraction
  // cannot weaken or replace a passport-based decision.
  if (candidate.nationalityCheck?.source === 'passport' && source === 'cv') return false;

  const check: NonNullable<CandidateDoc['nationalityCheck']> = {
    status: decision === 'indian' ? 'indian' : 'not_eligible',
    nationality: String(nationality).trim(),
    source,
    at: new Date(),
  };

  if (decision === 'indian') {
    await setState(candidate, { nationalityCheck: check });
    return false;
  }

  await setState(candidate, {
    nationalityCheck: check,
    stage: 'NOT_ELIGIBLE',
    status: 'not_eligible',
    currentStep: undefined,
    editQueue: [],
    sessionEndedAt: new Date(),
  });

  // The refusal needs the conversation record for language and delivery, but
  // it must be the last use of that record. Even if Meta refuses the outbound
  // message, the eligibility decision still requires the data to be removed.
  try {
    await tell(candidate, copy.NATIONALITY_NOT_SUPPORTED);
    await closeOpenSession(candidate.waId);
  } finally {
    const purged = await purgeCandidateData(candidate.waId);
    logger.info(
      { waId: candidate.waId, source, ...purged },
      'registration stopped and candidate data purged: nationality not supported',
    );
  }
  return true;
}

/**
 * Ends the conversation where an extracted date of birth makes the candidate a
 * minor (§27).
 *
 * Said once. `ageFlagged` marks it, because a candidate who sends an Aadhaar and
 * then a passport has two documents carrying the same date, and being told twice
 * that a person will be in touch reads as the bot having lost the thread.
 */
async function stopIfUnderAge(
  candidate: CandidateDoc,
  dateOfBirth: string,
  source: 'cv' | 'document',
): Promise<void> {
  if (candidate.stage === 'NOT_ELIGIBLE' || candidate.ageFlagged) return;

  const age = ageFrom(dateOfBirth);
  if (age === undefined || age >= TUNABLES.minimumAge) return;

  const now = new Date();
  await setState(candidate, {
    ageFlagged: true,
    stage: 'NOT_ELIGIBLE',
    status: 'not_eligible',
    currentStep: undefined,
    editQueue: [],
    sessionEndedAt: now,
  });
  logger.warn(
    { waId: candidate.waId, age, source },
    'the date of birth read off a document gives an age below the minimum',
  );

  await tell(candidate, copy.AGE_HANDOFF);
  await closeOpenSession(candidate.waId);
  await recordAudit({
    waId: candidate.waId,
    candidateId: candidate.candidateId,
    event: 'eligibility_blocked',
    detail: `${source} gives a date of birth with an age of ${age}`,
  });
}

/**
 * Whether this upload is still the one the slot is waiting on.
 *
 * People send the front and the back together, seconds apart. Both land in the
 * slot the bot last asked for, the second superseding the first, and both are
 * read — so two verdicts come back about a slot that now holds only the second
 * file. Acting on the older one talks over the newer, and marks a good upload
 * unreadable because a file it replaced was.
 *
 * The current upload is the one the slot points at. Anything else is history.
 */
function isCurrentUpload(candidate: CandidateDoc, docType: string, uploadId: ObjectId): boolean {
  const current = withMissingSlots(candidate.documents)[docType]?.documentId;
  return !!current && current.equals(uploadId);
}

/**
 * The same question, for the OCR worker, which holds an id rather than a record.
 *
 * Asked once under the candidate lock, before anything an extraction produces is
 * written anywhere — the slot status, the profile, the identity comparison and
 * the reply all belong to the upload the slot is actually waiting on.
 */
export async function uploadStillCurrent(
  candidateId: ObjectId,
  docType: string,
  uploadId: ObjectId,
): Promise<boolean> {
  const candidate = await findConversationById(candidateId);
  return !!candidate && isCurrentUpload(candidate, docType, uploadId);
}

/**
 * Called by the OCR worker once a document has been read.
 *
 * This is what moves the conversation on after a gated upload: an unusable
 * document is sent back with what is wrong (§14), and a good one is
 * acknowledged and followed by the next question, in one message.
 *
 * Called on the failure path too, so a candidate is never left waiting on an
 * extraction that never finished.
 */
export async function resumeAfterDocument(
  candidateId: ObjectId,
  docType: string,
  outcome: DocumentOutcome,
  uploadId?: ObjectId,
): Promise<void> {
  const candidate = await findConversationById(candidateId);
  if (!candidate) return;

  candidate.documents = withMissingSlots(candidate.documents);
  candidate.profile ??= {};
  candidate.fieldMeta ??= {};
  candidate.history ??= [];

  // Staff have it, or the record is gone — either way, do not interject.
  if (
    candidate.stage === 'HUMAN_HANDOFF' ||
    candidate.stage === 'DELETED' ||
    candidate.stage === 'NOT_ELIGIBLE'
  ) return;
  if (!GATED.has(docType)) return;

  if (uploadId && !isCurrentUpload(candidate, docType, uploadId)) {
    logger.info(
      { waId: candidate.waId, docType, uploadId: uploadId.toHexString() },
      'ignored an extraction verdict for an upload that has since been replaced',
    );
    return;
  }

  // A first contact can include a CV, so OCR may finish before the opening
  // questions do. A background result must never advance past consent. The
  // document stays filed and the ordinary flow will skip it after consent.
  if (!candidate.consent?.given) {
    logger.info(
      { waId: candidate.waId, docType },
      'document processed before consent; conversation remains behind consent gate',
    );
    return;
  }

  // Staff are talking to them. What was read is kept, a page that could not be
  // read is asked for once the bot has the chat again, and nothing is said now.
  if (await staffAreAnswering(candidate.waId, candidate.phoneNumberId)) {
    if (outcome.complete) await exportAfterExtraction(candidate);
    else if (docType !== 'cv') {
      await markSlot(candidate, docType, 'incomplete', outcome.problems.join('; '));
    }
    return;
  }

  // They may have gone on talking while it was read. A question that has been
  // put to them since the file came in is not put to them twice.
  const asking: Asking = { ack: true, since: uploadId?.getTimestamp() };

  // A CV is never re-requested for being hard to read. It is a convenience: what
  // it yields skips questions, and what it does not, the flow simply asks (§5).
  //
  // A file that is not a CV at all is a different matter, and it used to be
  // silent: the wrong scan picked out of a gallery went through the resume
  // extractor, yielded nothing, and the slot was marked done while the bot
  // moved on to the next question. The candidate was never told they had sent
  // the wrong file, and the CV they meant to send never arrived.
  if (docType === 'cv') {
    // The file itself satisfies the CV step. A partial extraction only means
    // that the unanswered profile fields must be collected in chat.
    if (outcome.verdict !== 'locked' && (outcome.complete || candidate.documents.cv?.documentId)) {
      await askNextQuestion(candidate, undefined, asking);
      return;
    }

    const slot = candidate.documents.cv!;
    await markSlot(candidate, 'cv', 'incomplete', outcome.problems.join('; '));

    // Asked for twice already — the CV is optional, so stop chasing it and let
    // the flow collect the same details by question instead (§5).
    if (slot.askedCount >= TUNABLES.maxAsksPerDocument) {
      await askNextQuestion(candidate, undefined, asking);
      return;
    }

    await askNextQuestion(
      candidate,
      outcome.verdict === 'locked'
        ? await unusableUploadLead(candidate, 'cv', outcome)
        : await wrongDocumentLead(candidate, 'cv', outcome.looksLike),
      asking,
    );
    return;
  }

  if (!outcome.complete) {
    const slot = candidate.documents[docType]!;
    await markSlot(candidate, docType, 'incomplete', outcome.problems.join('; '));

    const b2b = candidate.enquiry === 'b2b';
    const ceiling = b2b ? TUNABLES.maxAsksPerB2bDocument : TUNABLES.maxAsksPerDocument;

    if (slot.askedCount >= ceiling) {
      // The B2B branch never walks past a document it could not read — there is
      // no next question worth asking without it — so it stops and fetches a
      // person instead of moving on.
      if (b2b) {
        await tell(candidate, copy.STUCK);
        await recordAudit({
          waId: candidate.waId,
          candidateId: candidate.candidateId,
          event: 'document_rejected',
          detail: `"${docType}" remained unreadable after ${slot.askedCount} attempts`,
        });
        return;
      }

      // A candidate's is optional: asking a third time for the same unreadable
      // document is worse for them than letting staff sort it out on a call.
      await recordsFor(candidate.enquiry).updateOne(
        { _id: candidateId },
        { $set: { status: 'documents_incomplete' as CandidateStatus, updatedAt: new Date() } },
      );
      // Somebody already registered has no next question, only the file they
      // have just sent, so they are told what was wrong with it.
      const lead = candidate.completedAt
        ? await unusableUploadLead(candidate, docType, outcome)
        : undefined;
      await askNextQuestion(candidate, lead, asking);
      return;
    }

    // One message, not two. Sent apart, the explanation and the question it
    // belongs to are two bubbles for one event, and on a phone the question can
    // arrive above the sentence explaining it — which is exactly how "send it
    // again" ended up reading as if the bot had already moved on.
    await askNextQuestion(candidate, await unusableUploadLead(candidate, docType, outcome), asking);
    return;
  }

  // §12 — whether the passport is in date, decided from the page rather than
  // from memory.
  //
  // The flow stopped asking "is it valid?" and "when does it expire?" because a
  // date typed from memory is the least reliable thing on a record: people read
  // the issue date, misremember the year, or type today's. The extractor has
  // just read the real one, `mergeExtractedProfile` has already written it, and
  // this is the first moment the answer is actually known.
  //
  // Neither answer stops the conversation: the passport is on file, staff can
  // see the flag, and telling someone their renewal is due is not a reason to
  // refuse their registration.
  const validity = docType === 'passport' ? passportValidityNews(candidate) : undefined;

  const received = docType === 'passport' ? copy.PASSPORT_RECEIVED : copy.AADHAAR_RECEIVED;
  // Named already when the file came in, if it held other documents too.
  const upload = uploadId && (await findUpload(candidate.waId, docType, uploadId));
  const lines: string[] = [];
  if (outcome.verdict === 'for_staff') {
    lines.push(
      (
        await renderMessage(copy.DOCUMENT_FOR_STAFF, candidate, {
          document: await documentNames(candidate, [docType]),
        })
      ).body,
    );
  } else if (!upload?.fromBundle) lines.push(await leadText(candidate, received));
  if (validity) {
    lines.push(
      (
        await renderMessage(
          validity.expired ? copy.PASSPORT_EXPIRED : copy.PASSPORT_EXPIRING_SOON,
          candidate,
          { expiry: validity.expiry },
        )
      ).body,
    );
  }

  // The ATS holds a row per upload with what was read off it, and this is the
  // moment there is something to read. Only once the conversation has produced
  // a record worth exporting — before that, completion will carry it.
  await exportAfterExtraction(candidate);

  await askNextQuestion(candidate, lines.join('\n\n') || undefined, asking);
  if (validity) await recordPassportValidity(candidate, validity);
}

/**
 * Re-exports a conversation whose documents have just changed.
 *
 * An extraction finishes on its own schedule, and often after the candidate has
 * been told they are registered — a passport sent at the last question is still
 * with Veris when the confirmation is tapped. The export at completion writes
 * the upload with whatever was known then; this writes it again once the fields
 * exist.
 *
 * Only for a conversation that has already been exported, which `candidateId`
 * marks: a document arriving mid-registration will be carried by the completion
 * export anyway, and exporting a half-answered profile would put a row in front
 * of a recruiter for somebody who has not finished.
 */
async function exportAfterExtraction(candidate: CandidateDoc): Promise<void> {
  const exported = candidate.enquiry === 'b2b' ? candidate.completedAt : candidate.candidateId;
  if (!exported) return;
  await queue.enqueue('ats_export', { waId: candidate.waId });
}

interface PassportValidity {
  expiry: string;
  expired: boolean;
}

/**
 * What the passport says about its expiry, where the candidate should know.
 *
 * Once per expiry date rather than once per upload: a candidate who sends a
 * clearer photo of the same expired passport has already been told.
 */
function passportValidityNews(candidate: CandidateDoc): PassportValidity | undefined {
  const expiry = candidate.profile?.passportExpiry;
  if (!expiry || candidate.profile.passportExpiryNotifiedFor === expiry) return undefined;

  const flag = passportExpiryFlag(candidate.profile);
  if (!flag || (!flag.expired && !flag.expiringSoon)) return undefined;
  return { expiry, expired: flag.expired };
}

/** Marks them as told. After the message is sent, so that a failed send is tried again. */
async function recordPassportValidity(
  candidate: CandidateDoc,
  { expiry, expired }: PassportValidity,
): Promise<void> {
  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidate._id },
    { $set: { 'profile.passportExpiryNotifiedFor': expiry, updatedAt: new Date() } },
  );
  candidate.profile.passportExpiryNotifiedFor = expiry;

  await recordAudit({
    waId: candidate.waId,
    candidateId: candidate.candidateId,
    event: expired ? 'passport_expired' : 'passport_expiring_soon',
    detail: `expiry ${expiry} read from the passport`,
  });

  logger.info(
    { waId: candidate.waId, expiry, expired },
    'candidate told what the passport says about its expiry',
  );
}

/**
 * Raised once, when documents disagree about who the candidate is (§17).
 *
 * For staff only. §17 forbids running the investigation over WhatsApp, so there
 * is nothing the candidate could do about it from here, and a message saying
 * their details do not match only alarmed people in the middle of registering.
 */
export async function flagIdentityMismatch(
  candidateId: ObjectId,
  differences: string[],
): Promise<void> {
  const candidate = await findConversationById(candidateId);
  if (!candidate || candidate.profile?.identityFlagged) return;

  await recordsFor(candidate.enquiry).updateOne(
    { _id: candidateId },
    {
      $set: {
        'profile.identityFlagged': true,
        status: 'manual_review' as CandidateStatus,
        updatedAt: new Date(),
      },
    },
  );

  logger.warn({ waId: candidate.waId, differences }, 'identity mismatch flagged for staff');
}

/* ─────────────────────────────────────────────────────────────────────────────
 * §21  The one reminder
 * ───────────────────────────────────────────────────────────────────────────*/

/**
 * How long somebody must have been quiet to be reminded now, in minutes, or
 * undefined while it is too early or too late in the day to write to anybody.
 *
 * A reminder that falls due at night waits for the morning. For somebody whose
 * 24-hour window closes before then the morning is too late — only a template
 * may be sent by that time — so the last hour of the evening takes them early.
 */
function reminderDueAfter(now: Date): number | undefined {
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const read = (type: 'hour' | 'minute'): number =>
    Number(clock.find((part) => part.type === type)?.value);

  const { reminderFromHour: from, reminderUntilHour: until, reminderAfterHours } = TUNABLES;
  const hour = read('hour');
  if (hour < from || hour >= until) return undefined;

  const usual = reminderAfterHours * 60;
  if (hour !== until - 1) return usual;
  // Half an hour over, so that a window closing just after the morning starts
  // does not depend on the first sweep of the day landing before it.
  return Math.min(usual, (hour - from) * 60 + read('minute') - 30);
}

/**
 * Sends the single permitted reminder to candidates who stopped mid-registration.
 *
 * "Exactly one" is enforced by claiming `reminderSentAt` before sending, not by
 * the schedule — so a restart, a duplicate cron, or a second instance cannot
 * produce a second one.
 */
export async function sendReminders(limit = 50, now = new Date()): Promise<number> {
  const quietFor = reminderDueAfter(now);
  if (quietFor === undefined) return 0;
  const cutoff = new Date(now.getTime() - quietFor * 60_000);

  // Candidates only. §21's reminder is written for someone part-way through a
  // registration; a business contact has none to be reminded about, and
  // `B2B_PENDING` is deliberately absent from the stages below.
  const stalled = await candidates()
    .find({
      reminderSentAt: { $exists: false },
      lastInboundAt: { $lt: cutoff },
      stage: {
        $in: [
          'CONSENT_PENDING',
          'CV_PENDING',
          'BASIC_DETAILS_PENDING',
          'JOB_PREFERENCE_PENDING',
          'DOCUMENTS_PENDING',
          'CONFIRMATION_PENDING',
        ] as ConversationStage[],
      },
      status: { $nin: ['not_interested', 'consent_withdrawn'] as CandidateStatus[] },
      // Not a staff enquiry. Those live in `candidates` and pass through the
      // same stages, but §21's reminder is written for somebody part-way
      // through a registration and there is none here to be reminded about —
      // the same reason `B2B_PENDING` is absent from the stages above.
      enquiry: { $ne: 'staff' },
    })
    .limit(limit)
    .toArray();

  let sent = 0;

  for (const candidate of stalled) {
    candidate.documents = withMissingSlots(candidate.documents);
    candidate.profile ??= {};

    // Before the claim, so the one reminder is still theirs to have later.
    if (await staffAreAnswering(candidate.waId, candidate.phoneNumberId)) continue;

    // Claimed before sending. If the send then fails the candidate is not
    // reminded — which is the right way round: §21 permits one reminder, not one
    // attempt per restart.
    const claimed = await candidates().updateOne(
      { _id: candidate._id, reminderSentAt: { $exists: false } },
      { $set: { reminderSentAt: new Date(), updatedAt: new Date() } },
    );
    if (!claimed.modifiedCount) continue;

    const insideWindow = (candidate.windowExpiresAt?.getTime() ?? 0) > now.getTime();

    try {
      // After the claim, so a skipped record is not picked up again every run.
      const blocked = await candidateSendBlocked(candidate.phone);
      if (blocked) {
        logger.info(
          { waId: candidate.waId, reason: blocked },
          'reminder not sent: number is outside the candidate workflow',
        );
        continue;
      }

      if (insideWindow) {
        await openMenu(candidate, MENU.reminder);
      } else {
        // Outside the window, only an approved template may be sent (§27).
        await sendReengagementTemplate(candidate.phone, candidate.phoneNumberId);
        await appendTurn({
          waId: candidate.waId,
          direction: 'outbound',
          type: 'template',
          text: '[re-engagement template]',
          at: new Date(),
        });
      }

      await recordAudit({
        waId: candidate.waId,
        candidateId: candidate.candidateId,
        event: 'reminder_sent',
        detail: insideWindow ? 'in-window message' : 'approved template',
      });
      sent += 1;
    } catch (err) {
      logger.error({ err, waId: candidate.waId }, 'reminder failed to send');
    }
  }

  if (sent) logger.info({ sent }, 'reminders sent');
  return sent;
}
