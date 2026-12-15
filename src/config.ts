import os from 'node:os';
import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .string()
  .transform((v) => v.trim().toLowerCase() === 'true')
  .pipe(z.boolean());

/**
 * An optional setting where blank means absent.
 *
 * Two places make this necessary and neither is hypothetical. The Dokploy
 * Environment tab produces an empty string for a field somebody cleared rather
 * than removing the variable, so `REDIS_URL=` would otherwise fail `.min(1)`
 * and refuse to boot a deployment that had simply turned Redis off. And the
 * load-test rig has to *neutralise* inherited settings rather than delete them:
 * `dotenv` fills in anything absent, so unsetting a variable hands the value in
 * `.env` straight back - which is how a load test could end up pointed at the
 * production Redis. Setting it blank is the only assignment that wins.
 */
function blankable<T extends z.ZodTypeAny>(inner: T) {
  return z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), inner);
}

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3100),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  MONGODB_URI: z.string().min(1),
  MONGODB_DB: z.string().min(1),
  /**
   * The ATS database a finished conversation is copied into.
   *
   * A second database on the same deployment, not a second server, so it needs
   * no connection string of its own.
   *
   * Not `blankable`, deliberately: that helper turns an empty value into an
   * absent one, and an absent one here takes the default — so blanking it would
   * have switched the export back on rather than off. Set it to an empty string
   * and `atsConfigured()` reads it as off, which is what a local run with no ATS
   * to write to wants.
   */
  RESUME_ATS_DB: z.string().default('resume_ats'),

  /* ---------------------------------------------------------------- */
  /* Redis - what makes more than one instance safe                     */
  /*                                                                    */
  /* Omit it and the queue, the candidate lock and the rate limiters    */
  /* all fall back to per-process implementations. Those are correct    */
  /* for exactly one instance, which is what makes them fine for local  */
  /* development and unsafe for anything behind a load balancer.        */
  /*                                                                    */
  /* Required whenever ROLE is set to anything but `all` - see the      */
  /* cross-field checks at the bottom of this file.                     */
  /* ---------------------------------------------------------------- */

  REDIS_URL: blankable(z.string().min(1).optional()),

  /**
   * Namespace for every key this application writes.
   *
   * One Redis is often shared - with a staging copy of this bot, or with
   * something else entirely. Without a prefix, two deployments would share a
   * candidate lock namespace and a rate-limit budget, and the second one to
   * start would silently throttle the first.
   */
  REDIS_KEY_PREFIX: z.string().min(1).default('adira'),

  /**
   * How long a candidate lock is held before Redis expires it.
   *
   * This is a crash guard, not a timeout: the lock is renewed while its holder
   * is alive (see `queue/lock.ts`), so a turn that legitimately runs longer
   * than this keeps its lock. What the TTL bounds is how long a candidate stays
   * locked by a process that died holding it.
   */
  LOCK_TTL_MS: z.coerce.number().int().positive().default(30_000),

  /**
   * How long to wait for a candidate's lock before giving up on the turn.
   *
   * Giving up throws, which fails the job, which BullMQ retries with backoff -
   * so the turn is not lost, it is deferred. Waiting forever would be worse: a
   * worker slot held indefinitely by a candidate whose lock is never coming is
   * one fewer slot for everyone else.
   */
  LOCK_ACQUIRE_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),

  WHATSAPP_APP_SECRET: z.string().min(1),
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().min(1),
  WHATSAPP_ACCESS_TOKEN: z.string().min(1),
  WHATSAPP_PHONE_NUMBER_ID: z.string().min(1),
  /** Bot line on which recognised staff may file private attendance. */
  WHATSAPP_ATTENDANCE_PHONE_NUMBER_ID: blankable(z.string().min(1).optional()),
  /** Public ids for the protected, one-time Coexistence onboarding page. */
  WHATSAPP_APP_ID: blankable(z.string().regex(/^\d+$/).optional()),
  WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID: blankable(z.string().regex(/^\d+$/).optional()),
  /**
   * The agency's second WhatsApp number.
   *
   * It runs the same flow as the first one. It ran the Singapore/Malaysia
   * questions while those were a flow of their own; they are a route inside the
   * one flow now, reached by choosing Singapore or Malaysia at §10 from either
   * number, so this variable no longer decides what anybody is asked. What it
   * still decides is that replies, read receipts and the re-engagement template
   * leave from the number the candidate wrote to, and that `doctor` checks both.
   *
   * Optional. Absent means there is one number, which is the state most
   * deployments are in. Set it to the `phone_number_id` Meta reports for that
   * number in the webhook envelope — not the display number, which is a
   * different value and will silently match nothing.
   *
   * One access token covers both numbers when they sit under the same WABA;
   * they are separate numbers on one app, not separate apps.
   */
  WHATSAPP_PHONE_NUMBER_ID_SGMY: blankable(z.string().min(1).optional()),
  WHATSAPP_WABA_ID: blankable(z.string().min(1).optional()),
  /**
   * The WhatsApp Business Account the second number belongs to.
   *
   * The two numbers are on two WABAs. Only `doctor` reads this — it is how the
   * webhook subscription is checked, and checking one WABA would have said the
   * fleet was subscribed while every message to the other number went nowhere.
   */
  WHATSAPP_WABA_ID_SGMY: blankable(z.string().min(1).optional()),
  /**
   * The WhatsApp Business Account the attendance number belongs to.
   *
   * Only `doctor` reads it, and only to prove the webhook subscription on that
   * line. Worth its own variable because the attendance number sits on a WABA
   * of its own here: an unsubscribed WABA delivers nothing, which from the
   * outside is indistinguishable from the bot ignoring the number — and with
   * no variable naming it, `doctor` could only warn that it was unable to
   * check. That blind spot is what let the whole staff's attendance line stay
   * silent without anything reporting a fault.
   */
  WHATSAPP_ATTENDANCE_WABA_ID: blankable(z.string().min(1).optional()),

  /* ---------------------------------------------------------------- */
  /* Credentials, where the second line does not share them             */
  /*                                                                    */
  /* Two WABAs under one Meta app share an app secret and an access      */
  /* token, and both of these stay unset. Two WABAs under two apps do    */
  /* not, and leaving these unset would be a webhook signature that      */
  /* never verifies and a Graph call that always 401s — for the second   */
  /* number only, which looks exactly like the bot ignoring it.          */
  /*                                                                    */
  /* Each falls back to the main line's value, so unset means "same app" */
  /* and nothing changes for a deployment that has always had one.       */
  /* ---------------------------------------------------------------- */

  WHATSAPP_APP_SECRET_SGMY: blankable(z.string().min(1).optional()),
  WHATSAPP_ACCESS_TOKEN_SGMY: blankable(z.string().min(1).optional()),

  /* ---------------------------------------------------------------- */
  /* The rest of the fleet                                              */
  /*                                                                    */
  /* Two numbers were named variables because there were two. There are  */
  /* five or six, and a `_SGMY3` would be a worse version of a list, so   */
  /* every further line goes here.                                       */
  /*                                                                    */
  /* None of this touches who a candidate *is*: identity is the number    */
  /* they are holding, and it is the same on every one of these. What a   */
  /* line decides is which number a reply leaves from, which token can    */
  /* fetch its media, and which secret its webhooks are signed with.      */
  /* ---------------------------------------------------------------- */

  /**
   * Every other `phone_number_id` the agency runs, comma-separated.
   *
   * The value Meta reports in the webhook envelope, not the display number —
   * a display number here silently matches nothing, which looks exactly like
   * the bot ignoring that line.
   *
   * Lines under one Meta app need nothing else: they share the access token
   * and the app secret, and a reply already leaves from the number it arrived
   * on. Only a line on a *different* app needs the two settings below.
   */
  WHATSAPP_ADDITIONAL_PHONE_NUMBER_IDS: blankable(z.string().min(1).optional()),
  /**
   * Per-line access tokens, as `phoneNumberId=token` pairs, comma-separated.
   *
   * Pairs rather than a positional list on purpose: a positional list that
   * drifts out of step with the ids above sends one line's calls under another
   * line's token, which is a 401 on exactly one number and looks like nothing
   * at all from the outside.
   *
   * A line with no entry uses `WHATSAPP_ACCESS_TOKEN`, which is right for
   * every number sitting under the same app.
   */
  WHATSAPP_ADDITIONAL_ACCESS_TOKENS: blankable(z.string().min(1).optional()),
  /**
   * Further app secrets to accept webhook signatures against, comma-separated.
   *
   * Meta signs with the secret of the app that owns the subscription, and the
   * signature is checked before the body is parsed — so there is no line to
   * look a secret up by yet, and every secret we own has to be tried. Trying
   * more of our own secrets widens nothing: a body signed with none of them is
   * still rejected.
   */
  WHATSAPP_ADDITIONAL_APP_SECRETS: blankable(z.string().min(1).optional()),

  /* ---------------------------------------------------------------- */
  /* Care India Overseas - a separate business on the same Meta app     */
  /*                                                                    */
  /* Its WABA is subscribed to this bot's Meta app, so Meta delivers    */
  /* its webhooks to this bot's callback. They are not ours: the bot     */
  /* does not filter inbound by configured line, so without these a      */
  /* Care India customer is run through Adira's candidate flow, stored   */
  /* in Adira's database and answered from Care India's number. See      */
  /* `whatsapp/route.ts`.                                                */
  /*                                                                    */
  /* IDs set, URL unset: their events are removed and dropped (logged    */
  /* by wamid). IDs and URL set: their events are signed and forwarded   */
  /* to the Care India backend, and a failed forward is retried by Meta. */
  /* ---------------------------------------------------------------- */

  /** Care India `phone_number_id`s, comma-separated, as Meta reports them in the envelope. */
  CARE_INDIA_PHONE_NUMBER_IDS: blankable(z.string().min(1).optional()),
  /**
   * Care India WABA ids, comma-separated. `entry[].id` in the envelope.
   *
   * Catches the changes that carry no phone number at all - template
   * reviews, account and quality updates - which would otherwise stay here.
   */
  CARE_INDIA_WABA_IDS: blankable(z.string().min(1).optional()),
  /** The Care India backend's internal receiver, e.g. `https://bot.careindiaoverseas.com/webhook`. */
  CARE_INDIA_WEBHOOK_URL: blankable(z.string().url().optional()),
  /**
   * HMAC key for `x-adira-signature-256` on forwarded deliveries.
   *
   * Its own secret, never the Meta app secret: the forwarded body is not the
   * body Meta signed, and the Care India service must not hold a key that can
   * forge Meta deliveries to Adira.
   */
  CARE_INDIA_WEBHOOK_SECRET: blankable(z.string().min(32).optional()),
  /** How long one forward may take. Meta's own delivery waits on it. */
  CARE_INDIA_FORWARD_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),

  WHATSAPP_GRAPH_API_VERSION: z.string().default('v25.0'),

  WHATSAPP_REENGAGEMENT_TEMPLATE: blankable(z.string().min(1).optional()),
  WHATSAPP_REENGAGEMENT_TEMPLATE_LANG: z.string().default('en'),

  /* ---------------------------------------------------------------- */
  /* Telling a staff member they have been given somebody               */
  /*                                                                    */
  /* A template, and it has to be: a staff member never messages this    */
  /* number, so their 24-hour window is closed permanently and a plain   */
  /* text send is refused by Meta rather than merely discouraged.        */
  /*                                                                    */
  /* Unset disables the notification and `POST /api/staff-assignment`    */
  /* says so in its reply. That is the right state before the template   */
  /* is approved: the CRM can be wired up and its relay logged without   */
  /* anything being sent, and turning it on is one environment variable. */
  /* ---------------------------------------------------------------- */

  WHATSAPP_STAFF_ASSIGNMENT_TEMPLATE: blankable(z.string().min(1).optional()),
  WHATSAPP_STAFF_ASSIGNMENT_TEMPLATE_LANG: z.string().default('en'),

  /**
   * Sending number that owns the approved proactive staff templates.
   *
   * When unset, staff notifications use the SGMY line when configured, then
   * fall back to the primary line. Keeping this separate from candidate reply
   * routing matters because Meta templates belong to a WhatsApp Business
   * Account: a template approved on the second account does not exist on the
   * first one, even when both numbers are operated by the same bot.
   */
  WHATSAPP_STAFF_NOTIFICATION_PHONE_NUMBER_ID: blankable(z.string().min(1).optional()),

  /**
   * Approved template for an assigned staff-enquiry callback.
   *
   * This is deliberately separate from the ordinary assignment template: a
   * candidate who explicitly asked to speak to somebody needs the destination
   * and job in the notification, not the ordinary registration wording.
   */
  WHATSAPP_STAFF_ENQUIRY_TEMPLATE: blankable(z.string().min(1).optional()),
  WHATSAPP_STAFF_ENQUIRY_TEMPLATE_LANG: z.string().default('en'),

  /**
   * Approved template for telling the admins that work has gone unattended.
   *
   * The other half of the same arrangement, and a template for the same reason:
   * an admin messages this number no more often than a staff member does.
   *
   * Unset disables the alert and `POST /api/sla-breach` says so. The CRM's
   * sweep, its records and the admins' in-app feed are unaffected either way.
   */
  WHATSAPP_SLA_ALERT_TEMPLATE: blankable(z.string().min(1).optional()),
  WHATSAPP_SLA_ALERT_TEMPLATE_LANG: z.string().default('en'),

  /**
   * Approved template that carries the CRM's staff call report, a PDF, to the
   * administrator it is for. `POST /api/staff-call-report` sends it. Its body
   * is listed in `callReportParameters` (`staff/call-report.ts`). It has to be
   * approved on the same account as the other staff templates.
   *
   * Unset disables the send, and the endpoint answers
   * `call_report_template_not_configured`.
   */
  WHATSAPP_CALL_REPORT_TEMPLATE: blankable(z.string().min(1).optional()),
  WHATSAPP_CALL_REPORT_TEMPLATE_LANG: z.string().default('en'),

  /**
   * Approved template that tells the CRM's Sourcing Hub agents about a new job
   * order. `POST /api/agent-job-order` sends it, one agent per call. The body
   * parameters are listed in `agentJobOrderParameters` (`agents/notify.ts`).
   *
   * Unset disables the send, and the endpoint answers
   * `agent_template_not_configured`.
   */
  WHATSAPP_AGENT_JOB_ORDER_TEMPLATE: blankable(z.string().min(1).optional()),
  WHATSAPP_AGENT_JOB_ORDER_TEMPLATE_LANG: z.string().default('en'),

  /**
   * The template has an image header, and every send must supply one. The
   * job order's website poster is used when it is a JPG or PNG; otherwise
   * this image is. It must be a public https JPG or PNG that Meta can fetch.
   */
  WHATSAPP_AGENT_JOB_ORDER_DEFAULT_IMAGE: z
    .string()
    .url()
    .default('https://adiragroups.com/images/hero-skyline.jpg'),

  /**
   * The line agents hear from: Rafi's Mount Road number, +91 98844 47455
   * (phone id 558448830676126, WABA 487030077834196).
   *
   * There is no fallback to the main line. A template belongs to the WABA it
   * was approved on, so the agent template only exists on this line's account.
   * Also, an agent's reply has to reach Rafi, who sees this number in the
   * WhatsApp Business app.
   */
  WHATSAPP_AGENT_PHONE_NUMBER_ID: blankable(z.string().min(1).optional()),

  /**
   * Lines that only point people elsewhere (`whatsapp/redirect.ts`): anyone
   * who writes to one is sent `WHATSAPP_REDIRECT_MESSAGE` and nothing else,
   * at most once per sender, per line, per day (IST). Comma-separated; an
   * entry is the line's number as people see it (with country code, spacing
   * ignored) or its Meta phone-number id. +91 99679 26889 and +91 89257 26036
   * by the user's request (2026-12-06). Set empty to turn it off.
   */
  WHATSAPP_REDIRECT_LINES: z.string().default('+91 99679 26889,+91 89257 26036'),
  /** What a redirect line sends. Blank means this default. */
  WHATSAPP_REDIRECT_MESSAGE: blankable(
    z.string().min(1).default('For more details, please contact +91 98844 47455.'),
  ),


  /**
   * The country code to read a bare ten-digit staff number as.
   *
   * The CRM keeps a staff phone as free text, which is right for a roster that
   * spans India, the Gulf and occasionally Europe. What that leaves behind is
   * "9876543210" with no way to place it by looking at it, and the roster is
   * mostly Indian, so this is the assumption that gets those numbers messaged.
   *
   * A number written with a country code is always used as written; this only
   * ever applies to one that has none. Set it blank to turn the assumption off
   * entirely — those staff then get no WhatsApp notification until an admin
   * puts a full number on their account, which is the safer half of the trade
   * and available by deleting one value.
   */
  STAFF_PHONE_DEFAULT_COUNTRY_CODE: z.string().regex(/^\d*$/).default('91'),

  OPENAI_API_KEY: z.string().min(1),
  // Model is read from env so it can be changed without touching code.
  OPENAI_MODEL: z.string().default('gpt-6-luna'),

  /* ---------------------------------------------------------------- */
  /* Model resilience (see `conversation/model.ts`)                     */
  /* ---------------------------------------------------------------- */

  /**
   * Retries after the first attempt, so 2 means three tries in all.
   *
   * The SDK does the retrying — exponential backoff with jitter, honouring
   * `retry-after-ms` and `retry-after`, for 408, 409, 429 and 5xx. This states
   * the number rather than inheriting it, because a retry budget that nobody
   * declared is one nobody reasons about.
   *
   * Raising it does not buy much. If three attempts spread over a second and a
   * half all come back throttled, the problem is the rate we are asking at, not
   * the number of times we ask.
   */
  MODEL_MAX_RETRIES: z.coerce.number().int().min(0).default(2),

  /**
   * Per-request ceiling, retries included. A candidate is waiting at the other
   * end of this, and a reply that arrives after they have given up is not a
   * reply.
   */
  MODEL_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),

  /**
   * Model calls allowed in flight at once.
   *
   * A bound on *our* fan-out, not a claim about OpenAI's limits, which are
   * an account fact this code has no business guessing. Matched to
   * `QUEUE_CONCURRENCY_INBOUND` because that is what actually generates the
   * calls: a turn makes at most one interpretation and at most one reply, in
   * sequence, so eight workers cannot exceed eight in flight by much.
   *
   * The reason to have a ceiling at all is that the response to a rate limit is
   * retries, and retries from every worker at once are what turn a busy minute
   * into a sustained one.
   */
  MODEL_MAX_CONCURRENCY: z.coerce.number().int().positive().default(8),

  /**
   * Calls allowed to queue for a slot before we stop accepting them.
   *
   * Waiting is bounded on purpose. An unbounded queue holds a promise, a
   * payload and a worker for every turn that ever backed up, and it converts a
   * throttled minute into an out-of-memory hour. Past this, a call is refused
   * immediately and the candidate is asked to send their message again — which
   * is a worse answer than a real one and a much better answer than silence.
   */
  MODEL_MAX_QUEUED: z.coerce.number().int().min(0).default(32),

  /**
   * A fleet-wide ceiling on model calls per second. 0 disables it.
   *
   * The counterpart to MODEL_MAX_CONCURRENCY, and deliberately a different kind
   * of limit. Concurrency is bounded per process, because what it protects is
   * this process's memory. Rate is bounded across every process, because what it
   * protects is an organisation-wide quota that OpenAI enforces per minute
   * and that four replicas would otherwise spend four times over.
   *
   * Off by default: the right number is an account fact, and a limiter set from
   * a guess is a self-inflicted outage. Set it from the tier's requests-per-
   * minute divided by sixty, with headroom.
   */
  MODEL_RATE_PER_SECOND: z.coerce.number().int().min(0).default(0),

  VERIS_OCR_BASE_URL: z.string().min(1),
  VERIS_OCR_API_KEY: z.string().min(1),
  VERIS_OCR_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),

  /**
   * Use the Veris async Jobs API instead of the synchronous extract routes.
   *
   * Off by default, and deliberately so: the synchronous path is what has been
   * in production, and it stays the default until the async path has been through
   * staging against the real service. Flipping this changes only how an
   * extraction is fetched — the normalisers, the completeness verdicts and the
   * conversation behaviour are identical on both sides.
   *
   * The deployed service currently answers the synchronous routes with
   * `503 ocr_queue_required`, so with this off, extraction fails and every
   * upload becomes a review task. That is the bug this flag exists to fix; it is
   * off because the fix should be proven before it is trusted, not because the
   * old path works.
   */
  VERIS_OCR_ASYNC: bool.default('false'),

  /**
   * How long an extraction may remain unfinished before the sweep gives up.
   *
   * A backstop, not a schedule. Veris runs its own retries and reports
   * `attempts`, `max_attempts` and `next_attempt_at`; a job that is still inside
   * that budget is working, not stuck, and the sweep leaves it alone however
   * long it has been — see `hasOutlivedItsDeadline`. This bounds the case where
   * the service stops answering about a job at all, which is the only case where
   * nothing else will ever release the candidate.
   */
  VERIS_OCR_JOB_TIMEOUT_MS: z.coerce.number().int().positive().default(900_000),

  /**
   * Poll pacing, used only when the server offers no opinion.
   *
   * `next_attempt_at` is preferred over both of these, and a `Retry-After`
   * header over the computed value — the service knows when it will next have
   * something to say and we do not.
   */
  VERIS_OCR_POLL_MIN_MS: z.coerce.number().int().positive().default(2_000),
  VERIS_OCR_POLL_MAX_MS: z.coerce.number().int().positive().default(15_000),

  /**
   * How often the extraction sweep looks for work.
   *
   * Frequent and cheap: a tick that finds nothing due is one indexed query per
   * document section. The interval is the lag between a job finishing at Veris
   * and the candidate hearing about it, so it wants to be well under a second's
   * worth of patience rather than tuned for throughput.
   */
  OCR_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(3_000),

  /**
   * How long a sweep claim is honoured before another tick may take it.
   *
   * Long enough that a slow poll is not stolen mid-flight, short enough that a
   * process killed while holding a claim does not strand the upload for long.
   */
  OCR_CLAIM_STALE_MS: z.coerce.number().int().positive().default(120_000),


  /* ---------------------------------------------------------------- */
  /* Storage                                                           */
  /*                                                                   */
  /* Candidate documents. `local` writes to a mounted volume and is    */
  /* correct for one instance; `s3` is what more than one instance     */
  /* requires, because a file written by the web process is read back  */
  /* later by an OCR worker that may be in a different container.      */
  /* ---------------------------------------------------------------- */

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),

  /**
   * Where `local` writes. Must be a mounted volume - a container filesystem
   * does not survive a redeploy.
   */
  STORAGE_PATH: z.string().default('./storage'),

  /** Bucket name. Required when STORAGE_DRIVER=s3. */
  S3_BUCKET: blankable(z.string().min(1).optional()),

  /**
   * Region. `auto` is what Cloudflare R2 expects and is harmless elsewhere;
   * real AWS wants its own (`ap-south-1`, `eu-west-1`, ...).
   */
  S3_REGION: z.string().min(1).default('auto'),

  /**
   * Endpoint for S3-compatible storage - R2, MinIO, Backblaze, Wasabi. Omit
   * for real AWS S3, where the SDK derives it from the region.
   */
  S3_ENDPOINT: blankable(z.string().min(1).optional()),

  S3_ACCESS_KEY_ID: blankable(z.string().min(1).optional()),
  S3_SECRET_ACCESS_KEY: blankable(z.string().min(1).optional()),

  /**
   * Path-style addressing (`host/bucket/key`) rather than virtual-hosted
   * (`bucket.host/key`).
   *
   * Defaulted on because every self-hosted S3-compatible service needs it and
   * AWS still accepts it. Turn it off for AWS if the bucket name is not
   * DNS-safe in a path.
   */
  S3_FORCE_PATH_STYLE: bool.default('true'),

  /**
   * Key prefix inside the bucket, so one bucket can hold more than one
   * environment without a staging run overwriting production documents.
   */
  S3_PREFIX: z.string().default(''),

  // Guards the read-only /api/* endpoints, which expose candidate PII —
  // names, passport numbers, transcripts. Unset means those routes are not
  // served at all, which is the safe default for a public deployment.
  ADMIN_API_KEY: blankable(z.string().min(16).optional()),

  // true  = process inbound and decide a reply, but never hand it to Meta.
  // false = actually send.
  SHADOW_MODE: bool.default('false'),

  // Test-only. Serves a canned file instead of calling Meta's media API, so the
  // document path can be exercised without a real media id. Never set in production:
  // in shadow mode against real traffic you still want the real download.
  MOCK_WHATSAPP_MEDIA: bool.default('false'),

  /**
   * Candidate replies per second — and nothing else.
   *
   * This is Meta's messaging throughput for the number, so the value is theirs
   * and not ours to raise. What changed is what spends it: read receipts and
   * media downloads used to draw on this same budget, which meant roughly half
   * of a 20/sec allowance went on acknowledging messages rather than answering
   * them. They have their own budgets below.
   *
   * One token per message Meta receives, so a reply long enough to be split by
   * `chunkText` spends one per chunk — because that is what Meta counts.
   */
  OUTBOUND_RATE_PER_SECOND: z.coerce.number().int().positive().default(20),

  /**
   * Read receipts per second.
   *
   * Separate from replies because they are a different operation on Meta's
   * side and must never compete with an answer a candidate is waiting for.
   * Bounded rather than unlimited: still a Graph call, still someone else's
   * capacity.
   *
   * Dropped rather than queued when the budget is empty — see `markAsRead`. A
   * blue tick that arrives late is worth less than the memory it costs to
   * remember it.
   */
  READ_RECEIPT_RATE_PER_SECOND: z.coerce.number().int().positive().default(20),

  /**
   * Inbound media fetches per second.
   *
   * Two Graph requests per document — resolve the id, then fetch the bytes —
   * and neither is a message, so neither belongs in the messaging budget. This
   * one runs inside the webhook before the acknowledgement, so its own bucket
   * also keeps document traffic from adding reply-queue latency to every ACK.
   *
   * Lower than the others on purpose: documents arrive far less often than
   * messages, and each one holds a buffer in memory while it is read.
   */
  MEDIA_DOWNLOAD_RATE_PER_SECOND: z.coerce.number().int().positive().default(10),

  /**
   * The largest inbound file this bot will hold, in bytes. Ten megabytes.
   *
   * Meta's own ceiling for a document is 100 MB, and accepting that here would
   * be a promise this machine cannot keep. One instance, four cores, sixteen
   * gigabytes: each document in flight costs roughly twice its own size before
   * OCR has read a word of it — the buffer the download produced, and the copy
   * the multipart body makes of it — and three extractions may be in flight at
   * once. The SHA-256 taken on the way in is a further ~1 ms per megabyte,
   * synchronous, inside the webhook and ahead of the acknowledgement.
   *
   * Twenty megabytes is well past what the documents this bot asks for actually
   * weigh. A passport booklet photographed page by page, a CV, an Aadhaar card,
   * a trade certificate: these are hundreds of kilobytes, a few megabytes for a
   * generous scan. A file above twenty is a camera setting, not a document, and
   * the candidate is better served by being told so than by a silent OOM.
   *
   * Enforced in three places, because the first two are only claims — see
   * `downloadMedia`. Raise it in the Dokploy Environment tab if a real document
   * is ever refused; there is no code change behind it.
   */
  MEDIA_MAX_BYTES: z.coerce.number().int().positive().default(20 * 1024 * 1024),

  /* ---------------------------------------------------------------- */
  /* Queue concurrency                                                 */
  /*                                                                   */
  /* THIS IS WHERE WORKER CONCURRENCY IS TUNED. Set these in the        */
  /* Dokploy Environment tab; no code change and no redeploy of the     */
  /* image is needed to change them, only a restart.                    */
  /*                                                                   */
  /* One pool per job name, each with its own bound — so a saturated    */
  /* extraction queue cannot starve inbound conversation. The totals    */
  /* matter more than any single value: the defaults below allow at     */
  /* most 13 jobs in flight at once.                                    */
  /*                                                                   */
  /* Almost all of this work is I/O — a model call, a Mongo round trip, */
  /* a Graph request — so these are not core counts and should not be   */
  /* set from `nproc`. What actually bounds them is the slowest thing   */
  /* downstream, and today that is the outbound rate limiter.           */
  /* ---------------------------------------------------------------- */

  /**
   * Candidate turns handled in parallel.
   *
   * Default 8. A turn takes roughly 0.6s on average — about a second when it
   * reaches the model, near-instant when the reply is a button tap the
   * interpreter resolves locally — so eight slots offer something like 13
   * turns a second. That is deliberately close to, and not far beyond, what
   * the outbound limiter can currently drain: concurrency past the point
   * where replies can actually be sent does not buy throughput, it just moves
   * the queue somewhere less visible.
   *
   * Raise this once the outbound path is widened, and raise it to a number
   * measured under load rather than a number that sounds bigger.
   */
  QUEUE_CONCURRENCY_INBOUND: z.coerce.number().int().positive().default(8),

  /**
   * Document extractions in parallel.
   *
   * Deliberately the smallest of the three. Each one holds the file in memory,
   * spends up to `VERIS_OCR_TIMEOUT_MS` waiting on a third party, and inspects
   * the bytes on the way in — work that blocks the event loop for as long as it
   * takes. Three keeps documents moving without turning a slow vendor into a
   * stalled server, and the real ceiling is Veris' own concurrency limit, which
   * is theirs to state and not ours to assume.
   */
  QUEUE_CONCURRENCY_OCR: z.coerce.number().int().positive().default(3),

  /**
   * CRM submissions in parallel.
   *
   * Two is enough. These fire once per completed registration, they are
   * idempotent by key, and anything that fails is picked up by the reconcile
   * sweep — so depth here costs nothing and speed buys nothing.
   */
  QUEUE_CONCURRENCY_CRM_SYNC: z.coerce.number().int().positive().default(2),

  /* ---------------------------------------------------------------- */
  /* Ingestion (see `automation-integration.md` and `ingestion/`)       */
  /* ---------------------------------------------------------------- */

  /**
   * Submission attempts before an attachment stops being retried and becomes a
   * review task. Counts attempts to get the bytes and attempts to get them
   * extracted; both leave the same row unfinished and both are worth the same
   * number of goes.
   */
  INGESTION_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),

  /**
   * How often the reconciler sweeps for attachments that are still received,
   * stored, submitting or running.
   *
   * The spec asks for a periodic sweep rather than relying on the queue's own
   * retries, because the failures worth catching are the ones where the queue
   * never got the job at all.
   */
  INGESTION_RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(5 * 60_000),

  /**
   * How long an attachment may sit unfinished before the reconciler treats it
   * as stuck and submits it again under the same idempotency key.
   *
   * Comfortably longer than a slow extraction: VERIS_OCR_TIMEOUT_MS is 120s by
   * default, and re-submitting something that is merely slow wastes an
   * extraction and races the result that is already coming.
   */
  INGESTION_STALE_AFTER_MS: z.coerce.number().int().positive().default(15 * 60_000),

  /**
   * Queue age that constitutes an alert, in milliseconds.
   *
   * Age, not count — the spec is specific about this and it is the right call.
   * Four attachments that arrived a minute ago are a working queue; one that
   * arrived on Tuesday is an incident, and a count cannot tell them apart.
   */
  INGESTION_QUEUE_AGE_ALERT_MS: z.coerce.number().int().positive().default(30 * 60_000),

  /* ---------------------------------------------------------------- */
  /* Recruitment CRM                                                   */
  /*                                                                   */
  /* The CRM is the system of record for candidates once registration  */
  /* completes. This bot collects and submits; it never writes to the  */
  /* CRM's database, and it does not reimplement anything the CRM      */
  /* already does — assignment, evaluation, SLA all stay there.        */
  /* ---------------------------------------------------------------- */

  /**
   * Base URL of the CRM API. Omit to run without a CRM: registrations still
   * complete and are still stored here, and their sync status stays `pending`
   * rather than failing, so nothing is lost if the CRM is added later.
   */
  CRM_API_URL: blankable(z.string().min(1).optional()),
  /**
   * The bot's service credential, sent as `X-Service-Key`.
   *
   * Not a staff login. The CRM authenticates this separately from its
   * recruiters precisely so that neither credential can stand in for the other.
   */
  CRM_API_KEY: blankable(z.string().min(1).optional()),
  CRM_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  /**
   * How long to wait for `POST /agent-resumes`. Much longer than
   * CRM_TIMEOUT_MS because the CRM reads the file with VeriIS before it
   * answers, and that can take a couple of minutes.
   */
  CRM_AGENT_RESUME_TIMEOUT_MS: z.coerce.number().int().positive().default(240_000),
  /**
   * Submission attempts before a candidate is left for an operator.
   *
   * The record is never discarded — a failed sync means the CRM did not get it
   * yet, not that the registration did not happen.
   */
  CRM_SYNC_MAX_ATTEMPTS: z.coerce.number().int().positive().default(6),

  /**
   * Whether a registration still in progress is sent to the CRM.
   *
   * On, a candidate appears in the CRM as soon as they have consented and told
   * us something, and fills in as they answer — which is what a recruiter
   * watching the desk actually wants, because someone who stops halfway is
   * still someone worth calling. Off, only finished registrations are sent,
   * which is what this bot did before.
   *
   * Consent is the floor either way. Nothing is sent about anybody who has not
   * given it (§4), whichever way this is set.
   */
  CRM_PARTIAL_SYNC: bool.default('true'),
  /**
   * Whether an attendance pin must be a "Send your current location".
   *
   * On, a pin carrying a place name or an address is sent back to be redone:
   * those are the two ways somebody marks attendance from where they are not —
   * tapping a shop in the nearby-places list, or dragging the map to the office
   * from home. A genuine current-location send carries coordinates alone.
   *
   * It is a setting rather than a constant because the signal is Meta's, not
   * ours, and the cost of it being wrong is the fault this whole path exists to
   * stop: if a real current-location send ever arrives carrying an address,
   * this would refuse every honest punch. Turning it off is then one
   * environment variable and a restart, not a release.
   */
  ATTENDANCE_REQUIRE_CURRENT_LOCATION: bool.default('true'),
  /**
   * How long answers are collected before a partial snapshot is sent.
   *
   * Every answered question and every arrived document schedules one, and
   * without a window a candidate tapping through six buttons would post six
   * near-identical profiles. Deliveries inside one window collapse into a
   * single job carrying all of them, so this is the CRM's worst-case lag behind
   * the conversation and nothing more.
   */
  CRM_PARTIAL_SYNC_DEBOUNCE_MS: z.coerce.number().int().positive().default(10_000),

  /* ---------------------------------------------------------------- */
  /* Process role                                                      */
  /*                                                                   */
  /* One image, three jobs. Which one this container does is a         */
  /* deployment decision, so it is an environment variable and not a   */
  /* separate entry point.                                             */
  /*                                                                   */
  /*   all        HTTP, workers and sweeps in one process. The default,*/
  /*              because it is what every deployment of this bot has  */
  /*              run so far, and changing that silently would be a    */
  /*              worse thing to do than requiring a decision.         */
  /*   web        HTTP only. Accepts webhooks, enqueues, serves the    */
  /*              admin API. Runs no workers and no sweeps, so it      */
  /*              scales with inbound traffic and nothing else.        */
  /*   worker     BullMQ workers only. No webhook. Scales with the     */
  /*              backlog.                                             */
  /*   scheduler  Sweeps only, and only ever one of them at a time - a */
  /*              Redis leader lock decides which instance is it.      */
  /*                                                                   */
  /* Anything but `all` requires REDIS_URL. Two instances with no      */
  /* shared queue is not a smaller version of this architecture, it is */
  /* two bots answering the same candidate.                            */
  /* ---------------------------------------------------------------- */

  ROLE: z.enum(['all', 'web', 'worker', 'scheduler']).default('all'),

  /**
   * Names this instance in logs, metrics and the lock's fencing token.
   *
   * Defaults to `hostname:pid`, which under Docker is the container id - which
   * is exactly what you want when reading a log line back and asking which
   * replica produced it.
   */
  INSTANCE_ID: blankable(z.string().min(1).optional()),

  /* ---------------------------------------------------------------- */
  /* Metrics                                                           */
  /* ---------------------------------------------------------------- */

  /** Serve `GET /metrics` in Prometheus text format. */
  METRICS_ENABLED: bool.default('true'),

  /**
   * Require `X-API-Key` on /metrics.
   *
   * Optional, and unset means the endpoint is open. That is right for a
   * private network and wrong for a public domain: this bot is served at a
   * public hostname, so set it there. Metrics carry no candidate PII - no
   * waId, no name, no document - but queue depth and error rates still tell a
   * stranger more about the service than they need to know.
   */
  METRICS_API_KEY: blankable(z.string().min(16).optional()),
})
  /* ------------------------------------------------------------------ */
  /* Cross-field rules                                                   */
  /*                                                                     */
  /* A variable can be individually valid and collectively wrong. Every  */
  /* rule below is a combination that starts cleanly and then fails in   */
  /* production, which is the worst kind: STORAGE_DRIVER=s3 with no      */
  /* bucket boots fine and loses the first passport it is handed.        */
  /* ------------------------------------------------------------------ */
  .superRefine((env, ctx) => {
    const missing = (path: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });

    if (!!env.WHATSAPP_APP_ID !== !!env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID) {
      missing(
        env.WHATSAPP_APP_ID ? 'WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID' : 'WHATSAPP_APP_ID',
        'must be set together to enable the protected WhatsApp Coexistence onboarding page',
      );
    }

    if (env.WHATSAPP_APP_ID && !env.ADMIN_API_KEY) {
      missing(
        'ADMIN_API_KEY',
        'required when WhatsApp Embedded Signup is enabled; it protects the onboarding page',
      );
    }

    // Two numbers, or one. Set to the same id, the second entry is not a second
    // number at all: `doctor` would report one line twice and call it a healthy
    // pair, and a WABA subscription that was never checked would go on dropping
    // every message sent to the number nobody had configured.
    if (
      env.WHATSAPP_PHONE_NUMBER_ID_SGMY &&
      env.WHATSAPP_PHONE_NUMBER_ID_SGMY === env.WHATSAPP_PHONE_NUMBER_ID
    ) {
      missing(
        'WHATSAPP_PHONE_NUMBER_ID_SGMY',
        'must be the other number - it is the same as WHATSAPP_PHONE_NUMBER_ID, ' +
          'so only one of the two numbers is configured at all',
      );
    }

    // A WABA for a line that does not exist is a copy-paste, and it would be
    // reported as a healthy subscription for a number nothing is routed to.
    if (env.WHATSAPP_WABA_ID_SGMY && !env.WHATSAPP_PHONE_NUMBER_ID_SGMY) {
      missing(
        'WHATSAPP_PHONE_NUMBER_ID_SGMY',
        'required when WHATSAPP_WABA_ID_SGMY is set - the second line needs a number',
      );
    }

    // The same reasoning, for the rest of the fleet. A number listed twice is
    // one number, and a deployment that believes it is running six lines while
    // five are configured has one number nothing is routed to and no way to see
    // it: every message there is dropped and the fleet count reads healthy.
    const listed = (env.WHATSAPP_ADDITIONAL_PHONE_NUMBER_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const named = [env.WHATSAPP_PHONE_NUMBER_ID, env.WHATSAPP_PHONE_NUMBER_ID_SGMY].filter(
      Boolean,
    );
    const seen = new Set<string>();
    for (const id of listed) {
      if (named.includes(id) || seen.has(id)) {
        missing(
          'WHATSAPP_ADDITIONAL_PHONE_NUMBER_IDS',
          `${id} is listed more than once - each entry has to be a different number`,
        );
        break;
      }
      seen.add(id);
    }

    // A token for a line that is not configured reaches nothing. It is almost
    // always the id that is wrong rather than the token, and left unchecked it
    // is a line running on the main token and 401ing on every call.
    for (const pair of (env.WHATSAPP_ADDITIONAL_ACCESS_TOKENS ?? '').split(',')) {
      const id = pair.split('=')[0]?.trim();
      if (!id) continue;
      if (!named.includes(id) && !seen.has(id)) {
        missing(
          'WHATSAPP_ADDITIONAL_ACCESS_TOKENS',
          `${id} has a token but is not one of the configured numbers`,
        );
        break;
      }
    }

    // Care India's ids remove events from Adira's flow. One of Adira's own ids
    // here would silence that Adira line, with nothing to show for it but
    // forwards to a business that never answers - so it is refused at boot.
    const careIndiaPhones = (env.CARE_INDIA_PHONE_NUMBER_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const careIndiaWabas = (env.CARE_INDIA_WABA_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const adiraPhones = [
      ...named,
      ...listed,
      env.WHATSAPP_ATTENDANCE_PHONE_NUMBER_ID,
      env.WHATSAPP_STAFF_NOTIFICATION_PHONE_NUMBER_ID,
    ].filter(Boolean);
    const adiraWabas = [
      env.WHATSAPP_WABA_ID,
      env.WHATSAPP_WABA_ID_SGMY,
      env.WHATSAPP_ATTENDANCE_WABA_ID,
    ].filter(Boolean);
    const sharedPhone = careIndiaPhones.find((id) => adiraPhones.includes(id));
    if (sharedPhone) {
      missing(
        'CARE_INDIA_PHONE_NUMBER_IDS',
        `${sharedPhone} is also configured as an Adira line - remove it from one of the two`,
      );
    }
    const sharedWaba = careIndiaWabas.find((id) => adiraWabas.includes(id));
    if (sharedWaba) {
      missing(
        'CARE_INDIA_WABA_IDS',
        `${sharedWaba} is also configured as an Adira WABA - remove it from one of the two`,
      );
    }
    if (env.CARE_INDIA_WEBHOOK_URL) {
      if (!env.CARE_INDIA_WEBHOOK_SECRET) {
        missing('CARE_INDIA_WEBHOOK_SECRET', 'required when CARE_INDIA_WEBHOOK_URL is set');
      }
      if (!careIndiaPhones.length && !careIndiaWabas.length) {
        missing(
          'CARE_INDIA_PHONE_NUMBER_IDS',
          'required when CARE_INDIA_WEBHOOK_URL is set - nothing would be forwarded',
        );
      }
    }

    if (env.STORAGE_DRIVER === 's3') {
      if (!env.S3_BUCKET) missing('S3_BUCKET', 'required when STORAGE_DRIVER=s3');
      if (!env.S3_ACCESS_KEY_ID) missing('S3_ACCESS_KEY_ID', 'required when STORAGE_DRIVER=s3');
      if (!env.S3_SECRET_ACCESS_KEY) {
        missing('S3_SECRET_ACCESS_KEY', 'required when STORAGE_DRIVER=s3');
      }
    }

    // The whole point of a role is that another process has the other half of
    // the work. Without Redis they share nothing: two queues, two lock tables,
    // two rate-limit budgets, and one candidate answered twice.
    if (env.ROLE !== 'all' && !env.REDIS_URL) {
      missing('REDIS_URL', `required when ROLE=${env.ROLE} - roles have nothing to share without it`);
    }

    // More than one instance behind a load balancer needs shared storage for
    // the same reason it needs a shared queue: whichever process downloads a
    // document is rarely the one that later reads it back for OCR or the CRM.
    if (env.ROLE !== 'all' && env.STORAGE_DRIVER === 'local') {
      missing(
        'STORAGE_DRIVER',
        `must be s3 when ROLE=${env.ROLE} - a local volume is not visible to the other role`,
      );
    }

    // A lock that expires while its holder still believes it holds it is worse
    // than no lock, because nothing reports it. The renewal interval is a third
    // of the TTL, so anything under a second of headroom is a misconfiguration.
    if (env.LOCK_TTL_MS < 3_000) {
      missing('LOCK_TTL_MS', 'must be at least 3000ms - it is renewed at a third of this interval');
    }
  });

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('\n');

  // Fail at boot, not on the first candidate's resume.
  //
  // Every issue at once rather than the first one: an operator filling in a
  // fresh environment should get the whole list, not discover it one restart at
  // a time. The pointer to .env.example is there because half of these are
  // cross-field rules whose message names a variable that is present and
  // whose fix is a different variable entirely.
  console.error(
    `Invalid environment configuration:\n\n${issues}\n

Every variable, with what it is for, is in .env.example.\n
In production these are set in the Dokploy Environment tab, not in a file.`,
  );
  process.exit(1);
}

export const config = parsed.data;
export type Config = typeof config;

/**
 * Which replica this is.
 *
 * Under Docker `os.hostname()` is the container id, so this is stable for the
 * life of a container and unique across the fleet without anyone configuring
 * it. It ends up in the lock's fencing token, in the leader election, and in
 * every metric sample, which is what makes a graph answerable when it shows one
 * instance behaving differently from the others.
 */
export const instanceId = config.INSTANCE_ID ?? `${os.hostname()}:${process.pid}`;

export const graphBaseUrl = `https://graph.facebook.com/${config.WHATSAPP_GRAPH_API_VERSION}`;
