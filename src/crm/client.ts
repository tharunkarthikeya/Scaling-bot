/**
 * Talking to the recruitment CRM.
 *
 * Two calls and a health check:
 *
 *   GET  /policy/cv-required   is a CV needed for this destination and job?
 *   POST /candidates           submit a finished registration
 *   POST /candidates/{id}/resume   hand over the CV file itself
 *
 * The division of responsibility is worth stating, because it is the thing that
 * makes this file small. The CRM owns candidates once they exist: assignment,
 * evaluation, SLA, the hiring decision. This bot owns the conversation. Nothing
 * here reimplements anything on the other side of that line, and nothing here
 * writes to the CRM's database — every change goes through its API, so its own
 * business logic runs on the way in.
 *
 * The bytes of a CV go over the wire rather than a path. Our storage is ours:
 * a `storage_key` from this process names a file on a disk the CRM cannot read,
 * and a recruiter clicking "download résumé" would get a 404 for a document
 * that exists.
 */

import { config } from '../config.js';
import { logger } from '../logger.js';
import type { CrmCandidatePayload } from './mapping.js';

export interface CrmCandidateResponse {
  success: boolean;
  /** Internal record id used for subsequent CRM API calls. */
  candidate_id: string;
  /** CRM-generated human id used in notifications and UI. */
  candidate_code?: string;
  created: boolean;
  cv_required: boolean;
  cv_policy_version?: string;
  /** True when the CRM's policy disagreed with the claim we sent. */
  policy_overrode_claim?: boolean;
}

export interface CvPolicyAnswer {
  cv_required: boolean;
  policy_version: string;
}

/**
 * A CRM call that did not succeed.
 *
 * `retryable` is the field callers act on, and the distinction it draws is the
 * important one. A 503 means "come back later" and the candidate is fine. A 422
 * means the submission itself is wrong — retrying it unchanged will fail
 * forever, and something has to change before it is worth sending again.
 */
export class CrmError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    /** Set on a 422 caused by the CV policy — the one failure the bot can fix. */
    readonly needsCv = false,
    /** The CRM's machine-readable reason, where it gave one (`CV_REQUIRED`, …). */
    readonly code?: string,
  ) {
    super(message);
    this.name = 'CrmError';
  }
}

export function crmConfigured(): boolean {
  return !!(config.CRM_API_URL && config.CRM_API_KEY);
}

function url(path: string): string {
  return `${config.CRM_API_URL!.replace(/\/$/, '')}${path}`;
}

function headers(): Record<string, string> {
  // The service credential, not a staff token. The CRM checks them separately
  // so neither can stand in for the other.
  return { 'X-Service-Key': config.CRM_API_KEY! };
}

/**
 * Retryable statuses.
 *
 * 429, 502, 503 and 504 all mean the request was fine and the service was not.
 * A 5xx we do not recognise is treated the same way: an unexpected server
 * failure is far more likely to be transient than to be our fault, and the cost
 * of retrying something unretryable is a few wasted attempts, while the cost of
 * giving up on something transient is a lost candidate.
 */
function isRetryable(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * What the CRM said went wrong.
 *
 * `code` is the part that matters. The bot has to tell one 422 from another —
 * "you owe me a CV", which it can act on, from "this submission is malformed",
 * which it cannot — and reading that out of a prose message means matching on
 * wording that is free to change. The CRM sends a code for exactly this reason;
 * the text is kept alongside it for the log.
 */
interface CrmFailure {
  detail: string;
  code?: string;
}

async function readError(res: Response): Promise<CrmFailure> {
  try {
    const body = await res.text();
    try {
      const parsed = JSON.parse(body) as { detail?: unknown; code?: unknown };
      const code = typeof parsed.code === 'string' ? parsed.code : undefined;
      if (typeof parsed.detail === 'string') return { detail: parsed.detail, code };
      // FastAPI's own errors nest the message under `detail`; ours do not, and
      // both reach here.
      if (parsed.detail !== undefined) {
        return { detail: JSON.stringify(parsed.detail).slice(0, 300), code };
      }
      if (code) return { detail: body.slice(0, 300), code };
    } catch {
      // Not JSON. The raw body is still the best description we have.
    }
    return { detail: body.slice(0, 300) };
  } catch {
    return { detail: `${res.status}` };
  }
}

/**
 * Whether a CV is required, according to the CRM.
 *
 * Asked mid-conversation, so the question the bot puts next matches the rule
 * that will be applied when it submits. Returns undefined when the CRM cannot
 * be reached — the caller then falls back to its own cached policy rather than
 * stalling a registration behind someone else's outage.
 */
export async function fetchCvRequirement(params: {
  destinationCountry: string;
  jobCategory: string;
}): Promise<CvPolicyAnswer | undefined> {
  if (!crmConfigured()) return undefined;

  const query = new URLSearchParams({
    destination_country: params.destinationCountry,
    job_category: params.jobCategory,
  });

  try {
    const res = await fetch(`${url('/policy/cv-required')}?${query}`, {
      headers: headers(),
      signal: AbortSignal.timeout(config.CRM_TIMEOUT_MS),
    });
    if (!res.ok) {
      logger.warn({ status: res.status }, 'crm cv policy lookup failed');
      return undefined;
    }
    const body = (await res.json()) as CvPolicyAnswer;
    return { cv_required: !!body.cv_required, policy_version: body.policy_version ?? '' };
  } catch (err) {
    logger.warn({ err }, 'crm cv policy lookup unreachable');
    return undefined;
  }
}

/* ---------------------------------------------------------------------------
 * Reading a candidate back, to announce that somebody now owns them
 *
 * Both of these are `undefined` on any failure rather than throwing. Their one
 * caller is composing a notification about an allocation that has already
 * happened and been recorded on the other side: there is nothing to roll back
 * and nothing to retry into, so a CRM that cannot be reached costs a message,
 * not a candidate.
 * -------------------------------------------------------------------------*/

/** The handful of facts the staff assignment message is built from. */
export interface CrmAssignmentSummary {
  /** Internal CRM id. Used for API relationships only; never shown in WhatsApp. */
  candidate_id: string;
  /** CRM-generated human id, for example CND-000101. */
  candidate_code?: string | null;
  source?: string;
  /** Which conversation created the record; selects the matching staff template. */
  enquiry?: 'apply' | 'staff' | null;
  /** Accepted as well for CRMs that keep the value under registration. */
  registration?: { enquiry?: 'apply' | 'staff' | null } | null;
  full_name?: string | null;
  destination_country?: string | null;
  job?: string | null;
  phone?: string | null;
  documents?: string[];
  assigned_staff_id?: string | null;
  /**
   * When that allocation was made, ISO-8601, as the CRM recorded it.
   *
   * What tells one allocation apart from a retried relay announcing the same
   * one. See `staffNoticeKey`.
   */
  assigned_at?: string | null;
}

/** One staff member's contact details, and whether they are still active. */
export interface CrmStaffContact {
  /** Internal CRM id. Used for API relationships only; never shown in WhatsApp. */
  id: string;
  /** CRM-generated human id, for example STF-000012. */
  staff_code?: string | null;
  name?: string | null;
  phone?: string | null;
  role?: string | null;
  active?: boolean;
}

async function readJson<T>(path: string, what: string): Promise<T | undefined> {
  if (!crmConfigured()) return undefined;

  try {
    const res = await fetch(url(path), {
      headers: headers(),
      signal: AbortSignal.timeout(config.CRM_TIMEOUT_MS),
    });
    if (!res.ok) {
      logger.warn({ status: res.status, what }, 'crm read failed');
      return undefined;
    }
    return (await res.json()) as T;
  } catch (err) {
    logger.warn({ err, what }, 'crm read unreachable');
    return undefined;
  }
}

/** What to say about the candidate. */
export async function fetchAssignmentSummary(
  candidateId: string,
): Promise<CrmAssignmentSummary | undefined> {
  return readJson<CrmAssignmentSummary>(
    `/candidates/${encodeURIComponent(candidateId)}/assignment-summary`,
    'assignment summary',
  );
}

/** Who to say it to. */
export async function fetchStaffContact(
  staffId: string,
): Promise<CrmStaffContact | undefined> {
  return readJson<CrmStaffContact>(
    `/staff/${encodeURIComponent(staffId)}/contact`,
    'staff contact',
  );
}

/**
 * Every admin who should hear that work has gone unattended.
 *
 * A list rather than one id, because an SLA breach is not addressed to anybody
 * in particular - it is addressed to whoever is running the desk, and the CRM's
 * own feed already fans out to all of them.
 */
export async function fetchAdminContacts(): Promise<CrmStaffContact[] | undefined> {
  const body = await readJson<{ contacts?: CrmStaffContact[] }>(
    '/staff/admin-contacts',
    'admin contacts',
  );
  return body?.contacts;
}

/** Every active staff phone permitted to file attendance in a private chat. */
export async function fetchAttendanceContacts(): Promise<CrmStaffContact[] | undefined> {
  const body = await readJson<{ contacts?: CrmStaffContact[] }>(
    '/attendance/directory',
    'staff attendance directory',
  );
  return body?.contacts;
}

export interface CrmWhatsappReplyPolicy {
  should_reply: boolean;
  action: 'continue' | 'ignore';
  reason: string;
  /**
   * With `sourcing_contact_number`: the Sourcing Hub row type the number is on
   * (`agent`, `client`, `association`, `unknown`), `agent` when it is on any
   * agent row. Absent from a CRM older than this field, which the webhook
   * treats as "not an agent".
   */
  sourcing_type?: string;
  /**
   * With `sourcing_type` `agent`: the staff member who handles that agent
   * (`handlingStaff` in the Sourcing Hub), when one is assigned. Unused since
   * 2026-12-11: it named the person in the "contact the staff" reply, and
   * agents get no replies now. Absent from an older CRM.
   */
  agent_staff?: { name?: string; phone?: string };
}

/** Ask the CRM whether this sender is currently an internal/business contact. */
export async function fetchWhatsappReplyPolicy(phone: string): Promise<CrmWhatsappReplyPolicy> {
  if (!crmConfigured()) throw new Error('CRM is not configured for reply policy');
  const res = await fetch(url('/whatsapp/reply-policy'), {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone }),
    signal: AbortSignal.timeout(config.CRM_TIMEOUT_MS),
  });
  if (!res.ok) {
    const failure = await readError(res);
    throw new Error(`CRM reply policy returned ${res.status}: ${failure.detail}`);
  }
  const body = (await res.json()) as Partial<CrmWhatsappReplyPolicy>;
  if (
    typeof body.should_reply !== 'boolean' ||
    (body.action !== 'continue' && body.action !== 'ignore') ||
    typeof body.reason !== 'string'
  ) {
    throw new Error('CRM reply policy returned an invalid response');
  }
  return body as CrmWhatsappReplyPolicy;
}

/**
 * Numbers the CRM administrator has explicitly excluded from bot automation.
 *
 * Unlike informational CRM reads, failure is not converted to an empty list:
 * an empty list would mean "allow everyone" and could start a candidate flow
 * for a contact the administrator deliberately suppressed.
 */
export async function fetchBotSuppressionNumbers(): Promise<string[]> {
  if (!crmConfigured()) return [];

  const res = await fetch(url('/bot-suppression-directory'), {
    headers: headers(),
    signal: AbortSignal.timeout(config.CRM_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`CRM bot suppression directory returned ${res.status}`);
  }
  const body = (await res.json()) as { numbers?: unknown };
  if (!Array.isArray(body.numbers)) {
    throw new Error('CRM bot suppression directory returned an invalid response');
  }
  return body.numbers.filter((value): value is string => typeof value === 'string');
}

/** The numbers the CRM's shared WhatsApp inbox reads, by their Meta ids. */
export interface CrmInboxLines {
  /** False when the CRM has no inbox to hand anything to (it is older than the inbox). */
  supported: boolean;
  phoneNumberIds: string[];
  wabaIds: string[];
}

const metaIds = (values: unknown[]): string[] =>
  values.filter((value): value is string => typeof value === 'string' && /^\d{1,30}$/.test(value));

/**
 * Which numbers the CRM's inbox wants its copy of (`crm/inbox-relay.ts`).
 *
 * Asking is also how the CRM knows this bot is there to pass them on: a bot
 * that has not asked for five minutes is shown to staff as "no messages
 * arriving". So this is called on a timer as well as when a delivery needs it.
 *
 * A CRM from before the inbox answers 404. That is "no inbox", not a failure.
 */
export async function fetchInboxLines(timeoutMs: number = config.CRM_TIMEOUT_MS): Promise<CrmInboxLines> {
  const none: CrmInboxLines = { supported: false, phoneNumberIds: [], wabaIds: [] };
  if (!crmConfigured()) return none;

  const res = await fetch(url('/whatsapp/inbox-lines'), {
    headers: headers(),
    // The service key rides on this request; it goes to the configured CRM only.
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404) {
    await res.arrayBuffer().catch(() => undefined);
    return none;
  }
  if (!res.ok) {
    await res.arrayBuffer().catch(() => undefined);
    throw new Error(`CRM inbox lines returned ${res.status}`);
  }
  const body = (await res.json()) as { phone_number_ids?: unknown; waba_ids?: unknown };
  if (!Array.isArray(body.phone_number_ids) || !Array.isArray(body.waba_ids)) {
    throw new Error('CRM inbox lines returned an invalid response');
  }
  return {
    supported: true,
    phoneNumberIds: metaIds(body.phone_number_ids),
    wabaIds: metaIds(body.waba_ids),
  };
}

/**
 * Hands the CRM's inbox its copy of a webhook delivery. Resolves to the HTTP
 * status; rejects when the CRM could not be reached at all.
 *
 * The caller decides what a status means (`crm/inbox-relay.ts`): this carries
 * staff's and their contacts' messages, so nothing about the body is logged or
 * read back here.
 */
export async function postInboxEvents(body: Buffer, timeoutMs: number): Promise<number> {
  const res = await fetch(url('/whatsapp/inbox-events'), {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body,
    // A redirect would resend the messages somewhere this configuration never named.
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  await res.arrayBuffer().catch(() => undefined);
  return res.status;
}

export interface CrmAttendanceEvent {
  message_id: string;
  sender_phone: string;
  /** Omitted when the employee wrote no name; the number is the identity. */
  stated_name?: string;
  action: 'check_in' | 'check_out';
  occurred_at: string;
  chat_type: 'private';
  /** Where the employee was when they shared their location. */
  latitude?: number;
  longitude?: number;
  /** The text command this location completes. */
  command_message_id?: string;
  /**
   * Set when the bot asked for a location and the answer carried none it could
   * use. In practice that is a live location: WhatsApp does not deliver one to
   * the Cloud API at all — it arrives as an `unsupported` message with no
   * coordinates — so the employee has shared what they believe is their
   * location and the bot has nothing to send.
   *
   * Without this the CRM would answer `location_required` and the bot would ask
   * for the same thing again, which is the loop staff were stuck in.
   */
  location_unavailable?: boolean;
}

/** What the CRM established about where a punch was made. */
export type AttendanceLocationStatus = 'on_site' | 'off_site' | 'unverified';

/**
 * What the CRM did with a private attendance command.
 *
 * One variant per thing the bot has to *do*, because every one of these has an
 * answer owed to the person holding the phone. The previous three collapsed
 * every refusal but the radius into `rejected`, and the only branch the caller
 * had for `rejected` on the text step was to say nothing — so "you already
 * checked in today", "you have no check-in to check out of" and "that name is
 * not yours" were all delivered to the employee as silence.
 */
export type AttendanceSubmission =
  /**
   * Filed. `duplicate` is a redelivery of a punch already on record.
   *
   * `locationStatus` is what the CRM could establish about where it was made.
   * The punch stands either way — `off_site` and `unverified` go to a manager
   * for review rather than back to the employee as a refusal.
   */
  | {
      result: 'recorded';
      duplicate: boolean;
      time?: string;
      site?: string;
      locationStatus?: AttendanceLocationStatus;
    }
  /** No location was sent and this employee's office is pinned: ask for one. */
  | { result: 'location_required'; detail: string }
  /** A location was sent and it was not at any office. */
  | { result: 'off_site'; detail: string }
  /** Authenticated and on site, but the punch conflicts with the day's record. */
  | { result: 'conflict'; detail: string }
  /** A real employee's number, with a name that is not theirs. */
  | { result: 'name_mismatch'; detail: string }
  /** Not a staff number. Never answered, so the line reveals nothing. */
  | { result: 'unknown_sender'; detail: string }
  /** Refused for a reason this bot does not model. */
  | { result: 'rejected'; detail: string };

/**
 * Classify a refusal.
 *
 * `code` is what decides it. The wording fallbacks exist only for a CRM
 * deployed before the codes were added — the bot and the CRM ship separately,
 * and during a rollout either one can be the older half.
 */
function attendanceRefusal(status: number, failure: CrmFailure): AttendanceSubmission {
  const { code, detail } = failure;
  if (code === 'location_required') return { result: 'location_required', detail };
  if (code === 'off_site') return { result: 'off_site', detail };
  if (code === 'conflict') return { result: 'conflict', detail };
  if (code === 'name_mismatch') return { result: 'name_mismatch', detail };
  if (code === 'unknown_sender') return { result: 'unknown_sender', detail };
  if (status === 403) {
    return /location is required/i.test(detail)
      ? { result: 'location_required', detail }
      : { result: 'off_site', detail };
  }
  if (status === 409) return { result: 'conflict', detail };
  if (status === 422 && /name does not match/i.test(detail)) {
    return { result: 'name_mismatch', detail };
  }
  if (status === 422 && /not linked to one active/i.test(detail)) {
    return { result: 'unknown_sender', detail };
  }
  return { result: 'rejected', detail };
}

/**
 * File a private-chat attendance event in the CRM. A 4xx is a rejected command and
 * must not be retried forever; network/5xx failures throw so Meta can redeliver
 * the webhook. The CRM's message id makes that redelivery idempotent.
 */
export async function submitAttendanceEvent(
  event: CrmAttendanceEvent,
): Promise<AttendanceSubmission> {
  if (!crmConfigured()) throw new Error('CRM is not configured for attendance');
  let res: Response;
  try {
    res = await fetch(url('/attendance/events'), {
      method: 'POST',
      headers: { ...headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(config.CRM_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(
      `CRM attendance request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (res.ok) {
    // The office time and office name make the confirmation checkable. A CRM
    // too old to send them still records the punch, so they stay optional.
    const body = (await res.json().catch(() => ({}))) as {
      status?: unknown;
      recorded_time?: unknown;
      site?: unknown;
      location_status?: unknown;
    };
    const locationStatus =
      body.location_status === 'on_site' ||
      body.location_status === 'off_site' ||
      body.location_status === 'unverified'
        ? body.location_status
        : undefined;
    return {
      result: 'recorded',
      duplicate: body.status === 'duplicate',
      ...(typeof body.recorded_time === 'string' ? { time: body.recorded_time } : {}),
      ...(typeof body.site === 'string' ? { site: body.site } : {}),
      ...(locationStatus ? { locationStatus } : {}),
    };
  }
  const failure = await readError(res);
  if (isRetryable(res.status)) {
    throw new Error(`CRM attendance returned ${res.status}: ${failure.detail}`);
  }
  const refusal = attendanceRefusal(res.status, failure);
  logger.warn(
    { status: res.status, code: failure.code, result: refusal.result, detail: failure.detail },
    'CRM rejected attendance command',
  );
  return refusal;
}

/** Submits one finished registration. Safe to call again with the same payload. */
export async function createCandidate(
  payload: CrmCandidatePayload,
): Promise<CrmCandidateResponse> {
  if (!crmConfigured()) {
    throw new CrmError('CRM is not configured', 0, true);
  }

  let res: Response;
  try {
    res = await fetch(url('/candidates'), {
      method: 'POST',
      headers: { ...headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(config.CRM_TIMEOUT_MS),
    });
  } catch (err) {
    // Never reached the service. Always worth another go.
    throw new CrmError(err instanceof Error ? err.message : String(err), 0, true);
  }

  if (res.ok) return (await res.json()) as CrmCandidateResponse;

  const { detail, code } = await readError(res);

  // The one rejection the bot can act on: the policy wants a CV and this
  // candidate has none. Flagged so the caller sends the file — or reopens the
  // CV step to go and get one — instead of retrying an identical request that
  // will be refused identically.
  //
  // The code is what decides it. The wording test that used to stand here also
  // matched "resume is not valid base64", which is a bug in what we sent and
  // not a question for the candidate; asking someone to re-upload a CV that
  // arrived perfectly well would have looked like the bot losing their file.
  // The regex survives only as a fallback for a CRM too old to send a code.
  const needsCv =
    code === 'CV_REQUIRED' || (!code && res.status === 422 && /resume|cv/i.test(detail));

  throw new CrmError(detail, res.status, isRetryable(res.status), needsCv, code);
}

/**
 * Uploads a CV to a candidate the CRM already has.
 *
 * A second call rather than part of the first, because the CRM assigns the id
 * this file is filed against — and because a multipart body carrying both the
 * profile and the bytes would make the common case (no CV at all) the awkward
 * one.
 *
 * This is the normal path for a candidate whose CV was optional and who sent
 * one anyway. It is not available for a candidate the policy *requires* a CV
 * from: they cannot be created without the file, so there is no id to upload
 * against, and the file travels inside the submission instead. See
 * `syncCandidateToCrm`.
 */
export async function uploadResume(params: {
  candidateId: string;
  buffer: Buffer;
  filename: string;
  mimeType: string;
}): Promise<void> {
  if (!crmConfigured()) throw new CrmError('CRM is not configured', 0, true);

  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(params.buffer)], { type: params.mimeType }),
    params.filename,
  );

  let res: Response;
  try {
    res = await fetch(url(`/candidates/${params.candidateId}/resume`), {
      method: 'POST',
      headers: headers(),
      body: form,
      signal: AbortSignal.timeout(config.CRM_TIMEOUT_MS),
    });
  } catch (err) {
    throw new CrmError(err instanceof Error ? err.message : String(err), 0, true);
  }

  if (!res.ok) {
    const { detail, code } = await readError(res);
    throw new CrmError(detail, res.status, isRetryable(res.status), false, code);
  }
}

/** What the CRM made of one agent's file (`POST /agent-resumes`). */
export type AgentResumeOutcome =
  | {
      status: 'created';
      candidate_id: string;
      candidate_code?: string;
      full_name?: string | null;
      agent_name?: string;
    }
  | { status: 'rejected' | 'error'; code?: string; message?: string; agent_name?: string }
  | { status: 'ignored'; reason?: string }
  | { status: 'processing' };

/**
 * Sends a file a Sourcing Hub agent sent us, for the CRM to read with VeriIS
 * and turn into a candidate labelled with that agent.
 *
 * Always answered 200 with a `status` when the request itself worked. A
 * transport failure or a 5xx throws a retryable `CrmError`.
 */
export async function submitAgentResume(params: {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  phone: string;
  wamid: string;
  lineId?: string;
}): Promise<AgentResumeOutcome> {
  if (!crmConfigured()) throw new CrmError('CRM is not configured', 0, false);

  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(params.buffer)], { type: params.mimeType }),
    params.filename,
  );
  form.append('phone', params.phone);
  form.append('wamid', params.wamid);
  if (params.lineId) form.append('line_id', params.lineId);

  let res: Response;
  try {
    res = await fetch(url('/agent-resumes'), {
      method: 'POST',
      headers: headers(),
      body: form,
      signal: AbortSignal.timeout(config.CRM_AGENT_RESUME_TIMEOUT_MS),
    });
  } catch (err) {
    throw new CrmError(err instanceof Error ? err.message : String(err), 0, true);
  }

  if (!res.ok) {
    const { detail, code } = await readError(res);
    throw new CrmError(detail, res.status, isRetryable(res.status), false, code);
  }
  return (await res.json()) as AgentResumeOutcome;
}

/**
 * Hands over the scan behind one identity record the CRM already holds.
 *
 * Two requests, for the same reason the CV is two: the record travels with
 * every submission because it is small, and the bytes travel once because they
 * are not. `crmSync.identitySha256` is what makes "once" true — a partial sync
 * runs on every answered question, and a passport photograph on each of them
 * would be twenty megabytes for one registration.
 *
 * The record has to exist over there first, which it does: the same sync sends
 * the submission describing it immediately before this. A 404 means it did not
 * land, and the next sync sends both again in the same order.
 */
export async function uploadIdentityFile(params: {
  candidateId: string;
  documentType: 'aadhaar' | 'passport';
  recordId: string;
  buffer: Buffer;
  filename: string;
  mimeType: string;
}): Promise<void> {
  if (!crmConfigured()) throw new CrmError('CRM is not configured', 0, true);

  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(params.buffer)], { type: params.mimeType }),
    params.filename,
  );

  const path =
    `/candidates/${encodeURIComponent(params.candidateId)}/identity/` +
    `${params.documentType}/${encodeURIComponent(params.recordId)}/file`;

  let res: Response;
  try {
    res = await fetch(url(path), {
      method: 'POST',
      headers: headers(),
      body: form,
      signal: AbortSignal.timeout(config.CRM_TIMEOUT_MS),
    });
  } catch (err) {
    throw new CrmError(err instanceof Error ? err.message : String(err), 0, true);
  }

  if (!res.ok) {
    const { detail, code } = await readError(res);
    throw new CrmError(detail, res.status, isRetryable(res.status), false, code);
  }
}

/** Liveness, for the doctor and the harness. */
export async function crmHealth(): Promise<{ ok: boolean; detail: string }> {
  if (!crmConfigured()) return { ok: false, detail: 'CRM_API_URL / CRM_API_KEY not set' };
  try {
    const res = await fetch(url('/health'), { signal: AbortSignal.timeout(10_000) });
    return { ok: res.ok, detail: `${res.status}` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
