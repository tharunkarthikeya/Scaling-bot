/**
 * What the bot remembers about Sourcing Hub agents.
 *
 * * `agent_job_order_notices`: every job order sent to an agent, with the
 *   details as they were sent. A record of the broadcast; it expires after
 *   90 days.
 *
 * The bot never replies to an agent (user rule, 2026-11-14, made absolute on
 * 2026-12-11): the job order template is the only thing an agent is ever sent.
 * `agent_handoffs` and `agent_questions` in Mongo are left over from the
 * "contact the staff" reply and the question answering that came before it.
 * Nothing reads or writes them any more.
 */
import type { Collection } from 'mongodb';
import { getDb } from '../db/client.js';
import { logger } from '../logger.js';

/** A job order as an agent was told about it. Blank means the order did not say. */
export interface AgentJobOrderDetails {
  title: string;
  destination_country: string;
  industry: string;
  vacancies: string;
  gender: string;
  salary: string;
  experience: string;
  process_time: string;
  b2b_rate: string;
  remarks: string;
  staff_name: string;
  staff_phone: string;
}

/** Exactly what went to Meta, so a send Meta refused can be repeated word for word. */
export interface AgentJobOrderMessage {
  template: string;
  parameters: string[];
  image: string;
}

export interface AgentJobOrderNotice {
  /** The agent's WhatsApp number, as Meta writes it (digits with country code). */
  waId: string;
  jobOrderId: string;
  /** The newest send's message id. A repeat send replaces it. */
  wamid?: string;
  lineId?: string;
  /** When the CRM's broadcast first sent it. Repeat sends do not move it. */
  sentAt: Date;
  details: AgentJobOrderDetails;
  /** Absent on notices written before 2026-11-28; those are never repeated. */
  message?: AgentJobOrderMessage;
  /** Meta's failed status for the newest send, from the webhook. Cleared by a repeat send. */
  delivery?: { status: 'failed'; code?: number; title?: string; at: Date };
  /** How many repeat sends were made (`agents/resend.ts`). */
  resends?: number;
  /** When the next repeat send is due. Absent when none is planned. */
  resendAt?: Date;
  lastSentAt?: Date;
}

const RETAIN_SECONDS = 60 * 60 * 24 * 90;

export const agentNotices = (): Collection<AgentJobOrderNotice> =>
  getDb().collection<AgentJobOrderNotice>('agent_job_order_notices');

export async function ensureAgentIndexes(): Promise<void> {
  await agentNotices().createIndexes([
    { key: { waId: 1, jobOrderId: 1 }, unique: true, name: 'waId_jobOrder_unique' },
    { key: { waId: 1, sentAt: -1 }, name: 'waId_sentAt' },
    { key: { wamid: 1 }, name: 'wamid', sparse: true },
    { key: { resendAt: 1 }, name: 'resendAt', sparse: true },
    { key: { sentAt: 1 }, expireAfterSeconds: RETAIN_SECONDS, name: 'sentAt_ttl' },
  ]);
}

/** Remember a job order sent to an agent. Never throws: the message already went out. */
export async function rememberAgentNotice(notice: AgentJobOrderNotice): Promise<void> {
  try {
    await agentNotices().updateOne(
      { waId: notice.waId, jobOrderId: notice.jobOrderId },
      { $set: notice },
      { upsert: true },
    );
  } catch (err) {
    logger.warn({ err, jobOrderId: notice.jobOrderId }, 'could not remember a job order sent to an agent');
  }
}
