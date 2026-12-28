import crypto from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { config, instanceId } from './config.js';
import { logger } from './logger.js';
import { verifySignature } from './whatsapp/signature.js';
import { parseWebhook } from './whatsapp/parse.js';
import { handOffCareIndia, splitByBusiness } from './whatsapp/route.js';
import {
  appendTurn,
  b2bDocuments,
  b2bEnquiries,
  claimEvent,
  markTurnFailed,
  sessionsFor,
  candidates,
  storedDocuments,
  uploadsFor,
  flattenUploads,
  isStaffWhatsAppNumber,
  rememberStaffAssignmentReply,
  recordAudit,
  APPLICATION_STATUSES,
  type ApplicationStatus,
} from './db/models.js';
import { queue } from './queue/index.js';
import { markAsRead, sendText } from './whatsapp/client.js';
import { captureAttachment } from './ingestion/whatsapp.js';
import { ingestionRows, oldestUnfinishedAgeMs, IN_FLIGHT_STATUSES } from './ingestion/ledger.js';
import { record, renderMetrics } from './metrics/index.js';
import { sendCallReport } from './staff/call-report.js';
import { notifyAdminsOfSlaBreach, notifyStaffOfAssignment } from './staff/notify.js';
import { notifyAgentOfJobOrder } from './agents/notify.js';
import { recordAgentDeliveryFailure } from './agents/resend.js';
import { isAgentResumeMessage } from './agents/resumes.js';
import { isRedirectLine } from './whatsapp/redirect.js';
import { isSourcingWhatsAppNumber } from './ats/sourcingGuard.js';
import { isBotSuppressedNumber } from './crm/suppression.js';
import { relayToInbox } from './crm/inbox-relay.js';
import { noteStaffReply } from './conversation/staff-pause.js';
import { inboxHistoryFor, sendingLines } from './crm/inbox-history.js';
import { isAttendanceStaffNumber } from './crm/attendance-staff.js';
import { purgeCrmCandidateData } from './privacy/purge.js';
import {
  attendanceLineId,
  attendanceLineIsDedicated,
  handleAttendanceMessage,
  offerAttendanceHelp,
  sendAttendanceHelp,
} from './attendance-workflow.js';
import { crmConfigured, fetchWhatsappReplyPolicy } from './crm/client.js';
import {
  coexistencePage,
  completeCoexistence,
  parseCoexistenceCompletion,
  validOnboardingAuthorization,
} from './whatsapp/coexistence.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
    /** Set by the metrics hook. Nanoseconds, from a monotonic clock. */
    startedAt?: bigint;
  }
}

/**
 * Strips the raw extractor payload from every upload.
 *
 * It is the largest thing in the record by far and nothing reading these
 * endpoints wants it — the structured fields carry the same information with
 * provenance attached.
 */
function withoutRawOcr<T extends { ocr?: { raw?: unknown } }>(uploads: T[]): T[] {
  return uploads.map((upload) =>
    upload.ocr ? { ...upload, ocr: { ...upload.ocr, raw: undefined } } : upload,
  );
}

export interface ServerOptions {
  /**
   * Serve the Meta webhook and the admin API.
   *
   * False on the `worker` and `scheduler` roles. They still listen, because a
   * container with no socket cannot be health-checked and an orchestrator that
   * cannot health-check a container cannot tell "starting" from "wedged" - but
   * they serve `/health` and `/metrics` and nothing else. A process with no
   * reason to expose candidate PII does not get routes that can.
   */
  webhook?: boolean;
}

export async function buildServer(options: ServerOptions = {}): Promise<FastifyInstance> {
  const servesWebhook = options.webhook ?? true;
  const app = Fastify({ logger: false, bodyLimit: 5 * 1024 * 1024 });

  // Meta signs the raw bytes. Parse from a buffer and keep the original around —
  // re-serialising the parsed JSON changes the bytes and the HMAC never matches.
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req, body: Buffer, done) => {
      req.rawBody = body;
      try {
        done(null, body.length ? JSON.parse(body.toString('utf8')) : {});
      } catch {
        done(null, {});
      }
    },
  );

  /* --------------------------------------------------------------- */
  /* Metrics                                                           */
  /* --------------------------------------------------------------- */

  /**
   * Times every request.
   *
   * Labelled by `routerPath` rather than by `url`, deliberately: the url
   * carries a waId on the admin routes, and a per-candidate label would be an
   * unbounded series and a PII leak in the same mistake. An unmatched request
   * is labelled `unmatched` for the same reason - 404 scanning traffic must not
   * be able to create series.
   */
  app.addHook('onRequest', async (req) => {
    req.startedAt = process.hrtime.bigint();
  });

  app.addHook('onResponse', async (req, res) => {
    if (req.startedAt === undefined) return;
    const seconds = Number(process.hrtime.bigint() - req.startedAt) / 1e9;
    const route = req.routeOptions?.url ?? 'unmatched';
    record.http(req.method, route, res.statusCode, seconds);
  });

  app.get('/health', async () => ({
    ok: true,
    role: config.ROLE,
    instance: instanceId,
    shadowMode: config.SHADOW_MODE,
  }));

  /* One-time WhatsApp Business App -> Cloud API Coexistence onboarding. */
  if (
    servesWebhook &&
    config.WHATSAPP_APP_ID &&
    config.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID &&
    config.ADMIN_API_KEY
  ) {
    const appId = config.WHATSAPP_APP_ID;
    const embeddedSignupConfigurationId = config.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID;
    const authenticateOnboarding = (authorization: string | undefined) =>
      validOnboardingAuthorization(authorization, config.ADMIN_API_KEY);

    app.get('/whatsapp/coexistence', async (req, res) => {
      if (!authenticateOnboarding(req.headers.authorization)) {
        return res
          .header('WWW-Authenticate', 'Basic realm="WhatsApp onboarding", charset="UTF-8"')
          .code(401)
          .send('Authentication required');
      }

      const nonce = crypto.randomBytes(18).toString('base64');
      return res
        .headers({
          'Cache-Control': 'no-store',
          'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
          'Content-Security-Policy':
            `default-src 'none'; script-src 'nonce-${nonce}' https://connect.facebook.net; ` +
            `style-src 'nonce-${nonce}'; connect-src 'self' https://*.facebook.com; ` +
            `frame-src https://*.facebook.com; img-src data:; base-uri 'none'; form-action 'none'`,
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
        })
        .type('text/html; charset=utf-8')
        .send(
          coexistencePage(
            appId,
            embeddedSignupConfigurationId,
            nonce,
          ),
        );
    });

    app.post('/whatsapp/coexistence/complete', async (req, res) => {
      if (!authenticateOnboarding(req.headers.authorization)) {
        return res.code(401).send({ error: 'Authentication required' });
      }
      const input = parseCoexistenceCompletion(req.body);
      if (!input) return res.code(400).send({ error: 'Invalid Embedded Signup result' });

      try {
        return await completeCoexistence(input);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Coexistence setup failed';
        logger.warn({ phoneNumberId: input.phoneNumberId, err: message }, 'coexistence setup failed');
        return res.code(502).send({ error: message });
      }
    });
  }

  if (config.METRICS_ENABLED) {
    app.get('/metrics', async (req, res) => {
      // Unset means open, which is right on a private network and wrong on a
      // public domain. The endpoint carries no candidate PII either way - no
      // waId, no name, no document - but queue depth and error rates still tell
      // a stranger more about the service than they need to know.
      if (config.METRICS_API_KEY) {
        const expected = Buffer.from(config.METRICS_API_KEY);
        const provided = req.headers['x-api-key'];
        const supplied = Buffer.from(typeof provided === 'string' ? provided : '');

        const ok =
          supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);

        if (!ok) return res.code(401).send('unauthorized');
      }

      // Prometheus is specific about this content type; a scrape will reject
      // anything else.
      return res.type('text/plain; version=0.0.4; charset=utf-8').send(await renderMetrics());
    });
  } else {
    logger.warn('METRICS_ENABLED=false - /metrics is not served');
  }

  // Everything below is the webhook and the admin API. A role that serves
  // neither stops here with a live socket and nothing else on it.
  if (!servesWebhook) {
    logger.info({ role: config.ROLE }, 'ops-only server: /health and /metrics only');
    return app;
  }

  /** Meta's subscription handshake. Echoes the challenge if our token matches. */
  app.get('/webhook', async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    if (
      q['hub.mode'] === 'subscribe' &&
      q['hub.verify_token'] === config.WHATSAPP_WEBHOOK_VERIFY_TOKEN
    ) {
      logger.info('webhook verification succeeded');
      return res.type('text/plain').send(q['hub.challenge'] ?? '');
    }
    logger.warn({ mode: q['hub.mode'] }, 'webhook verification rejected');
    return res.code(403).send('forbidden');
  });

  app.post('/webhook', async (req, res) => {
    const signature = req.headers['x-hub-signature-256'];
    if (!req.rawBody || !verifySignature(req.rawBody, signature as string | undefined)) {
      logger.warn('rejected webhook with an invalid signature');
      return res.code(401).send({ error: 'invalid signature' });
    }

    // Care India Overseas shares this Meta app, so its webhooks arrive here too.
    // Its changes are cut out before anything below sees them and handed to its
    // own backend (`whatsapp/route.ts`). A failed hand-off answers 503 before
    // any of Adira's part is touched, so Meta's retry repeats nothing Adira
    // already did. With no Care India ids configured, `adira` is `req.body`.
    const { adira, careIndia } = splitByBusiness(req.body);
    if (careIndia && !(await handOffCareIndia(careIndia))) {
      return res.code(503).send({ error: 'forward failed' });
    }

    // The CRM's shared inbox reads some of Adira's own numbers, the agent line
    // Rafi answers for one. Those changes stay in Adira's flow below; the inbox
    // is handed a copy first (`crm/inbox-relay.ts`). A copy that could not be
    // handed over is a 503 here, before anything of Adira's is touched, so
    // Meta's retry repeats nothing. Never Care India's part: that was cut above.
    if (!(await relayToInbox(adira))) {
      return res.code(503).send({ error: 'inbox relay failed' });
    }

    const { messages: inbound, staffEchoes, statuses } = parseWebhook(adira);

    // Staff answered from the phone, so the bot stays out of that chat.
    for (const echo of staffEchoes) {
      await noteStaffReply(echo);
      logger.info(
        { waId: echo.waId, wamid: echo.wamid, phoneNumberId: echo.phoneNumberId },
        'staff replied from the phone; the bot stays out of this chat',
      );
    }

    for (const msg of inbound) {
      // The official Groups API is not available to this deployment. Never let
      // group traffic fall into the one-to-one candidate conversation.
      if (msg.groupId) {
        logger.info(
          { wamid: msg.wamid, groupId: msg.groupId },
          'group message ignored before bot workflow',
        );
        continue;
      }

      // CRM Data Management's suppression list is absolute: a number on it gets
      // nothing from any line, not an attendance reply, not an agent résumé or
      // question answer, not the candidate conversation, not even a read
      // receipt. So it is decided first. It used to come after the reply
      // policy, which reports only its first match: a suppressed agent came
      // back `sourcing_contact_number`, and the agent workers answered them.
      // Checked before the event is claimed or a turn is stored, so nothing is
      // left behind. A failed directory refresh throws, and Meta retries.
      //
      // One exception: an employee's own attendance. The list is for silencing
      // conversations, and staff phones end up on it — on 2026-11-02 five of
      // the eleven attendance staff were, and from then on their "check in"
      // got no reply and no punch. So on the attendance line, a suppressed
      // number the CRM lists as an active employee on attendance is answered by
      // attendance and by nothing else: never the candidate or agent workflow.
      const onAttendanceLine = msg.phoneNumberId === attendanceLineId();
      if (await isBotSuppressedNumber(msg.waId)) {
        if (onAttendanceLine && (await isAttendanceStaffNumber(msg.waId))) {
          const outcome = await handleAttendanceMessage(msg);
          if (outcome !== 'handled' && attendanceLineIsDedicated()) await sendAttendanceHelp(msg);
          logger.info(
            { waId: msg.waId, wamid: msg.wamid, phoneNumberId: msg.phoneNumberId, outcome },
            'CRM bot-suppressed staff number answered by attendance only',
          );
          continue;
        }
        logger.info(
          { waId: msg.waId, wamid: msg.wamid, phoneNumberId: msg.phoneNumberId },
          'CRM bot-suppressed inbound ignored before any bot workflow',
        );
        continue;
      }

      // Attendance is handled before candidate processing, and completely.
      //
      // The CRM owns the authoritative phone-to-staff match and the office
      // radius; this only decides whether the message belongs to attendance at
      // all. On a line set aside for attendance nothing else answers, so a
      // staff message that is not a command is told the format rather than
      // falling through to candidate onboarding — which is where every
      // unrecognised attendance message used to go, to be silenced there as an
      // internal number. See `attendance-workflow.ts`.
      if (onAttendanceLine) {
        const outcome = await handleAttendanceMessage(msg);
        if (outcome === 'handled') continue;
        // Staff who wrote something that was not a command are told the format
        // here. Everyone else carries on into candidate processing, because
        // candidates do reach the bot on this number.
        if (attendanceLineIsDedicated() && (await offerAttendanceHelp(msg))) continue;
      }

      // The CRM is authoritative for whether this number still belongs to a
      // staff/business contact. This makes deletion effective on the next
      // ordinary message even if the bot's local directory has not refreshed.
      // A failed policy request throws before any reply/read receipt, allowing
      // Meta to retry without accidentally treating staff as candidates.
      let crmAllowsReply = false;
      if (crmConfigured()) {
        const policy = await fetchWhatsappReplyPolicy(msg.waId);
        if (!policy.should_reply) {
          // Only a Sourcing Hub *agent* is handed to the agent workers. Every
          // client and association number, the first contact or any other, is
          // left for a person and sent nothing. Routing every Sourcing Hub
          // number here let a client's file draw a "too large" or "could not
          // process" reply before the CRM had said whether they were an agent.
          // A CRM too old to report `sourcing_type` gives nobody this route.
          const agent =
            policy.reason === 'sourcing_contact_number' && policy.sourcing_type === 'agent';

          // The bot NEVER replies to an agent, on any line (user rule,
          // 2026-11-14; on 2026-12-11 the user took away the one "contact the
          // staff" reply that was left, on +91 63817 27653). The only thing an
          // agent is ever sent is the new job order template
          // (`/api/agent-job-order`), which is not a reply. Their texts are
          // left for Rafi, unanswered and unread. `whatsapp/client.ts` refuses
          // anything else addressed to a Sourcing Hub number, so no other path
          // can reach them either.
          //
          // An agent sending a document or photo is sending a candidate's CV.
          // The `agent_resume` worker hands it to the CRM, which reads it and
          // creates the candidate. That sends the agent nothing.
          if (agent && isAgentResumeMessage(msg)) {
            if (await claimEvent(msg.wamid)) {
              await queue.enqueue(
                'agent_resume',
                {
                  waId: msg.waId,
                  wamid: msg.wamid,
                  mediaId: msg.media!.id,
                  mimeType: msg.media!.mimeType,
                  filename: msg.media!.filename,
                  phoneNumberId: msg.phoneNumberId,
                },
                { key: `agent-resume-${msg.wamid}` },
              );
              logger.info(
                { waId: msg.waId, wamid: msg.wamid, phoneNumberId: msg.phoneNumberId },
                'sourcing contact sent a file; queued as a possible agent résumé (no reply)',
              );
            }
            continue;
          }
          logger.info(
            {
              waId: msg.waId,
              wamid: msg.wamid,
              phoneNumberId: msg.phoneNumberId,
              reason: policy.reason,
              ...(agent ? { sourcingType: 'agent' } : {}),
            },
            'CRM reply policy suppressed inbound without read receipt',
          );
          continue;
        }
        crmAllowsReply = true;
      }

      // Retain the local guard for deployments that intentionally run without
      // a CRM. When the live CRM says "external", a stale local row must not
      // override that authoritative deletion decision.
      const knownStaff = crmAllowsReply ? false : await isStaffWhatsAppNumber(msg.waId);
      const assignmentReply = knownStaff
        ? false
        : crmAllowsReply
          ? false
          : await rememberStaffAssignmentReply(msg.contextWamid, msg.waId);
      if (knownStaff || assignmentReply) {
        logger.info(
          { waId: msg.waId, wamid: msg.wamid, phoneNumberId: msg.phoneNumberId },
          'staff inbound ignored without read receipt',
        );
        continue;
      }

      // Sourcing Hub contacts are business-side users, never candidates. Check
      // before claiming, recording or downloading anything. If the shared ATS
      // cannot be checked this throws before `claimEvent`, leaving Meta free to
      // retry instead of starting the wrong workflow.
      if (await isSourcingWhatsAppNumber(msg.waId)) {
        logger.info(
          { waId: msg.waId, wamid: msg.wamid },
          'sourcing contact inbound ignored before bot workflow',
        );
        continue;
      }

      // Lines that only point people elsewhere (user request, 2026-12-06):
      // anyone writing to +91 99679 26889 or +91 89257 26036 is sent "For more
      // details, please contact +91 98844 47455.", once per sender per day,
      // and nothing else happens — no candidate conversation, no stored turn,
      // no attachment capture, no read receipt (staff read these chats in the
      // WhatsApp Business app, where a bot receipt would mark them read before
      // anyone saw them). Suppressed numbers, staff and Sourcing Hub contacts
      // were already turned away above. See `whatsapp/redirect.ts`.
      if (isRedirectLine(msg)) {
        if (await claimEvent(msg.wamid)) {
          await queue.enqueue(
            'line_redirect',
            { waId: msg.waId, wamid: msg.wamid, phoneNumberId: msg.phoneNumberId },
            { key: `line-redirect-${msg.wamid}` },
          );
        }
        continue;
      }

      // Meta retries deliveries. Without this claim, a retry re-runs the whole
      // turn and the candidate is asked for the same document twice.
      const fresh = await claimEvent(msg.wamid);
      if (!fresh) {
        logger.debug({ wamid: msg.wamid }, 'duplicate delivery ignored');
        continue;
      }

      await appendTurn({
        waId: msg.waId,
        direction: 'inbound',
        wamid: msg.wamid,
        type: msg.type === 'location' ? 'other' : msg.type,
        // Meta's own name for it. `type` folds a sticker, a contact card, a
        // view-once photo and a reaction into `other`, and the engine has to
        // tell a reaction from the rest: it is the one that wants no reply.
        ...(msg.rawType ? { rawType: msg.rawType } : {}),
        text: msg.text,
        // The tapped option id and the message it came from. Both are parsed
        // from the webhook and both must be persisted: the worker reads this
        // row back, so anything dropped here is invisible to the engine. Without
        // `replyId` every tap is handled as if the candidate had typed the
        // button's title, which only works while the title matches a label we
        // ship — not once a label is translated at send time.
        ...(msg.replyId ? { replyId: msg.replyId } : {}),
        ...(msg.contextWamid ? { contextWamid: msg.contextWamid } : {}),
        mediaId: msg.media?.id,
        filename: msg.media?.filename,
        mimeType: msg.media?.mimeType,
        at: msg.timestamp,
      });

      // The attachment, before the ack (`automation-integration.md`, steps 2–4).
      //
      // Acknowledging is what stops Meta retrying. Doing it while the only copy
      // of the file is still a media id on Meta's servers means a worker that
      // never runs takes the document with it and leaves nothing behind that
      // knew there was one. So the bytes are fetched and written first, and a
      // ledger row records the outcome either way.
      //
      // `captureAttachment` does not throw: a failed download is a recorded
      // failure on a row the reconciler will pick up, not a reason to fail the
      // whole batch back to Meta.
      if (msg.media?.id) {
        await captureAttachment({
          waId: msg.waId,
          wamid: msg.wamid,
          mediaId: msg.media.id,
          mimeType: msg.media.mimeType,
          filename: msg.media.filename,
          receivedAt: msg.timestamp,
          phoneNumberId: msg.phoneNumberId,
        });
      }

      await queue.enqueue('inbound_message', {
        waId: msg.waId,
        wamid: msg.wamid,
        profileName: msg.profileName,
        // Which number they wrote to. The worker needs it to decide the flow
        // for a first-time contact, and to reply from the right number.
        phoneNumberId: msg.phoneNumberId,
        displayPhoneNumber: msg.displayPhoneNumber,
      });

      // Posted back to the number it arrived on, or the tick never appears.
      void markAsRead(msg.wamid, msg.phoneNumberId);
    }

    for (const status of statuses) {
      if (status.status === 'failed') {
        logger.warn(
          { wamid: status.wamid, waId: status.waId, reason: status.errorTitle, code: status.errorCode },
          'outbound message failed',
        );
        await markTurnFailed(status.wamid, status.errorTitle ?? 'delivery failed');
        // A job order Meta would not deliver to an agent may be repeated later.
        await recordAgentDeliveryFailure(status);
      }
    }

    // Always ack. A non-2xx here makes Meta retry the whole batch, including the
    // messages we already accepted.
    return res.code(200).send({ received: true });
  });

  /* --------------------------------------------------------------- */
  /* Read-only endpoints the CRM will consume                          */
  /*                                                                   */
  /* These return candidate PII. They are served only when             */
  /* ADMIN_API_KEY is configured, and every request must present it.   */
  /* --------------------------------------------------------------- */

  if (!config.ADMIN_API_KEY) {
    logger.warn('ADMIN_API_KEY not set — /api/* routes are disabled');
  } else {
    const expected = Buffer.from(config.ADMIN_API_KEY);

    app.addHook('onRequest', async (req, res) => {
      if (!req.url.startsWith('/api/')) return;

      const provided = req.headers['x-api-key'];
      const supplied = Buffer.from(typeof provided === 'string' ? provided : '');

      // Constant-time compare, length-guarded — timingSafeEqual throws on a
      // length mismatch rather than returning false.
      const ok =
        supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);

      if (!ok) {
        logger.warn({ url: req.url, ip: req.ip }, 'rejected unauthenticated api request');
        return res.code(401).send({ error: 'unauthorized' });
      }
    });

    /**
     * The CRM telling us that a candidate now belongs to somebody.
     *
     * Two ids and nothing else on the wire. Everything the message says is read
     * back out of the CRM by `notifyStaffOfAssignment` - see `staff/notify.ts`
     * for why the wording lives on this side of the hop.
     *
     * Always 200 when the request itself was well formed, including when
     * nothing was sent. The CRM has already written its own durable
     * notification by the time it calls this, and there is nothing here it
     * could usefully retry: a staff member with no number on file needs an
     * admin, not another delivery attempt. The reason travels in the body
     * instead, so it lands in the CRM's log where somebody will read it.
     */
    app.post('/api/staff-assignment', async (req, res) => {
      const body = (req.body ?? {}) as {
        candidate_id?: unknown;
        staff_id?: unknown;
        candidate_code?: unknown;
        staff_code?: unknown;
        enquiry?: unknown;
      };
      const candidateId = typeof body.candidate_id === 'string' ? body.candidate_id.trim() : '';
      const staffId = typeof body.staff_id === 'string' ? body.staff_id.trim() : '';
      const candidateCode =
        typeof body.candidate_code === 'string' ? body.candidate_code.trim() : '';
      const staffCode = typeof body.staff_code === 'string' ? body.staff_code.trim() : '';
      const enquiry =
        body.enquiry === 'staff' ? 'staff' : body.enquiry === 'apply' ? 'apply' : undefined;

      if (!candidateId || !staffId) {
        return res.code(400).send({ error: 'candidate_id and staff_id are required' });
      }

      return notifyStaffOfAssignment({
        candidateId,
        staffId,
        ...(candidateCode ? { candidateCode } : {}),
        ...(staffCode ? { staffCode } : {}),
        ...(enquiry ? { enquiry } : {}),
      });
    });

    /**
     * The CRM permanently deleted a candidate. Remove the bot-side registration
     * tied to that exact CRM id so the same person can register again later.
     * Email/manual candidates have no matching bot record and are a harmless
     * ``removed=false`` response.
     */
    app.post('/api/candidate-deleted', async (req, res) => {
      const body = (req.body ?? {}) as { candidate_id?: unknown };
      const candidateId = typeof body.candidate_id === 'string' ? body.candidate_id.trim() : '';
      if (!candidateId) {
        return res.code(400).send({ error: 'candidate_id is required' });
      }
      return purgeCrmCandidateData(candidateId);
    });

    /**
     * The CRM's SLA sweep telling us nobody has touched some allocated work.
     *
     * Facts rather than ids, unlike the assignment relay above. A sweep's result
     * is not a record this bot could fetch back: by the time it asked, the next
     * sweep may have resolved half of it, and re-reading would report a
     * different set than the one that actually breached.
     *
     * One call per newly breached profile. The approved template names a
     * candidate and owner, so a multi-profile digest cannot be sent with it.
     */
    app.post('/api/sla-breach', async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const count = Number(body.count);
      const thresholdHours = Number(body.threshold_hours);

      if (!Number.isFinite(count) || count < 1 || !Number.isFinite(thresholdHours)) {
        return res.code(400).send({ error: 'count and threshold_hours are required' });
      }

      const text = (value: unknown): string | undefined =>
        typeof value === 'string' && value.trim() ? value.trim() : undefined;

      return notifyAdminsOfSlaBreach({
        count,
        threshold_hours: thresholdHours,
        staff_count: Number.isFinite(Number(body.staff_count))
          ? Number(body.staff_count)
          : undefined,
        candidate_code: text(body.candidate_code),
        candidate_name: text(body.candidate_name),
        staff_code: text(body.staff_code),
        staff_name: text(body.staff_name),
        hours_overdue: Number.isFinite(Number(body.hours_overdue))
          ? Number(body.hours_overdue)
          : undefined,
        reason: text(body.reason),
        recipient_stage: text(body.recipient_stage),
        recipient_ids: Array.isArray(body.recipient_ids)
          ? body.recipient_ids
              .map(text)
              .filter((id): id is string => !!id)
          : undefined,
      });
    });

    /**
     * The CRM sending its staff call report, a PDF, to one administrator.
     *
     * The CRM chooses the person and sends their id; the number is read from
     * their CRM account. Always 200 when well formed, with `sent` and a
     * `reason` in the body, like the relays around it.
     */
    app.post('/api/staff-call-report', async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const text = (value: unknown): string =>
        typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';

      const pdf = Buffer.from(text(body.pdf_base64), 'base64');
      if (!text(body.recipient_id) || !text(body.period) || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return res.code(400).send({ error: 'recipient_id, period and pdf_base64 (a PDF) are required' });
      }

      return sendCallReport({
        recipient_id: text(body.recipient_id),
        period: text(body.period),
        calls: text(body.calls),
        picked: text(body.picked),
        missed: text(body.missed),
        talked_later: text(body.talked_later),
        talk_time: text(body.talk_time),
        filename: text(body.filename) || 'staff-call-report.pdf',
        pdf,
      });
    });

    /**
     * The CRM telling one Sourcing Hub agent about a new job order.
     *
     * One agent per call. The CRM picks the agents and makes sure each job
     * order goes out only once. Always 200 when well formed, with `sent` and a
     * `reason` in the body, like the two staff relays above.
     */
    app.post('/api/agent-job-order', async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const text = (value: unknown): string | undefined =>
        typeof value === 'string' && value.trim() ? value.trim() : undefined;

      const jobOrderId = text(body.job_order_id);
      const phone = text(body.phone);
      if (!jobOrderId || !phone) {
        return res.code(400).send({ error: 'job_order_id and phone are required' });
      }

      const headcount = Number(body.headcount);
      return notifyAgentOfJobOrder({
        job_order_id: jobOrderId,
        phone,
        agent_id: text(body.agent_id),
        agent_name: text(body.agent_name),
        title: text(body.title),
        destination_country: text(body.destination_country),
        headcount: Number.isFinite(headcount) ? headcount : undefined,
        salary: text(body.salary),
        min_experience: text(body.min_experience),
        industry: text(body.industry),
        gender: text(body.gender),
        process_time: text(body.process_time),
        b2b_rate: text(body.b2b_rate),
        remarks: text(body.remarks),
        poster_url: text(body.poster_url),
        staff_name: text(body.staff_name),
        staff_phone: text(body.staff_phone),
      });
    });

    app.get('/api/candidates', async (req) => {
      const q = req.query as { stage?: string; limit?: string };
      const filter = q.stage ? { stage: q.stage as never } : {};
      const limit = Math.min(Number(q.limit) || 50, 200);

      const rows = await candidates()
        .find(filter)
        .sort({ updatedAt: -1 })
        .limit(limit)
        .toArray();

      return { count: rows.length, candidates: rows };
    });

    app.get('/api/candidates/:waId', async (req, res) => {
      const { waId } = req.params as { waId: string };
      const candidate = await candidates().findOne({ waId });
      if (!candidate) return res.code(404).send({ error: 'not found' });

      const [transcript, documents] = await Promise.all([
        // Sittings, oldest first. Each one reads as a transcript on its own.
        sessionsFor(waId),
        // Flat and oldest first, with the raw OCR payload dropped — it is large
        // and the structured fields are what a reader actually wants.
        uploadsFor(waId).then(withoutRawOcr),
      ]);

      return { candidate, documents, transcript };
    });

    /**
     * What the bot said to one person before the CRM's inbox got a copy of
     * everything it sends, for that inbox (`crm/inbox-history.ts`). Without a
     * number: the numbers the bot sends from. Read only.
     */
    app.get('/api/inbox-history', async () => ({ lines: sendingLines() }));

    app.get('/api/inbox-history/:waId', async (req, res) => {
      const waId = String((req.params as { waId?: string }).waId ?? '').replace(/\D/g, '');
      if (!waId) return res.code(400).send({ error: 'waId must be a phone number' });
      return inboxHistoryFor(waId);
    });

    /**
     * Sets the application outcome the candidate is told when they track (§25).
     *
     * This is the only write in the API, and it exists because the decision is
     * the agency's, not the bot's — the bot seeds `pending` at registration and
     * never touches it again. Every change is recorded in the audit trail with
     * whoever made it.
     */
    app.patch('/api/candidates/:waId/application', async (req, res) => {
      const { waId } = req.params as { waId: string };
      const body = (req.body ?? {}) as { status?: string; note?: string; by?: string };

      if (!APPLICATION_STATUSES.includes(body.status as ApplicationStatus)) {
        return res.code(400).send({
          error: `status must be one of: ${APPLICATION_STATUSES.join(', ')}`,
        });
      }

      const status = body.status as ApplicationStatus;
      const now = new Date();

      const result = await candidates().findOneAndUpdate(
        { waId },
        {
          $set: {
            application: {
              status,
              updatedAt: now,
              ...(body.by ? { updatedBy: body.by } : {}),
              ...(body.note ? { note: body.note } : {}),
            },
            updatedAt: now,
          },
        },
        { returnDocument: 'after' },
      );

      if (!result) return res.code(404).send({ error: 'not found' });

      await recordAudit({
        waId,
        candidateId: result.candidateId,
        event: 'application_status_changed',
        detail: `${status}${body.by ? ` by ${body.by}` : ''}`,
      });

      logger.info({ waId, status, by: body.by }, 'application status set');

      // The candidate is not messaged. They are told when they ask — pushing an
      // outcome unprompted is a decision for staff, not a side effect of a
      // CRM edit.
      return { waId, candidateId: result.candidateId, application: result.application };
    });

    /* --------------------------------------------------------------- */
    /* B2B enquiries (§2)                                                */
    /*                                                                   */
    /* A business contact is not a candidate and is filed in its own     */
    /* collections, so it is read through its own endpoints. Nothing     */
    /* here is reachable through /api/candidates, and nothing there is   */
    /* reachable here — which is the whole point of the split.           */
    /* --------------------------------------------------------------- */

    app.get('/api/b2b', async (req) => {
      const q = req.query as { stage?: string; status?: string; limit?: string };
      // The CRM review section contains submitted enquiries only. Partial B2B
      // conversations remain safely stored but are not reviewable yet.
      const filter = {
        completedAt: { $exists: true },
        ...(q.stage ? { stage: q.stage } : {}),
        ...(q.status ? { 'b2bReview.status': q.status } : {}),
      } as never;
      const limit = Math.min(Number(q.limit) || 50, 200);

      const rows = await b2bEnquiries()
        .find(filter)
        .sort({ updatedAt: -1 })
        .limit(limit)
        .toArray();

      return { count: rows.length, enquiries: rows };
    });

    app.get('/api/b2b/:waId', async (req, res) => {
      const { waId } = req.params as { waId: string };
      const enquiry = await b2bEnquiries().findOne({ waId });
      if (!enquiry) return res.code(404).send({ error: 'not found' });

      const [transcript, record] = await Promise.all([
        sessionsFor(waId),
        b2bDocuments().findOne({ waId }),
      ]);

      const documents = withoutRawOcr(record ? flattenUploads(record) : []);

      return { enquiry, documents, transcript };
    });

    /** CRM review decision. Approval is the sole trigger for sourcing export. */
    app.patch('/api/b2b/:waId/review', async (req, res) => {
      const { waId } = req.params as { waId: string };
      const body = (req.body ?? {}) as { status?: string; by?: string; note?: string };
      if (body.status !== 'approved' && body.status !== 'rejected') {
        return res.code(400).send({ error: 'status must be one of: approved, rejected' });
      }

      const existing = await b2bEnquiries().findOne({ waId, completedAt: { $exists: true } });
      if (!existing) return res.code(404).send({ error: 'completed enquiry not found' });

      const now = new Date();
      const review = {
        status: body.status,
        submittedAt: existing.b2bReview?.submittedAt ?? existing.completedAt ?? now,
        reviewedAt: now,
        ...(body.by ? { reviewedBy: body.by } : {}),
        ...(body.note ? { note: body.note } : {}),
        ...(existing.b2bReview?.sourcingQueuedAt
          ? { sourcingQueuedAt: existing.b2bReview.sourcingQueuedAt }
          : {}),
      } as const;

      const enquiry = await b2bEnquiries().findOneAndUpdate(
        { waId, completedAt: { $exists: true } },
        {
          $set: {
            b2bReview: review,
            status: body.status === 'approved' ? 'job_ready' : 'archived',
            updatedAt: now,
          },
        },
        { returnDocument: 'after' },
      );
      if (!enquiry) return res.code(404).send({ error: 'completed enquiry not found' });

      await recordAudit({
        waId,
        event: body.status === 'approved' ? 'b2b_enquiry_approved' : 'b2b_enquiry_rejected',
        detail: `${body.status}${body.by ? ` by ${body.by}` : ''}`,
      });

      if (body.status === 'approved') {
        await queue.enqueue('ats_export', { waId });
        const queuedAt = new Date();
        await b2bEnquiries().updateOne(
          { waId, 'b2bReview.status': 'approved' },
          { $set: { 'b2bReview.sourcingQueuedAt': queuedAt, updatedAt: queuedAt } },
        );
        enquiry.b2bReview = { ...enquiry.b2bReview!, sourcingQueuedAt: queuedAt };
      }

      logger.info({ waId, status: body.status, by: body.by }, 'b2b review decision set');
      return { waId, review: enquiry.b2bReview, sourcing: body.status === 'approved' ? 'queued' : 'not_queued' };
    });

    /** The review queue: documents whose extraction a human must confirm. */
    app.get('/api/documents', async (req) => {
      const q = req.query as { needsReview?: string; waId?: string; limit?: string };
      const limit = Math.min(Number(q.limit) || 50, 200);

      // One record per candidate now, so the review queue is assembled from the
      // sections rather than read straight off matching rows. Candidates only —
      // a business contact's uploads are reviewed through /api/b2b/:waId.
      const records = await storedDocuments()
        .find(q.waId ? { waId: q.waId } : {})
        .sort({ updatedAt: -1 })
        .limit(limit)
        .toArray();

      let uploads = records.flatMap(flattenUploads);
      if (q.needsReview === 'true') uploads = uploads.filter((u) => u.ocr?.needsReview);

      const rows = withoutRawOcr(uploads)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, limit);

      return { count: rows.length, documents: rows };
    });
  }

  return app;
}
