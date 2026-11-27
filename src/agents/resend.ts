/**
 * Repeating a job order that Meta refused to deliver to an agent.
 *
 * Meta accepts every job-order template at send time and only says later, in a
 * status webhook, that it did not deliver one. On 2026-11-26, 12 to 16 of the 73
 * agents on each new order got nothing, with error 131049 ("This message was not
 * delivered to maintain healthy ecosystem engagement"). That is Meta's cap on
 * how many marketing messages one person receives from all businesses
 * combined, and the job-order templates are MARKETING. Meta says a refused
 * message may be sent again, but no sooner than 24 hours later; an earlier try
 * fails too and can keep the person blocked for longer.
 *
 * User decision, 2026-11-28: repeat it after 24 hours. So:
 *
 * * **Only 131049.** "Message undeliverable" (bad number, blocked, no
 *   WhatsApp) and "part of an experiment" (Meta's marketing holdout) do not
 *   improve with time and are never repeated.
 * * **Only to an agent who did not get it.** A repeat goes to the one number
 *   Meta refused, for that one order. Each order still reaches each agent at
 *   most once.
 * * **At most {@link AGENT_RESEND_MAX} repeats, each at least 24 hours after the
 *   refusal, in office hours (10:00 to 18:00 IST), and never more than
 *   {@link AGENT_RESEND_GIVE_UP_MS} after the order first went out.** After that
 *   the order is stale and the agent is left alone.
 * * **Claimed before sending.** The sweep takes the row (and spends the
 *   attempt) before it calls Meta, so two instances or a crash mid-send can
 *   never send the same repeat twice.
 *
 * This is still the job-order message and nothing else. The bot never replies
 * to agents (user rule, 2026-11-14).
 */
import { config } from '../config.js';
import { logger } from '../logger.js';
import { isBotSuppressedNumber } from '../crm/suppression.js';
import { sendAgentJobOrderTemplate } from '../whatsapp/client.js';
import type { InboundStatus } from '../whatsapp/parse.js';
import { agentNotices, type AgentJobOrderNotice } from './store.js';

/** Meta: "This message was not delivered to maintain healthy ecosystem engagement." */
export const PER_USER_MARKETING_LIMIT = 131049;
/** Repeats after the first send. Three sends in all, at most. */
export const AGENT_RESEND_MAX = 2;
/** Meta's minimum wait after a 131049 before trying the same person again. */
export const AGENT_RESEND_DELAY_MS = 24 * 60 * 60 * 1000;
/** No repeat is planned for later than this after the order first went out. */
export const AGENT_RESEND_GIVE_UP_MS = 4 * 24 * 60 * 60 * 1000;
/** How often the sweep looks for repeats that are due. */
export const AGENT_RESEND_SWEEP_MS = 10 * 60 * 1000;

/** India has no daylight saving: IST is always UTC+05:30. */
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const OFFICE_OPENS_HOUR = 10;
const OFFICE_CLOSES_HOUR = 18;
/** Per sweep, so one sweep cannot hold the lease for long. */
const SWEEP_BATCH = 50;

/**
 * The earliest office-hours moment at least 24 hours after a refusal.
 * 10:00 to 18:00 IST, any day of the week.
 */
export function nextResendTime(refusedAt: Date): Date {
  const earliest = refusedAt.getTime() + AGENT_RESEND_DELAY_MS;
  // A Date whose UTC fields read as the IST wall clock.
  const ist = new Date(earliest + IST_OFFSET_MS);
  const hour = ist.getUTCHours();
  if (hour >= OFFICE_OPENS_HOUR && hour < OFFICE_CLOSES_HOUR) return new Date(earliest);
  const dayOffset = hour >= OFFICE_CLOSES_HOUR ? 1 : 0;
  const opensIst = Date.UTC(
    ist.getUTCFullYear(),
    ist.getUTCMonth(),
    ist.getUTCDate() + dayOffset,
    OFFICE_OPENS_HOUR,
  );
  return new Date(opensIst - IST_OFFSET_MS);
}

/** When to repeat this notice after a refusal, or undefined when it must not be. */
function plannedResend(
  notice: Pick<AgentJobOrderNotice, 'sentAt' | 'resends' | 'message'>,
  code: number | undefined,
  refusedAt: Date,
): Date | undefined {
  if (code !== PER_USER_MARKETING_LIMIT) return undefined;
  if (!notice.message) return undefined;
  if ((notice.resends ?? 0) >= AGENT_RESEND_MAX) return undefined;
  const at = nextResendTime(refusedAt);
  const sentAt = new Date(notice.sentAt).getTime();
  if (!Number.isFinite(sentAt) || at.getTime() - sentAt > AGENT_RESEND_GIVE_UP_MS) return undefined;
  return at;
}

/**
 * Note on the agent's notice that Meta refused the newest send, and plan a
 * repeat when it qualifies. Statuses for anything other than a job order sent
 * to an agent are ignored. Never throws: the webhook must always be acked.
 */
export async function recordAgentDeliveryFailure(
  status: Pick<InboundStatus, 'wamid' | 'errorCode' | 'errorTitle' | 'timestamp'>,
): Promise<void> {
  if (!status.wamid) return;
  try {
    const notice = await agentNotices().findOne(
      { wamid: status.wamid },
      { projection: { waId: 1, jobOrderId: 1, sentAt: 1, resends: 1, message: 1 } },
    );
    if (!notice) return;

    const refusedAt = Number.isFinite(status.timestamp?.getTime()) ? status.timestamp : new Date();
    const delivery = {
      status: 'failed' as const,
      ...(status.errorCode !== undefined ? { code: status.errorCode } : {}),
      ...(status.errorTitle ? { title: status.errorTitle } : {}),
      at: refusedAt,
    };
    const resendAt = plannedResend(notice, status.errorCode, refusedAt);

    // Matched on the wamid again: if a repeat went out in between, this stale
    // status belongs to the old message and must not touch the new one.
    await agentNotices().updateOne(
      { wamid: status.wamid },
      resendAt ? { $set: { delivery, resendAt } } : { $set: { delivery }, $unset: { resendAt: '' } },
    );
    logger.warn(
      {
        jobOrderId: notice.jobOrderId,
        waId: notice.waId,
        code: status.errorCode,
        resends: notice.resends ?? 0,
        resendAt: resendAt?.toISOString(),
      },
      resendAt
        ? 'Meta refused a job order to an agent; repeat planned'
        : 'Meta refused a job order to an agent; not repeated',
    );
  } catch (err) {
    logger.warn({ err, wamid: status.wamid }, 'could not record a refused job order to an agent');
  }
}

/**
 * Send the repeats that are due. Run by the sweep scheduler under the sweeps
 * lease. Returns how many were handed to Meta.
 */
export async function resendRefusedAgentNotices(now: Date = new Date()): Promise<number> {
  const template = config.WHATSAPP_AGENT_JOB_ORDER_TEMPLATE;
  if (!template || !config.WHATSAPP_AGENT_PHONE_NUMBER_ID) return 0;

  let resent = 0;
  for (let i = 0; i < SWEEP_BATCH; i++) {
    // The claim spends the attempt before anything is sent.
    const notice = await agentNotices().findOneAndUpdate(
      { resendAt: { $lte: now } },
      { $unset: { resendAt: '' }, $inc: { resends: 1 } },
      { sort: { resendAt: 1 }, returnDocument: 'after' },
    );
    if (!notice) break;

    const where = { jobOrderId: notice.jobOrderId, waId: notice.waId, attempt: notice.resends };
    const message = notice.message;
    if (!message || message.template !== template) {
      // Its parameters were built for a template the line no longer sends.
      logger.info({ ...where, template: message?.template }, 'job order repeat dropped: template changed');
      continue;
    }

    try {
      if (await isBotSuppressedNumber(notice.waId)) {
        logger.info(where, 'job order repeat dropped: number is bot-suppressed in the CRM');
        continue;
      }
      const result = await sendAgentJobOrderTemplate(notice.waId, message.parameters, message.image);
      if (result.shadowed) continue;
      await agentNotices().updateOne(
        { waId: notice.waId, jobOrderId: notice.jobOrderId },
        {
          $set: { lastSentAt: new Date(), ...(result.wamid ? { wamid: result.wamid } : {}) },
          $unset: { delivery: '' },
        },
      );
      resent++;
      logger.info(where, 'repeated a job order Meta had refused to an agent');
    } catch (err) {
      // Failed before Meta took it (network, Graph error, CRM unreachable).
      // Tried again on the same rules while attempts remain.
      const at = plannedResend(notice, PER_USER_MARKETING_LIMIT, new Date());
      if (at) {
        await agentNotices()
          .updateOne({ waId: notice.waId, jobOrderId: notice.jobOrderId }, { $set: { resendAt: at } })
          .catch(() => undefined);
      }
      logger.warn({ err, ...where, resendAt: at?.toISOString() }, 'could not repeat a job order to an agent');
    }
  }
  return resent;
}
