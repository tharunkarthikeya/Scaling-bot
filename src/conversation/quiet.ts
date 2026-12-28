/**
 * When not to say it again.
 *
 * A question nobody has answered yet is still on the candidate's screen,
 * buttons and all. People write in bursts, and answering every line of one put
 * the same question up four times in a row. This file decides whether a remark
 * is worth making again; `engine.ts` decides what the remark is.
 */

import { turnsAround, type CandidateDoc, type MessageDoc } from '../db/models.js';
import { mannersOf, type Manner } from './courtesy.js';
import { TUNABLES } from './rules.js';

/** Why a question or menu is being put to the candidate again. */
export type Reason =
  /** The reply was not an answer. */
  | 'unclear'
  /** A question of theirs that nothing approved answers. */
  | 'question'
  | 'greeting'
  /** "?", or a button we cannot place. */
  | 'nudge'
  /** Words at a step that needs a file. */
  | 'file'
  /** A contact card, a location pin, a view-once photo. */
  | 'unreadable'
  | 'voice'
  /** The model could not be reached. */
  | 'busy'
  /** A file that is not the document the open question asks for. */
  | 'wrong_file'
  /** A PDF that needs a password. */
  | 'locked'
  /** A video, a sound file, a spreadsheet: nothing a document can be read from. */
  | 'not_a_document'
  /** A file that arrived before the questions that come before files. */
  | 'saved'
  /** A button from an earlier message that no longer changes anything. */
  | 'late'
  /** Something a registered candidate writes that the bot has no answer to. */
  | 'aside'
  /** Anything at all from a business contact whose enquiry is already in. */
  | 'submitted';

/** How often a remark is made before the quiet time starts to count. Once, unless listed. */
const FREE: Partial<Record<Reason, number>> = { unclear: 2, question: 2, busy: 2 };

const QUIET_MINUTES: Partial<Record<Reason, number>> = {
  unreadable: TUNABLES.asideQuietMinutes,
  voice: TUNABLES.asideQuietMinutes,
  busy: TUNABLES.asideQuietMinutes,
  aside: TUNABLES.asideQuietMinutes,
  submitted: TUNABLES.submittedQuietHours * 60,
};

const minutesSince = (at: Date | string, now: number): number =>
  (now - new Date(at).getTime()) / 60_000;

function madeBefore(
  candidate: CandidateDoc,
  step: string,
  reason: Reason,
): { count: number; at: Date } | undefined {
  return candidate.reasked?.step === step ? candidate.reasked.kinds[reason] : undefined;
}

/** How many times this remark has been made about this question. */
export function timesSaid(candidate: CandidateDoc, step: string, reason: Reason): number {
  return madeBefore(candidate, step, reason)?.count ?? 0;
}

/** Whether the remark was made so recently that it is still in front of them. */
export function isQuiet(
  candidate: CandidateDoc,
  step: string,
  reason: Reason,
  now = Date.now(),
): boolean {
  const last = madeBefore(candidate, step, reason);
  if (!last || last.count < (FREE[reason] ?? 1)) return false;
  return minutesSince(last.at, now) < (QUIET_MINUTES[reason] ?? TUNABLES.repeatQuietMinutes);
}

/** The record of what has been said about this question, with one remark added. */
export function withRemark(
  candidate: CandidateDoc,
  step: string,
  reason: Reason,
): NonNullable<CandidateDoc['reasked']> {
  const kinds = candidate.reasked?.step === step ? candidate.reasked.kinds : {};
  return {
    step,
    kinds: { ...kinds, [reason]: { count: (kinds[reason]?.count ?? 0) + 1, at: new Date() } },
  };
}

/** Whether a question or menu went up so recently that it is still in front of them. */
export function justShown(candidate: CandidateDoc, step: string, now = Date.now()): boolean {
  const shown = candidate.stepShown;
  return shown?.step === step && minutesSince(shown.at, now) < TUNABLES.repeatQuietMinutes;
}

/**
 * Manners that may get no reply: "ok" answers one question and is only polite
 * at the next.
 */
const MAY_BE_SILENT: readonly Manner[] = ['yes', 'ok', 'no', 'nod', 'thanks', 'bye', 'wait'];

const FILES: ReadonlySet<MessageDoc['type']> = new Set<MessageDoc['type']>([
  'image',
  'document',
  'video',
]);

const isFile = (turn: MessageDoc): boolean =>
  turn.direction === 'inbound' && !!turn.mediaId && FILES.has(turn.type);

/**
 * Whether a message still in the queue is certain to be answered when its turn
 * comes. Unsure counts as no: leaving a reply to a message that then gets none
 * would leave both without one.
 */
function wantsReply(turn: MessageDoc): boolean {
  // The written-out copy of a voice note has no id: it is not a message of its own.
  if (turn.direction !== 'inbound' || !turn.wamid || turn.rawType === 'reaction') return false;
  if (turn.replyId || isFile(turn) || turn.type === 'audio') return true;
  if (!turn.text?.trim()) return false;
  const manners = mannersOf(turn.text);
  return !manners || !MAY_BE_SILENT.some((manner) => manners.has(manner));
}

const shows =
  (step: string) =>
  (turn: MessageDoc): boolean =>
    turn.direction === 'outbound' && turn.step === step;

/**
 * Whether repeating a question for this message would only add to the pile: the
 * question has gone up since they wrote it, or they have written more and the
 * reply to that will carry it.
 */
export async function overtaken(message: MessageDoc, step?: string): Promise<boolean> {
  const { after } = await turnsAround(message);
  return after.some((turn) => wantsReply(turn) || (!!step && shows(step)(turn)));
}

/** Whether a question has gone up since they wrote this. */
export async function shownSince(message: MessageDoc, step: string): Promise<boolean> {
  return (await turnsAround(message)).after.some(shows(step));
}

/**
 * Whether a question first went up after they wrote this. They had not seen it,
 * so what they wrote is not an answer to it.
 */
export async function askedSince(message: MessageDoc, step: string): Promise<boolean> {
  const { before, after } = await turnsAround(message);
  return after.some(shows(step)) && !before.some(shows(step));
}

/** Whether another file came in behind this one, and will be acknowledged itself. */
export async function moreFilesComing(message: MessageDoc): Promise<boolean> {
  return (await turnsAround(message)).after.some(isFile);
}
