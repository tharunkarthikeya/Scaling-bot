/**
 * Replies that say something untrue about what the candidate just sent.
 *
 * Two production chats (2026-12-11) are replayed here, with the cases around
 * them:
 *
 *   1. A candidate with a saved, unfinished registration wrote "Hi" and was
 *      told "Sorry, I could not use that as an answer", above a summary they
 *      had not asked for. A greeting was being scored as a failed answer, and
 *      the "welcome back" could be skipped on a retried turn.
 *
 *   2. A candidate sent their passport as two photos — photo page, then address
 *      page. They were told "That does not answer this question", then "One
 *      moment" twice, then that the file "was not clear enough to read". The
 *      second photo had replaced the first in the slot, the read of the photo
 *      page was discarded, and the address page was judged on its own.
 *
 * None of that was the model inventing things. Every line was a fixed sentence
 * sent by a rule that fired for the wrong reason, which is why this suite needs
 * no model: the client is a stub whose answer each check scripts, and several
 * checks assert it was never called at all.
 *
 *   npm run test:reply-accuracy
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
process.env.MONGODB_DB = 'adira_reply_accuracy';
process.env.RESUME_ATS_DB = '';
process.env.ROLE = 'all';
process.env.SHADOW_MODE = 'true';
process.env.MOCK_WHATSAPP_MEDIA = 'true';
process.env.CRM_API_URL = '';
process.env.CRM_API_KEY = '';
process.env.OPENAI_API_KEY = 'sk-test';
process.env.STORAGE_PATH = path.join(os.tmpdir(), 'adira-reply-accuracy-storage');
process.env.LOG_LEVEL = process.env.REPLY_TEST_LOG_LEVEL ?? 'error';
process.env.VERIS_OCR_ASYNC = 'true';
process.env.VERIS_OCR_POLL_MIN_MS = '10';
process.env.VERIS_OCR_POLL_MAX_MS = '20';
process.env.OCR_CLAIM_STALE_MS = '60000';

/* The Veris jobs mock, on a port chosen before config is read. */
const { handleJobsRoute, resetJobsMock, jobsState } = await import('./testing/verisJobsMock.js');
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
  candidates,
  currentUpload,
  ensureIndexes,
  findConversation,
  findUpload,
  turnsFor,
  updateUpload,
} = await import('./db/models.js');
const { ensureStorageRoot, saveFile } = await import('./storage/index.js');
const { getOrCreateCandidate, handleInboundMessage, noteSlowDocument } = await import(
  './conversation/engine.js'
);
const { setModelClientForTests } = await import('./conversation/model.js');
const { initialSlots } = await import('./conversation/checklist.js');
const { isGreeting } = await import('./conversation/interpret.js');
const { processOcrJob, sweepRunningExtractions } = await import('./ocr/veris.js');
const copy = await import('./conversation/copy.js');

await connectDb();
await ensureIndexes();
await ensureStorageRoot();

/* ------------------------------------------------------------------ */
/* The model, scripted                                                 */
/* ------------------------------------------------------------------ */

/** What the stubbed interpreter says about the next typed reply. */
let scripted: Record<string, unknown> = { classification: 'unclear' };
/** Every tool the stub was asked to call, in order. */
let modelCalls: string[] = [];

setModelClientForTests({
  chat: {
    completions: {
      create: async (req: { tools: Array<{ function: { name: string } }> }) => {
        const name = req.tools[0]!.function.name;
        modelCalls.push(name);
        // Only the interpreter is scripted. The reply writers are told there is
        // nothing safe to say, so every lead asserted below is fixed copy.
        const args = name === 'interpret' ? scripted : { kind: 'no_answer' };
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

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  \x1b[32mok\x1b[0m  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  \x1b[31mFAIL\x1b[0m ${name}`);
    console.log(`       ${err instanceof Error ? err.message.split('\n').slice(0, 6).join('\n       ') : String(err)}`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LINE = 'LINE-A';

let serial = 0;
const nextWaId = () => `91900030${String(++serial).padStart(4, '0')}`;

interface Sent {
  text: string;
  step?: string;
}

async function outbound(waId: string): Promise<Sent[]> {
  return (await turnsFor(waId))
    .filter((t) => t.direction === 'outbound')
    .map((t) => ({ text: t.text ?? '', step: t.step }));
}

/** Delivers one inbound message and returns what the bot sent because of it. */
async function inbound(
  waId: string,
  turn: Record<string, unknown>,
  options: { wamid?: string; line?: string } = {},
): Promise<Sent[]> {
  const before = (await outbound(waId)).length;
  const wamid = options.wamid ?? `wamid.reply${++serial}`;
  await appendTurn({ waId, direction: 'inbound', wamid, at: new Date(), ...turn } as never);
  await handleInboundMessage({ waId, wamid, phoneNumberId: options.line ?? LINE });
  return (await outbound(waId)).slice(before);
}

/** Runs a message the bot held back, as the queue does once the wait is over. */
async function afterTheWait(waId: string, wamid: string): Promise<Sent[]> {
  const before = (await outbound(waId)).length;
  await handleInboundMessage({ waId, wamid, phoneNumberId: LINE, waited: true });
  return (await outbound(waId)).slice(before);
}

const registered = {
  lookingForOverseasJob: true,
  fullName: 'VIGNESHWARAN',
  passportStatus: 'yes',
  passportExpiry: '07/2034',
};

/** A candidate part-way through registration, mid-session unless told otherwise. */
async function seed(patch: Record<string, unknown>): Promise<{ waId: string; _id: ObjectId }> {
  const waId = nextWaId();
  const { candidate } = await getOrCreateCandidate({ waId, phone: waId, phoneNumberId: LINE });
  const now = new Date();
  await candidates().updateOne(
    { _id: candidate._id },
    {
      $set: {
        enquiry: 'apply',
        status: 'documents_pending',
        stage: 'DOCUMENTS_PENDING',
        language: 'en',
        languageChosen: true,
        consent: { given: true, at: now, source: 'whatsapp_chat' },
        welcomeTriggeredAt: now,
        lastInboundAt: now,
        profile: registered,
        updatedAt: now,
        ...patch,
      },
    },
  );
  return { waId, _id: candidate._id! };
}

/** Slots with the passport question already asked once. */
function passportAsked(askedAt = new Date(Date.now() - 60_000)) {
  const slots = initialSlots();
  slots.passport = { ...slots.passport!, askedCount: 1, lastAskedAt: askedAt };
  return slots;
}

const leads = (sent: Sent[]) => sent.map((s) => s.text).join('\n---\n');
const says = (sent: Sent[], line: { en: string }) => sent.some((s) => s.text.includes(line.en));

/** The two sentences a candidate must never get for something that was not a wrong answer. */
function assertNotBlamed(sent: Sent[]): void {
  assert.ok(!says(sent, copy.UNCLEAR), `told "could not use that as an answer":\n${leads(sent)}`);
  assert.ok(!says(sent, copy.ANSWER_NOT_RIGHT), `told "that does not answer":\n${leads(sent)}`);
}

/* ------------------------------------------------------------------ */
/* 1. A greeting is not a failed answer                                */
/* ------------------------------------------------------------------ */

console.log('\ngreetings');

await check('a greeting is recognised by comparison, and only when it is the whole message', async () => {
  for (const text of [
    'Hi', 'hi!', 'HI 🙂', 'Hiii', 'hello', 'Hellooo', 'Hlo', 'hey', 'Hello sir', 'hi madam ji',
    'Good morning', 'good evening sir', 'Vanakkam', 'namaste', 'வணக்கம்', 'ஹாய்', 'नमस्ते',
    'హాయ్', 'നമസ്കാരം',
  ]) {
    assert.equal(isGreeting(text), true, `"${text}" was not read as a greeting`);
  }

  for (const text of [
    'Hi, I am a welder with 6 years experience', 'yes', 'Himanshu', 'Hindi', 'GM', 'Salam',
    'hello can you tell me the salary', 'Hitachi', 'ok', '', 'sir',
  ]) {
    assert.equal(isGreeting(text), false, `"${text}" was read as a greeting`);
  }

  // "Hai" is hello in Chennai and "there is" in Hindi. It is only hello where
  // the question could not be answered with a yes.
  assert.equal(isGreeting('Hai'), false);
  assert.equal(isGreeting('Hai', { allowHai: true }), true);
  assert.equal(isGreeting('haii sir', { allowHai: true }), true);
});

await check('"Hi" at the confirmation summary is greeted, not told it was a bad answer', async () => {
  // Whatever the classifier would have said, it is not asked.
  for (const classification of ['unclear', 'related', 'unrelated']) {
    scripted = { classification };
    modelCalls = [];

    const { waId } = await seed({ stage: 'CONFIRMATION_PENDING', currentStep: 'confirm', language: 'ta' });
    const sent = await inbound(waId, { type: 'text', text: 'Hi' });

    assert.equal(sent.length, 1, `expected one message, got ${sent.length}:\n${leads(sent)}`);
    assert.ok(
      sent[0]!.text.startsWith(copy.GREETING_CONTINUE.ta),
      `did not lead with the greeting:\n${sent[0]!.text}`,
    );
    assert.ok(!sent[0]!.text.includes(copy.UNCLEAR.ta), 'still says the message could not be used');
    assert.ok(!sent[0]!.text.includes(copy.OUT_OF_SCOPE.ta), 'treated a greeting as an off-topic question');
    assert.ok(sent[0]!.text.includes('VIGNESHWARAN'), 'the open question was not shown again');
    assert.equal(sent[0]!.step, 'confirm');
    assert.deepEqual(modelCalls, [], 'a greeting was sent to the model');

    const after = await findConversation(waId);
    assert.equal(after?.currentStep, 'confirm');
    assert.ok(!after?.unclearCount, `a greeting was counted as a miss (${after?.unclearCount})`);
  }
});

await check('a greeting at a typed question is not recorded as the answer', async () => {
  scripted = { classification: 'value', value: 'Hello' };
  modelCalls = [];

  const { waId } = await seed({
    stage: 'PROFILE_PENDING',
    currentStep: 'full_name',
    profile: { lookingForOverseasJob: true },
  });
  const before = await findConversation(waId);
  const sent = await inbound(waId, { type: 'text', text: 'Hello' });
  const after = await findConversation(waId);

  // Whichever step the flow considers open for this record, "Hello" must not
  // have been written anywhere as its answer.
  assert.deepEqual(after?.profile, before?.profile, 'the greeting was stored on the profile');
  assert.deepEqual(modelCalls.filter((c) => c === 'interpret'), [], 'a greeting was interpreted');
  assertNotBlamed(sent);
});

await check('"Hi" at "continue or start again?" goes back to the question it covers', async () => {
  scripted = { classification: 'unclear' };
  const { waId } = await seed({
    stage: 'CONFIRMATION_PENDING',
    currentStep: 'menu:resume',
    resumeStep: 'confirm',
  });
  const sent = await inbound(waId, { type: 'text', text: 'hello' });

  assert.equal(sent.length, 1, leads(sent));
  assert.ok(sent[0]!.text.startsWith('Welcome back'), sent[0]!.text);
  assert.ok(sent[0]!.text.includes('VIGNESHWARAN'), 'the question underneath was not shown');
  assert.equal(sent[0]!.step, 'confirm');
  assertNotBlamed(sent);
});

await check('"Hi" at any other menu puts that menu back under a greeting', async () => {
  const { waId } = await seed({
    stage: 'CONFIRMATION_PENDING',
    currentStep: 'menu:edit',
    resumeStep: 'confirm',
  });
  const sent = await inbound(waId, { type: 'text', text: 'hello' });

  assert.equal(sent.length, 1, leads(sent));
  assert.ok(sent[0]!.text.startsWith(copy.GREETING_CONTINUE.en), sent[0]!.text);
  assert.equal(sent[0]!.step, 'menu:edit');
  assertNotBlamed(sent);
});

/* ------------------------------------------------------------------ */
/* 2. A message that cannot be read is not a wrong answer              */
/* ------------------------------------------------------------------ */

console.log('\nmessages with nothing to read');

await check('a sticker at the passport question is not an answer, and gets no reply', async () => {
  modelCalls = [];
  const { waId } = await seed({ currentStep: 'passport_upload', documents: passportAsked() });

  for (const mediaId of ['STICKER-1', 'STICKER-2']) {
    const sent = await inbound(waId, { type: 'other', rawType: 'sticker', mediaId, mimeType: 'image/webp' });
    assert.deepEqual(sent, [], `replied to a sticker:\n${leads(sent)}`);
  }

  const after = await findConversation(waId);
  assert.ok(!after?.unclearCount, `counted as a miss (${after?.unclearCount})`);
  assert.equal(after?.currentStep, 'passport_upload');
  assert.equal(after?.documents?.passport?.status, 'pending', 'a sticker was filed as the passport');
  assert.deepEqual(modelCalls, [], 'an empty message was sent to the model');
});

await check('an unsupported message at the confirmation summary says what will work', async () => {
  const { waId } = await seed({ stage: 'CONFIRMATION_PENDING', currentStep: 'confirm' });
  const wamid = 'wamid.unsupported';

  // Meta sends one of these just ahead of some photos, so it is held a moment.
  const held = await inbound(waId, { type: 'other', rawType: 'unsupported' }, { wamid });
  assert.deepEqual(held, [], `answered before a file could follow it:\n${leads(held)}`);

  const sent = await afterTheWait(waId, wamid);
  assert.equal(sent.length, 1, leads(sent));
  assert.ok(sent[0]!.text.startsWith(copy.UNSUPPORTED_MESSAGE.en), sent[0]!.text);
  assert.ok(sent[0]!.text.includes('VIGNESHWARAN'), 'the summary was not shown again');
  assertNotBlamed(sent);
});

await check('a reaction gets no reply and changes nothing', async () => {
  const quietSince = new Date(Date.now() - 60_000);
  const { waId } = await seed({
    stage: 'CONFIRMATION_PENDING',
    currentStep: 'confirm',
    lastInboundAt: quietSince,
  });
  const sent = await inbound(waId, { type: 'other', rawType: 'reaction' });
  const after = await findConversation(waId);

  assert.deepEqual(sent, [], `replied to a reaction:\n${leads(sent)}`);
  assert.equal(after?.currentStep, 'confirm');
  assert.equal(after?.lastInboundAt?.getTime(), quietSince.getTime(), 'a reaction moved the session clock');
  assert.ok(!after?.unclearCount);
});

/* ------------------------------------------------------------------ */
/* 3. Words where a file was asked for                                 */
/* ------------------------------------------------------------------ */

console.log('\nwords at a document question');

await check('"ok sending" at the passport question is left alone', async () => {
  modelCalls = [];
  const { waId } = await seed({ currentStep: 'passport_upload', documents: passportAsked() });

  for (const text of ['ok sending', 'wait 5 minutes', 'Ok sir 👍']) {
    const sent = await inbound(waId, { type: 'text', text });
    assert.deepEqual(sent, [], `"${text}" got a reply:\n${leads(sent)}`);
  }
  assert.equal((await findConversation(waId))?.currentStep, 'passport_upload');
  assert.deepEqual(modelCalls, [], 'the model was asked what it meant');
});

await check('words at the passport question are told what the step needs, once', async () => {
  // The interpreter hands back a value there is nowhere to put, or fails to
  // place the reply at all. Neither is the candidate answering wrongly.
  const text = 'my brother is having the passport in village';
  for (const reply of [
    { classification: 'value', value: text },
    { classification: 'unclear' },
    { classification: 'related' },
  ]) {
    scripted = reply;
    const { waId } = await seed({ currentStep: 'passport_upload', documents: passportAsked() });
    const sent = await inbound(waId, { type: 'text', text });
    assert.equal(sent.length, 1, leads(sent));
    assert.ok(
      sent[0]!.text.startsWith(copy.DOCUMENT_NEEDS_FILE.en),
      `[${reply.classification}] did not say what the step needs:\n${sent[0]!.text}`,
    );
    assert.equal(sent[0]!.step, 'passport_upload');
    assertNotBlamed(sent);

    const more = await inbound(waId, { type: 'text', text });
    assert.deepEqual(more, [], `said again a moment later:\n${leads(more)}`);
  }
});

await check('the two replies that line offers are still understood without a model', async () => {
  modelCalls = [];
  for (const [text, status] of [
    ['I will send it later', 'promised'],
    ['I do not have it', 'unavailable'],
  ] as const) {
    const { waId } = await seed({ currentStep: 'passport_upload', documents: passportAsked() });
    const sent = await inbound(waId, { type: 'text', text });
    const after = await findConversation(waId);

    assertNotBlamed(sent);
    assert.ok(!says(sent, copy.DOCUMENT_NEEDS_FILE), `"${text}" was not accepted:\n${leads(sent)}`);
    assert.notEqual(after?.currentStep, 'passport_upload', `"${text}" left the passport question open`);
    assert.equal(after?.documents?.passport?.status, status, `after "${text}"`);
  }
  assert.deepEqual(modelCalls.filter((c) => c === 'interpret'), [], 'a listed reply needed the model');
});

/* ------------------------------------------------------------------ */
/* 4. "Welcome back" survives a retried turn                           */
/* ------------------------------------------------------------------ */

console.log('\nreturning after a gap');

const TWO_DAYS_AGO = () => new Date(Date.now() - 2 * 86_400_000);

await check('"Hi" after two days away is welcomed back to the open question', async () => {
  const { waId } = await seed({
    stage: 'CONFIRMATION_PENDING',
    currentStep: 'confirm',
    lastInboundAt: TWO_DAYS_AGO(),
  });
  const sent = await inbound(waId, { type: 'text', text: 'Hi' });

  assert.equal(sent.length, 1, leads(sent));
  assert.ok(sent[0]!.text.startsWith('Welcome back'), sent[0]!.text);
  assert.equal(sent[0]!.step, 'confirm', `not the open question:\n${sent[0]!.text}`);

  const after = await findConversation(waId);
  assert.equal(after?.currentStep, 'confirm');
  assert.ok(after?.inboundMark?.wamid, 'the turn left no mark of what it started from');
  assert.equal(after?.inboundMark?.lineChanged, false);
});

await check('a turn that died after its first writes makes the same decision when retried', async () => {
  // The record as a failed first attempt leaves it: the session clock already
  // moved to "now" and the line already overwritten, with nothing sent. The
  // queue then runs the same message again.
  const wamid = 'wamid.retried-after-gap';
  const away = TWO_DAYS_AGO();
  const { waId } = await seed({
    stage: 'CONFIRMATION_PENDING',
    currentStep: 'confirm',
    lastInboundAt: new Date(),
    inboundMark: { wamid, previousInboundAt: away, lineChanged: false },
  });
  const sent = await inbound(waId, { type: 'text', text: 'Hi' }, { wamid });

  assert.equal(sent.length, 1, leads(sent));
  assert.ok(
    sent[0]!.text.startsWith('Welcome back'),
    `the retry forgot that they had been away:\n${sent[0]!.text}`,
  );
  assert.equal(sent[0]!.step, 'confirm');

  // The mark still describes the message, not the retry.
  const after = await findConversation(waId);
  assert.equal(after?.inboundMark?.previousInboundAt?.getTime(), away.getTime());
});

await check('a retried turn remembers that the candidate changed number', async () => {
  const wamid = 'wamid.retried-after-line-change';
  const { waId } = await seed({
    stage: 'CONFIRMATION_PENDING',
    currentStep: 'confirm',
    lastInboundAt: new Date(),
    inboundMark: { wamid, previousInboundAt: new Date(Date.now() - 30_000), lineChanged: true },
  });
  const sent = await inbound(waId, { type: 'text', text: 'Hi' }, { wamid });

  assert.equal(sent.length, 1, leads(sent));
  assert.ok(
    sent[0]!.text.startsWith('Welcome back'),
    `the retry forgot the change of number:\n${sent[0]!.text}`,
  );
  assert.equal(sent[0]!.step, 'confirm');
});

await check('the mark belongs to one message: the next one in the same sitting is an answer', async () => {
  // Same record, different wamid — an ordinary second message a few seconds on.
  const { waId } = await seed({
    stage: 'CONFIRMATION_PENDING',
    currentStep: 'confirm',
    lastInboundAt: new Date(),
    inboundMark: { wamid: 'wamid.some-earlier-message', previousInboundAt: TWO_DAYS_AGO(), lineChanged: true },
  });
  const sent = await inbound(waId, { type: 'text', text: 'Hi' });

  assert.equal(sent.length, 1, leads(sent));
  assert.equal(sent[0]!.step, 'confirm', 'an old mark was applied to a new message');
  assert.ok(sent[0]!.text.startsWith(copy.GREETING_CONTINUE.en), sent[0]!.text);
});

/* ------------------------------------------------------------------ */
/* 5. A passport sent as two photos                                    */
/* ------------------------------------------------------------------ */

console.log('\none document, several photos');

resetJobsMock();
jobsState.queuedPolls = 1;
jobsState.runningPolls = 1;

/** Not a PDF, so nothing counts its pages — a phone photo, as far as the bot can tell. */
const PHOTO = (label: string) => Buffer.from(`\xff\xd8\xff\xe0 not really a jpeg: ${label}`, 'latin1');

/**
 * Files one photo against the passport slot the way `ingestDocument` does:
 * stored, added as the section's current upload, and the slot pointed at it.
 */
async function sendPassportPhoto(
  who: { waId: string; _id: ObjectId },
  filename: string,
): Promise<ObjectId> {
  const stored = await saveFile({
    waId: who.waId,
    docType: 'passport',
    buffer: PHOTO(`${filename} ${++serial}`),
    mimeType: 'image/jpeg',
    originalFilename: filename,
  });
  const uploadId = await addUpload({
    waId: who.waId,
    candidateId: who._id,
    docType: 'passport',
    upload: {
      mediaId: `MEDIA-${serial}`,
      wamid: `wamid.photo${serial}`,
      storageKey: stored.storageKey,
      mimeType: 'image/jpeg',
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      originalFilename: filename,
      ocr: { status: 'queued' },
    },
  });
  const now = new Date();
  await candidates().updateOne(
    { _id: who._id },
    {
      $set: {
        'documents.passport.status': 'ocr_queued',
        'documents.passport.documentId': uploadId,
        'documents.passport.updatedAt': now,
        updatedAt: now,
      },
    },
  );
  return uploadId;
}

/**
 * Keeps an upload away from the sweep until `read` is called for it.
 *
 * The sweep drives every queued extraction, which is right in production and
 * would let the two photos here finish in whichever order the event loop
 * preferred. Each check is about one particular order, so the photo that is to
 * be read second is parked — still `queued`, which is what "still being read"
 * looks like to the code under test.
 */
async function park(waId: string, uploadId: ObjectId): Promise<void> {
  await updateUpload(waId, 'passport', uploadId, {
    'ocr.nextPollAt': new Date(Date.now() + 3_600_000),
  });
}

/** Submits one extraction and sweeps until its verdict has landed. */
async function read(waId: string, uploadId: ObjectId): Promise<void> {
  await updateUpload(waId, 'passport', uploadId, { 'ocr.nextPollAt': undefined });
  await processOcrJob({ waId, docType: 'passport', uploadId: uploadId.toHexString() });
  for (let i = 0; i < 60; i++) {
    await sweepRunningExtractions();
    const status = (await findUpload(waId, 'passport', uploadId))?.ocr?.status;
    if (status === 'done' || status === 'failed' || status === 'skipped') return;
    await sleep(25);
  }
  throw new Error(`extraction of ${uploadId.toHexString()} never finished`);
}

/**
 * A candidate whose one open question is the passport.
 *
 * Queued as an edit, which is how a document question is reached on its own:
 * the passport is asked for until it is settled, and the summary follows. It
 * keeps these checks about the passport rather than about whichever earlier
 * registration question a hand-built profile happens to leave unanswered.
 */
const atPassport = () =>
  seed({ currentStep: 'passport_upload', editQueue: ['passport_upload'], documents: passportAsked() });

await check('photo page then address page: the passport is accepted (photo page read first)', async () => {
  const who = await atPassport();
  const photoPage = await sendPassportPhoto(who, 'passport-photo-page.jpg');
  const addressPage = await sendPassportPhoto(who, 'address-page.jpg');
  await park(who.waId, addressPage);
  const before = (await outbound(who.waId)).length;

  await read(who.waId, photoPage);
  assert.deepEqual(
    (await outbound(who.waId)).slice(before),
    [],
    'spoke about the first photo while the second was still being read',
  );
  assert.equal((await findConversation(who.waId))?.documents?.passport?.status, 'ocr_queued');

  await read(who.waId, addressPage);
  const sent = (await outbound(who.waId)).slice(before);

  assert.ok(!says(sent, copy.DOCUMENT_UNREADABLE), `told a readable passport was unclear:\n${leads(sent)}`);
  assert.ok(says(sent, copy.PASSPORT_RECEIVED), `the passport was not acknowledged:\n${leads(sent)}`);
  assert.equal(sent.filter((s) => s.text.includes(copy.PASSPORT_RECEIVED.en)).length, 1, 'acknowledged twice');

  const after = await findConversation(who.waId);
  const slot = after?.documents?.passport;
  assert.ok(['ocr_done', 'needs_review'].includes(String(slot?.status)), `slot is "${slot?.status}"`);
  assert.ok(slot?.documentId?.equals(photoPage), 'the slot does not point at the page that was read');
  assert.equal(after?.currentStep, 'confirm', 'the conversation did not move on from the passport');
  assert.equal(after?.profile?.passportNumber, 'Z1234567', 'the number off the photo page was not kept');

  // What the CRM and the ATS read as "the passport" is the page with the details.
  const current = await currentUpload(who.waId, 'passport');
  assert.ok(current?.uploadId.equals(photoPage), 'the address page is still filed as the passport');
  const other = await findUpload(who.waId, 'passport', addressPage);
  assert.ok(other?.supplementTo?.equals(photoPage), 'the address page is not recorded as a further page');
  assert.ok(other?.storageKey, 'the address page was not kept');
});

await check('photo page then address page: the passport is accepted (address page read first)', async () => {
  const who = await atPassport();
  const photoPage = await sendPassportPhoto(who, 'passport-photo-page.jpg');
  const addressPage = await sendPassportPhoto(who, 'address-page.jpg');
  await park(who.waId, photoPage);
  const before = (await outbound(who.waId)).length;

  // The verdict on the file the slot holds lands first, and on its own it is
  // "no passport number". It is held, not spoken.
  await read(who.waId, addressPage);
  assert.deepEqual(
    (await outbound(who.waId)).slice(before),
    [],
    'judged the address page alone while the photo page was still being read',
  );
  assert.equal((await findConversation(who.waId))?.documents?.passport?.status, 'ocr_queued');
  assert.ok((await findUpload(who.waId, 'passport', addressPage))?.ocr?.heldAt, 'the verdict was not held');

  await read(who.waId, photoPage);
  const sent = (await outbound(who.waId)).slice(before);

  assert.ok(!says(sent, copy.DOCUMENT_UNREADABLE), `told a readable passport was unclear:\n${leads(sent)}`);
  assert.ok(says(sent, copy.PASSPORT_RECEIVED), `the passport was not acknowledged:\n${leads(sent)}`);

  const after = await findConversation(who.waId);
  assert.ok(after?.documents?.passport?.documentId?.equals(photoPage));
  assert.ok(['ocr_done', 'needs_review'].includes(String(after?.documents?.passport?.status)));
  assert.equal(after?.currentStep, 'confirm', 'the conversation did not move on from the passport');
  assert.equal(after?.profile?.passportNumber, 'Z1234567');
  assert.ok((await currentUpload(who.waId, 'passport'))?.uploadId.equals(photoPage));
  assert.ok(!(await findUpload(who.waId, 'passport', addressPage))?.ocr?.heldAt, 'the hold was never cleared');
});

await check('two photos and neither can be read: asked again once, about both', async () => {
  const who = await atPassport();
  const first = await sendPassportPhoto(who, 'address-page-a.jpg');
  const second = await sendPassportPhoto(who, 'address-page-b.jpg');
  await park(who.waId, first);
  const before = (await outbound(who.waId)).length;

  await read(who.waId, second);
  assert.deepEqual((await outbound(who.waId)).slice(before), [], 'did not wait for the other photo');

  await read(who.waId, first);
  const sent = (await outbound(who.waId)).slice(before);

  assert.equal(sent.length, 1, `expected one re-ask, got ${sent.length}:\n${leads(sent)}`);
  assert.ok(says(sent, copy.DOCUMENT_UNREADABLE), leads(sent));
  assert.equal(sent[0]!.step, 'passport_upload', 'the re-ask did not carry the question');

  const after = await findConversation(who.waId);
  assert.equal(after?.documents?.passport?.status, 'incomplete');
  assert.ok(after?.documents?.passport?.documentId?.equals(second));
  assert.ok(!(await findUpload(who.waId, 'passport', second))?.ocr?.heldAt, 'the hold was never cleared');
});

await check('two photos, the newer one unreadable and the older one failed: not left waiting', async () => {
  const who = await atPassport();
  const first = await sendPassportPhoto(who, 'fail-terminal.jpg');
  const second = await sendPassportPhoto(who, 'address-page.jpg');
  await park(who.waId, first);
  const before = (await outbound(who.waId)).length;

  await read(who.waId, second);
  assert.deepEqual((await outbound(who.waId)).slice(before), []);

  await read(who.waId, first);
  const sent = (await outbound(who.waId)).slice(before);

  assert.equal(sent.length, 1, leads(sent));
  assert.ok(says(sent, copy.DOCUMENT_UNREADABLE), leads(sent));
  assert.equal((await findConversation(who.waId))?.documents?.passport?.status, 'incomplete');
});

await check('a single unreadable photo is still sent back at once', async () => {
  const who = await atPassport();
  const only = await sendPassportPhoto(who, 'address-page.jpg');
  const before = (await outbound(who.waId)).length;

  await read(who.waId, only);
  const sent = (await outbound(who.waId)).slice(before);

  assert.equal(sent.length, 1, leads(sent));
  assert.ok(says(sent, copy.DOCUMENT_UNREADABLE), leads(sent));
  assert.equal(sent[0]!.step, 'passport_upload');
  assert.ok(!(await findUpload(who.waId, 'passport', only))?.ocr?.heldAt, 'held with nothing to wait for');
});

await check('a retake sent after "send it again" is not paired with the file it replaces', async () => {
  const who = await atPassport();
  const refused = await sendPassportPhoto(who, 'address-page.jpg');
  await read(who.waId, refused);

  // The re-ask stamps the slot, which is what closes the burst.
  const asked = (await findConversation(who.waId))?.documents?.passport;
  assert.ok(asked?.lastAskedAt && asked.lastAskedAt.getTime() >= Date.now() - 5_000, 're-ask not stamped');

  await sleep(15);
  const retake = await sendPassportPhoto(who, 'address-page-retake.jpg');
  const before = (await outbound(who.waId)).length;
  await read(who.waId, retake);
  const sent = (await outbound(who.waId)).slice(before);

  // Judged on its own, straight away: nothing to wait for, nothing to promote.
  assert.ok(sent.length >= 1, 'the retake was held as if another page were coming');
  assert.ok(!(await findUpload(who.waId, 'passport', retake))?.ocr?.heldAt);
  assert.ok((await findConversation(who.waId))?.documents?.passport?.documentId?.equals(retake));
});

await check('two photos through the webhook path: one note, and only when reading is slow', async () => {
  const { waId } = await seed({ currentStep: 'passport_upload', documents: passportAsked() });
  const since = Date.now();

  const first = await inbound(waId, { type: 'image', mediaId: 'BURST-1', mimeType: 'image/jpeg' });
  const second = await inbound(waId, { type: 'image', mediaId: 'BURST-2', mimeType: 'image/jpeg' });
  assert.deepEqual([...first, ...second], [], 'a photo was answered before it had been read');
  assert.equal((await findConversation(waId))?.documents?.passport?.status, 'ocr_queued');

  // Still not read when each photo's note falls due.
  await noteSlowDocument({ waId, docType: 'passport', since });
  await noteSlowDocument({ waId, docType: 'passport', since });
  const notes = await outbound(waId);
  assert.equal(notes.length, 1, `expected one note:\n${leads(notes)}`);
  assert.ok(says(notes, copy.CHECKING_DOCUMENT), leads(notes));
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
