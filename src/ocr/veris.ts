import { ObjectId } from 'mongodb';
import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  addUpload,
  claimExtraction,
  currentUpload,
  documentsFor,
  documentStoreFor,
  dueExtractions,
  findConversationById,
  findUpload,
  flattenUploads,
  markUploadRefiled,
  promoteUpload,
  releaseExtraction,
  restoreCurrentUpload,
  sectionUploads,
  updateUpload,
  type DocumentUpload,
  type DueExtraction,
  type OcrField,
  type UploadOcr,
} from '../db/models.js';
import { recordOcrJob } from '../ingestion/ledger.js';
import {
  JobQueueFullError,
  nextPollDelayMs,
  ocrIdempotencyKey,
  pollOcrJob,
  retryFailedJob,
  serviceStillWorking,
  shouldRetryFailedJob,
  submitOcrJob,
  VerisJobError_,
  type JobResponse,
} from './jobs.js';
import { readFile, saveFile } from '../storage/index.js';
import { queue, withCandidateLock } from '../queue/index.js';
import { TUNABLES } from '../conversation/rules.js';
import { aadhaarFullyRead, requirementFor } from '../conversation/checklist.js';
import { looksLikeJobPoster } from '../conversation/poster.js';
import { shorterCopy } from '../conversation/filetype.js';
import { looksLikeAdvertText } from '../conversation/checklist.js';
import {
  acknowledgeJobPoster,
  flagIdentityMismatch,
  markSlotFromOcr,
  mergeExtractedProfile,
  recordAadhaarCoverage,
  resumeAfterDocument,
  scheduleCrmSync,
  resyncSlotFromUploads,
  uploadStillCurrent,
} from '../conversation/engine.js';
import { nationalityBlocked } from '../conversation/eligibility.js';
import {
  extractFromCv,
  identityFromDocument,
  identityKind,
  parseMrzDate,
  profileFromIdentityDocument,
} from '../conversation/cv.js';
import { compareIdentity } from '../conversation/profile.js';
import type { CandidateProfile } from '../db/models.js';

/**
 * Veris (RecursAI) OCR client — https://veris.recursai.in
 *
 * Three extractors, each with its own route, form field, and response shape:
 *
 *   passport  POST /v1/passport/extract   field "image"  → MRZ + check digits
 *   resume    POST /v1/resume/extract     field "image"  → structured CV fields
 *   aadhaar   POST /v1/aadhaar/extract    field "image"  → named Aadhaar fields
 *
 * Three, and only three. Veris also publishes a generic `/v1/document/extract`
 * that returns page text plus whatever key/value pairs it happened to find, and
 * PAN cards, driving licences and loose certificates used to go through it. They
 * no longer do: nothing on those answers a question the flow asks, so they are
 * stored and left alone (`ocr: 'none'` in `rules.ts`), and the generic route is
 * gone from this file so a checklist edit cannot quietly send an identifier
 * back through it. A kind either has an extractor built for it, or it is not
 * read.
 *
 * That specificity is the point. Aadhaar cards were themselves on the generic
 * route once, and a card that read cleanly could still yield nothing usable —
 * the number, the name and the date of birth had to be picked back out of a bag
 * of strings. The dedicated endpoint returns them named, tells us which side of
 * the card it read, and validates the number's checksum.
 *
 * OCR is slow (the configured timeout is 120s), so this only ever runs from a
 * queue worker — never inside the webhook request.
 */

export type Extractor = 'passport' | 'resume' | 'aadhaar';

const ROUTES: Record<Extractor, { path: string; field: string }> = {
  passport: { path: '/v1/passport/extract', field: 'image' },
  resume: { path: '/v1/resume/extract', field: 'image' },
  aadhaar: { path: '/v1/aadhaar/extract', field: 'image' },
};

export interface OcrOutcome {
  raw: unknown;
  fields: OcrField[];
  /** Overall score where the extractor reports one; null where it does not. */
  confidence: number | null;
  needsReview: boolean;
  reviewReasons: string[];
  /**
   * Whether the upload is usable as a document (§14). Distinct from extraction
   * confidence: a perfectly sharp photo of one page of a passport scores well
   * and is still an incomplete upload. This is what decides whether the
   * candidate is asked to send it again.
   */
  completeness: {
    complete: boolean;
    /**
     * Why it is unusable, which decides *which* re-ask the candidate gets.
     * Telling someone "send all the pages" when they sent a selfie is useless.
     *
     *   ok             usable
     *   pages          the right document, but pages are missing or unclear
     *   unreadable     probably the right document, too poor a photo to read
     *   empty          nothing came back at all — bad photo, or not a document
     *   wrong_document read cleanly, and it is not the document we asked for
     */
    verdict: CompletenessVerdict;
    problems: string[];
    missingPages?: number[];
    /**
     * On `wrong_document`: the id of the document the upload appears to be,
     * where the markers identified one. Absent means "not this document, and we
     * cannot say what it is" — which the candidate is still owed a sentence
     * about, just a vaguer one.
     */
    looksLike?: string;
  };
}

export type CompletenessVerdict =
  | 'ok'
  | 'pages'
  | 'unreadable'
  | 'empty'
  | 'wrong_document'
  /** A PDF that needs a password. */
  | 'locked'
  /** The reader failed, not the file: kept, and left to staff. */
  | 'for_staff';

/* ------------------------------------------------------------------ */
/* Normalisation — one branch per response shape                       */
/* ------------------------------------------------------------------ */

function pushField(
  fields: OcrField[],
  key: string,
  value: unknown,
  confidence: number | null,
  extra: { page?: number; category?: string; source?: string } = {},
): void {
  if (value === undefined || value === null || value === '') return;
  fields.push({ key, value: String(value), confidence, ...extra });
}

/**
 * Pulls a list of strings out of whatever shape a payload key arrived in.
 *
 * The resume extractor's published schema pins down the flat fields and little
 * else, so employment history, certifications and machinery are read
 * defensively: an array of strings, an array of objects under any of several
 * plausible keys, or one comma-separated string all give the same answer, and
 * an absent or unrecognised key gives an empty list rather than an error.
 */
function stringsFrom(value: unknown, ...keys: string[]): string[] {
  if (!value) return [];

  if (typeof value === 'string') {
    return value
      .split(/[,;|\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  if (!Array.isArray(value)) return [];

  const out: string[] = [];
  for (const row of value) {
    if (typeof row === 'string') {
      if (row.trim()) out.push(row.trim());
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    for (const key of keys) {
      const found = (row as Record<string, unknown>)[key];
      if (typeof found === 'string' && found.trim()) {
        out.push(found.trim());
        break;
      }
    }
  }

  // A CV can repeat an employer across several roles; the profile wants the
  // list of places they worked, not one entry per line on the page.
  return [...new Set(out)];
}

/** ExtractedField is shared by the passport and document responses. */
function fromExtractedFields(raw: any): OcrField[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((f) => f?.value !== undefined && f?.value !== null && f?.value !== '')
    .map((f) => ({
      key: String(f.label ?? 'unknown'),
      value: String(f.value),
      confidence: typeof f.confidence === 'number' ? f.confidence : null,
      page: typeof f.page === 'number' ? f.page : undefined,
      category: f.category ? String(f.category) : undefined,
      source: f.source ? String(f.source) : undefined,
    }));
}

/* ------------------------------------------------------------------ */
/* Is this the document we asked for?                                  */
/* ------------------------------------------------------------------ */

/**
 * Markers that identify a document type from whatever text was read.
 *
 * Deliberately generous: a real Aadhaar photographed badly may yield only the
 * number, or only the word "Government of India". Any one hit is enough. The
 * cost of a false "that isn't an Aadhaar" is a confused candidate, so the bar
 * for declaring a mismatch is high and this is only consulted when the read was
 * confident enough to be trusted (see `identifyDocument`).
 */
const DOCUMENT_MARKERS: Record<string, RegExp[]> = {
  passport: [
    /\bP<[A-Z]{3}[A-Z<]+/, // the MRZ first line, which nothing else carries
    /republic\s+of\s+india.{0,40}passport|passport\s+no\.?\s*[:#]?\s*[A-Z]\d{7}/i,
    /\b(?:place|date)\s+of\s+issue\b.{0,60}\bdate\s+of\s+expiry\b/i,
  ],
  aadhaar: [
    /\b\d{4}\s?\d{4}\s?\d{4}\b/, // the 12-digit UID, spaced or not
    /aadhaar|aadhar|adhaar|uidai|unique\s+identification/i,
    /आधार|ஆதார்/,
  ],
  pan: [
    /\b[A-Z]{5}\s?\d{4}\s?[A-Z]\b/, // ABCDE1234F
    /permanent\s+account\s+number|income\s+tax\s+department/i,
    /आयकर|स्थायी\s+लेखा/,
  ],
};

/** Every readable string the extractor gave us, as one haystack. */
function textOf(fields: OcrField[]): string {
  return fields.map((f) => `${f.key} ${f.value}`).join('\n');
}

/**
 * Decides whether an upload is the document type the slot asked for.
 *
 * Returns `null` when there is no opinion — either we have no markers for this
 * type, or too little text came back to judge. A null is not a pass; the caller
 * still treats an empty read as unusable. It only means "don't accuse them of
 * sending the wrong thing".
 */
function identifyDocument(
  docType: string | undefined,
  fields: OcrField[],
  overall: number | null,
): boolean | null {
  if (!docType) return null;
  const markers = DOCUMENT_MARKERS[identityKind(docType)];
  if (!markers) return null;

  const haystack = textOf(fields);
  // A confident mismatch is the only mismatch worth reporting. If the read was
  // poor, the honest verdict is "I couldn't read it", not "wrong document" —
  // blur destroys exactly the markers we are looking for.
  if (haystack.trim().length < MIN_TEXT_TO_JUDGE) return null;
  if (overall !== null && overall < TUNABLES.ocrReviewThreshold) return null;

  return markers.some((m) => m.test(haystack));
}

/** Below this much text, any verdict about document type is guesswork. */
const MIN_TEXT_TO_JUDGE = 40;

/* ------------------------------------------------------------------ */
/* What the file itself says, before it is sent anywhere               */
/* ------------------------------------------------------------------ */

export interface UploadInspection {
  /** False when the file is not a document that will open at all. */
  readable: boolean;
  /**
   * Page count, when it can be established. Undefined means "could not tell".
   *
   * Saturating, not exact: the scan stops at `PAGE_SCAN_STOP_AT` because that
   * is the largest number any caller compares against. A `2` here means "two or
   * more", and the only question asked of this field — `§14`'s "is this the
   * photo page on its own?" — is answered identically either way.
   */
  pages?: number;
  /** Plain-language problem, when `readable` is false. */
  problem?: string;
}

const PDF_MAGIC = '%PDF-';

/** The two literals a page object is spelled with, as bytes rather than text. */
const TYPE_MARKER = Buffer.from('/Type', 'latin1');
const PAGE_MARKER = Buffer.from('/Page', 'latin1');

/**
 * How far into the file the page scan is allowed to read.
 *
 * A cap rather than a budget: page objects live in the body, and a document
 * whose first two are past eight megabytes is not one this check can speak to
 * honestly. Reaching the cap without an answer reports `undefined`, which is
 * the same thing said about a PDF whose pages are hidden in compressed object
 * streams — see the note on `inspectUpload`.
 */
const PAGE_SCAN_WINDOW = 8 * 1024 * 1024;

/**
 * Matches to find before stopping. `TUNABLES.passportMinPdfPages` is 2 and the
 * count is only ever compared against it, so a third match cannot change any
 * decision and a millionth would only cost the loop that found it.
 */
const PAGE_SCAN_STOP_AT = 2;

/**
 * The bytes JavaScript's `\s` matches that a single latin1 byte can actually
 * be — tab through carriage return, space, and the non-breaking space. The
 * wider unicode spaces `\s` also covers need more than one byte to spell and so
 * cannot appear here.
 */
function isPdfSpace(byte: number): boolean {
  return (byte >= 0x09 && byte <= 0x0d) || byte === 0x20 || byte === 0xa0;
}

/** `[^sA-Za-z]` — an `s` is a letter, so the class is exactly "not a letter". */
function isAsciiLetter(byte: number): boolean {
  return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
}

/**
 * Page objects in the first `PAGE_SCAN_WINDOW` bytes, counted straight off the
 * buffer and abandoned once `PAGE_SCAN_STOP_AT` have been found.
 *
 * What it looks for is what the regex it replaces looked for: the literal
 * `/Type`, any run of whitespace, the literal `/Page`, and then one byte that
 * is not a letter — which is what keeps `/Type /Pages`, the page *tree*, from
 * being counted as a page, and what makes a `/Type /Page` with nothing after it
 * no match at all.
 *
 * Returns the count and whether the scan reached the end of the file, because
 * the two together are what decide whether a count may be reported. Allocates
 * nothing: `subarray` is a view, and `indexOf` searches bytes.
 */
function scanPageObjects(buffer: Buffer): { found: number; exhaustive: boolean } {
  const horizon = Math.min(buffer.byteLength, PAGE_SCAN_WINDOW);
  // Bounds `indexOf` to the window without copying — a match may only *start*
  // inside it, while the bytes confirming that match are read from the file.
  const window = buffer.subarray(0, horizon);

  let found = 0;
  let from = 0;

  while (found < PAGE_SCAN_STOP_AT) {
    const at = window.indexOf(TYPE_MARKER, from);
    if (at === -1) break;

    // Resume past this `/Type` whether or not it turns out to be a page, so a
    // near-miss cannot put the loop back where it started. `/Type` cannot
    // overlap itself, so skipping its whole length finds the same next
    // occurrence the regex found by advancing one byte at a time.
    from = at + TYPE_MARKER.length;

    let cursor = from;
    while (cursor < buffer.byteLength && isPdfSpace(buffer[cursor]!)) cursor += 1;

    // `compare` throws rather than returning false when the range runs off the
    // end, and `%%EOF` only has to appear in the last 4 KB — so a file may well
    // end in a `/Type` with no room left to spell `/Page` after it.
    if (cursor + PAGE_MARKER.length > buffer.byteLength) continue;

    if (
      buffer.compare(PAGE_MARKER, 0, PAGE_MARKER.length, cursor, cursor + PAGE_MARKER.length) !== 0
    ) {
      continue;
    }

    const after = cursor + PAGE_MARKER.length;
    // One byte has to exist and it has to not be a letter. A page object cut off
    // by the end of the file is not something to count.
    if (after >= buffer.byteLength || isAsciiLetter(buffer[after]!)) continue;

    found += 1;
    // That byte is part of the match and the regex consumed it, so the next
    // search starts past it. It matters where two page objects are written with
    // nothing between them: `/Type/Page/Type/Page` is one match, not two,
    // because the first swallowed the slash the second needed. An artifact of
    // how the old scan was spelled rather than anything about PDFs — but it is
    // the behaviour that shipped, and a page count is not the place to quietly
    // change an answer.
    from = after + 1;
  }

  return { found, exhaustive: horizon === buffer.byteLength };
}

/**
 * Reads what the upload can be asked without an extractor: does it open, and
 * how many pages does it have.
 *
 * Worth doing before OCR rather than after. A truncated PDF costs a 120-second
 * extraction timeout to discover otherwise, and the candidate waits all of it
 * to be told something that was knowable the moment the bytes landed.
 *
 * Page counting is best-effort by design. PDF 1.5 and later can hide page
 * objects inside compressed object streams, where this finds none — and finding
 * none is reported as `undefined`, never as zero. A wrong "you only sent one
 * page" told to someone who sent twelve is worse than not checking.
 *
 * `countPages` exists because the count has exactly one reader. Only
 * `passportCompleteness` asks for it; the resume and Aadhaar normalisers take
 * no inspection at all, so scanning their uploads was work whose result was
 * thrown away — and a CV is the commonest PDF the bot is sent. Callers that
 * will not read the number should say so and skip the scan. It defaults on, so
 * asking for less is deliberate and asking for everything is free.
 */
export function inspectUpload(
  buffer: Buffer,
  mimeType: string,
  options: { countPages?: boolean } = {},
): UploadInspection {
  if (!buffer.byteLength) return { readable: false, problem: 'the file was empty' };

  const head = buffer.subarray(0, 5).toString('latin1');
  const claimsPdf = mimeType.toLowerCase().includes('pdf');

  if (!claimsPdf && head !== PDF_MAGIC) {
    // An image. Nothing to open and nothing to count — the extractor's own
    // verdict is the only thing that can speak to it.
    return { readable: true };
  }

  if (head !== PDF_MAGIC) {
    return { readable: false, problem: 'the file does not open as a PDF' };
  }

  // Every PDF ends with %%EOF. Its absence means the upload was cut short,
  // which is what a file sent on a weak mobile signal looks like.
  const tail = buffer.subarray(Math.max(0, buffer.byteLength - 4096)).toString('latin1');
  if (!tail.includes('%%EOF')) {
    return { readable: false, problem: 'the PDF is incomplete and will not open' };
  }

  if (options.countPages === false) return { readable: true };

  const { found, exhaustive } = scanPageObjects(buffer);

  // Three ways this ends, and only one of them is a number worth reporting.
  //
  //   found the lot        the count stands, whatever it is
  //   stopped early        `PAGE_SCAN_STOP_AT` reached, which already answers
  //                        the only question asked of it
  //   ran out of window    fewer than that, and more file left to read — so the
  //                        honest answer is that we do not know, exactly as for
  //                        a PDF whose pages are hidden in object streams
  const countable = exhaustive || found >= PAGE_SCAN_STOP_AT;

  return { readable: true, ...(countable && found > 0 ? { pages: found } : {}) };
}

/**
 * Pages §14 wants a documentation officer to have laid eyes on.
 *
 * Recorded as review notes, never as problems. The passport extractor reads the
 * photo page; a marker not appearing means the extractor did not report it,
 * which is not the same as the page not having been sent. Re-asking on that
 * basis would have the bot chasing candidates who sent a complete booklet.
 */
const PASSPORT_PAGE_MARKERS: Array<[string, RegExp]> = [
  ['observation page', /\bobservation/i],
  ['ECR/ECNR endorsement', /\bec[rn]r\b|emigration\s+check/i],
  ['visa page', /\bvisas?\b/i],
  ['entry/exit stamp', /\b(immigration|arrival|departure)\b/i],
  ['previous passport reference', /(previous|old)\s+passport/i],
];

function normalisePassport(
  payload: any,
  _docType?: string,
  inspection?: UploadInspection,
): OcrOutcome {
  const fields: OcrField[] = [];
  const reasons: string[] = [];

  const overall = typeof payload?.confidence === 'number' ? payload.confidence : null;
  const mrz = payload?.mrz ?? {};

  // MRZ values inherit the document-level confidence — the API scores the read
  // as a whole, not field by field.
  for (const [key, value] of Object.entries(mrz)) {
    if (key === 'individual_check_digits' || key === 'all_check_digits_valid') continue;
    pushField(fields, key, value, overall, { source: payload?.mrz_source ?? 'mrz', category: 'mrz' });
  }

  fields.push(...fromExtractedFields(payload?.fields));

  // Recovered from the printed bio fields rather than the MRZ band: no check
  // digits exist, so nothing here can be verified arithmetically.
  if (payload?.mrz_source === 'visual') {
    reasons.push('MRZ band not detected — values read from the printed page, unverifiable');
  }
  if (payload?.mrz && payload.mrz.all_check_digits_valid === false) {
    reasons.push('MRZ check digits did not validate');
  }
  if (overall !== null && overall < TUNABLES.ocrReviewThreshold) {
    reasons.push(`overall confidence ${overall.toFixed(2)} below ${TUNABLES.ocrReviewThreshold}`);
  }
  if (!mrz.passport_number) {
    reasons.push('no passport number extracted');
  }
  for (const w of payload?.warnings ?? []) reasons.push(String(w));

  // §14 also asks for the visa pages, the entry and exit stamps, the observation
  // page, any previous-passport reference and the ECR/ECNR endorsement — and
  // for corners visible, no fingers over the text and no glare. None of those
  // are things this extractor answers. What can be done is tell the reviewer
  // which of them appear in the text that did come back, so a person opening
  // the review queue starts from something rather than from nothing.
  const haystack = textOf(fields);
  const detected = PASSPORT_PAGE_MARKERS.filter(([, p]) => p.test(haystack)).map(([name]) => name);

  reasons.push(
    detected.length
      ? `pages detected: ${detected.join(', ')} — confirm the full booklet against §14`
      : 'only the photo page could be identified — confirm the full booklet against §14',
  );

  return {
    raw: payload,
    fields,
    confidence: overall,
    // Always true for a passport, and deliberately so. The §14 checklist is a
    // page-by-page human judgement; the honest position is that every passport
    // is a review task, not that a clean MRZ read means the booklet is complete.
    needsReview: true,
    reviewReasons: reasons,
    completeness: passportCompleteness(payload, mrz, overall, inspection),
  };
}

/**
 * The §14 checks, as far as an extractor can answer them.
 *
 * §14 lists more than this — blank pages present, page sequence, visa pages,
 * entry and exit stamps, the observation page, ECR/ECNR. Those are page-by-page
 * judgements the extractor does not make, so they belong to the documentation
 * team, and the review queue is what puts the upload in front of them. What is
 * checked here is what can be checked reliably: that the photo page was read,
 * that the number came off it, that the passport is in date, and that nothing
 * was too dark or blurred to read.
 */
function passportCompleteness(
  payload: any,
  mrz: any,
  overall: number | null,
  inspection?: UploadInspection,
): OcrOutcome['completeness'] {
  const problems: string[] = [];
  const missingPages: number[] = [];
  let verdict: CompletenessVerdict = 'ok';

  // The file itself. A PDF that will not open is not a bad scan and saying "send
  // a clearer photo" about one is useless advice.
  if (inspection && !inspection.readable) {
    return {
      complete: false,
      verdict: 'empty',
      problems: [inspection.problem ?? 'the file could not be opened'],
    };
  }

  // §14 wants the whole booklet in one PDF. A one-page PDF is the photo page on
  // its own, which is far and away the commonest incomplete passport upload.
  // Only applied when the pages were actually countable — see `inspectUpload`.
  if (
    inspection?.pages !== undefined &&
    inspection.pages < TUNABLES.passportMinPdfPages
  ) {
    problems.push(
      `only ${inspection.pages} page was included — §14 asks for every page, including the blank ones`,
    );
    verdict = 'pages';
  }

  if (!mrz?.passport_number && !payload?.fields?.length) {
    // No MRZ band, no printed bio fields, nothing. Either the photo is unusable
    // or this is not a passport page at all — from here the two are
    // indistinguishable, and the re-ask covers both.
    problems.push('the photo page could not be read');
    verdict = 'empty';
  } else if (!mrz?.passport_number) {
    problems.push('the passport number was not readable');
    verdict = 'unreadable';
  }

  if (mrz?.expiry_date) {
    // MRZ dates are YYMMDD. A passport already expired is not a bad scan, but it
    // is not a usable document either, and staff need to know now.
    const expiry = parseMrzDate(String(mrz.expiry_date));
    if (expiry && expiry.getTime() < Date.now()) problems.push('the passport has expired');
  }

  if (overall !== null && overall < TUNABLES.ocrReviewThreshold) {
    problems.push('some of the text was too unclear to read');
    if (verdict === 'ok') verdict = 'unreadable';
  }

  for (const page of payload?.pages ?? []) {
    if (
      typeof page?.average_confidence === 'number' &&
      page.average_confidence < TUNABLES.ocrReviewThreshold &&
      typeof page.page_number === 'number'
    ) {
      missingPages.push(page.page_number);
    }
  }

  // Named pages beat a general "it was blurry", but only when naming them says
  // something: on a single page, or when every page failed, the useful
  // instruction is "send a clearer photo".
  const totalPages = (payload?.pages ?? []).length;
  if (
    verdict === 'unreadable' &&
    missingPages.length &&
    totalPages > 1 &&
    missingPages.length < totalPages
  ) {
    verdict = 'pages';
  }

  return {
    complete: problems.length === 0,
    // A problem with no verdict of its own (an expired passport, say) falls back
    // to the generic re-ask rather than silently reporting 'ok'.
    verdict: problems.length === 0 ? 'ok' : verdict === 'ok' ? 'pages' : verdict,
    problems,
    ...(missingPages.length ? { missingPages } : {}),
  };
}

function normaliseResume(payload: any): OcrOutcome {
  const fields: OcrField[] = [];

  // The resume extractor returns no confidence scores at all. Every field is
  // recorded unscored rather than assigned a made-up score — an unscored field
  // must not read as a verified one.
  const flat: Array<[string, unknown]> = [
    ['name', payload?.name],
    ['designation', payload?.designation],
    ['industry', payload?.industry],
    ['highest_qualification', payload?.highest_qualification],
    ['total_experience_years', payload?.total_experience_years],
    ['total_experience_human', payload?.total_experience_human],
    ['indian_experience_human', payload?.indian_experience_human],
    ['overseas_experience_human', payload?.overseas_experience_human],
    ['address', payload?.contact?.address],
    ['linkedin', payload?.contact?.linkedin],
    ['whatsapp', payload?.contact?.whatsapp],
    ['date_of_birth', payload?.personal_info?.date_of_birth],
    ['gender', payload?.personal_info?.gender],
    ['nationality', payload?.personal_info?.nationality],
    ['father_name', payload?.personal_info?.father_name],
    ['marital_status', payload?.personal_info?.marital_status],
    ['passport_number', payload?.passport_details?.passport_number],
    ['passport_expiry', payload?.passport_details?.date_of_expiry],
  ];
  for (const [key, value] of flat) pushField(fields, key, value, null, { category: 'resume' });

  for (const email of payload?.contact?.emails ?? []) {
    pushField(fields, 'email', email, null, { category: 'contact' });
  }
  for (const phone of payload?.contact?.phones ?? []) {
    pushField(fields, 'phone', phone, null, { category: 'contact' });
  }
  const skills = payload?.skills;
  if (Array.isArray(skills) && skills.length) {
    pushField(fields, 'skills', skills.join(', '), null, { category: 'resume' });
  }

  // Employment history. Every employer the CV names and every job title it
  // lists, kept apart from `designation` — §9 is explicit that what someone did
  // before is not what they do now, and the two must never merge.
  const history =
    payload?.experience ??
    payload?.work_experience ??
    payload?.employment ??
    payload?.experiences ??
    payload?.employment_history;

  for (const employer of stringsFrom(
    history,
    'company',
    'company_name',
    'employer',
    'employer_name',
    'organisation',
    'organization',
  )) {
    pushField(fields, 'employer', employer, null, { category: 'experience' });
  }

  for (const title of stringsFrom(
    history,
    'title',
    'designation',
    'role',
    'job_title',
    'position',
  )) {
    pushField(fields, 'previous_designation', title, null, { category: 'experience' });
  }

  // Only where the extractor states them outright. Inferring countries from an
  // employer's address — "Gulf Steel Works, Sharjah" — would be guessing at the
  // CV rather than reading it, and §27 forbids inventing candidate information.
  for (const country of stringsFrom(
    payload?.overseas_countries ?? payload?.countries_worked ?? payload?.overseas?.countries,
    'name',
    'country',
  )) {
    pushField(fields, 'overseas_country', country, null, { category: 'experience' });
  }

  for (const cert of stringsFrom(
    payload?.certifications ?? payload?.certificates ?? payload?.licenses,
    'name',
    'title',
    'certification',
    'certificate',
  )) {
    pushField(fields, 'certification', cert, null, { category: 'resume' });
  }

  // Machinery and processes — a welder's TIG and MIG, an operator's VMC and
  // lathe. Worth reading off the CV because §8's trade questions ask for
  // exactly this, and anything already on the page need not be asked (§1).
  for (const machine of stringsFrom(
    payload?.machinery ?? payload?.equipment ?? payload?.machines ?? payload?.processes,
    'name',
    'machine',
    'process',
    'equipment',
  )) {
    pushField(fields, 'machinery', machine, null, { category: 'resume' });
  }

  const reasons: string[] = ['resume extractor returns no confidence scores'];
  if (!payload?.name) reasons.push('no candidate name extracted');
  for (const w of payload?.warnings ?? []) reasons.push(String(w));

  const completeness = resumeCompleteness(payload, fields);
  if (completeness.verdict === 'wrong_document') {
    reasons.push(
      completeness.looksLike
        ? `the upload reads as a ${completeness.looksLike}, not a CV`
        : 'the upload does not read as a CV',
    );
  }

  return {
    raw: payload,
    fields,
    confidence: null,
    // Unscored data is never auto-trusted. A recruiter confirms it once; the
    // CRM shows it as unverified until then.
    needsReview: true,
    reviewReasons: reasons,
    completeness,
  };
}

/**
 * Whether what came back is a CV at all.
 *
 * §5 says a CV is never re-requested for being *hard to read* — whatever it
 * yields skips a question, and whatever it does not, the flow simply asks. That
 * is still true here. What this catches is the other thing: the file is not a CV
 * in the first place.
 *
 * It happens constantly. The candidate is asked for a CV, taps the attach
 * button, and picks the wrong scan out of a gallery of them. With no filename
 * or caption naming another document, `attributeInboundDocument` has nothing to
 * go on and files it in the slot that was asked for — so their Aadhaar card
 * went through the resume extractor, produced nothing, and the bot moved
 * silently to the next question with the CV slot marked done. The candidate was
 * never told, and staff got a CV slot holding an Aadhaar card.
 *
 * "Nothing usable" is the test, not "low confidence" — the resume extractor
 * reports no confidence at all, so there is no score to threshold.
 *
 * Exported for the smoke checks: this decides whether a candidate is told they
 * sent the wrong file, so both directions are worth pinning.
 */
export function resumeCompleteness(payload: any, fields: OcrField[]): OcrOutcome['completeness'] {
  const USABLE = [
    'name',
    'designation',
    'highest_qualification',
    'employer',
    'previous_designation',
    'skills',
    'total_experience_human',
    'total_experience_years',
  ];

  const readSomething = fields.some(
    (f) => USABLE.includes(f.key) && String(f.value ?? '').trim().length > 1,
  );
  if (readSomething) return { complete: true, verdict: 'ok', problems: [] };

  const looksLike = identifyFromMarkers(payload, fields);
  if (looksLike) {
    return {
      complete: false,
      verdict: 'wrong_document',
      problems: [`the upload reads as a ${looksLike} rather than a CV`],
      looksLike,
    };
  }

  // A CV we could not read and a photo of a wall are indistinguishable from
  // here, and the re-ask covers both — the same reasoning `passportCompleteness`
  // uses for its own `empty`.
  return {
    complete: false,
    verdict: 'empty',
    problems: ['nothing that reads as a CV came back from the extractor'],
  };
}

/**
 * Which known document an upload appears to be, from its markers.
 *
 * The inverse of `identifyDocument`, which asks "is this the one we wanted?".
 * Only consulted once the extraction has produced nothing usable for the slot,
 * which is what keeps it off real documents: a CV that read cleanly never
 * reaches here, so its author's own passport number cannot make it "a passport".
 */
function identifyFromMarkers(payload: unknown, fields: OcrField[]): string | undefined {
  let haystack = textOf(fields);
  try {
    haystack += ' ' + JSON.stringify(payload ?? {});
  } catch {
    // A payload that will not serialise tells us nothing; the fields still might.
  }

  if (haystack.trim().length < MIN_TEXT_TO_JUDGE) return undefined;

  for (const [docType, markers] of Object.entries(DOCUMENT_MARKERS)) {
    if (markers.some((m) => m.test(haystack))) return docType;
  }
  return undefined;
}

/**
 * The Aadhaar endpoint's own response.
 *
 * `payload.aadhaar` carries the card's fields under their own names, so unlike
 * the generic document extractor there is nothing to guess at: the keys pushed
 * here are the ones `identityFromDocument` already looks for, which is what puts
 * the number and the date of birth on the profile.
 *
 * Two things this endpoint knows that the generic one could not:
 *
 *   `aadhaar_number_valid`  the number's checksum. A card whose number does not
 *                           validate is not refused — a misread digit is far
 *                           likelier than a forged card — but it is a review
 *                           task, because the number is what staff will key in.
 *   `document_side`         which side was read. Recorded rather than enforced:
 *                           the B2B branch asks for the two sides separately and
 *                           a mismatch is worth a person's eye, not a rejection.
 */
function normaliseAadhaar(payload: any): OcrOutcome {
  const card = payload?.aadhaar ?? {};
  const fields: OcrField[] = [];
  const reasons: string[] = [];

  const pageScores = (payload?.pages ?? [])
    .map((pg: any) => pg?.average_confidence)
    .filter((c: unknown): c is number => typeof c === 'number');

  // Worst page governs, as everywhere else: one unreadable side is enough.
  const overall = pageScores.length ? Math.min(...pageScores) : null;

  // Named exactly as the endpoint names them. `aadhaar_number` normalises to
  // "aadhaarnumber", which is one of the keys `identityFromDocument` picks up.
  for (const key of [
    'name',
    'aadhaar_number',
    'masked_aadhaar_number',
    'date_of_birth',
    'year_of_birth',
    'gender',
    'mobile_number',
    'address',
    'care_of',
    'pincode',
    'vid',
    'enrollment_id',
    'document_side',
  ]) {
    pushField(fields, key, card[key], overall, { category: 'aadhaar' });
  }

  for (const page of payload?.pages ?? []) {
    if (page?.text) {
      pushField(fields, `page_${page.page_number}_text`, page.text, page.average_confidence ?? null, {
        page: page.page_number,
        category: 'text',
      });
    }
  }

  if (card.aadhaar_number && card.aadhaar_number_valid === false) {
    reasons.push('the Aadhaar number read off the card failed its checksum');
  }
  if (overall !== null && overall < TUNABLES.ocrReviewThreshold) {
    reasons.push(`weakest page confidence ${overall.toFixed(2)} below ${TUNABLES.ocrReviewThreshold}`);
  }
  if (overall === null) reasons.push('no page confidence reported');
  for (const w of payload?.warnings ?? []) reasons.push(String(w));

  // What makes the upload usable, and it is not the same question as whether a
  // person should look at it.
  //
  // The card carries four things anybody needs — name, date of birth, address
  // and number. Three are on the front and the address is on the back, so
  // having all four is also the proof that both sides have been read: from one
  // PDF, from two images, or from a single photo of a card laid out flat.
  //
  // The bar for "stop asking" is `aadhaarAcceptConfidence`, deliberately much
  // lower than `ocrReviewThreshold`. A card photographed on a phone in a
  // hallway reads at around 0.6 and yields all four fields perfectly well; it
  // was being refused and re-requested because one number was answering both
  // questions. Below the accept bar, or missing an identifier entirely, it is
  // genuinely unreadable and worth asking again.
  const identified = !!(card.name || card.aadhaar_number);
  const anyText = fields.some((f) => f.category === 'text' && f.value.trim().length > 0);
  const readable = overall === null || overall >= TUNABLES.aadhaarAcceptConfidence;

  /** Which of the four the card gave up. `sidesRead` reads this to decide the back page. */
  const present = TUNABLES.aadhaarRequiredFields.filter(
    (key) => String(card[key] ?? '').trim().length > 0,
  );
  const missing = TUNABLES.aadhaarRequiredFields.filter((key) => !present.includes(key));

  const problems: string[] = [];
  let verdict: CompletenessVerdict = 'ok';
  let looksLike: string | undefined;

  if (!identified && !anyText) {
    problems.push('nothing could be read from the image');
    verdict = 'empty';
  } else if (!identified && overall !== null && overall >= TUNABLES.ocrReviewThreshold) {
    // Text came back clean and none of it was an Aadhaar's. That is a different
    // card, not a bad photo — and this endpoint only ever reads Aadhaars, so it
    // is the one thing it can say with confidence.
    problems.push('this does not look like an Aadhaar card');
    reasons.push('the Aadhaar extractor found no Aadhaar fields in a page that read clearly');
    verdict = 'wrong_document';
    // What it is instead, where the markers can say. Without this the upload
    // can only be re-asked for; with it, an Aadhaar slot holding somebody's
    // passport hands the passport to the slot that wanted one.
    looksLike = identifyFromMarkers(payload, fields);
  } else if (!identified || !readable) {
    problems.push('the text was too unclear to read');
    verdict = 'unreadable';
  } else if (missing.length) {
    // Read well enough, and short of something. Almost always the address,
    // which means the front was sent and the back was not — so this is not a
    // bad photo and must not be reported as one. `aadhaar_back` is what asks
    // for the other side, and it asks for the side rather than for the card.
    reasons.push(`not on this side: ${missing.join(', ')}`);
  }

  return {
    raw: payload,
    fields,
    confidence: overall,
    needsReview: reasons.length > 0,
    reviewReasons: reasons,
    completeness: {
      complete: problems.length === 0,
      verdict,
      problems,
      ...(looksLike ? { looksLike } : {}),
    },
  };
}

type Normaliser = (payload: any, docType?: string, inspection?: UploadInspection) => OcrOutcome;

const NORMALISERS: Record<Extractor, Normaliser> = {
  passport: normalisePassport,
  resume: normaliseResume,
  aadhaar: normaliseAadhaar,
};

/* ------------------------------------------------------------------ */
/* Transport                                                           */
/* ------------------------------------------------------------------ */

export async function runOcr(params: {
  extractor: Extractor;
  buffer: Buffer;
  mimeType: string;
  filename: string;
  /** Which slot this was uploaded against, so the read can be checked against it. */
  docType?: string;
  /** False for pages taken out of a file that held other documents too. */
  countPages?: boolean;
}): Promise<OcrOutcome> {
  const route = ROUTES[params.extractor];

  // Asked of the bytes before anything is sent anywhere. A file that will not
  // open cannot be extracted, and discovering that here costs milliseconds
  // instead of the full 120-second extraction timeout.
  // Only the passport normaliser reads the page count (`passportCompleteness`),
  // so only a passport pays for the scan.
  const inspection = inspectUpload(params.buffer, params.mimeType, {
    countPages: params.extractor === 'passport' && params.countPages !== false,
  });

  if (!inspection.readable) {
    const problem = inspection.problem ?? 'the file could not be opened';
    logger.warn({ extractor: params.extractor, problem }, 'upload rejected before extraction');
    return {
      raw: { unreadable: problem },
      fields: [],
      confidence: null,
      needsReview: true,
      reviewReasons: [problem],
      completeness: { complete: false, verdict: 'empty', problems: [problem] },
    };
  }

  const form = new FormData();
  form.append(
    route.field,
    // A `Buffer` is already a `Uint8Array`, and `Blob` copies its parts either
    // way — so wrapping it in another one only bought a second copy of the file.
    new Blob([params.buffer], { type: params.mimeType }),
    params.filename,
  );

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.VERIS_OCR_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.VERIS_OCR_BASE_URL.replace(/\/$/, '')}${route.path}`, {
      method: 'POST',
      // The API accepts X-API-Key or Authorization; X-API-Key is the documented one.
      headers: { 'X-API-Key': config.VERIS_OCR_API_KEY },
      body: form,
      signal: controller.signal,
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`${params.extractor} extract failed with ${res.status}: ${text.slice(0, 400)}`);
    }

    return NORMALISERS[params.extractor](JSON.parse(text), params.docType, inspection);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs one document-specific normaliser. Tests only.
 *
 * Exists so the migration's central claim can be checked directly: that a job
 * `result` and a synchronous response body are the same object, and the three
 * normalisers therefore need no changes. Testing that through the whole worker
 * would prove it only for whatever path the test happened to take.
 */
export function normaliseExtractionForTests(
  extractor: Extractor,
  payload: unknown,
  docType?: string,
  inspection?: UploadInspection,
): OcrOutcome {
  return NORMALISERS[extractor](payload, docType, inspection);
}

/** Liveness probe, used by the harness. */
export async function ocrHealth(): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${config.VERIS_OCR_BASE_URL.replace(/\/$/, '')}/v1/health`, {
      headers: { 'X-API-Key': config.VERIS_OCR_API_KEY },
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.text();
    return { ok: res.ok, detail: `${res.status} ${body.slice(0, 120)}` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/* ------------------------------------------------------------------ */
/* Queue handler                                                       */
/* ------------------------------------------------------------------ */

/**
 * Compares identity fields across every current document (§17).
 *
 * Runs after each extraction, because the comparison only becomes possible once
 * a second document exists. Nothing is rejected on the strength of it — a
 * difference raises a flag for the documentation team and nothing else.
 */
async function runIdentityComparison(candidateId: ObjectId, docType: string): Promise<void> {
  // `docType` says which store to read: a business contact's uploads live in
  // `b2b_documents`, and comparing across a store they are not in would find
  // nothing to compare.
  const record = await documentStoreFor(docType).findOne({ candidateId });
  if (!record) return;

  // The current version of each kind — a superseded upload is a previous
  // answer, and comparing against it would flag a difference the candidate has
  // already corrected.
  const current = flattenUploads(record).filter((u) => !u.supersededAt);

  const sources: Record<string, { name?: string; dateOfBirth?: string; fatherName?: string }> = {};

  for (const doc of current) {
    const fields = doc.ocr?.fields;
    if (!fields?.length) continue;
    sources[doc.docType] =
      doc.docType === 'cv' ? extractFromCv(fields).identity : identityFromDocument(fields);
  }

  if (Object.keys(sources).length < 2) return;

  const comparison = compareIdentity(sources);
  if (!comparison.consistent) {
    await flagIdentityMismatch(candidateId, comparison.differences);
  }
}

/**
 * Moves an upload that turned out to be a different document into its own slot.
 *
 * This is the burst case, and it is the commonest way a candidate is asked for
 * something they have already sent. Somebody being helpful sends their CV,
 * their passport and their Aadhaar one after another in a few seconds. Nothing
 * names them — a photo from a gallery has no useful filename and people do not
 * caption things — so `attributeInboundDocument` has only the open question to
 * go on, and files all three against it, each superseding the last. The bot
 * then asks for a passport and an Aadhaar that are already on its own disk.
 *
 * The extractor is the thing that can tell them apart, so the correction
 * happens here, once it has. What moves is a *reference*: the new upload
 * carries the same `storageKey`, so there is one file on disk with two records
 * pointing at it, and §22's history in the original slot is left intact.
 *
 * Deliberately narrow, in three ways:
 *
 *   - only on a confident `wrong_document` verdict, never on a poor read. Blur
 *     destroys exactly the markers this rests on, and moving a badly
 *     photographed CV into the passport slot would be worse than leaving it.
 *   - only into a slot that is empty. A passport the candidate sent properly is
 *     never superseded by one recovered from somebody's mis-tap.
 *   - never for a B2B contact, whose two Aadhaar slots are asked for one at a
 *     time and whose files are already unambiguous.
 *
 * Returns the slot it moved to, so the caller knows not to tell the candidate
 * they sent the wrong thing — they did not, they sent three right things at
 * once.
 */
async function refileMisattributedUpload(params: {
  waId: string;
  candidateId: ObjectId;
  docType: string;
  uploadId: ObjectId;
  doc: DocumentUpload;
  outcome: OcrOutcome;
  /** A backfill re-run: the re-filed copy inherits it, so its verdict is quiet too. */
  quiet?: boolean;
}): Promise<string | undefined> {
  const { waId, candidateId, docType, uploadId, doc, outcome } = params;

  if (outcome.completeness.verdict !== 'wrong_document') return undefined;

  const target = outcome.completeness.looksLike;
  if (!target) return undefined;

  const requirement = requirementFor(target);
  // A slot the candidate branch does not have, or the one it is already in —
  // an Aadhaar read out of `aadhaar_back` is not misfiled.
  if (!requirement || (requirement.branch ?? 'candidate') !== 'candidate') return undefined;
  if (identityKind(target) === identityKind(docType)) return undefined;

  // Somebody sent this properly. Theirs stands.
  if (await currentUpload(waId, target)) {
    logger.info(
      { waId, docType, target },
      'an upload reads as another document the candidate has already sent; leaving it where it is',
    );
    return undefined;
  }

  const willOcr = requirement.ocr !== 'none';

  const movedId = await addUpload({
    waId,
    candidateId,
    docType: target,
    upload: {
      mediaId: doc.mediaId,
      storageKey: doc.storageKey,
      mimeType: doc.mimeType,
      byteSize: doc.byteSize,
      sha256: doc.sha256,
      ...(doc.wamid ? { wamid: doc.wamid } : {}),
      originalFilename: doc.originalFilename,
      caption: `re-filed from the ${docType} slot; the extractor read it as a ${target}`,
      ocr: {
        status: willOcr ? 'queued' : 'skipped',
        ...(params.quiet && willOcr ? { backfill: true } : {}),
      },
    },
  });

  // Out of the slot it was never in, and back to whatever it was covering up.
  await markUploadRefiled(waId, docType, uploadId, target);
  await restoreCurrentUpload(waId, docType);
  await resyncSlotFromUploads(candidateId, docType);

  await markSlotFromOcr(candidateId, target, willOcr ? 'ocr_queued' : 'ocr_done', movedId);
  if (willOcr) {
    await queue.enqueue('ocr', { waId, docType: target, uploadId: movedId.toHexString() });
  }

  logger.info(
    { waId, from: docType, to: target, uploadId: uploadId.toHexString() },
    'an upload was filed against the open question and read as another document; moved',
  );

  return target;
}

/** The slots a job poster lands in when it is sent where an ID was asked for. */
const POSTER_SLOTS: ReadonlySet<string> = new Set(['passport', 'aadhaar', 'aadhaar_back']);

/**
 * What says a picture is an identity document, whatever else is on it. Values
 * only: the Aadhaar endpoint's own key names carry the word.
 */
const ID_MARKS: RegExp[] = [
  /P<[A-Z]{3}/,
  /<{4}/,
  /republic\s+of\s+india/i,
  /passport\s+no/i,
  /aadhaa?r|adhaar|uidai|unique\s+identification/i,
  /आधार|ஆதார்/,
];

/** Every string the extractor read off the picture, without the names it gave them. */
function wordsRead(outcome: OcrOutcome): string {
  const raw = outcome.raw as { pages?: Array<{ text?: unknown }>; text?: unknown } | undefined;
  return [
    ...outcome.fields.map((field) => String(field.value ?? '')),
    ...(raw?.pages ?? []).map((page) => (typeof page?.text === 'string' ? page.text : '')),
    typeof raw?.text === 'string' ? raw.text : '',
  ].join('\n');
}

/**
 * Moves a photo that failed as a passport or an Aadhaar into the job posters,
 * when it is one, and answers it.
 *
 * Narrow on purpose. Only a photo, only in a candidate's ID slot, only when the
 * read was no use, never when what was read looks like an ID, and never on a
 * read of some pages but not others. The text the extractor read is tried
 * first; the model is asked to look at the picture only when that says nothing
 * (`conversation/poster.ts`). Anything it cannot decide goes on to the re-ask,
 * exactly as before.
 *
 * Returns true when the photo was a poster and nothing more is to be done.
 */
async function fileJobPoster(params: {
  waId: string;
  candidateId: ObjectId;
  docType: string;
  uploadId: ObjectId;
  doc: DocumentUpload;
  outcome: OcrOutcome;
  quiet?: boolean;
}): Promise<boolean> {
  const { waId, candidateId, docType, uploadId, doc, outcome } = params;

  if (!TUNABLES.recogniseJobPosters || !POSTER_SLOTS.has(docType)) return false;
  if (outcome.completeness.complete || outcome.completeness.verdict === 'pages') return false;
  if (!doc.mimeType?.startsWith('image/')) return false;

  const words = wordsRead(outcome);
  if (ID_MARKS.some((mark) => mark.test(words))) return false;

  const byText = looksLikeAdvertText(words);
  const poster =
    byText ||
    (TUNABLES.posterCheckWithModel && (await looksLikeJobPoster(doc.storageKey, doc.mimeType)));
  if (!poster) return false;

  const movedId = await addUpload({
    waId,
    candidateId,
    docType: 'job_poster',
    upload: {
      mediaId: doc.mediaId,
      storageKey: doc.storageKey,
      mimeType: doc.mimeType,
      byteSize: doc.byteSize,
      sha256: doc.sha256,
      ...(doc.wamid ? { wamid: doc.wamid } : {}),
      originalFilename: doc.originalFilename,
      caption: `re-filed from the ${docType} slot; it is a job poster`,
      ocr: { status: 'skipped' },
    },
  });

  // Out of the ID slot, which goes back to whatever it held before.
  await markUploadRefiled(waId, docType, uploadId, 'job_poster');
  await restoreCurrentUpload(waId, docType);
  await resyncSlotFromUploads(candidateId, docType);
  await markSlotFromOcr(candidateId, 'job_poster', 'ocr_done', movedId);

  logger.info(
    { waId, from: docType, uploadId: uploadId.toHexString(), byText },
    'a photo filed as an ID is a job poster; moved',
  );

  if (!params.quiet) await acknowledgeJobPoster(candidateId, uploadId.getTimestamp());
  return true;
}

/**
 * Files the passport a candidate attached to their CV as a passport as well.
 *
 * People send one PDF: CV first, passport pages scanned in behind it. Read only
 * by the resume extractor, those pages are wasted — the passport slot stays
 * empty, so §12 asks for a document the agency already has, and the number and
 * expiry that are sitting in the file are never read.
 *
 * So the same bytes are filed a second time, against the passport slot, and
 * queued for the passport extractor. Two extractions of one file, which is the
 * point: the resume extractor reads a CV and the passport extractor reads an
 * MRZ, and neither can do the other's job.
 *
 * Nothing is copied on disk. The new upload carries the same `storageKey`, so
 * there is one file with two records pointing at it.
 *
 * Deliberately narrow:
 *   - only when the CV text carries strong passport/Aadhaar markers;
 *   - only when that identity slot is empty, so a separately uploaded document
 *     is never superseded by one found behind the CV.
 */
async function fileIdentityFoundInCv(
  waId: string,
  candidateId: ObjectId,
  cv: {
    storageKey: string;
    mediaId: string;
    mimeType: string;
    byteSize: number;
    sha256: string;
    /** Carried through so the second extraction can key itself. */
    wamid?: string;
  },
  fields: OcrField[],
  payload: unknown,
  /** A backfill re-run of the CV: what it files is read quietly as well. */
  quiet = false,
): Promise<void> {
  for (const docType of identityBehindCv(payload, fields)) {
    const record = await documentsFor(waId, docType);
    const section = (record as Record<string, { uploads?: DocumentUpload[] } | undefined> | null)?.[
      docType
    ];
    const already = (section?.uploads ?? []).some((u) => !u.supersededAt && !u.refiledTo);
    if (already) continue;

    const uploadId = await addUpload({
      waId,
      candidateId,
      docType,
      upload: {
        mediaId: cv.mediaId,
        storageKey: cv.storageKey,
        mimeType: cv.mimeType,
        byteSize: cv.byteSize,
        sha256: cv.sha256,
        ...(cv.wamid ? { wamid: cv.wamid } : {}),
        caption: `${docType} pages found inside the CV`,
        ocr: { status: 'queued', ...(quiet ? { backfill: true } : {}) },
      },
    });

    await markSlotFromOcr(candidateId, docType, 'ocr_queued', uploadId);
    await queue.enqueue('ocr', { waId, docType, uploadId: uploadId.toHexString() });

    logger.info(
      { waId, docType, storageKey: cv.storageKey },
      'identity pages found inside a CV; filed and queued for their own extractor',
    );
  }
}

/**
 * Which identity documents are scanned in behind this CV.
 *
 * Stricter than `identifyFromMarkers`, and it has to be. That function answers
 * "what is this file?" about a file that yielded nothing, where a single weak
 * marker is the best evidence available. This one asks a different question —
 * "is there a second document inside a file that read perfectly well as a CV?"
 * — and the answer is usually no, so a weak marker here is a false positive
 * that files an ordinary CV as somebody's Aadhaar card.
 *
 * The Aadhaar test is the one that needs the care. Its number marker is twelve
 * digits in three groups, which a CV can produce by accident out of a row of
 * years or a pair of phone numbers, so a number alone is not enough: the card's
 * own name has to appear as well. A scanned Aadhaar always carries both — the
 * word is printed across it in two scripts.
 *
 * Passports keep the existing test unchanged. Its markers are an MRZ line, a
 * passport number in its own format, and the issue/expiry pairing, none of
 * which an ordinary CV produces by accident — and the passport-behind-the-CV
 * case is common enough that loosening or tightening it now would be changing
 * behaviour nobody asked to change.
 */
export function identityBehindCv(payload: unknown, fields: OcrField[]): string[] {
  let haystack = textOf(fields);
  try {
    haystack += ' ' + JSON.stringify(payload ?? {});
  } catch {
    // A payload that will not serialise tells us nothing; the fields still might.
  }

  if (haystack.trim().length < MIN_TEXT_TO_JUDGE) return [];

  const found: string[] = [];

  if (DOCUMENT_MARKERS.passport!.some((marker) => marker.test(haystack))) found.push('passport');

  const namesAadhaar = /aadhaar|aadhar|adhaar|uidai|unique\s+identification|आधार|ஆதார்/i.test(
    haystack,
  );
  const carriesUid = /\b\d{4}\s?\d{4}\s?\d{4}\b/.test(haystack);
  if (namesAadhaar && carriesUid) found.push('aadhaar');

  return found;
}

export async function processOcrJob(payload: {
  waId: string;
  docType: string;
  uploadId: string;
}): Promise<void> {
  const { waId, docType } = payload;
  const uploadId = new ObjectId(payload.uploadId);
  const doc = await findUpload(waId, docType, uploadId);

  if (!doc) {
    logger.warn(payload, 'ocr job for unknown upload');
    return;
  }

  const record = await documentsFor(waId, docType);
  const candidateId = record?.candidateId;
  if (!candidateId) {
    logger.warn(payload, 'ocr job for an upload with no candidate');
    return;
  }

  const extractor = requirementFor(docType)?.ocr;
  if (!extractor || extractor === 'none') {
    await updateUpload(waId, docType, uploadId, { 'ocr.status': 'skipped' });
    // Nothing to read, so the conversation moves on immediately.
    await withCandidateLock(waId, () =>
      resumeAfterDocument(
        candidateId,
        docType,
        { complete: true, verdict: 'ok', problems: [] },
        uploadId,
      ),
    );
    return;
  }

  if (config.VERIS_OCR_ASYNC) {
    await submitExtraction({ waId, docType, uploadId, candidateId, extractor, doc });
    return;
  }

  await updateUpload(waId, docType, uploadId, {
    'ocr.status': 'running',
    'ocr.extractor': extractor,
    'ocr.startedAt': new Date(),
  });

  try {
    const buffer = await readFile(doc.storageKey);
    const outcome = await runOcr({
      extractor,
      buffer,
      mimeType: doc.mimeType,
      filename: doc.originalFilename ?? doc.storageKey.split('/').pop() ?? 'upload',
      docType,
      countPages: !doc.fromBundle,
    });

    await applySuccessfulExtraction({
      waId,
      docType,
      uploadId,
      candidateId,
      extractor,
      doc,
      outcome,
      startedAt: doc.ocr?.startedAt,
    });
  } catch (err) {
    logger.error({ err, ...payload }, 'ocr failed');
    await applyFailedExtraction({
      waId,
      docType,
      uploadId,
      candidateId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/* ------------------------------------------------------------------ */
/* Terminal handling, shared by both paths                             */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Several photos, one document                                        */
/* ------------------------------------------------------------------ */

/**
 * Slots whose document is routinely sent as more than one photo.
 *
 * A passport is the photo page and the address page. An Aadhaar is a front and
 * a back. People photograph them separately and send them together, and every
 * one of those photos lands in the slot the bot last asked for.
 *
 * Candidate slots only. The B2B branch asks for each side by name, one at a
 * time, so its files are never ambiguous in this way.
 */
const PAGED_SLOTS: ReadonlySet<string> = new Set(['passport', 'aadhaar']);

/** What to do with a verdict that has just landed. */
type BurstDecision =
  /** The slot holds this upload: act on its verdict, as always. */
  | { kind: 'speak' }
  /** Act on this upload's read instead, and file it as the document. */
  | { kind: 'promote'; upload: DocumentUpload; quiet: boolean }
  /** Unusable, but another page of the same burst is still with the extractor. */
  | { kind: 'wait' }
  /** The last page has landed and none could be read: the held verdict speaks. */
  | { kind: 'release'; upload: DocumentUpload }
  /** Not what the slot holds, and nothing is waiting on it. */
  | { kind: 'drop' };

const inFlight = (upload: DocumentUpload): boolean =>
  upload.ocr?.status === 'queued' || upload.ocr?.status === 'running';

/** A finished read that was good enough to keep — which is why its fields are still there. */
const readUsably = (upload: DocumentUpload): boolean =>
  upload.ocr?.status === 'done' &&
  upload.ocr.completeness?.complete === true &&
  (upload.ocr.fields?.length ?? 0) > 0;

/**
 * Decides which verdict speaks for a slot when more than one file was sent to it.
 *
 * The rule this replaces was "the newest file is the document, and every older
 * verdict is ignored". That is right for a retake — a clearer photo of the same
 * page — and wrong for pages. A candidate asked for their passport sent the
 * photo page and then the address page, as two photos, seconds apart: the
 * address page replaced the photo page in the slot, the read of the photo page
 * was thrown away as stale, the address page was judged alone — no passport
 * number on it, naturally — and the candidate was told a clear, complete
 * passport "is not clear enough to read. Please send it again in good light".
 *
 * So, for the slots in `PAGED_SLOTS`, files that arrived together are treated
 * as pages of one document, and the document is whichever page could be read:
 *
 *   - a usable read of the file the slot holds speaks at once, as before;
 *   - an unusable one looks at the other pages first. If one of them read
 *     properly it becomes the document and this one is kept as a further page.
 *     If one is still being read the verdict is held until it lands;
 *   - an older page landing usable settles a held verdict in its favour, and
 *     an older page landing unusable releases the held verdict once nothing
 *     else is outstanding — so "send it again" is said once, about the lot,
 *     and only when no page could be read.
 *
 * An Aadhaar has one wait of its own. Its two sides are both readable and
 * neither is the whole card, so a side that has been read waits for the photo
 * sent with it. Speaking at once asked for the side that was still being read.
 *
 * "Together" means inside `uploadBurstWindowMinutes` of one another and after
 * the slot was last asked for. The second half matters: a photo sent in reply
 * to "that was not clear, send it again" is a retake, and is never grouped with
 * the file it is retaking.
 *
 * Decides and nothing else — the callers do the writing. Called under the
 * candidate lock, after the landing's own status has been stored.
 */
async function settleBurst(params: {
  waId: string;
  candidateId: ObjectId;
  docType: string;
  uploadId: ObjectId;
  /** Whether the read that just landed is a complete, usable one. */
  usable: boolean;
  /** Whether it did not land at all — the extraction itself failed. */
  failed: boolean;
}): Promise<BurstDecision> {
  const { waId, candidateId, docType, uploadId } = params;

  const isCurrent = await uploadStillCurrent(candidateId, docType, uploadId);
  const plain: BurstDecision = isCurrent ? { kind: 'speak' } : { kind: 'drop' };

  if (!PAGED_SLOTS.has(docType)) return plain;

  const candidate = await findConversationById(candidateId);
  const slot = candidate?.documents?.[docType];
  if (!candidate || !slot) return plain;

  const uploads = (await sectionUploads(waId, docType)).filter((u) => !u.refiledTo);
  const self = uploads.find((u) => u.uploadId.equals(uploadId));
  if (!self) return plain;

  const askedAt = slot.lastAskedAt?.getTime() ?? 0;
  const windowMs = TUNABLES.uploadBurstWindowMinutes * 60_000;
  const sentWith = (anchor: DocumentUpload) => (u: DocumentUpload) =>
    !u.uploadId.equals(anchor.uploadId) &&
    u.createdAt.getTime() >= askedAt &&
    Math.abs(u.createdAt.getTime() - anchor.createdAt.getTime()) <= windowMs;

  if (isCurrent) {
    const pages = uploads.filter(sentWith(self));

    if (params.usable) {
      const halfRead = docType === 'aadhaar' && !aadhaarFullyRead(candidate);
      return halfRead && pages.some(inFlight) ? { kind: 'wait' } : { kind: 'speak' };
    }

    // Newest first: of two pages that both read, the later is the likelier
    // retake of the earlier.
    const good = [...pages].reverse().find(readUsably);
    if (good) return { kind: 'promote', upload: good, quiet: false };

    // A failed extraction is not a verdict worth holding. It is acknowledged
    // and passed to staff exactly as before; a page that reads later is filed
    // quietly behind it (below).
    if (!params.failed && pages.some(inFlight)) return { kind: 'wait' };

    return { kind: 'speak' };
  }

  // Not what the slot holds. It only matters if the file that *is* held was
  // sent with it and has not been able to settle the slot on its own.
  const held = slot.documentId
    ? uploads.find((u) => u.uploadId.equals(slot.documentId!))
    : undefined;
  if (!held || !sentWith(held)(self)) return { kind: 'drop' };

  const waiting = !!held.ocr?.heldAt;

  // The held file waits either because it could not be read, and then this one
  // takes its place, or as one side of a card, and then it only needed this one
  // to be read.
  if (params.usable && !(waiting && readUsably(held))) {
    if (waiting) return { kind: 'promote', upload: self, quiet: false };
    // The held file's extraction failed and the conversation has already moved
    // on with "received, a person will check it". This page did read, so its
    // details are filed — and nothing more is said about a document the
    // candidate has already been thanked for.
    if (held.ocr?.status === 'failed') {
      // Unless the file was at fault, and they have been asked for it again.
      return { kind: 'promote', upload: self, quiet: held.ocr.completeness?.complete !== false };
    }
    return { kind: 'drop' };
  }

  if (!waiting) return { kind: 'drop' };

  const outstanding = uploads.filter(sentWith(held)).some(inFlight);
  return outstanding ? { kind: 'drop' } : { kind: 'release', upload: held };
}

/** An upload's stored extraction, in the shape a fresh one arrives in. */
function storedOutcome(upload: DocumentUpload): OcrOutcome {
  const ocr = upload.ocr;
  const complete = ocr?.completeness?.complete === true;
  return {
    raw: ocr?.raw,
    fields: ocr?.fields ?? [],
    confidence: ocr?.confidence ?? null,
    needsReview: ocr?.needsReview ?? true,
    reviewReasons: ocr?.reviewReasons ?? [],
    completeness: {
      complete,
      // Rows written before the verdict was kept on the record have none; the
      // generic "pages missing or unclear" re-ask is the honest default.
      verdict: ocr?.completeness?.verdict ?? (complete ? 'ok' : 'pages'),
      problems: ocr?.completeness?.problems ?? [],
      ...(ocr?.completeness?.missingPages?.length
        ? { missingPages: ocr.completeness.missingPages }
        : {}),
      ...(ocr?.completeness?.looksLike ? { looksLike: ocr.completeness.looksLike } : {}),
    },
  };
}

/**
 * Files the page that could be read as the document, and settles the slot on it.
 *
 * `setAside` is the file that was holding the slot and could not be used. It is
 * kept (§22) as a further page of the one promoted.
 */
async function promoteAndSettle(params: {
  waId: string;
  candidateId: ObjectId;
  docType: string;
  extractor: Extractor;
  upload: DocumentUpload;
  outcome: OcrOutcome;
  quiet: boolean;
  setAside?: ObjectId;
}): Promise<void> {
  const { waId, candidateId, docType, upload } = params;

  // Whatever was waiting is no longer waiting on anything.
  for (const other of await sectionUploads(waId, docType)) {
    if (other.ocr?.heldAt) await updateUpload(waId, docType, other.uploadId, { 'ocr.heldAt': undefined });
  }

  await promoteUpload(waId, docType, upload.uploadId);

  // The slot pointer moves with it, so `resumeAfterDocument` and everything
  // else that asks "is this the upload the slot is waiting on?" says yes.
  await markSlotFromOcr(
    candidateId,
    docType,
    params.outcome.needsReview ? 'needs_review' : 'ocr_done',
    upload.uploadId,
  );

  logger.info(
    {
      waId,
      docType,
      uploadId: upload.uploadId.toHexString(),
      ...(params.setAside ? { setAside: params.setAside.toHexString() } : {}),
    },
    'several files were sent to one slot; the page that could be read is filed as the document',
  );

  await settleSlotOn({
    waId,
    candidateId,
    docType,
    extractor: params.extractor,
    uploadId: upload.uploadId,
    doc: upload,
    outcome: params.outcome,
    quiet: params.quiet,
  });
}

/**
 * Acts on a verdict that was being held, once no other page can change it.
 *
 * Either every page sent has now been read and none of them was usable, and this
 * is the re-ask — one message about the whole burst rather than one per photo —
 * or it is one side of a card that was waiting for the other.
 */
async function speakHeldVerdict(params: {
  waId: string;
  candidateId: ObjectId;
  docType: string;
  held: DocumentUpload;
}): Promise<void> {
  const { waId, candidateId, docType, held } = params;

  await updateUpload(waId, docType, held.uploadId, { 'ocr.heldAt': undefined });

  if (!(await uploadStillCurrent(candidateId, docType, held.uploadId))) return;

  const extractor = requirementFor(docType)?.ocr;
  if (readUsably(held) && extractor && extractor !== 'none') {
    await settleSlotOn({
      waId,
      candidateId,
      docType,
      extractor,
      uploadId: held.uploadId,
      doc: held,
      outcome: storedOutcome(held),
      quiet: held.ocr?.backfill === true,
    });
    return;
  }

  await markSlotFromOcr(candidateId, docType, 'incomplete');

  logger.info(
    { waId, docType, uploadId: held.uploadId.toHexString() },
    'every file sent to the slot has been read and none was usable; asking again',
  );

  if (held.ocr?.backfill === true) return;
  await resumeAfterDocument(candidateId, docType, storedOutcome(held).completeness, held.uploadId);
}

/**
 * Keeps what one side of an Aadhaar says when the other side speaks for the slot.
 *
 * Front and back arrive as two photos and the second replaces the first, so the
 * read of the first was thrown away: the card looked half read, and the candidate
 * was asked for a side they had already sent. Its details fill gaps and replace
 * nothing, because the file the slot holds is the newer word.
 */
async function keepOtherSide(
  candidateId: ObjectId,
  docType: string,
  outcome: OcrOutcome,
): Promise<void> {
  if (docType !== 'aadhaar' || !outcome.completeness.complete) return;

  const profile = (await findConversationById(candidateId))?.profile ?? {};
  const read = profileFromIdentityDocument(docType, outcome.fields);
  const missing = Object.fromEntries(Object.entries(read).filter(([field]) => !profile[field]));
  if (Object.keys(missing).length) {
    await mergeExtractedProfile(candidateId, missing, 'document', outcome.confidence);
  }
}

/**
 * Settles a slot on one upload's verdict: status, profile, checks, and the
 * message that moves the conversation on.
 *
 * The tail of `applySuccessfulExtraction`, as its own function so that a page
 * promoted out of a burst is treated exactly as a file that was the only one
 * sent — same writes, same acknowledgement, same next question.
 */
async function settleSlotOn(params: {
  waId: string;
  candidateId: ObjectId;
  docType: string;
  extractor: Extractor;
  uploadId: ObjectId;
  doc: DocumentUpload;
  outcome: OcrOutcome;
  quiet: boolean;
}): Promise<void> {
  const { waId, candidateId, docType, extractor, uploadId, doc, outcome, quiet } = params;

  // The same test `applySuccessfulExtraction` stored the extraction by.
  const keepExtraction =
    outcome.completeness.complete ||
    (extractor === 'resume' && outcome.completeness.verdict !== 'wrong_document');

  await markSlotFromOcr(
    candidateId,
    docType,
    !outcome.completeness.complete
      ? docType === 'cv'
        ? 'needs_review'
        : 'incomplete'
      : outcome.needsReview
        ? 'needs_review'
        : 'ocr_done',
  );

  // §5 — what the document yields becomes profile fields, so the questions it
  // answers are never asked. Marked unverified; a person confirms it (§27).
  const patch =
    extractor === 'resume'
      ? extractFromCv(outcome.fields, waId).patch
      : profileFromIdentityDocument(docType, outcome.fields);

  // Nothing is written from a file that is not the document it was filed
  // as, and nothing from one that could not be read. Whatever an Aadhaar
  // card yields under the resume extractor is not this candidate's CV, and
  // a profile is harder to correct than a slot.
  if (keepExtraction && Object.keys(patch).length) {
    await mergeExtractedProfile(
      candidateId,
      patch,
      extractor === 'resume' ? 'cv' : 'document',
      outcome.confidence,
      extractor === 'resume'
        ? 'cv'
        : identityKind(docType) === 'passport'
          ? 'passport'
          : undefined,
    );
  }

  // A conclusive non-Indian value is terminal. The conversation engine sends
  // the refusal and purges the candidate and source document, so there is no
  // more extraction or sync work to perform.
  let latest = await findConversationById(candidateId);
  if (!latest || nationalityBlocked(latest)) return;

  // A CV can carry a passport behind it. Read as a CV it is one document;
  // read again as a passport it is two, and §12 stops asking for something
  // already on file.
  if (docType === 'cv') {
    await fileIdentityFoundInCv(
      waId,
      candidateId,
      {
        storageKey: doc.storageKey,
        mediaId: doc.mediaId,
        mimeType: doc.mimeType,
        byteSize: doc.byteSize,
        sha256: doc.sha256,
        wamid: doc.wamid,
      },
      outcome.fields,
      outcome.raw,
      quiet,
    );
  }

  // CV extraction may just have created passport/Aadhaar child uploads. Wait
  // until that is done before considering a partial CRM sync, so a passport
  // nationality is never outrun by candidate creation.
  latest = await findConversationById(candidateId);
  if (latest) await scheduleCrmSync(latest);

  // Which of the card's four core fields this upload gave up, merged with
  // what earlier uploads gave. It is what decides whether the back page is
  // asked for (§15) — see `recordAadhaarCoverage`.
  await recordAadhaarCoverage(candidateId, docType, outcome.fields);

  await runIdentityComparison(candidateId, docType);

  // The failure path already acknowledged this file and asked the next
  // question when the first attempt gave up. Acknowledging it again, or
  // re-asking for a page, days later and out of the blue, would only confuse
  // the candidate. Eligibility stops inside `mergeExtractedProfile` still
  // speak: they are the decision this read would have produced on the day.
  if (quiet) {
    logger.info(
      { waId, docType, uploadId: uploadId.toHexString() },
      'extraction filed quietly; the candidate was not messaged',
    );
    return;
  }

  // Moves the conversation on: the acknowledgement, or the re-ask (§14).
  await resumeAfterDocument(candidateId, docType, outcome.completeness, uploadId);
}

/**
 * Everything that happens once an extraction has produced a verdict.
 *
 * Lifted out of `processOcrJob` unchanged so the synchronous and asynchronous
 * paths cannot drift: whichever way the payload was fetched, what is stored,
 * what is written to the profile and what the candidate is told is the same
 * code. That is what makes the feature flag a decision about transport rather
 * than about behaviour.
 */
async function applySuccessfulExtraction(params: {
  waId: string;
  docType: string;
  uploadId: ObjectId;
  candidateId: ObjectId;
  extractor: Extractor;
  /**
   * The upload as stored, not just the fields the extraction needed.
   *
   * Every caller reads it with `findUpload` and has the whole row anyway, and
   * re-filing a misattributed upload needs the parts a narrower type left out —
   * its original filename, and the id it is known by.
   */
  doc: DocumentUpload;
  outcome: OcrOutcome;
  startedAt?: Date;
}): Promise<void> {
  const { waId, docType, uploadId, candidateId, extractor, doc, outcome } = params;

  // A re-run the conversation has already moved past (`UploadOcr.backfill`):
  // everything below is filed as usual, and the candidate is told nothing.
  const quiet = doc.ocr?.backfill === true;

  // Whether anything read off this file is worth keeping.
  //
  // A blurred card does not fail cleanly: the extractor returns values, and
  // they are half right — a digit dropped from an Aadhaar number, a name with
  // two letters guessed. Storing that is worse than storing nothing, because
  // nothing is obviously missing and a wrong number looks like a real one. So
  // an unusable read keeps its verdict and its reasons, which is what a person
  // needs to see, and none of its values.
  //
  // A CV is the exception, and stays as it was: it holds no identifier, and a
  // partial read still saves the candidate questions (§5). Only a file that is
  // not a CV at all is discarded there.
  const keepExtraction =
    outcome.completeness.complete ||
    (extractor === 'resume' && outcome.completeness.verdict !== 'wrong_document');

  await updateUpload(waId, docType, uploadId, {
    'ocr.status': 'done',
    'ocr.extractor': extractor,
    'ocr.startedAt': params.startedAt,
    'ocr.finishedAt': new Date(),
    ...(keepExtraction ? { 'ocr.raw': outcome.raw, 'ocr.fields': outcome.fields } : {}),
    'ocr.confidence': outcome.confidence,
    'ocr.needsReview': outcome.needsReview,
    'ocr.reviewReasons': outcome.reviewReasons,
    'ocr.completeness': outcome.completeness,
    'ocr.claimedAt': undefined,
  });

  // From here on this job writes profile fields and then asks a question off
  // the back of them, which is the same thing an inbound turn does — so it
  // takes the same lock. Without it, a candidate who messages while their CV
  // is being read has two turns running at once: both compute the next
  // question from a half-written profile, both send one, and whichever
  // finishes last overwrites `currentStep`. The visible symptom is questions
  // arriving out of order and an answer recorded against the wrong one.
  await withCandidateLock(waId, async () => {
    // Before anything else, and deliberately before the staleness check below:
    // an upload that is not the document this slot holds was never a version of
    // it, so whether something has superseded it here is beside the point. That
    // ordering is the whole fix for a burst — the passport in the middle of
    // CV/passport/Aadhaar is superseded by the Aadhaar within seconds, and
    // checking staleness first would discard the one verdict that could have
    // told us where it belonged.
    const movedTo = await refileMisattributedUpload({
      waId,
      candidateId,
      docType,
      uploadId,
      doc,
      outcome,
      quiet,
    });

    // A job poster sent where an ID was asked for. Kept apart, and answered as
    // the job it is rather than as an unreadable passport.
    if (!movedTo && (await fileJobPoster({ waId, candidateId, docType, uploadId, doc, outcome, quiet }))) return;

    if (movedTo) {
      // Nothing is said. The candidate sent the right documents in the wrong
      // order for our questions, which is not a mistake they should hear about
      // — and the extraction now queued against the slot it really belongs to
      // is what will acknowledge it, with a verdict rather than a guess.
      //
      // A slot with no extractor has nothing coming, so it speaks for itself.
      if (!quiet && requirementFor(movedTo)?.ocr === 'none') {
        await resumeAfterDocument(candidateId, movedTo, {
          complete: true,
          verdict: 'ok',
          problems: [],
        });
      }
      return;
    }

    // Two photos sent seconds apart both land in the slot the bot last asked
    // for, the second superseding the first, and both are read. Which of the
    // verdicts speaks for the slot is `settleBurst`'s decision: normally the
    // one on the file the slot holds, except where the files are pages of one
    // document and the page that could be read is not the last one sent.
    //
    // Which fields of an Aadhaar have been read is recorded first, because that
    // is what the decision about its second side rests on.
    if (outcome.completeness.complete) {
      await recordAadhaarCoverage(candidateId, docType, outcome.fields);
    }

    const decision = await settleBurst({
      waId,
      candidateId,
      docType,
      uploadId,
      usable: outcome.completeness.complete,
      failed: false,
    });

    if (decision.kind === 'drop' || decision.kind === 'wait' || decision.kind === 'release') {
      await keepOtherSide(candidateId, docType, outcome);
    }

    if (decision.kind === 'drop') {
      logger.info(
        { waId, docType, uploadId: uploadId.toHexString() },
        'extraction finished for an upload that has since been replaced',
      );
      return;
    }

    if (decision.kind === 'wait') {
      await updateUpload(waId, docType, uploadId, { 'ocr.heldAt': new Date() });
      logger.info(
        { waId, docType, uploadId: uploadId.toHexString(), verdict: outcome.completeness.verdict },
        'verdict held: another page sent with this one is still being read',
      );
      return;
    }

    if (decision.kind === 'release') {
      await speakHeldVerdict({ waId, candidateId, docType, held: decision.upload });
      return;
    }

    if (decision.kind === 'promote') {
      // This landing is the one that goes unused; the page that read is filed
      // as the document. When that page *is* this landing, its outcome is the
      // one in hand rather than a copy read back off the record.
      const own = decision.upload.uploadId.equals(uploadId);
      await promoteAndSettle({
        waId,
        candidateId,
        docType,
        extractor,
        upload: decision.upload,
        outcome: own ? outcome : storedOutcome(decision.upload),
        quiet: quiet || decision.quiet,
        // Somebody is waiting on the file that just landed unless the
        // conversation already moved on without it.
        setAside: own ? undefined : uploadId,
      });
      return;
    }

    await settleSlotOn({
      waId,
      candidateId,
      docType,
      extractor,
      uploadId,
      doc,
      outcome,
      quiet,
    });
  });

  logger.info(
    {
      waId,
      docType,
      uploadId: uploadId.toHexString(),
      extractor,
      fields: outcome.fields.length,
      confidence: outcome.confidence,
      needsReview: outcome.needsReview,
      complete: outcome.completeness.complete,
    },
    'ocr complete',
  );
}

/**
 * An extraction that will not produce a verdict.
 *
 * The file is on disk; what failed is our reading of it. When the service is at
 * fault that is a review task, not a reason to make the candidate photograph
 * their passport again: they are told that it is saved and staff will check it.
 *
 * When the file is at fault (`fault`: locked, damaged, too much for the reader)
 * it is asked for again like any other unreadable one. It used to be answered
 * "Passport received", and the registration finished with nothing read off it.
 */
async function applyFailedExtraction(params: {
  waId: string;
  docType: string;
  uploadId: ObjectId;
  candidateId: ObjectId;
  error: string;
  fault?: 'locked' | 'empty';
}): Promise<void> {
  const { waId, docType, uploadId, candidateId, fault } = params;
  const completeness = fault
    ? { complete: false, verdict: fault, problems: [params.error] }
    : {
        complete: true,
        verdict: 'for_staff' as const,
        problems: ['extraction failed; needs a manual check'],
      };

  // Read before the write below. A backfill that fails again leaves the
  // conversation where the first failure already put it.
  const quiet = (await findUpload(waId, docType, uploadId))?.ocr?.backfill === true;

  await updateUpload(waId, docType, uploadId, {
    'ocr.status': 'failed',
    'ocr.finishedAt': new Date(),
    'ocr.error': params.error,
    'ocr.needsReview': true,
    ...(fault ? { 'ocr.completeness': completeness } : {}),
    'ocr.claimedAt': undefined,
  });

  await withCandidateLock(waId, async () => {
    // The same question the success path asks: does this landing speak for the
    // slot, release a verdict that was waiting on it, or matter to nobody?
    const decision = await settleBurst({
      waId,
      candidateId,
      docType,
      uploadId,
      usable: false,
      failed: !fault,
    });

    if (decision.kind === 'wait') {
      await updateUpload(waId, docType, uploadId, { 'ocr.heldAt': new Date() });
    }
    if (decision.kind === 'drop' || decision.kind === 'wait') {
      logger.info(
        { waId, docType, uploadId: uploadId.toHexString() },
        'extraction failed for an upload that has since been replaced',
      );
      return;
    }

    if (decision.kind === 'release') {
      await speakHeldVerdict({ waId, candidateId, docType, held: decision.upload });
      return;
    }

    if (decision.kind === 'promote') {
      // Another page sent with this one did read. That is the document, and a
      // real read is a better outcome than "extraction failed, check by hand".
      const extractor = requirementFor(docType)?.ocr;
      if (extractor && extractor !== 'none') {
        await promoteAndSettle({
          waId,
          candidateId,
          docType,
          extractor,
          upload: decision.upload,
          outcome: storedOutcome(decision.upload),
          quiet: quiet || decision.quiet,
          setAside: uploadId,
        });
        return;
      }
    }

    // Asked for again even if it is not now: before the consent, or while staff
    // are answering. A CV that will not read is only read to save them questions.
    const again = !!fault && (docType !== 'cv' || fault === 'locked');
    await markSlotFromOcr(candidateId, docType, again ? 'incomplete' : 'ocr_failed');
    if (quiet) return;
    await resumeAfterDocument(candidateId, docType, completeness, uploadId);
  });
}

/* ------------------------------------------------------------------ */
/* The async Jobs API path (VERIS_OCR_ASYNC)                           */
/* ------------------------------------------------------------------ */

/** The verdict on a file that will not open, shared by both paths. */
function unreadableOutcome(problem: string): OcrOutcome {
  return {
    raw: { unreadable: problem },
    fields: [],
    confidence: null,
    needsReview: true,
    reviewReasons: [problem],
    completeness: { complete: false, verdict: 'empty', problems: [problem] },
  };
}

/** The message the upload arrived on, falling back as `ingestDocument` does. */
function wamidOf(doc: { wamid?: string; mediaId: string }): string {
  return doc.wamid ?? doc.mediaId;
}

/**
 * Queues one document with Veris and hands the slot back.
 *
 * The pool slot is released the moment the job is accepted, which is the whole
 * point of the migration: an extraction no longer occupies a worker for its
 * duration, so `QUEUE_CONCURRENCY_OCR` bounds submissions rather than bounding
 * how many documents can be in flight at once.
 *
 * The inspection is written *before* anything else, because the terminal poll
 * happens in a later invocation with the file long out of memory, and
 * `passportCompleteness` reads it to decide whether §14's page requirement was
 * met. Losing it would silently disable that check.
 */
async function submitExtraction(params: {
  waId: string;
  docType: string;
  uploadId: ObjectId;
  candidateId: ObjectId;
  extractor: Extractor;
  doc: DocumentUpload;
}): Promise<void> {
  const { waId, docType, uploadId, candidateId, extractor, doc } = params;
  const attempts = (doc.ocr?.attempts ?? 0) + 1;

  const short = doc.ocr?.short;
  const buffer = await readFile(short?.storageKey ?? doc.storageKey);
  const inspection = inspectUpload(buffer, doc.mimeType, {
    countPages: extractor === 'passport' && !doc.fromBundle,
  });

  // A file that will not open cannot be extracted, and discovering that here
  // costs nothing rather than a job and a poll cycle.
  if (!inspection.readable) {
    const problem = inspection.problem ?? 'the file could not be opened';
    logger.warn({ waId, docType, problem }, 'upload rejected before submission');
    await applySuccessfulExtraction({
      waId,
      docType,
      uploadId,
      candidateId,
      extractor,
      doc,
      outcome: unreadableOutcome(problem),
    });
    return;
  }

  const idempotencyKey = ocrIdempotencyKey({
    phoneNumberId: config.WHATSAPP_PHONE_NUMBER_ID,
    wamid: wamidOf(doc),
    mediaId: doc.mediaId,
    extractor,
    pages: short?.pages,
  });

  try {
    const accepted = await submitOcrJob({
      mode: extractor,
      buffer,
      mimeType: doc.mimeType,
      filename: doc.originalFilename ?? doc.storageKey.split('/').pop() ?? 'upload',
      idempotencyKey,
    });

    await updateUpload(waId, docType, uploadId, {
      'ocr.status': 'running',
      'ocr.extractor': extractor,
      'ocr.jobId': accepted.job_id,
      'ocr.statusUrl': accepted.status_url,
      'ocr.submittedAt': new Date(accepted.submitted_at),
      'ocr.startedAt': doc.ocr?.startedAt ?? new Date(),
      'ocr.attempts': attempts,
      'ocr.inspection': inspection,
      'ocr.nextPollAt': new Date(Date.now() + config.VERIS_OCR_POLL_MIN_MS),
      'ocr.claimedAt': undefined,
    });

    await recordOcrJob({
      wamid: wamidOf(doc),
      mediaId: doc.mediaId,
      status: 'running',
      ocrMode: extractor,
      jobId: accepted.job_id,
      attempts,
    });

    logger.info(
      {
        waId,
        docType,
        uploadId: uploadId.toHexString(),
        jobId: accepted.job_id,
        duplicate: accepted.duplicate === true,
      },
      'ocr job submitted',
    );
  } catch (err) {
    if (err instanceof JobQueueFullError) {
      // Admission control, not a document problem. The upload stays queued and
      // the attempt is deliberately NOT counted — the spec is explicit that
      // queue-full is backpressure and never document loss, so a busy hour must
      // not exhaust an upload's attempts and turn it into a review task.
      const wait = (err as JobQueueFullError).retryAfterMs ?? config.VERIS_OCR_POLL_MAX_MS;
      await updateUpload(waId, docType, uploadId, {
        'ocr.status': 'queued',
        'ocr.nextPollAt': new Date(Date.now() + wait),
        'ocr.claimedAt': undefined,
      });
      await recordOcrJob({
        wamid: wamidOf(doc),
        mediaId: doc.mediaId,
        status: 'submitting',
        ocrMode: extractor,
        nextAttemptAt: new Date(Date.now() + wait),
      });
      logger.warn({ waId, docType, waitMs: wait }, 'veris queue full; submission deferred');
      return;
    }

    // A submission that did not land. Worth another go with the *same*
    // idempotency key, so a request that actually succeeded before the response
    // was lost cannot produce a second job.
    const message = err instanceof Error ? err.message : String(err);

    // Refused for what it is. The same bytes will be refused again.
    if (err instanceof VerisJobError_ && [400, 413, 415, 422].includes(err.status)) {
      logger.error({ waId, docType, status: err.status }, 'the reader refused the file');
      await applyFailedExtraction({ waId, docType, uploadId, candidateId, error: message, fault: 'empty' });
      return;
    }

    if (attempts >= config.INGESTION_MAX_ATTEMPTS) {
      logger.error({ waId, docType, attempts, err }, 'ocr submission exhausted its attempts');
      await applyFailedExtraction({
        waId,
        docType,
        uploadId,
        candidateId,
        error: `submission failed after ${attempts} attempts: ${message}`,
      });
      return;
    }

    const wait = Math.min(
      config.VERIS_OCR_POLL_MIN_MS * 2 ** (attempts - 1),
      config.VERIS_OCR_POLL_MAX_MS,
    );
    await updateUpload(waId, docType, uploadId, {
      'ocr.status': 'queued',
      'ocr.attempts': attempts,
      'ocr.error': message,
      'ocr.nextPollAt': new Date(Date.now() + wait),
      'ocr.claimedAt': undefined,
    });
    await recordOcrJob({
      wamid: wamidOf(doc),
      mediaId: doc.mediaId,
      status: 'submitting',
      ocrMode: extractor,
      attempts,
      error: message,
      nextAttemptAt: new Date(Date.now() + wait),
    });
    logger.warn({ waId, docType, attempts, err }, 'ocr submission failed; will try again');
  }
}

/**
 * Asks Veris what became of one job, and acts on the answer.
 *
 * Four states and only four. `queued` and `running` reschedule; `succeeded`
 * normalises and releases the conversation; `failed` goes to the retry question,
 * which is the one piece of this contract Veris has not confirmed.
 */
async function pollExtraction(params: {
  waId: string;
  docType: string;
  uploadId: ObjectId;
  candidateId: ObjectId;
  extractor: Extractor;
  doc: DocumentUpload;
}): Promise<void> {
  const { waId, docType, uploadId, candidateId, extractor, doc } = params;
  const ocr = doc.ocr;

  if (!ocr?.statusUrl) {
    // Marked running with nowhere to ask. Nothing can recover this but a
    // resubmission, so it goes back to queued rather than sitting forever.
    logger.warn({ waId, docType }, 'running extraction has no status url; requeued');
    await updateUpload(waId, docType, uploadId, {
      'ocr.status': 'queued',
      'ocr.claimedAt': undefined,
    });
    return;
  }

  const { job, retryAfterMs } = await pollOcrJob(ocr.statusUrl);

  const common = { waId, docType, uploadId: uploadId.toHexString(), jobId: job.job_id };

  if (job.status === 'queued' || job.status === 'running') {
    // Still working. The service's own schedule is preferred over ours.
    const delay = nextPollDelayMs({ job, retryAfterMs, previousDelayMs: 0 });

    if (hasOutlivedItsDeadline(ocr, job)) {
      logger.error({ ...common, attempts: job.attempts }, 'ocr job exceeded its deadline');
      await applyFailedExtraction({
        waId,
        docType,
        uploadId,
        candidateId,
        error: 'extraction did not finish within the job deadline',
      });
      return;
    }

    await updateUpload(waId, docType, uploadId, {
      'ocr.attempts': job.attempts,
      'ocr.maxAttempts': job.max_attempts,
      'ocr.nextPollAt': new Date(Date.now() + delay),
      'ocr.claimedAt': undefined,
    });
    logger.debug({ ...common, status: job.status, nextPollMs: delay }, 'ocr job still working');
    return;
  }

  if (job.status === 'succeeded') {
    if (job.result === undefined || job.result === null) {
      logger.error(common, 'ocr job succeeded with no result payload');
      await applyFailedExtraction({
        waId,
        docType,
        uploadId,
        candidateId,
        error: 'extraction succeeded but returned no result',
      });
      return;
    }

    let outcome: OcrOutcome;
    try {
      // The same normalisers the synchronous path uses, on the same payload
      // shape. `result` carries exactly what `/v1/{mode}/extract` returned.
      outcome = NORMALISERS[extractor](job.result, docType, ocr.inspection);
    } catch (err) {
      logger.error({ ...common, err }, 'ocr result could not be normalised');
      await applyFailedExtraction({
        waId,
        docType,
        uploadId,
        candidateId,
        error: `extraction result was malformed: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    await recordOcrJob({
      wamid: wamidOf(doc),
      mediaId: doc.mediaId,
      status: 'succeeded',
      ocrMode: extractor,
      jobId: job.job_id,
      attempts: job.attempts,
    });

    await applySuccessfulExtraction({
      waId,
      docType,
      uploadId,
      candidateId,
      extractor,
      doc,
      outcome,
      startedAt: ocr.startedAt,
    });
    return;
  }

  /* job.status === 'failed' */
  if (shouldRetryFailedJob(job)) {
    try {
      const accepted = await retryFailedJob(job.job_id);
      // The retry may issue a different job id, so whatever came back is stored
      // rather than assuming the old one still applies.
      await updateUpload(waId, docType, uploadId, {
        'ocr.jobId': accepted.job_id,
        'ocr.statusUrl': accepted.status_url,
        'ocr.status': 'running',
        'ocr.nextPollAt': new Date(Date.now() + config.VERIS_OCR_POLL_MIN_MS),
        'ocr.claimedAt': undefined,
      });
      await recordOcrJob({
        wamid: wamidOf(doc),
        mediaId: doc.mediaId,
        status: 'running',
        ocrMode: extractor,
        jobId: accepted.job_id,
      });
      logger.info({ ...common, newJobId: accepted.job_id }, 'ocr job retried');
      return;
    } catch (err) {
      logger.warn({ ...common, err }, 'ocr retry was refused; treating as terminal');
    }
  }

  if (
    job.error?.code === 'pdf_resource_limit' &&
    (await readFewerPages({ waId, docType, uploadId, extractor, doc }))
  ) {
    return;
  }

  logger.error(
    { ...common, code: job.error?.code, retryable: job.error?.retryable },
    'ocr job failed',
  );
  await recordOcrJob({
    wamid: wamidOf(doc),
    mediaId: doc.mediaId,
    status: 'review',
    ocrMode: extractor,
    jobId: job.job_id,
    attempts: job.attempts,
    error: job.error?.code,
  });
  await applyFailedExtraction({
    waId,
    docType,
    uploadId,
    candidateId,
    error: job.error ? `${job.error.code}: ${job.error.message}` : 'extraction failed',
    // An error the service calls permanent is about the file. Anything else is
    // about the service, and sending the file again would not help.
    ...(job.error?.retryable === false || job.error?.code.startsWith('pdf_')
      ? { fault: job.error.code === 'pdf_password_protected' ? 'locked' : 'empty' }
      : {}),
  });
}

/** How many pages to try when the whole file is too much for the reader. */
const FEWER_PAGES = [4, 2];

/**
 * Queues the same upload again with only the pages that matter.
 *
 * A CV says who somebody is on its first pages. A passport has the photo page at
 * the front and the address on the last. False when there is nothing shorter
 * left to try.
 */
async function readFewerPages(params: {
  waId: string;
  docType: string;
  uploadId: ObjectId;
  extractor: Extractor;
  doc: DocumentUpload;
}): Promise<boolean> {
  const { waId, docType, uploadId, doc } = params;
  if (!doc.mimeType.toLowerCase().includes('pdf')) return false;

  const whole = await readFile(doc.storageKey);
  for (const keep of FEWER_PAGES.filter((n) => n < (doc.ocr?.short?.keep ?? Infinity))) {
    const cut = await shorterCopy(whole, keep, {
      of: doc.pages,
      withLast: params.extractor === 'passport',
    });
    if (!cut || cut.pages.join() === doc.ocr?.short?.pages.join()) continue;

    const { storageKey } = await saveFile({ waId, docType, buffer: cut.bytes, mimeType: 'application/pdf' });
    await updateUpload(waId, docType, uploadId, {
      'ocr.short': { storageKey, pages: cut.pages, keep },
      'ocr.status': 'queued',
      'ocr.attempts': 0,
      'ocr.jobId': undefined,
      'ocr.statusUrl': undefined,
      'ocr.nextPollAt': new Date(),
      'ocr.claimedAt': undefined,
    });
    logger.info(
      { waId, docType, uploadId: uploadId.toHexString(), pages: cut.pages },
      'file too long for the reader; reading its main pages',
    );
    return true;
  }
  return false;
}

/**
 * Whether an unfinished job has been unfinished for too long.
 *
 * Not a plain wall-clock deadline. Veris runs its own retries and says so, and
 * a job inside that budget with a scheduled next attempt is working rather than
 * stuck — abandoning it would discard an extraction about to arrive. The
 * deadline only bites once the service has stopped saying it will try again,
 * which is the only case where nothing else will ever release the candidate.
 */
function hasOutlivedItsDeadline(ocr: UploadOcr, job: JobResponse, now = new Date()): boolean {
  if (serviceStillWorking(job, now)) return false;
  const since = ocr.submittedAt ?? ocr.startedAt;
  if (!since) return false;
  return now.getTime() - since.getTime() > config.VERIS_OCR_JOB_TIMEOUT_MS;
}

/**
 * One pass over every extraction that is not finished.
 *
 * Submits what is queued, polls what is running, and acts on what has become
 * terminal. Each upload is claimed first, so two ticks — or two processes —
 * cannot both drive the same extraction and answer the candidate twice.
 *
 * Work runs at the OCR pool's own concurrency, because that is the number that
 * was chosen to describe how much extraction traffic this instance should have
 * in flight, and it means the sweep does not need a second one.
 */
export async function sweepRunningExtractions(): Promise<void> {
  if (!config.VERIS_OCR_ASYNC) return;

  const due = await dueExtractions({ staleClaimMs: config.OCR_CLAIM_STALE_MS });
  if (!due.length) return;

  const width = Math.max(1, config.QUEUE_CONCURRENCY_OCR);

  for (let i = 0; i < due.length; i += width) {
    await Promise.all(due.slice(i, i + width).map((item) => driveExtraction(item)));
  }
}

/** One claimed extraction, moved along by exactly one worker. */
async function driveExtraction(item: DueExtraction): Promise<void> {
  const claimed = await claimExtraction({
    waId: item.waId,
    docType: item.docType,
    uploadId: item.uploadId,
    staleClaimMs: config.OCR_CLAIM_STALE_MS,
  });
  // Someone else has it. Not an error, and the whole point of the claim.
  if (!claimed) return;

  let released = false;

  try {
    const doc = await findUpload(item.waId, item.docType, item.uploadId);
    if (!doc) return;

    const record = await documentsFor(item.waId, item.docType);
    const candidateId = record?.candidateId;
    if (!candidateId) {
      logger.warn({ waId: item.waId, docType: item.docType }, 'extraction for an upload with no candidate');
      return;
    }

    const extractor = requirementFor(item.docType)?.ocr;
    if (!extractor || extractor === 'none') return;

    const shared = {
      waId: item.waId,
      docType: item.docType,
      uploadId: item.uploadId,
      candidateId,
      extractor,
      doc,
    };

    // Both of these clear the claim themselves when they reach a terminal state
    // or reschedule, so releasing again below would be wrong.
    released = true;
    if (doc.ocr?.status === 'queued') await submitExtraction(shared);
    else await pollExtraction(shared);
  } catch (err) {
    logger.error(
      { err, waId: item.waId, docType: item.docType, uploadId: item.uploadId.toHexString() },
      'extraction sweep failed for one upload',
    );
    released = false;
  } finally {
    // Anything that did not reach a decision gives the claim back, so the next
    // tick can try rather than waiting for the claim to go stale.
    if (!released) {
      await releaseExtraction(item.waId, item.docType, item.uploadId).catch(() => undefined);
    }
  }
}
