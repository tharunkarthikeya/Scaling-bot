/**
 * Keeps the bot out of a chat that staff are answering by hand.
 *
 * The candidate lines are also open in the WhatsApp Business app on somebody's
 * phone. When they type a reply there, the bot used to go on asking its own
 * questions underneath, and the candidate had two people talking at once.
 *
 * Meta sends a copy of what is typed on the phone (`smb_message_echoes`). Each
 * one keeps the bot quiet in that chat, on that number, for
 * `TUNABLES.staffPauseHours`. Files are still filed and read meanwhile. A tap on
 * one of the bot's own buttons is an answer to the bot, and brings it back.
 *
 * Not covered: replies sent from the CRM's inbox. Those go out through the API,
 * and Meta sends no copy of them.
 */
import { config } from '../config.js';
import { messages, staffReplies } from '../db/models.js';
import type { StaffEcho } from '../whatsapp/parse.js';
import { TUNABLES } from './rules.js';

/** Enough to find a typed reply behind an automatic one. */
const KEPT = 20;

const chatKey = (waId: string, phoneNumberId?: string): string =>
  `${phoneNumberId ?? config.WHATSAPP_PHONE_NUMBER_ID}:${waId}`;

export async function noteStaffReply(echo: StaffEcho): Promise<void> {
  await staffReplies().updateOne(
    { _id: chatKey(echo.waId, echo.phoneNumberId) },
    {
      $push: { replies: { $each: [echo.timestamp], $sort: 1, $slice: -KEPT } },
      $max: { lastAt: echo.timestamp },
    },
    { upsert: true },
  );
}

/**
 * Whether staff have answered this chat by hand recently.
 *
 * The app's own Away and Greeting messages come from the phone too, a moment
 * after the candidate writes. Taken for a person, they would silence the bot for
 * everybody who writes to that number. So a reply that close behind the
 * candidate's message does not count. It is decided here and not as the copy
 * arrives, because the copy can overtake the message it follows.
 */
export async function staffAreAnswering(
  waId: string,
  phoneNumberId?: string,
  now = new Date(),
): Promise<boolean> {
  const since = new Date(now.getTime() - TUNABLES.staffPauseHours * 3_600_000);
  const chat = await staffReplies().findOne({ _id: chatKey(waId, phoneNumberId) });
  const replies = (chat?.replies ?? []).filter((at) => at > since);
  if (!replies.length) return false;

  const automatic = TUNABLES.autoReplySeconds * 1000;
  const sessions = await messages()
    .find({ waId, lastAt: { $gt: new Date(since.getTime() - automatic) } })
    .project<{ turns: Array<{ direction: string; at: Date }> }>({ 'turns.direction': 1, 'turns.at': 1 })
    .toArray();
  const theirs = sessions
    .flatMap((session) => session.turns ?? [])
    .filter((turn) => turn.direction === 'inbound')
    .map((turn) => turn.at.getTime());

  return replies.some(
    (at) => !theirs.some((t) => at.getTime() >= t && at.getTime() - t <= automatic),
  );
}

/** The bot has the chat again: they tapped its button, or staff handed it back. */
export async function endStaffPause(waId: string, phoneNumberId?: string): Promise<void> {
  await staffReplies().deleteOne({ _id: chatKey(waId, phoneNumberId) });
}
