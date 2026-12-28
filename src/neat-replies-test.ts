/**
 * Messages the bot should not send.
 *
 * Each check is one ordinary thing people do on WhatsApp that used to earn a
 * reply nobody wanted: writing in bursts, saying thanks, tapping an old button,
 * going quiet for an hour, sending two photos of one card. The reply that is
 * wanted is checked beside each one, so that quiet never turns into deaf.
 *
 * Everybody in here is made up. The model is a stub that each check scripts.
 *
 *   npm run test:neat-replies
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createTestMongo } from './testing/mongo.js';
import type { ObjectId } from 'mongodb';

// Never inherit a developer/production Redis URL, CRM or model key.
process.env.REDIS_URL = '';

const mongo = await createTestMongo();

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'adira_neat_replies';
process.env.RESUME_ATS_DB = '';
process.env.ROLE = 'all';
process.env.SHADOW_MODE = 'true';
process.env.MOCK_WHATSAPP_MEDIA = 'true';
process.env.CRM_API_URL = '';
process.env.CRM_API_KEY = '';
process.env.OPENAI_API_KEY = 'sk-test';
process.env.STORAGE_PATH = path.join(os.tmpdir(), 'adira-neat-replies-storage');
process.env.LOG_LEVEL = process.env.NEAT_TEST_LOG_LEVEL ?? 'fatal';
process.env.VERIS_OCR_ASYNC = 'true';
process.env.VERIS_OCR_POLL_MIN_MS = '10';
process.env.VERIS_OCR_POLL_MAX_MS = '20';
process.env.OCR_CLAIM_STALE_MS = '60000';

const { handleJobsRoute } = await import('./testing/verisJobsMock.js');
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (handleJobsRoute(req, res, url.pathname)) return;
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{}');
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
process.env.VERIS_OCR_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
process.env.VERIS_OCR_API_KEY = 'test';

const { connectDb, closeDb } = await import('./db/client.js');
const {
  addUpload,
  appendTurn,
  b2bEnquiries,
  candidates,
  ensureIndexes,
  findConversation,
  findUpload,
  turnsFor,
  updateUpload,
} = await import('./db/models.js');
const { config } = await import('./config.js');
const { ingestionRows, openIngestion } = await import('./ingestion/ledger.js');
const { whatsappKey } = await import('./ingestion/whatsapp.js');
const { ensureStorageRoot, saveFile } = await import('./storage/index.js');
const {
  endIdleSessions,
  getOrCreateCandidate,
  handleInboundMessage,
  noteSlowDocument,
  resumeAfterDocument,
  returnConversationToBot,
  sendReminders,
} = await import('./conversation/engine.js');
const { setModelClientForTests } = await import('./conversation/model.js');
const { initialSlots } = await import('./conversation/checklist.js');
const { dateFromReply } = await import('./conversation/cv.js');
const { pagesOf, shorterCopy, wordsInDocx } = await import('./conversation/filetype.js');
const { languageWritten } = await import('./conversation/language.js');
const { renderConfirmation } = await import('./conversation/render.js');
const { PDFDocument } = await import('pdf-lib');
const { asksForStaff } = await import('./conversation/interpret.js');
const { TUNABLES } = await import('./conversation/rules.js');
const { noteStaffReply } = await import('./conversation/staff-pause.js');
const { parseWebhook } = await import('./whatsapp/parse.js');
const { processOcrJob, sweepRunningExtractions } = await import('./ocr/veris.js');
const copy = await import('./conversation/copy.js');

await connectDb();
await ensureIndexes();
await ensureStorageRoot();

/* ------------------------------------------------------------------ */
/* The model, scripted                                                 */
/* ------------------------------------------------------------------ */

let scripted: Record<string, unknown> = { classification: 'unclear' };
let modelCalls: string[] = [];
/** What the model says a photo is (`conversation/poster.ts`). 'throw' fails the call. */
let photoKind = 'identity_document';
/** What the model says a file is (`conversation/filetype.ts`). 'none' is no usable answer. */
let fileKind = 'none';
/** The same for a file with several documents in it. */
let fileParts: Array<{ kind: string; pages: number[] }> | undefined;

setModelClientForTests({
  chat: {
    completions: {
      create: async (req: { tools?: Array<{ function: { name: string } }> }) => {
        const name = req.tools?.[0]?.function.name ?? 'text';
        modelCalls.push(name);
        if (name === 'sort_photo' && photoKind === 'throw') throw new Error('model refused the request');
        if (name === 'sort_file' && fileKind === 'throw') throw new Error('model refused the request');
        if (name === 'sort_file' && fileKind === 'refused') {
          throw Object.assign(new Error('400 the file could not be opened'), { status: 400 });
        }
        const args =
          name === 'interpret'
            ? scripted
            : name === 'sort_photo'
              ? { kind: photoKind }
              : name === 'sort_file'
                ? { documents: fileParts ?? [{ kind: fileKind, pages: [1] }] }
                : { kind: 'no_answer' };
        return {
          choices: [
            {
              message: {
                tool_calls: [
                  { type: 'function', function: { name, arguments: JSON.stringify(args) } },
                ],
              },
            },
          ],
        };
      },
    },
  },
} as never);

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  scripted = { classification: 'unclear' };
  modelCalls = [];
  photoKind = 'identity_document';
  fileKind = 'none';
  fileParts = undefined;
  try {
    await fn();
    passed++;
    console.log(`  \x1b[32mok\x1b[0m  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  \x1b[31mFAIL\x1b[0m ${name}`);
    const message = err instanceof Error ? err.message : String(err);
    console.log(`       ${message.split('\n').slice(0, 12).join('\n       ')}`);
  }
}

const LINE = 'LINE-A';
const LANGUAGES = ['en', 'ta', 'hi', 'te', 'ml'] as const;

let serial = 0;
const nextWaId = (): string => `91900040${String(++serial).padStart(4, '0')}`;
const minutesAgo = (n: number): Date => new Date(Date.now() - n * 60_000);

interface Sent {
  text: string;
  step?: string;
}

async function outbound(waId: string): Promise<Sent[]> {
  return (await turnsFor(waId))
    .filter((t) => t.direction === 'outbound')
    .map((t) => ({ text: t.text ?? '', step: t.step }));
}

const all = (sent: Sent[]): string => sent.map((s) => `[${s.step ?? '-'}] ${s.text}`).join('\n---\n');
const says = (sent: Sent[], line: { en: string }): boolean =>
  sent.some((s) => s.text.includes(line.en));

type Incoming = Record<string, unknown>;

/** Runs `work` and returns what the bot sent because of it. */
async function during(waId: string, work: () => Promise<unknown>): Promise<Sent[]> {
  const before = (await outbound(waId)).length;
  await work();
  return (await outbound(waId)).slice(before);
}

/** Saves a message as the webhook does, without processing it. */
async function arrives(waId: string, turn: Incoming): Promise<string> {
  const wamid = `wamid.neat${++serial}`;
  await appendTurn({ waId, direction: 'inbound', wamid, at: new Date(), ...turn } as never);
  return wamid;
}

const handle = (waId: string, wamid: string, more: Record<string, unknown> = {}): Promise<void> =>
  handleInboundMessage({ waId, wamid, phoneNumberId: LINE, ...more });

async function inbound(waId: string, turn: Incoming, line = LINE): Promise<Sent[]> {
  const wamid = await arrives(waId, turn);
  return during(waId, () => handle(waId, wamid, { phoneNumberId: line }));
}

const say = (waId: string, text: string, line = LINE): Promise<Sent[]> =>
  inbound(waId, { type: 'text', text }, line);

const tap = (waId: string, replyId: string, label: string, on?: string): Promise<Sent[]> =>
  inbound(waId, {
    type: 'interactive',
    text: label,
    replyId,
    ...(on ? { contextWamid: on } : {}),
  });

/** A question further up the chat, for old buttons to be tapped on. */
async function askedEarlier(waId: string, step: string, at = minutesAgo(30)): Promise<string> {
  const wamid = `wamid.neat-asked${++serial}`;
  await appendTurn({
    waId,
    direction: 'outbound',
    wamid,
    type: 'interactive',
    text: `(${step})`,
    step,
    at,
  } as never);
  return wamid;
}

const STARTED = { lookingForOverseasJob: true, countryPreference: 'any', fullName: 'RAVI KUMAR' };

/** Slots with the CV question out of the way. */
function noCv() {
  const slots = initialSlots();
  slots.cv = { ...slots.cv!, status: 'unavailable', askedCount: 1 };
  return slots;
}

interface Person {
  waId: string;
  _id: ObjectId;
}

/** Somebody part-way through registering, at the question about where they live. */
async function seed(patch: Record<string, unknown> = {}): Promise<Person> {
  const waId = nextWaId();
  const { candidate } = await getOrCreateCandidate({ waId, phone: waId, phoneNumberId: LINE });
  const now = new Date();
  await candidates().updateOne(
    { _id: candidate._id },
    {
      $set: {
        enquiry: 'apply',
        status: 'registration_started',
        stage: 'BASIC_DETAILS_PENDING',
        language: 'en',
        languageChosen: true,
        consent: { given: true, at: now, source: 'whatsapp_chat' },
        welcomeTriggeredAt: now,
        lastInboundAt: now,
        windowExpiresAt: new Date(now.getTime() + 86_400_000),
        currentStep: 'location',
        profile: STARTED,
        documents: noCv(),
        updatedAt: now,
        ...patch,
      },
    },
  );
  return { waId, _id: candidate._id! };
}

/** Every question answered. */
const COMPLETE = {
  ...STARTED,
  currentCity: 'Madurai',
  currentState: 'Tamil Nadu',
  education: 'class_12',
  primaryTrade: 'construction',
  totalExperienceBand: 'fresher',
  jobCategory: 'construction',
  workTypePreference: 'current_trade',
  availability: 'within_30',
  passportStatus: 'no',
};

const registered = (patch: Record<string, unknown> = {}): Promise<Person> =>
  seed({
    profile: COMPLETE,
    documents: {
      ...noCv(),
      aadhaar: { ...initialSlots().aadhaar!, status: 'unavailable', askedCount: 1 },
    },
    stage: 'REGISTRATION_COMPLETED',
    status: 'profile_registered',
    candidateId: `PD-${String(++serial).padStart(5, '0')}`,
    completedAt: minutesAgo(600),
    currentStep: null,
    ...patch,
  });

/** A business contact whose enquiry has been submitted. */
async function submitted(): Promise<Person> {
  const { waId, _id } = await seed();
  const row = await candidates().findOne({ _id });
  await candidates().deleteOne({ _id });
  await b2bEnquiries().insertOne({
    ...row!,
    enquiry: 'b2b',
    stage: 'B2B_COMPLETED',
    completedAt: new Date(),
    currentStep: undefined,
    profile: { b2bContactType: 'client', fullName: 'RAVI KUMAR', b2bCompanyDocumentChoice: 'skip' },
  } as never);
  return { waId, _id };
}

/** What the interpreter returns for a town typed at the question about where they live. */
const LIVES_IN_MADURAI = {
  classification: 'value',
  fields: { city: 'Madurai', state: 'Tamil Nadu' },
};

const atEducation = () =>
  seed({ currentStep: 'education', profile: { ...STARTED, currentCity: 'Madurai' } });

/** The consent question is open and nothing has been agreed to. */
const atConsent = (patch: Record<string, unknown> = {}) =>
  seed({
    stage: 'CONSENT_PENDING',
    currentStep: 'consent',
    consent: null,
    profile: { lookingForOverseasJob: true },
    documents: initialSlots(),
    ...patch,
  });

const record = async (waId: string) => (await findConversation(waId))!;

/* ------------------------------------------------------------------ */

console.log('\nmanners');

const POLITE = [
  'ok',
  'Ok sir',
  'okkk',
  'thank you',
  'Thanks bro 🙏',
  '👍',
  '🙏🙏',
  'wait 5 minutes',
  'sending now',
  'good night',
  'நன்றி',
  'சரி',
  'ठीक है',
  'धन्यवाद',
  'సరే',
  'നന്ദി',
];

await check('thanks, "ok" and emoji get no reply at an open question, and no model call', async () => {
  const { waId } = await seed();
  for (const text of POLITE) {
    const sent = await say(waId, text);
    assert.deepEqual(sent, [], `"${text}" got a reply:\n${all(sent)}`);
  }
  const after = await record(waId);
  assert.equal(after.currentStep, 'location');
  assert.equal(after.profile.currentCity, undefined, 'manners were recorded as the answer');
  assert.deepEqual(modelCalls, []);
});

await check('nor once registered, nor after a submitted business enquiry', async () => {
  for (const { waId } of [await registered(), await submitted()]) {
    for (const text of POLITE) {
      const sent = await say(waId, text);
      assert.deepEqual(sent, [], `"${text}" got a reply:\n${all(sent)}`);
    }
  }
});

await check('"ok" is an answer where the question can be answered with it', async () => {
  const { waId } = await atConsent();
  const sent = await say(waId, 'ok sir');
  assert.equal((await record(waId)).consent?.given, true, 'the consent was not recorded');
  assert.equal(sent.length, 1, all(sent));
});

await check('but a thumbs-up or a smiley is not a consent', async () => {
  const { waId } = await atConsent();
  for (const text of ['👍', '🙂', 'thanks']) await say(waId, text);
  assert.ok(!(await record(waId)).consent?.given, 'an emoji was recorded as consent');
});

await check('a name that is also a polite word is still a name', async () => {
  scripted = { classification: 'value', value: 'Anna' };
  const { waId } = await seed({
    currentStep: 'full_name',
    profile: { lookingForOverseasJob: true, countryPreference: 'any' },
  });
  await say(waId, 'Anna');
  assert.equal((await record(waId)).profile.fullName?.toUpperCase(), 'ANNA');
});

await check('"I do not understand" gets the question again', async () => {
  for (const text of ['puriyala', '?', 'samajh nahi aaya']) {
    const { waId } = await seed();
    const sent = await say(waId, text);
    assert.equal(sent.length, 1, `"${text}":\n${all(sent)}`);
    assert.equal(sent[0]!.step, 'location');
  }
});

await check('a sticker is never read as an answer', async () => {
  for (const { waId } of [await seed(), await registered(), await submitted()]) {
    const sent = await inbound(waId, {
      type: 'other',
      rawType: 'sticker',
      mediaId: 'STICKER',
      mimeType: 'image/webp',
    });
    assert.deepEqual(sent, [], all(sent));
  }
});

/* ------------------------------------------------------------------ */

console.log('\nbursts and repeats');

await check('a first contact in four short messages gets the welcome once', async () => {
  const waId = nextWaId();
  const wamids: string[] = [];
  for (const text of ['Hi', 'hello sir', 'good morning', 'sir']) {
    wamids.push(await arrives(waId, { type: 'text', text }));
  }
  const sent = await during(waId, async () => {
    for (const wamid of wamids) await handle(waId, wamid, { profileName: 'Ravi' });
  });
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'entry');
});

await check('three replies it cannot use, written together, are answered once', async () => {
  const { waId } = await atEducation();
  const wamids: string[] = [];
  for (const text of ['see my brother told', 'about this office', 'in our village']) {
    wamids.push(await arrives(waId, { type: 'text', text }));
  }
  const sent = await during(waId, async () => {
    for (const wamid of wamids) await handle(waId, wamid);
  });
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'education');
  assert.ok(says(sent, copy.UNCLEAR), all(sent));
});

await check('the same remark is not made a third time in a row, and is made again later', async () => {
  const { waId } = await atEducation();
  const counts: number[] = [];
  for (let i = 0; i < 4; i++) counts.push((await say(waId, 'something about my village')).length);
  assert.deepEqual(counts, [1, 1, 0, 0]);

  const at = minutesAgo(TUNABLES.repeatQuietMinutes + 1);
  await candidates().updateOne(
    { waId },
    {
      $set: {
        reasked: { step: 'education', kinds: { unclear: { count: 2, at } } },
        stepShown: { step: 'education', at },
      },
    },
  );
  assert.equal((await say(waId, 'something about my village')).length, 1, 'went silent for good');
});

await check('a submitted business enquiry is told so once, not every time', async () => {
  const { waId } = await submitted();
  const counts: number[] = [];
  for (const text of ['Hi', 'sir', 'any reply for our company']) {
    counts.push((await say(waId, text)).length);
  }
  assert.deepEqual(counts, [1, 0, 0]);
});

await check('the same button tapped twice is answered once', async () => {
  const { waId } = await atEducation();
  const question = await askedEarlier(waId, 'education', minutesAgo(1));
  const first = await tap(waId, 'class_12', '12th', question);
  const second = await tap(waId, 'class_12', '12th', question);
  assert.equal(first.length, 1, all(first));
  assert.deepEqual(second, [], all(second));
});

await check('a message whose reply failed to send is still answered when it is retried', async () => {
  const { waId } = await atEducation();
  const wamid = await arrives(waId, { type: 'text', text: 'something about my village' });
  // The record as a failed first attempt leaves it: marked, and nothing sent.
  await candidates().updateOne(
    { waId },
    {
      $set: {
        lastInboundAt: new Date(),
        inboundMark: { wamid, previousInboundAt: minutesAgo(1), lineChanged: false },
      },
    },
  );
  const sent = await during(waId, () => handle(waId, wamid));
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'education');
});

/* ------------------------------------------------------------------ */

console.log('\ngoing quiet, and coming back');

const LAPSED = { lastInboundAt: minutesAgo(TUNABLES.sessionTimeoutMinutes + 5) };

await check('a session that lapses is closed without a message', async () => {
  const { waId } = await seed(LAPSED);
  const sent = await during(waId, () => endIdleSessions());
  assert.deepEqual(sent, [], all(sent));
  const after = await record(waId);
  assert.ok(after.sessionEndedAt, 'the session was not closed');
  assert.equal(after.currentStep, 'location', 'their place was lost');
});

await check('an answer typed after a lapse is recorded, and not met with a question', async () => {
  scripted = LIVES_IN_MADURAI;
  const { waId } = await seed(LAPSED);
  await endIdleSessions();
  const sent = await say(waId, 'Madurai');
  const after = await record(waId);
  assert.equal(after.profile.currentCity, 'Madurai', 'the answer was dropped');
  assert.equal(sent.length, 1, all(sent));
  assert.notEqual(sent[0]!.step, 'menu:resume');
  assert.ok(!after.sessionEndedAt, 'the session stayed closed');
});

await check('"hi" after a lapse: one welcome back, carrying the open question', async () => {
  const { waId } = await seed(LAPSED);
  await endIdleSessions();
  const sent = await say(waId, 'hi');
  assert.equal(sent.length, 1, all(sent));
  assert.ok(sent[0]!.text.startsWith('Welcome back'), all(sent));
  assert.equal(sent[0]!.step, 'location');
});

await check('another number of the agency asks the open question, and guesses no answer', async () => {
  scripted = { classification: 'value', value: 'I saw your advert' };
  const { waId } = await seed();
  const sent = await say(waId, 'I saw your advert', 'LINE-B');
  assert.equal(sent.length, 1, all(sent));
  assert.ok(sent[0]!.text.startsWith('Welcome back'), all(sent));
  assert.equal(sent[0]!.step, 'location');
  assert.equal((await record(waId)).profile.currentCity, undefined);
});

await check('an old "start again" button is confirmed before anything is cleared', async () => {
  const { waId } = await seed();
  const old = await askedEarlier(waId, 'menu:resume');
  const sent = await tap(waId, 'restart', 'Start again', old);
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'menu:resume');
  assert.equal((await record(waId)).profile.fullName, STARTED.fullName, 'answers were cleared');

  const no = await say(waId, 'no');
  assert.equal(no.length, 1, all(no));
  assert.ok(says(no, copy.REMINDER_LATER), all(no));
  assert.equal((await record(waId)).profile.fullName, STARTED.fullName);
});

/* ------------------------------------------------------------------ */

console.log('\nthe reminder');

/** A time of day tomorrow on the clock the bot keeps, which is India's. */
function indiaTime(hour: number, minute = 0): Date {
  const day = new Date(Date.now() + 86_400_000);
  day.setUTCHours(0, 0, 0, 0);
  return new Date(day.getTime() + (hour * 60 + minute - 330) * 60_000);
}

const quietFor = (hours: number, now: Date) => ({
  lastInboundAt: new Date(now.getTime() - hours * 3_600_000),
  windowExpiresAt: new Date(now.getTime() + (24 - hours) * 3_600_000),
});

await check('is not sent at night', async () => {
  for (const hour of [21, 23, 2, 7]) {
    const now = indiaTime(hour, 30);
    const { waId } = await seed(quietFor(21, now));
    const sent = await during(waId, () => sendReminders(50, now));
    assert.deepEqual(sent, [], `sent at ${hour}:30`);
    await candidates().deleteOne({ waId });
  }
});

await check('goes out in the day, once', async () => {
  const now = indiaTime(11);
  const { waId } = await seed(quietFor(21, now));
  const sent = await during(waId, () => sendReminders(50, now));
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'menu:reminder');
  assert.deepEqual(await during(waId, () => sendReminders(50, now)), []);
});

await check('goes out in the evening to those the morning would be too late for', async () => {
  const now = indiaTime(20, 15);
  const early = await seed(quietFor(12.1, now));
  const late = await seed(quietFor(4, now));
  const first = await during(early.waId, () => sendReminders(50, now));
  assert.equal(first.length, 1, 'their window closes before the morning');
  assert.deepEqual(await outbound(late.waId), [], 'their window is still open in the morning');
});

const reminded = { currentStep: 'menu:reminder', resumeStep: 'location' };

await check('an answer typed under it answers the question it covers', async () => {
  scripted = LIVES_IN_MADURAI;
  const { waId } = await seed(reminded);
  const sent = await say(waId, 'Madurai');
  assert.equal((await record(waId)).profile.currentCity, 'Madurai', 'the answer was dropped');
  assert.equal(sent.length, 1, all(sent));
});

await check('"yes" continues, and "no" is left alone after one line', async () => {
  const keen = await seed(reminded);
  const sent = await say(keen.waId, 'yes');
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'location');

  const not = await seed(reminded);
  const no = await say(not.waId, 'no');
  assert.equal(no.length, 1, all(no));
  assert.ok(says(no, copy.REMINDER_LATER), all(no));
  assert.deepEqual(await say(not.waId, 'ok thanks'), []);
});

await check('"yes" under it is not a consent', async () => {
  const { waId } = await atConsent({ currentStep: 'menu:reminder', resumeStep: 'consent' });
  const sent = await say(waId, 'yes');
  assert.ok(!(await record(waId)).consent?.given, 'consent was taken from a reply to the reminder');
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'consent');
});

/* ------------------------------------------------------------------ */

console.log('\nold buttons');

await check('somebody registered is not left stuck at the old summary', async () => {
  const { waId } = await registered({ currentStep: 'confirm' });
  const summary = await askedEarlier(waId, 'confirm');
  const sent = await tap(waId, 'correct', 'Yes, correct', summary);
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.UPDATE_SAVED), all(sent));
  assert.ok(!(await record(waId)).currentStep, 'still at the summary');

  const hello = await say(waId, 'hi');
  assert.equal(hello.length, 1, all(hello));
  assert.equal(hello[0]!.step, 'menu:returning');
});

await check('an update ends with one line, and no second summary', async () => {
  const { waId } = await registered({
    currentStep: 'availability',
    editQueue: ['availability'],
  });
  const sent = await tap(waId, 'immediate', 'Immediately');
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.UPDATE_SAVED), all(sent));
  const after = await record(waId);
  assert.equal(after.profile.availability, 'immediate');
  assert.ok(!after.currentStep, `left at "${after.currentStep}"`);
});

await check('a language button further up changes the language and nothing else', async () => {
  const { waId } = await seed();
  const old = await askedEarlier(waId, 'language');
  const sent = await tap(waId, 'ta', 'தமிழ்', old);
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'location');
  const after = await record(waId);
  assert.equal(after.language, 'ta');
  assert.equal(after.profile.fullName, STARTED.fullName);
});

await check('a button whose question is settled changes nothing and says nothing', async () => {
  const { waId } = await seed({
    profile: { ...STARTED, countryPreference: 'singapore', countryStrictness: 'strict' },
    stepShown: { step: 'location', at: new Date() },
  });
  const old = await askedEarlier(waId, 'country_strictness');
  const sent = await tap(waId, 'any', 'Any suitable country', old);
  assert.deepEqual(sent, [], all(sent));
  assert.equal((await record(waId)).profile.countryStrictness, 'strict', 'an answer was replaced');
});

/* ------------------------------------------------------------------ */

console.log('\ntalk to staff');

await check('the button starts the request, in every language', async () => {
  for (const language of LANGUAGES) {
    const { waId } = await registered({ language, currentStep: 'menu:other', profile: STARTED });
    const menu = await askedEarlier(waId, 'menu:other', minutesAgo(1));
    const sent = await tap(waId, 'staff', copy.CHOICE_STAFF.label[language], menu);
    assert.equal((await record(waId)).enquiry, 'staff', `[${language}] the request was not started`);
    assert.equal(sent.length, 1, `[${language}] ${all(sent)}`);
    assert.ok(sent[0]!.text.includes(copy.STAFF_INTAKE_START[language]), all(sent));
    assert.notEqual(sent[0]!.step, 'menu:other', `[${language}] the same menu came back`);
  }
});

await check('somebody whose details are all in has it recorded at once, with a number', async () => {
  const { waId } = await registered({ currentStep: 'menu:other' });
  const menu = await askedEarlier(waId, 'menu:other', minutesAgo(1));
  const sent = await tap(waId, 'staff', 'Talk to staff', menu);
  assert.equal(sent.length, 1, all(sent));
  assert.match(sent[0]!.text, /request has been recorded/);
  assert.equal((await record(waId)).stage, 'HUMAN_HANDOFF', 'staff were not given the chat');
});

await check('typing it opens the menu that has the button', async () => {
  const { waId } = await registered();
  const sent = await say(waId, 'I want to talk to staff');
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'menu:other');
});

await check('a staff nurse, and somebody who worked in customer care, are candidates', () => {
  for (const text of ['talk to staff', 'customer care', 'I want to speak to staff']) {
    assert.equal(asksForStaff(text), true, text);
  }
  for (const text of ['staff nurse', 'I worked in customer care for 3 years', 'any staff job', '']) {
    assert.equal(asksForStaff(text), false, text);
  }
});

await check('a chat that staff hand back with nothing left to ask stays silent', async () => {
  const { waId } = await registered({
    stage: 'HUMAN_HANDOFF',
    enquiry: 'staff',
    humanHandoff: { reason: 'requested', at: minutesAgo(60) },
  });
  const sent = await during(waId, () => returnConversationToBot(waId));
  assert.deepEqual(sent, [], all(sent));
  assert.equal((await record(waId)).stage, 'REGISTRATION_COMPLETED');
});

/* ------------------------------------------------------------------ */

console.log('\nfiles');

const AT_PASSPORT = {
  stage: 'DOCUMENTS_PENDING',
  currentStep: 'passport_upload',
  editQueue: ['passport_upload'],
  profile: { ...STARTED, passportStatus: 'yes' },
};

const photo = (more: Incoming = {}): Incoming => ({
  type: 'image',
  mediaId: `PHOTO-${++serial}`,
  mimeType: 'image/jpeg',
  ...more,
});

await check('a message that cannot be shown, just ahead of its photo, is not complained about', async () => {
  const { waId } = await seed(AT_PASSPORT);
  const wamid = await arrives(waId, { type: 'other', rawType: 'unsupported' });
  const sent = await during(waId, async () => {
    await handle(waId, wamid);
    await handle(waId, await arrives(waId, photo()));
    await handle(waId, wamid, { waited: true });
  });
  assert.deepEqual(sent, [], all(sent));
});

await check('on its own it is answered, once', async () => {
  const { waId } = await seed();
  const sent = await during(waId, async () => {
    for (let i = 0; i < 3; i++) {
      const wamid = await arrives(waId, { type: 'other', rawType: 'unsupported' });
      await handle(waId, wamid, { waited: true });
    }
  });
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.UNSUPPORTED_MESSAGE), all(sent));
});

await check('a photo that takes long to read gets one "one moment", and a quick one none', async () => {
  const slow = await seed(AT_PASSPORT);
  let since = Date.now();
  assert.deepEqual(await inbound(slow.waId, photo()), [], 'spoke before the file had been read');
  const notes = await during(slow.waId, async () => {
    for (let i = 0; i < 2; i++) await noteSlowDocument({ waId: slow.waId, docType: 'passport', since });
  });
  assert.equal(notes.length, 1, all(notes));
  assert.ok(says(notes, copy.CHECKING_DOCUMENT), all(notes));

  const quick = await seed(AT_PASSPORT);
  since = Date.now();
  await inbound(quick.waId, photo());
  const sent = await during(quick.waId, async () => {
    await candidates().updateOne(
      { _id: quick._id },
      { $set: { 'documents.passport.status': 'ocr_done' } },
    );
    await resumeAfterDocument(quick._id, 'passport', { complete: true, verdict: 'ok', problems: [] });
    await noteSlowDocument({ waId: quick.waId, docType: 'passport', since });
  });
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.PASSPORT_RECEIVED), all(sent));
});

await check('a passport that expires soon is one message: received, the date, the next question', async () => {
  const soon = new Date(Date.now() + 120 * 86_400_000);
  const expiry = `${String(soon.getUTCMonth() + 1).padStart(2, '0')}/${soon.getUTCFullYear()}`;
  const { waId, _id } = await seed({
    ...AT_PASSPORT,
    profile: { ...AT_PASSPORT.profile, passportExpiry: expiry },
    documents: {
      ...noCv(),
      passport: { ...initialSlots().passport!, status: 'ocr_done', askedCount: 1 },
    },
  });
  const sent = await during(waId, () =>
    resumeAfterDocument(_id, 'passport', { complete: true, verdict: 'ok', problems: [] }),
  );
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.PASSPORT_RECEIVED), all(sent));
  assert.ok(sent[0]!.text.includes(expiry), `the date is missing:\n${all(sent)}`);
  assert.ok(sent[0]!.step, 'the next question is missing');
});

await check('a file sent before the consent is acknowledged once, with the question', async () => {
  const { waId } = await atConsent();
  const first = await inbound(waId, photo());
  assert.equal(first.length, 1, `left hanging, or answered twice:\n${all(first)}`);
  assert.ok(says(first, copy.FILE_SAVED), all(first));
  assert.equal(first[0]!.step, 'consent');
  assert.deepEqual(await inbound(waId, photo()), [], 'said again for the next page');
});

await check('a forwarded job advert is not filed as the passport', async () => {
  const { waId } = await seed(AT_PASSPORT);
  await inbound(
    waId,
    photo({
      text:
        '*URGENT REQUIREMENT FOR SINGAPORE* Salary $2200 + OT. Food and accommodation free. ' +
        'Interview on Sunday. Qualification ITI. Contact +91 90000 00000 and WhatsApp your CV. Apply now!',
    }),
  );
  const slot = (await record(waId)).documents?.passport;
  assert.ok(!slot?.documentId, 'the advert was filed as the passport');
  assert.notEqual(slot?.status, 'ocr_queued');
});

/** Files one photo of an Aadhaar the way `ingestDocument` does, without starting to read it. */
async function sendAadhaarSide(who: Person, side: 'front' | 'back'): Promise<ObjectId> {
  const filename = `aadhaar-${side}.jpg`;
  const stored = await saveFile({
    waId: who.waId,
    docType: 'aadhaar',
    buffer: Buffer.from(`\xff\xd8\xff\xe0 not really a jpeg: ${filename} ${++serial}`, 'latin1'),
    mimeType: 'image/jpeg',
    originalFilename: filename,
  });
  const uploadId = await addUpload({
    waId: who.waId,
    candidateId: who._id,
    docType: 'aadhaar',
    upload: {
      mediaId: `MEDIA-${serial}`,
      wamid: `wamid.side${serial}`,
      storageKey: stored.storageKey,
      mimeType: 'image/jpeg',
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      originalFilename: filename,
      // Kept from the sweep until the check says which of the two is read first.
      ocr: { status: 'queued', nextPollAt: new Date(Date.now() + 3_600_000) },
    },
  });
  await candidates().updateOne(
    { _id: who._id },
    {
      $set: {
        'documents.aadhaar.status': 'ocr_queued',
        'documents.aadhaar.documentId': uploadId,
        'documents.aadhaar.updatedAt': new Date(),
      },
    },
  );
  return uploadId;
}

async function read(waId: string, uploadId: ObjectId, docType = 'aadhaar'): Promise<void> {
  await updateUpload(waId, docType, uploadId, { 'ocr.nextPollAt': undefined });
  await processOcrJob({ waId, docType, uploadId: uploadId.toHexString() });
  for (let i = 0; i < 60; i++) {
    await sweepRunningExtractions();
    const status = (await findUpload(waId, docType, uploadId))?.ocr?.status;
    if (status === 'done' || status === 'failed' || status === 'skipped') return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`extraction of ${uploadId.toHexString()} never finished`);
}

const atAadhaar = () =>
  seed({
    stage: 'DOCUMENTS_PENDING',
    currentStep: 'aadhaar_upload',
    profile: COMPLETE,
    documents: {
      ...noCv(),
      aadhaar: { ...initialSlots().aadhaar!, askedCount: 1, lastAskedAt: minutesAgo(1) },
    },
  });

await check('both sides of an Aadhaar sent together: one message, and neither asked for again', async () => {
  for (const order of [
    [0, 1],
    [1, 0],
  ] as const) {
    const who = await atAadhaar();
    const sides = [await sendAadhaarSide(who, 'front'), await sendAadhaarSide(who, 'back')];

    const early = await during(who.waId, () => read(who.waId, sides[order[0]]!));
    assert.deepEqual(early, [], `spoke while the other side was being read:\n${all(early)}`);

    const sent = await during(who.waId, () => read(who.waId, sides[order[1]]!));
    assert.equal(sent.length, 1, all(sent));
    assert.ok(says(sent, copy.AADHAAR_RECEIVED), all(sent));
    assert.notEqual(sent[0]!.step, 'aadhaar_back_upload', 'asked for a side they had just sent');

    const { profile } = await record(who.waId);
    assert.equal(profile.dateOfBirth, '1994-03-14', 'the birth date on the front was lost');
    assert.deepEqual(
      [...(profile.aadhaarFieldsRead ?? [])].sort(),
      [...TUNABLES.aadhaarRequiredFields].sort(),
    );
  }
});

await check('only the front: received, and the back asked for in the same message', async () => {
  const who = await atAadhaar();
  const front = await sendAadhaarSide(who, 'front');
  const sent = await during(who.waId, () => read(who.waId, front));
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.AADHAAR_RECEIVED), all(sent));
  assert.equal(sent[0]!.step, 'aadhaar_back_upload');
});

/* ------------------------------------------------------------------ */

console.log('\ndates and questions');

await check('a date of birth is read the way people write it', () => {
  for (const text of [
    '14/03/1994',
    '14-03-1994',
    '14.03.1994',
    '14 03 1994',
    '14 / 03 / 1994',
    '14. 3 .1994',
    '14031994',
    '1994-03-14',
    '14 Mar 1994',
    '14th March 1994',
    'March 14, 1994',
    'my dob is 14/03/1994',
    '14/3/94',
  ]) {
    assert.equal(dateFromReply(text), '1994-03-14', text);
  }
  for (const text of ['31/02/1994', '1994', 'tomorrow', '14/03/2190', '9876543210', '']) {
    assert.ok(!dateFromReply(text), `"${text}" was read as ${dateFromReply(text)}`);
  }
});

await check('"any update sir?" from somebody registered opens the status check', async () => {
  const { waId } = await registered();
  const sent = await say(waId, 'Any update sir?');
  assert.equal(sent.length, 1, all(sent));
  assert.match(sent[0]!.step ?? '', /^ask:track/);
  assert.deepEqual(modelCalls, []);
});

await check('"wait 5 minutes" is not an application number, nor a date', async () => {
  for (const currentStep of ['ask:track_id', 'ask:track_dob', 'ask:forgot_mobile', 'ask:forgot_dob']) {
    const { waId } = await registered({ currentStep });
    const sent = await say(waId, 'wait 5 minutes');
    assert.deepEqual(sent, [], `[${currentStep}]\n${all(sent)}`);
    assert.equal((await record(waId)).currentStep, currentStep);
  }
});

await check('a question nothing approved answers gets the menu, not a rejection', async () => {
  scripted = { classification: 'unrelated' };
  const { waId } = await registered();
  const sent = await say(waId, 'how is the weather in Dubai now');
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.CANNOT_ANSWER), all(sent));
  assert.equal(sent[0]!.step, 'menu:returning');
  assert.deepEqual(await say(waId, 'and how is the food there'), [], 'said again at once');
});

/* ------------------------------------------------------------------ */

console.log('\nwhat a file is');

const file = (filename: string, more: Incoming = {}): Incoming => ({
  type: 'document',
  mediaId: `FILE-${++serial}`,
  mimeType: 'application/pdf',
  filename,
  ...more,
});

const filed = async (waId: string, docType: string): Promise<boolean> =>
  !!(await record(waId)).documents?.[docType]?.documentId;

await check('one CV sent twice while updating is a CV, never a passport or an Aadhaar', async () => {
  fileKind = 'cv';
  const { waId } = await registered({
    documents: { ...initialSlots(), cv: { ...initialSlots().cv!, status: 'ocr_done', askedCount: 1 } },
    currentStep: 'menu:update',
  });
  const sent = await inbound(waId, file('javed shaikh.pdf'));
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.CV_UPDATED), all(sent));
  assert.deepEqual(await inbound(waId, file('javed shaikh.pdf')), [], 'said again at once');
  assert.ok(await filed(waId, 'cv'));
  assert.ok(!(await filed(waId, 'passport')), 'the CV was filed as the passport');
  assert.ok(!(await filed(waId, 'aadhaar')), 'the CV was filed as the Aadhaar');
});

await check('a job poster sent for the CV is a job, with its own words under it', async () => {
  fileKind = 'job_poster';
  const { waId } = await seed({ currentStep: 'cv', documents: initialSlots() });
  const sent = await inbound(waId, photo({ text: 'May i know the SC?' }));
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.JOB_POSTER_APPLY), all(sent));
  assert.ok(!says(sent, copy.CV_RECEIVED), all(sent));
  assert.ok(await filed(waId, 'job_poster'));
  assert.ok(!(await filed(waId, 'cv')), 'the poster was filed as the CV');
});

await check('what a file shows beats its name and the open question', async () => {
  for (const [kind, name] of [['cv', 'passport.pdf'], ['passport', 'my cv.pdf'], ['aadhaar', 'cv.pdf']] as const) {
    fileKind = kind;
    const { waId } = await seed({ ...AT_PASSPORT, documents: initialSlots() });
    await inbound(waId, file(name));
    for (const slot of ['cv', 'passport', 'aadhaar']) {
      assert.equal(await filed(waId, slot), slot === kind, `${name} showing a ${kind}: ${slot}`);
    }
  }
});

await check('something else sent for the passport is said not to be one, once', async () => {
  fileKind = 'other';
  const { waId } = await seed(AT_PASSPORT);
  const sent = await inbound(waId, photo());
  assert.equal(sent.length, 1, all(sent));
  assert.ok(sent[0]!.text.startsWith('That does not look like a passport.'), all(sent));
  assert.equal(sent[0]!.step, 'passport_upload');
  assert.ok(!(await filed(waId, 'passport')));
  assert.deepEqual(await inbound(waId, photo()), [], 'said again at once');
});

await check('a blur nobody asked for is not given a name', async () => {
  fileKind = 'unsure';
  const { waId } = await registered({ currentStep: 'menu:update', documents: initialSlots() });
  const sent = await inbound(waId, photo());
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.DOCUMENT_UNREADABLE), all(sent));
  for (const slot of ['cv', 'passport', 'aadhaar']) assert.ok(!(await filed(waId, slot)), slot);
});

await check('when the model cannot look, the name and the open question decide as before', async () => {
  fileKind = 'throw';
  const { waId } = await seed(AT_PASSPORT);
  await inbound(waId, photo());
  assert.ok(await filed(waId, 'passport'));
  assert.ok(modelCalls.includes('sort_file'));
});

await check("a business contact's files are never shown to the model", async () => {
  fileKind = 'cv';
  const { waId, _id } = await seed();
  const row = await candidates().findOne({ _id });
  await candidates().deleteOne({ _id });
  await b2bEnquiries().insertOne({
    ...row!,
    enquiry: 'b2b',
    stage: 'B2B_PENDING',
    currentStep: 'b2b_id_proof',
    documents: initialSlots(),
    profile: { b2bContactType: 'client', fullName: 'RAVI KUMAR' },
  } as never);
  await inbound(waId, photo());
  assert.ok(!modelCalls.includes('sort_file'), 'an identity document of a client was sent to the model');
});

await check('the words of a Word file can be read, and a file that is not one is refused', () => {
  const name = Buffer.from('word/document.xml');
  const xml = Buffer.from('<w:p><w:t>RAVI KUMAR</w:t></w:p><w:p><w:t>Trailer driver</w:t></w:p>');
  const local = Buffer.alloc(30);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(xml.length, 20);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(30 + name.length + xml.length, 16);
  const words = wordsInDocx(Buffer.concat([local, name, xml, central, name, end]));
  assert.match(words, /RAVI KUMAR\s+Trailer driver/);
  assert.throws(() => wordsInDocx(Buffer.from('not a zip')));
});

await check('something unseen from somebody registered gets no reply, unless a file was asked for', async () => {
  const quiet = await registered({ currentStep: 'menu:update' });
  const odd = { type: 'other', rawType: 'unsupported' };
  assert.deepEqual(
    await during(quiet.waId, async () =>
      handle(quiet.waId, await arrives(quiet.waId, odd), { waited: true }),
    ),
    [],
  );
  const asked = await registered({ currentStep: 'ask:certificate' });
  const sent = await during(asked.waId, async () =>
    handle(asked.waId, await arrives(asked.waId, odd), { waited: true }),
  );
  assert.equal(sent.length, 1, all(sent));
});

/* ------------------------------------------------------------------ */

console.log('\nseveral documents in one file');

const ALL_THREE = [
  { kind: 'aadhaar', pages: [4, 5] },
  { kind: 'cv', pages: [1] },
  { kind: 'passport', pages: [2, 3] },
];

/** Reads everything that was filed, as the OCR worker would, and returns what was said. */
async function readAll(waId: string, docTypes: string[]): Promise<Sent[]> {
  const sent: Sent[] = [];
  for (const docType of docTypes) {
    const uploadId = (await record(waId)).documents?.[docType]?.documentId as ObjectId;
    assert.ok(uploadId, `nothing was filed as the ${docType}`);
    sent.push(...(await during(waId, () => read(waId, uploadId, docType))));
  }
  return sent;
}

await check('a CV, passport and Aadhaar in one file are three documents, named once', async () => {
  fileParts = ALL_THREE;
  const { waId } = await seed({ currentStep: 'cv', documents: initialSlots(), profile: { lookingForOverseasJob: true, countryPreference: 'any' } });
  const sent = await inbound(waId, file('scan001.pdf'));
  assert.equal(sent.length, 1, all(sent));
  assert.ok(sent[0]!.text.startsWith('Your file has: CV, passport, Aadhaar card ✅'), all(sent));
  for (const slot of ['cv', 'passport', 'aadhaar']) assert.ok(await filed(waId, slot), slot);

  const after = await readAll(waId, ['cv', 'passport', 'aadhaar']);
  assert.ok(!says(after, copy.PASSPORT_RECEIVED) && !says(after, copy.AADHAAR_RECEIVED), all(after));
  assert.equal(after.length, 1, `more than the next question:\n${all(after)}`);
  assert.ok(after[0]!.step, 'the next question is missing');
  const { profile } = await record(waId);
  assert.ok(profile?.passportNumber && profile?.aadhaarNumber && profile?.fullName, JSON.stringify(profile));
});

await check('a card behind a CV does not replace the one they sent by itself', async () => {
  fileKind = 'passport';
  const { waId } = await seed(AT_PASSPORT);
  await inbound(waId, photo());
  const uploadId = (await record(waId)).documents?.passport?.documentId as ObjectId;
  assert.ok(uploadId);
  await readAll(waId, ['passport']);
  // The test media stub serves a one-page PDF, which counts as a partial one.
  await candidates().updateOne({ waId }, { $set: { 'documents.passport.status': 'ocr_done' } });
  const own = String((await record(waId)).documents?.passport?.documentId);
  fileKind = 'none';
  fileParts = ALL_THREE.slice(1);
  const sent = await inbound(waId, file('my cv.pdf'));
  assert.equal(String((await record(waId)).documents?.passport?.documentId), own);
  assert.ok(says(sent, copy.CV_RECEIVED), all(sent));
});

await check("each document gets its own pages, and a file that cannot be cut stays whole", async () => {
  const whole = await PDFDocument.create();
  for (const width of [100, 200, 300, 400]) whole.addPage([width, 500]);
  const bytes = Buffer.from(await whole.save());
  const part = await PDFDocument.load((await pagesOf(bytes, [3, 2]))!);
  assert.deepEqual(part.getPages().map((page) => page.getWidth()), [200, 300]);
  for (const pages of [[], [9], [0], [1, 2, 3, 4]]) assert.equal(await pagesOf(bytes, pages), undefined);
  assert.equal(await pagesOf(Buffer.from('not a pdf'), [1]), undefined);
});

console.log('\nfiles that cannot be read');

/** A PDF with this many pages put behind the upload; the media stub serves one page. */
async function longFile(waId: string, docType: string, pages: number, extra = ''): Promise<ObjectId> {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) pdf.addPage([100 + i, 500]);
  const buffer = Buffer.concat([Buffer.from(await pdf.save()), Buffer.from(extra)]);
  const { storageKey } = await saveFile({ waId, docType, buffer, mimeType: 'application/pdf' });
  const uploadId = (await record(waId)).documents?.[docType]?.documentId as ObjectId;
  await updateUpload(waId, docType, uploadId, { storageKey, sha256: storageKey });
  return uploadId;
}

await check('a passport the reader fails on is asked for again, and never called received', async () => {
  fileKind = 'passport';
  const { waId } = await seed(AT_PASSPORT);
  await inbound(waId, file('fail-terminal.pdf'));
  const sent = await readAll(waId, ['passport']);
  assert.equal(sent.length, 1, all(sent));
  assert.ok(!says(sent, copy.PASSPORT_RECEIVED), all(sent));
  assert.equal(sent[0]!.step, 'passport_upload', all(sent));
  assert.equal((await record(waId)).documents?.passport?.status, 'incomplete');
});

await check('nor is an Aadhaar', async () => {
  fileKind = 'aadhaar';
  const { waId } = await atAadhaar();
  await inbound(waId, file('fail-terminal.pdf'));
  const sent = await readAll(waId, ['aadhaar']);
  assert.ok(!says(sent, copy.AADHAAR_RECEIVED), all(sent));
  assert.equal(sent[0]!.step, 'aadhaar_upload', all(sent));
});

await check('after two tries it moves on, still without saying received', async () => {
  fileKind = 'passport';
  const { waId } = await seed({
    ...AT_PASSPORT,
    documents: {
      ...noCv(),
      passport: { ...initialSlots().passport!, askedCount: TUNABLES.maxAsksPerDocument, lastAskedAt: minutesAgo(1) },
    },
  });
  await inbound(waId, file('fail-terminal.pdf'));
  const sent = await readAll(waId, ['passport']);
  assert.ok(!says(sent, copy.PASSPORT_RECEIVED), all(sent));
  assert.notEqual(sent[0]?.step, 'passport_upload', all(sent));
  assert.equal((await record(waId)).documents?.passport?.status, 'incomplete');
});

await check('when the reader itself is down they are told staff will check it, not to send it again', async () => {
  fileKind = 'passport';
  const { waId } = await seed(AT_PASSPORT);
  await inbound(waId, file('malformed.pdf'));
  const uploadId = (await record(waId)).documents?.passport?.documentId as ObjectId;
  await updateUpload(waId, 'passport', uploadId, { 'ocr.attempts': 99 });
  const base = config.VERIS_OCR_BASE_URL;
  config.VERIS_OCR_BASE_URL = 'http://127.0.0.1:1';
  try {
    const sent = await readAll(waId, ['passport']);
    assert.equal(sent.length, 1, all(sent));
    assert.ok(sent[0]!.text.startsWith('I have saved your passport, but I could not read it.'), all(sent));
    assert.ok(!says(sent, copy.PASSPORT_RECEIVED), all(sent));
    assert.notEqual(sent[0]!.step, 'passport_upload', all(sent));
  } finally {
    config.VERIS_OCR_BASE_URL = base;
  }
});

await check('a CV that will not read holds nobody up', async () => {
  fileKind = 'cv';
  const { waId } = await seed({ currentStep: 'cv', documents: initialSlots() });
  await inbound(waId, file('fail-terminal.pdf'));
  const sent = await readAll(waId, ['cv']);
  assert.equal(sent.length, 1, all(sent));
  assert.notEqual(sent[0]!.step, 'cv', all(sent));
});

await check('a locked PDF is said to be locked, by the reader', async () => {
  for (const [docType, step, more] of [
    ['passport', 'passport_upload', AT_PASSPORT],
    ['cv', 'cv', { currentStep: 'cv', documents: initialSlots() }],
  ] as const) {
    fileKind = docType;
    const { waId } = await seed(more);
    await inbound(waId, file('locked.pdf'));
    const sent = await readAll(waId, [docType]);
    assert.equal(sent.length, 1, all(sent));
    assert.ok(sent[0]!.text.startsWith(copy.DOCUMENT_LOCKED.en), all(sent));
    assert.equal(sent[0]!.step, step, all(sent));
  }
});

await check('or as it arrives, and a card already read stays the card on file', async () => {
  fileKind = 'refused';
  const { waId } = await seed(AT_PASSPORT);
  const mediaId = `FILE-${++serial}`;
  const wamid = await arrives(waId, file('e-aadhaar.pdf', { mediaId }));
  const { storageKey, sha256, byteSize } = await saveFile({
    waId,
    docType: 'passport',
    buffer: Buffer.from('%PDF-1.7\ntrailer << /Encrypt 5 0 R >>\n%%EOF\n'),
    mimeType: 'application/pdf',
  });
  const { row } = await openIngestion({ ...whatsappKey(wamid, mediaId), waId, mimeType: 'application/pdf' });
  await ingestionRows().updateOne(
    { idempotencyKey: row.idempotencyKey },
    { $set: { storageKey, sha256, byteSize } },
  );
  const sent = await during(waId, () => handle(waId, wamid));
  assert.equal(sent.length, 1, all(sent));
  assert.ok(sent[0]!.text.startsWith(copy.DOCUMENT_LOCKED.en), all(sent));
  assert.equal(sent[0]!.step, 'passport_upload');
  assert.ok(!(await filed(waId, 'passport')) && !(await filed(waId, 'aadhaar')), 'filed as a card');
  assert.ok(await filed(waId, 'certificate'), 'the file was not kept');
});

await check('a file too long for the reader is read from its main pages, and kept whole', async () => {
  for (const [name, docType, more, pages] of [
    ['too-long-4.pdf', 'cv', { currentStep: 'cv', documents: initialSlots() }, [1, 2, 3, 4]],
    ['too-long-2.pdf', 'passport', AT_PASSPORT, [1, 9]],
  ] as const) {
    fileKind = docType;
    const { waId } = await seed(more);
    await inbound(waId, file(name));
    const uploadId = await longFile(waId, docType, 9);
    const before = (await findUpload(waId, docType, uploadId))!.storageKey;
    const sent = await readAll(waId, [docType]);
    const upload = (await findUpload(waId, docType, uploadId))!;
    assert.equal(upload.ocr?.status, 'done');
    assert.deepEqual(upload.ocr?.short?.pages, [...pages]);
    assert.equal(upload.storageKey, before, 'the whole file was replaced');
    assert.equal(sent.length, 1, all(sent));
  }
});

await check('one nothing helps with ends, and is asked for again', async () => {
  fileKind = 'passport';
  const { waId } = await seed(AT_PASSPORT);
  await inbound(waId, file('too-long-1.pdf'));
  const uploadId = await longFile(waId, 'passport', 9);
  const sent = await readAll(waId, ['passport']);
  assert.equal((await findUpload(waId, 'passport', uploadId))?.ocr?.status, 'failed');
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'passport_upload', all(sent));
});

await check('the pages are the first ones, with the last where it matters', async () => {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < 9; i++) pdf.addPage([100 + i, 500]);
  const bytes = Buffer.from(await pdf.save());
  assert.deepEqual((await shorterCopy(bytes, 4))?.pages, [1, 2, 3, 4]);
  assert.deepEqual((await shorterCopy(bytes, 4, { withLast: true }))?.pages, [1, 2, 3, 9]);
  assert.deepEqual((await shorterCopy(bytes, 4, { of: [6, 5] }))?.pages, [5, 6]);
  assert.equal(await shorterCopy(bytes, 9), undefined);
  assert.equal(await shorterCopy(Buffer.from('no'), 2), undefined);
});

await check('a video is never a CV or a passport', async () => {
  fileKind = 'throw';
  for (const [slot, more] of [
    ['cv', { currentStep: 'cv', documents: initialSlots() }],
    ['passport', AT_PASSPORT],
  ] as const) {
    const { waId } = await seed(more);
    const video = (): Incoming => ({ type: 'video', mediaId: `VID-${++serial}`, mimeType: 'video/mp4' });
    const sent = await inbound(waId, video());
    assert.equal(sent.length, 1, all(sent));
    assert.ok(sent[0]!.text.startsWith(copy.FILE_NOT_A_DOCUMENT.en), all(sent));
    assert.ok(!(await filed(waId, slot)), `the video was filed as the ${slot}`);
    assert.ok(await filed(waId, 'certificate'), 'the video was not kept');
    assert.deepEqual(await inbound(waId, video()), [], 'said again at once');
  }
});

await check('a video nobody asked a document for is just received', async () => {
  const { waId } = await registered({ currentStep: 'menu:update' });
  const sent = await inbound(waId, { type: 'video', mediaId: `VID-${++serial}`, mimeType: 'video/mp4' });
  assert.ok(!says(sent, copy.FILE_NOT_A_DOCUMENT), all(sent));
  assert.ok(!(await filed(waId, 'passport')) && !(await filed(waId, 'aadhaar')));
});

console.log('\ndocuments as the first message');

await check('they are named, not asked whether they are applying, and used after the consent', async () => {
  fileParts = ALL_THREE;
  const waId = nextWaId();
  const first = await inbound(waId, file('documents.pdf'));
  assert.equal(first.length, 1, all(first));
  assert.ok(first[0]!.text.includes('I have saved what you sent: CV, passport, Aadhaar card ✅'), all(first));
  assert.equal(first[0]!.step, 'language');
  assert.deepEqual(await readAll(waId, ['cv', 'passport', 'aadhaar']), [], 'spoke before the consent');

  const consent = await tap(waId, 'en', 'English');
  assert.equal(consent[0]?.step, 'consent', all(consent));
  const next = await tap(waId, 'yes', 'Yes');
  assert.equal(next.length, 1, all(next));
  const seen = [next[0]!.step];
  assert.ok(!seen.includes('cv') && !seen.includes('full_name'), all(next));
  assert.equal((await record(waId)).enquiry, 'apply');
});

await check('a job poster first is thanked for, above the welcome', async () => {
  fileKind = 'job_poster';
  const waId = nextWaId();
  const sent = await inbound(waId, photo());
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.JOB_POSTER_HELLO) && says(sent, copy.WELCOME), all(sent));
  assert.equal(sent[0]!.step, 'entry');
});

await check('a file nobody could look at changes nothing about the welcome', async () => {
  const waId = nextWaId();
  const sent = await inbound(waId, file('ravi.pdf'));
  assert.equal(sent.length, 1, all(sent));
  assert.ok(sent[0]!.text.startsWith(copy.WELCOME.en), all(sent));
  assert.equal(sent[0]!.step, 'entry');
});

await check('the summary shows what the documents said, in their language, without the numbers', async () => {
  const { waId } = await seed({
    language: 'ta',
    profile: {
      ...COMPLETE,
      passportStatus: undefined,
      passportExpiry: '05/2031',
      passportNumber: 'Z1234567',
      dateOfBirth: '1994-03-14',
      totalExperienceYears: 6,
    },
    documents: { ...noCv(), passport: { ...initialSlots().passport!, status: 'ocr_done' } },
  });
  const { body } = await renderConfirmation(await record(waId));
  for (const part of ['14/03/1994', '05/2031', '6 வருடங்கள்']) assert.ok(body.includes(part), `${part}:\n${body}`);
  assert.ok(!body.includes('Z1234567') && !/years/.test(body), body);
});

console.log('\nthe language they write in');

const LANGUAGE = async (waId: string) => (await record(waId)).language;

await check('is told from its script, from its words, and not from a name', () => {
  for (const [text, language] of [
    ['எனக்கு வேலை வேண்டும்', 'ta'],
    ['मुझे काम चाहिए', 'hi'],
    ['నాకు ఉద్యోగం కావాలి', 'te'],
    ['എനിക്ക് ജോലി വേണം', 'ml'],
    ['naan welder, velai venum', 'ta'],
    ['mujhe dubai me kaam chahiye', 'hi'],
    ['naaku job kavali', 'te'],
    ['enikku joli venam', 'ml'],
    ['what is the salary for this job', 'en'],
    ['Ravi Kumar', undefined],
    ['Madurai', undefined],
    ['ok sir', undefined],
    ['welder', undefined],
    ['12/05/1994', undefined],
    ['', undefined],
  ] as const) {
    assert.equal(languageWritten(text), language, text);
  }
});

await check('"hi" first and Tamil after it is answered in Tamil', async () => {
  const waId = nextWaId();
  assert.ok(says(await say(waId, 'hi'), copy.WELCOME));
  const sent = await say(waId, 'எனக்கு வேலை வேண்டும்');
  assert.equal(await LANGUAGE(waId), 'ta');
  assert.ok(sent.every((s) => /[஀-௿]/.test(s.text)), all(sent));
});

await check('a sentence in Tamil at the language question chooses Tamil', async () => {
  const { waId } = await atConsent({
    currentStep: 'language',
    stage: 'LANGUAGE_PENDING',
    languageChosen: undefined,
    profile: { lookingForOverseasJob: true },
  });
  const sent = await say(waId, 'எனக்கு வேலை வேண்டும்');
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'consent', all(sent));
  const after = await record(waId);
  assert.ok(after.language === 'ta' && after.languageChosen);
});

await check('Hindi typed after choosing English is answered in Hindi, and English again in English', async () => {
  const { waId } = await registered();
  const hindi = await say(waId, 'mujhe apna status dekhna hai, kab milega');
  assert.equal(await LANGUAGE(waId), 'hi');
  assert.ok(hindi.length && hindi.every((s) => /[ऀ-ॿ]/.test(s.text)), all(hindi));
  await say(waId, 'what is the status of my application');
  assert.equal(await LANGUAGE(waId), 'en');
});

await check('English words do not undo a language they chose, nor do taps and adverts', async () => {
  const { waId } = await registered({ language: 'ta' });
  await say(waId, 'what is the status of my application');
  assert.equal(await LANGUAGE(waId), 'ta');
  const english = await registered();
  await inbound(english.waId, { type: 'interactive', text: 'हिंदी में', replyId: 'whatever' });
  assert.equal(await LANGUAGE(english.waId), 'en');
});

/* ------------------------------------------------------------------ */

console.log('\nstaff answering from the phone');

const HOUR = 60;
const staffTyped = (waId: string, at = new Date(), phoneNumberId = LINE): Promise<void> =>
  noteStaffReply({ wamid: `wamid.staff${++serial}`, waId, timestamp: at, phoneNumberId });

await check('the bot says nothing under a staff reply, and is back the next day', async () => {
  const { waId } = await seed();
  await staffTyped(waId, minutesAgo(5));
  assert.deepEqual(await say(waId, 'ok sir, what is the salary?'), []);
  assert.deepEqual(await say(waId, 'when can I come'), []);
  assert.equal((await record(waId)).currentStep, 'location');

  const other = await seed();
  await staffTyped(other.waId, minutesAgo((TUNABLES.staffPauseHours + 1) * HOUR));
  assert.ok((await say(other.waId, 'what is this')).length, 'the pause never ended');
});

await check('a file sent to staff is filed and read without a word', async () => {
  fileKind = 'aadhaar';
  const { waId } = await seed();
  await staffTyped(waId, minutesAgo(5));
  assert.deepEqual(await inbound(waId, photo()), []);
  assert.ok(await filed(waId, 'aadhaar'));
  assert.deepEqual(await readAll(waId, ['aadhaar']), []);
  assert.ok((await record(waId)).profile?.aadhaarNumber, 'the card was not read');
});

await check('staff answering while the bot is at work stops what it was about to say', async () => {
  fileKind = 'aadhaar';
  const { waId } = await seed();
  await inbound(waId, photo());
  await staffTyped(waId, new Date(Date.now() + 10_000));
  assert.deepEqual(await readAll(waId, ['aadhaar']), []);
});

await check("a tap on the bot's own button brings it back", async () => {
  const { waId } = await atEducation();
  await staffTyped(waId, minutesAgo(5));
  assert.ok((await tap(waId, 'class_12', '12th')).length, 'the tap was ignored');
  assert.ok((await record(waId)).profile?.education);
  assert.ok((await say(waId, 'what is this')).length, 'still quiet after the tap');
});

await check("the phone's own away message does not silence the bot", async () => {
  const { waId } = await seed();
  const asked = minutesAgo(5);
  await appendTurn({ waId, direction: 'inbound', wamid: `wamid.away${++serial}`, type: 'text', text: 'hello', at: asked } as never);
  await staffTyped(waId, new Date(asked.getTime() + 1000));
  assert.ok((await say(waId, 'hello?')).length, 'an away message silenced the bot');

  // Nor does one hide the reply a person typed before it.
  const both = await seed();
  await staffTyped(both.waId, minutesAgo(20));
  await appendTurn({ waId: both.waId, direction: 'inbound', wamid: `wamid.away${++serial}`, type: 'text', text: 'hello', at: asked } as never);
  await staffTyped(both.waId, new Date(asked.getTime() + 1000));
  assert.deepEqual(await say(both.waId, 'hello?'), []);
});

await check('only the number staff answered on goes quiet', async () => {
  const { waId } = await seed();
  await staffTyped(waId, minutesAgo(5), 'LINE-B');
  assert.ok((await say(waId, 'what is this')).length);
});

await check('somebody staff wrote to first is not welcomed over them', async () => {
  const waId = nextWaId();
  await staffTyped(waId, minutesAgo(5));
  assert.deepEqual(await say(waId, 'hi'), []);
});

await check('no reminder goes out under staff, and it is still owed', async () => {
  const { waId } = await seed({ lastInboundAt: minutesAgo(11 * HOUR) });
  await staffTyped(waId, minutesAgo(5));
  const noon = new Date();
  noon.setUTCHours(7, 0, 0, 0);
  await sendReminders(50, noon);
  assert.equal((await record(waId)).reminderSentAt, undefined);
});

await check('what is typed on the phone is told from reactions and groups', () => {
  const echo = (more: object) => ({ from: '919884447455', to: '919000000001', id: 'wamid.E', timestamp: '1767000000', type: 'text', text: { body: 'yes' }, ...more });
  const { staffEchoes, messages: inboundMessages } = parseWebhook({
    object: 'whatsapp_business_account',
    entry: [{ id: 'W', changes: [{ field: 'smb_message_echoes', value: {
      metadata: { phone_number_id: 'LINE-A' },
      message_echoes: [echo({}), echo({ type: 'reaction' }), echo({ type: 'revoke' }), echo({ group_id: 'g' }), echo({ to: undefined })],
    } }] }],
  });
  assert.equal(inboundMessages.length, 0);
  assert.deepEqual(staffEchoes, [{ wamid: 'wamid.E', waId: '919000000001', timestamp: new Date(1767000000_000), phoneNumberId: 'LINE-A' }]);
});

/* ------------------------------------------------------------------ */

console.log('\njob posters');

/** Reads whatever is filed in one slot now, as the OCR worker would. */
async function readFiled(waId: string, docType: string): Promise<Sent[]> {
  const uploadId = (await record(waId)).documents?.[docType]?.documentId as ObjectId | undefined;
  assert.ok(uploadId, `nothing was filed as the ${docType}`);
  // The test media stub serves a PDF for everything; these are phone photos.
  await updateUpload(waId, docType, uploadId, { mimeType: 'image/jpeg' });
  return during(waId, () => read(waId, uploadId, docType));
}

const ADVERT =
  '*URGENT REQUIREMENT FOR SINGAPORE* Salary $2200 + OT. Food and accommodation free. ' +
  'Interview on Sunday. Qualification ITI. Contact +91 90000 00000 and WhatsApp your CV. Apply now!';

const ASK_STAFF = 'Would you like our staff to call you about this job?';

await check('a poster sent for the passport is kept apart and answered as a job', async () => {
  photoKind = 'job_poster';
  const { waId } = await seed(AT_PASSPORT);
  await inbound(waId, photo({ filename: 'poster.jpg' }));
  const sent = await readFiled(waId, 'passport');

  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.JOB_POSTER_APPLY), all(sent));
  assert.equal(sent[0]!.step, 'passport_upload', 'not taken back to the passport question');
  assert.ok(modelCalls.includes('sort_photo'));

  const { documents } = await record(waId);
  assert.ok(!documents?.passport?.documentId, 'the poster is still the passport');
  assert.notEqual(documents?.passport?.status, 'incomplete');
  assert.ok(documents?.job_poster?.documentId, 'the poster was not kept');
  assert.equal((await record(waId)).jobPosters?.count, 1);
});

await check('a blurred passport is still asked for again, not called a poster', async () => {
  const { waId } = await seed(AT_PASSPORT);
  await inbound(waId, photo({ filename: 'poster.jpg' }));
  const sent = await readFiled(waId, 'passport');
  assert.equal(sent.length, 1, all(sent));
  assert.ok(!says(sent, copy.JOB_POSTER_APPLY) && !says(sent, copy.JOB_POSTER_SAVED), all(sent));
  assert.equal(sent[0]!.step, 'passport_upload');
  assert.ok(!(await record(waId)).documents?.job_poster?.documentId);
});

await check('a poster whose words say so is known without the model', async () => {
  const { waId } = await seed({
    stage: 'DOCUMENTS_PENDING',
    currentStep: 'aadhaar_upload',
    profile: COMPLETE,
    documents: { ...noCv(), aadhaar: { ...initialSlots().aadhaar!, askedCount: 1, lastAskedAt: minutesAgo(1) } },
  });
  await inbound(waId, photo({ filename: 'poster-text.jpg' }));
  const sent = await readFiled(waId, 'aadhaar');
  assert.ok(says(sent, copy.JOB_POSTER_APPLY), all(sent));
  assert.ok(!modelCalls.includes('sort_photo'), 'the model was asked anyway');
});

await check('a photo that reads like an ID is never shown to the model', async () => {
  photoKind = 'job_poster';
  const { waId } = await seed(AT_PASSPORT);
  await inbound(waId, photo({ filename: 'mrz-blur.jpg' }));
  const sent = await readFiled(waId, 'passport');
  assert.ok(!modelCalls.includes('sort_photo'), 'a passport was sent to the model');
  assert.ok(!says(sent, copy.JOB_POSTER_APPLY), all(sent));
});

await check('when the model cannot answer, the re-ask is as it was', async () => {
  photoKind = 'throw';
  const { waId } = await seed(AT_PASSPORT);
  await inbound(waId, photo({ filename: 'poster.jpg' }));
  const sent = await readFiled(waId, 'passport');
  assert.equal(sent.length, 1, all(sent));
  assert.equal(sent[0]!.step, 'passport_upload');
  assert.ok(!says(sent, copy.JOB_POSTER_APPLY), all(sent));
});

await check('a forwarded advert is answered at once, and twice only once', async () => {
  const { waId } = await seed(AT_PASSPORT);
  const first = await inbound(waId, photo({ text: ADVERT }));
  assert.equal(first.length, 1, all(first));
  assert.ok(says(first, copy.JOB_POSTER_APPLY), all(first));
  assert.equal(first[0]!.step, 'passport_upload');
  assert.deepEqual(await inbound(waId, photo({ text: ADVERT })), [], 'answered twice');
  assert.equal((await record(waId)).jobPosters?.count, 2);
  assert.ok(!modelCalls.includes('sort_photo'));
});

await check('before the consent, a poster is only said to be saved', async () => {
  const { waId } = await atConsent();
  const sent = await inbound(waId, photo({ text: ADVERT }));
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.FILE_SAVED), all(sent));
  assert.equal(sent[0]!.step, 'consent');
});

await check('somebody registered is asked whether staff should call, and "yes" reaches staff', async () => {
  const { waId } = await registered();
  const sent = await inbound(waId, photo({ text: ADVERT }));
  assert.equal(sent.length, 1, all(sent));
  assert.ok(sent[0]!.text.includes(ASK_STAFF), all(sent));
  assert.equal(sent[0]!.step, 'menu:poster');

  await tap(waId, 'staff', 'Yes, call me');
  const after = await record(waId);
  assert.ok(after.enquiry === 'staff' || after.stage === 'HUMAN_HANDOFF', `stage ${after.stage}, enquiry ${after.enquiry}`);
});

await check('"no thanks" to a call is noted and nothing more', async () => {
  const { waId } = await registered();
  await inbound(waId, photo({ text: ADVERT }));
  const sent = await tap(waId, 'no', 'No, thanks');
  assert.equal(sent.length, 1, all(sent));
  assert.ok(says(sent, copy.NOTED), all(sent));
  assert.notEqual((await record(waId)).stage, 'HUMAN_HANDOFF');
});

/* ------------------------------------------------------------------ */

await closeDb();
await mongo.stop();
server.close();

console.log(
  failures.length
    ? `\n\x1b[31m${failures.length} failed\x1b[0m, ${passed} passed\n`
    : `\n\x1b[32m${passed} passed\x1b[0m\n`,
);
process.exit(failures.length ? 1 : 0);
