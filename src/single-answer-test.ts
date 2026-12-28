/**
 * A WhatsApp question accepts its first option and makes every later tap on
 * that same message inert, even though WhatsApp leaves old buttons visible.
 */
import assert from 'node:assert/strict';
import { createTestMongo } from './testing/mongo.js';

const mongo = await createTestMongo();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'single_answer_test';
process.env.REDIS_URL = '';
process.env.RESUME_ATS_DB = '';
process.env.ROLE = 'all';
process.env.SHADOW_MODE = 'true';
process.env.CRM_API_URL = '';
process.env.CRM_API_KEY = '';

const { connectDb, closeDb } = await import('./db/client.js');
const {
  appendTurn,
  candidates,
  ensureIndexes,
  findConversation,
  turnsFor,
} = await import('./db/models.js');
const { getOrCreateCandidate, handleInboundMessage } = await import(
  './conversation/engine.js'
);

await connectDb();
await ensureIndexes();

const waId = '919700000002';
const { candidate } = await getOrCreateCandidate({
  waId,
  phone: waId,
  profileName: 'Single Answer Candidate',
});
const now = new Date();

await candidates().updateOne(
  { _id: candidate._id },
  {
    $set: {
      enquiry: 'apply',
      stage: 'CV_PENDING',
      status: 'registration_started',
      language: 'en',
      languageChosen: true,
      consent: { given: true, at: now, source: 'whatsapp_chat' },
      currentStep: 'country_strictness',
      lastInboundAt: now,
      profile: { lookingForOverseasJob: true, countryPreference: 'singapore' },
      updatedAt: now,
    },
  },
);

const questionWamid = 'wamid.country-strictness';
await appendTurn({
  waId,
  direction: 'outbound',
  wamid: questionWamid,
  type: 'interactive',
  text: 'Is this your strict preference?',
  step: 'country_strictness',
  at: now,
});

const firstWamid = 'wamid.first-answer';
await appendTurn({
  waId,
  direction: 'inbound',
  wamid: firstWamid,
  type: 'interactive',
  text: 'Any suitable country',
  replyId: 'any',
  contextWamid: questionWamid,
  at: new Date(now.getTime() + 1),
});
await handleInboundMessage({ waId, wamid: firstWamid });

const afterFirst = await findConversation(waId);
assert.equal(afterFirst?.profile.countryStrictness, 'any');
assert.notEqual(afterFirst?.currentStep, 'country_strictness');

const outboundAfterFirst = (await turnsFor(waId)).filter(
  (turn) => turn.direction === 'outbound',
).length;

const secondWamid = 'wamid.second-answer';
await appendTurn({
  waId,
  direction: 'inbound',
  wamid: secondWamid,
  type: 'interactive',
  text: 'Only these countries',
  replyId: 'strict',
  contextWamid: questionWamid,
  at: new Date(now.getTime() + 2),
});
await handleInboundMessage({ waId, wamid: secondWamid });

const afterSecond = await findConversation(waId);
const outboundAfterSecond = (await turnsFor(waId)).filter(
  (turn) => turn.direction === 'outbound',
).length;

assert.equal(afterSecond?.profile.countryStrictness, 'any', 'the second option replaced the first');
assert.equal(
  afterSecond?.currentStep,
  afterFirst?.currentStep,
  'the second option advanced or changed the open question',
);
assert.equal(
  outboundAfterSecond,
  outboundAfterFirst,
  'the second option caused another bot message',
);

// Moving between agency numbers keeps one candidate and one set of answers,
// but the first message in the new chat must not be consumed by the question
// that was open in the old chat. The new line becomes the sending identity and
// asks that question there.
const switchingWaId = '919700000003';
const { candidate: switching } = await getOrCreateCandidate({
  waId: switchingWaId,
  phone: switchingWaId,
  profileName: 'Line Switch Candidate',
  phoneNumberId: 'MAIN-LINE',
});

await candidates().updateOne(
  { _id: switching._id },
  {
    $set: {
      enquiry: 'apply',
      stage: 'CV_PENDING',
      status: 'registration_started',
      language: 'en',
      languageChosen: true,
      consent: { given: true, at: now, source: 'whatsapp_chat' },
      currentStep: 'full_name',
      lastInboundAt: now,
      updatedAt: now,
    },
  },
);

// The CRM shows which number they wrote to, so the number follows the line, and
// an old line's number is never left on a new one.
const lineOf = async () => {
  const saved = await candidates().findOne({ waId: switchingWaId });
  return [saved?.phoneNumberId, saved?.linePhone];
};
const arrive = (phoneNumberId: string, displayPhoneNumber?: string) =>
  getOrCreateCandidate({ waId: switchingWaId, phone: switchingWaId, phoneNumberId, displayPhoneNumber });
await arrive('MAIN-LINE', '910000000001');
assert.deepEqual(await lineOf(), ['MAIN-LINE', '910000000001']);
await arrive('MAIN-LINE');
assert.deepEqual(await lineOf(), ['MAIN-LINE', '910000000001']);
await arrive('OTHER-LINE');
assert.deepEqual(await lineOf(), ['OTHER-LINE', undefined]);
await arrive('MAIN-LINE');

const switchWamid = 'wamid.line-switch';
await appendTurn({
  waId: switchingWaId,
  direction: 'inbound',
  wamid: switchWamid,
  type: 'text',
  text: 'hi',
  at: new Date(now.getTime() + 3),
});
await handleInboundMessage({
  waId: switchingWaId,
  wamid: switchWamid,
  phoneNumberId: 'SECOND-LINE',
});

const afterSwitch = await findConversation(switchingWaId);
assert.equal(afterSwitch?.phoneNumberId, 'SECOND-LINE', 'reply stayed on the previous bot line');
assert.equal(afterSwitch?.currentStep, 'full_name', 'the unfinished question was not preserved');
assert.ok(!afterSwitch?.profile?.fullName, 'the first word on the new line was taken as a name');

const switchTurns = await turnsFor(switchingWaId);
const switchReply = switchTurns.filter((turn) => turn.direction === 'outbound').at(-1);
assert.equal(switchReply?.step, 'full_name');
assert.match(switchReply?.text ?? '', /^Welcome back/);
assert.match(switchReply?.text ?? '', /full name/, 'the question was not asked on the new line');
assert.doesNotMatch(switchReply?.text ?? '', /Sorry, I could not use that as an answer/);

await closeDb();
await mongo.stop();

console.log(
  '\n\x1b[32mok\x1b[0m  one question accepts one option; changing bot line asks it again there\n',
);
