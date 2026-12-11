/**
 * What the bot said to one person before the CRM's inbox was handed a copy of
 * everything it sends.
 *
 * Since 11 December 2026 each message Meta accepts from the bot on one of the
 * inbox's numbers is handed to the CRM as it goes (`copySentForInbox`,
 * `crm/inbox-relay.ts`). What the bot sent before then never reached the
 * inbox: a chat showed what the person wrote and none of the bot's answers, and
 * an agent's chat none of the job orders the agent was answering.
 *
 * The bot kept both, and the CRM asks for them one person at a time
 * (`GET /api/inbox-history/:waId`, under the API key like the rest of `/api`;
 * `app/inbox/bot_history.py` in the CRM):
 *
 *  - its conversation with the person (`messages`): every reply that reached
 *    WhatsApp, under WhatsApp's id for it, and the ids and times of what the
 *    person sent. The conversation is kept per person across every number they
 *    wrote to, and each reply left from the number their latest message came in
 *    on, so the CRM files a reply in the chat that holds the message before it.
 *    What the person wrote is not sent: the CRM has it already, or has no chat
 *    for it.
 *  - every job order sent to them as an agent (`agent_job_order_notices`, kept
 *    90 days), with the number it left from. A notice from before 2026-11-28
 *    does not keep the message itself, so its wording cannot be told and it is
 *    left out rather than made up.
 *
 * A sent message is in the shape the live copy hands over (`bot_message_echoes`):
 * WhatsApp's id, who it went to, when (milliseconds), and the content as Meta
 * was asked to send it. A reply is its words: which buttons came under it was
 * never recorded.
 *
 * `GET /api/inbox-history` alone names the numbers the bot sends from, so the
 * CRM asks only about chats on those.
 *
 * Nothing here sends anything or changes anything: it only reads.
 */
import { agentNotices, type AgentJobOrderNotice } from '../agents/store.js';
import { config } from '../config.js';
import { configuredLines } from '../conversation/lines.js';
import { messages, type MessageDoc } from '../db/models.js';
import { agentJobOrderTemplate } from '../whatsapp/client.js';

/** Bounds on one answer, far above one person's real history. */
const MAX_SITTINGS = 500;
const MAX_NOTICES = 2_000;

export type InboxHistoryMessage =
  | { direction: 'in'; id: string; timestamp: string }
  | {
      direction: 'out';
      id: string;
      to: string;
      timestamp: string;
      /** The number it left from, where the record says. */
      line?: string;
      type: string;
      [content: string]: unknown;
    };

export interface InboxHistory {
  waId: string;
  lines: string[];
  /** Oldest first. */
  messages: InboxHistoryMessage[];
}

/** Every number the bot sends from: the configured lines and the agent line. */
export function sendingLines(): string[] {
  return [...new Set([...configuredLines(), config.WHATSAPP_AGENT_PHONE_NUMBER_ID].filter((id): id is string => !!id))];
}

function millis(at: unknown): number | undefined {
  const date = at instanceof Date ? at : at ? new Date(String(at)) : undefined;
  const ms = date?.getTime();
  return ms !== undefined && Number.isFinite(ms) ? ms : undefined;
}

/** One turn of the conversation, or null for one that never reached WhatsApp or says nothing. */
export function fromTurn(waId: string, turn: Partial<MessageDoc>): InboxHistoryMessage | null {
  // No id: a send that failed or was never made (shadow mode, outside the 24-hour window).
  if (!turn.wamid || turn.shadowed) return null;
  const at = millis(turn.at);
  if (at === undefined) return null;
  if (turn.direction === 'inbound') return { direction: 'in', id: turn.wamid, timestamp: String(at) };
  if (turn.direction !== 'outbound') return null;
  const text = (turn.text ?? '').trim();
  if (!text) return null;
  return { direction: 'out', id: turn.wamid, to: waId, timestamp: String(at), type: 'text', text: { body: text } };
}

/** One job order sent to an agent, or null when it never reached WhatsApp or its wording was not kept. */
export function fromNotice(notice: AgentJobOrderNotice): InboxHistoryMessage | null {
  if (!notice.wamid || !notice.message) return null;
  // The id is the newest send's: a repeat replaces it, and its time with it.
  const at = millis(notice.lastSentAt ?? notice.sentAt);
  if (at === undefined) return null;
  const line = notice.lineId ?? config.WHATSAPP_AGENT_PHONE_NUMBER_ID;
  return {
    direction: 'out',
    id: notice.wamid,
    to: notice.waId,
    timestamp: String(at),
    ...(line ? { line } : {}),
    type: 'template',
    template: agentJobOrderTemplate(notice.message.template, notice.message.parameters, notice.message.image),
  };
}

/** What the bot sent this person, and when they wrote to it, oldest first. */
export async function inboxHistoryFor(waId: string): Promise<InboxHistory> {
  const [sittings, notices] = await Promise.all([
    messages()
      .find(
        { waId },
        { projection: { 'turns.direction': 1, 'turns.wamid': 1, 'turns.text': 1, 'turns.at': 1, 'turns.shadowed': 1 } },
      )
      .sort({ startedAt: 1 })
      .limit(MAX_SITTINGS)
      .toArray(),
    agentNotices().find({ waId }).sort({ sentAt: 1 }).limit(MAX_NOTICES).toArray(),
  ]);
  const found: InboxHistoryMessage[] = [];
  for (const sitting of sittings) {
    for (const turn of sitting.turns ?? []) {
      const item = fromTurn(waId, turn);
      if (item) found.push(item);
    }
  }
  for (const notice of notices) {
    const item = fromNotice(notice);
    if (item) found.push(item);
  }
  found.sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
  return { waId, lines: sendingLines(), messages: found };
}
