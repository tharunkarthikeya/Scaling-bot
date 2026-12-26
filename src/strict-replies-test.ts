/**
 * Valid answers are recorded, and the bot does not ramble.
 *
 * Two complaints from the field (2026-12-12):
 *
 *   1. A candidate typed a perfectly good answer to a button question — "ya
 *      passport irukku", "only these countries" — and was told "That does not
 *      answer this question". The interpreter had read it correctly and handed
 *      it back as a free-text value, which a button question cannot record.
 *
 *   2. The bot "blabbered": model-written sentences in reply to thanks, small
 *      talk and questions it had no approved answer for.
 *
 * The model is a stub whose answer each check scripts per tool, so this suite
 * runs offline and asserts which model calls were (and were not) made.
 *
 *   npm run test:strict-replies
 */

import assert from 'node:assert/strict';
import { createTestMongo } from './testing/mongo.js';
import type { ObjectId } from 'mongodb';

process.env.REDIS_URL = '';

const mongo = await createTestMongo();

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'adira_strict_replies';
process.env.RESUME_ATS_DB = '';
process.env.ROLE = 'all';
process.env.SHADOW_MODE = 'true';
process.env.MOCK_WHATSAPP_MEDIA = 'true';
process.env.CRM_API_URL = '';
process.env.CRM_API_KEY = '';
process.env.OPENAI_API_KEY = 'sk-test';
process.env.LOG_LEVEL = process.env.STRICT_TEST_LOG_LEVEL ?? 'error';

const { connectDb, closeDb } = await import('./db/client.js');
const { appendTurn, candidates, ensureIndexes, findConversation, turnsFor } = await import(
  './db/models.js'
);
const { getOrCreateCandidate, handleInboundMessage } = await import('./conversation/engine.js');
const { setModelClientForTests } = await import('./conversation/model.js');
const { optionNamedBy } = await import('./conversation/interpret.js');
const { tooLong } = await import('./conversation/respond.js');
const { FAQ, violatesGuardrails } = await import('./conversation/faq.js');
const { questionsForOccupation } = await import('./conversation/tradeQuestions.js');
const { TUNABLES } = await import('./conversation/rules.js');
const { stepById } = await import('./conversation/flow.js');
const copy = await import('./conversation/copy.js');

await connectDb();
await ensureIndexes();

/* ------------------------------------------------------------------ */
/* The model, scripted per tool                                        */
/* ------------------------------------------------------------------ */

let scripted: Record<string, Record<string, unknown>> = {};
let modelCalls: string[] = [];

function script(plan: Record<string, Record<string, unknown>>): void {
  scripted = plan;
  modelCalls = [];
}

setModelClientForTests({
  chat: {
    completions: {
      create: async (req: { tools?: Array<{ function: { name: string } }> }) => {
        const name = req.tools?.[0]?.function.name ?? 'translate';
        modelCalls.push(name);
        if (!req.tools) {
          return { choices: [{ message: { content: '' } }] };
        }
        const args = scripted[name] ?? { kind: 'no_answer', classification: 'unclear' };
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
  try {
    await fn();
    passed++;
    console.log(`  \x1b[32mok\x1b[0m  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  \x1b[31mFAIL\x1b[0m ${name}`);
    console.log(
      `       ${err instanceof Error ? err.message.split('\n').slice(0, 8).join('\n       ') : String(err)}`,
    );
  }
}

let serial = 0;
const nextWaId = () => `91900040${String(++serial).padStart(4, '0')}`;

async function outbound(waId: string): Promise<string[]> {
  return (await turnsFor(waId)).filter((t) => t.direction === 'outbound').map((t) => t.text ?? '');
}

async function say(waId: string, text: string): Promise<string[]> {
  const before = (await outbound(waId)).length;
  const wamid = `wamid.strict${++serial}`;
  await appendTurn({ waId, direction: 'inbound', wamid, at: new Date(), type: 'text', text } as never);
  await handleInboundMessage({ waId, wamid, phoneNumberId: 'LINE-A' });
  return (await outbound(waId)).slice(before);
}

async function seed(currentStep: string, profile: Record<string, unknown>): Promise<{ waId: string; _id: ObjectId }> {
  const waId = nextWaId();
  const { candidate } = await getOrCreateCandidate({ waId, phone: waId, phoneNumberId: 'LINE-A' });
  const now = new Date();
  await candidates().updateOne(
    { _id: candidate._id },
    {
      $set: {
        enquiry: 'apply',
        status: 'registration_started',
        stage: 'CV_PENDING',
        language: 'en',
        languageChosen: true,
        consent: { given: true, at: now, source: 'whatsapp_chat' },
        welcomeTriggeredAt: now,
        lastInboundAt: now,
        currentStep,
        profile: { lookingForOverseasJob: true, ...profile },
        updatedAt: now,
      },
    },
  );
  return { waId, _id: candidate._id! };
}

const joined = (sent: string[]) => sent.join('\n---\n');
const has = (sent: string[], line: { en: string }) => sent.some((s) => s.includes(line.en));

function assertNotRejected(sent: string[]): void {
  assert.ok(!has(sent, copy.ANSWER_NOT_RIGHT), `told "that does not answer":\n${joined(sent)}`);
  assert.ok(!has(sent, copy.UNCLEAR), `told "could not use that":\n${joined(sent)}`);
}

/* ------------------------------------------------------------------ */
/* 1. Typed answers at button questions                                */
/* ------------------------------------------------------------------ */

console.log('\ntyped answers at button questions');

await check('a value that names an option is that option', () => {
  const strictness = stepById('country_strictness')!;
  const passport = stepById('passport_status')!;

  assert.equal(optionNamedBy('Only these countries', strictness.choices!), 'strict');
  assert.equal(optionNamedBy('only these countries!', strictness.choices!), 'strict');
  assert.equal(optionNamedBy('ஏதேனும் நாடு', strictness.choices!), 'any');

  for (const yes of ['yes', 'Ya', 'yeah', 'haan ji', 'aama', 'avunu', 'athe', 'ஆம்']) {
    assert.equal(optionNamedBy(yes, passport.choices!), 'yes', `"${yes}" was not yes`);
  }
  for (const no of ['no', 'illa', 'ledu', 'nahi', 'కాదు']) {
    assert.equal(optionNamedBy(no, passport.choices!), 'no', `"${no}" was not no`);
  }
  assert.equal(optionNamedBy('Expired', passport.choices!), 'expired');

  // Looser readings are left alone for the step to judge.
  assert.equal(optionNamedBy('yes but it expired', passport.choices!), undefined);
  assert.equal(optionNamedBy('Singapore', strictness.choices!), undefined);
  assert.equal(optionNamedBy('yes', strictness.choices!), undefined, 'yes matched a step with no yes');
});

await check('"only these countries" typed at the strictness question is recorded', async () => {
  script({ interpret: { classification: 'value', value: 'Only these countries' } });
  const { waId } = await seed('country_strictness', { countryPreference: 'singapore' });

  const sent = await say(waId, 'only these countries please');

  assertNotRejected(sent);
  const after = await findConversation(waId);
  assert.equal(after?.profile.countryStrictness, 'strict');
  assert.notEqual(after?.currentStep, 'country_strictness', 'the question was asked again');
});

await check('"ya passport irukku" read as the value "yes" records a passport', async () => {
  script({ interpret: { classification: 'value', value: 'yes' } });
  const { waId } = await seed('passport_status', {});

  const sent = await say(waId, 'ya passport irukku');

  assertNotRejected(sent);
  const after = await findConversation(waId);
  assert.equal(after?.profile.passportStatus, 'yes');
});

await check('a bare Telugu or Malayalam yes is resolved without the model', async () => {
  for (const text of ['avunu', 'അതെ']) {
    script({});
    const { waId } = await seed('passport_status', {});
    const sent = await say(waId, text);
    assertNotRejected(sent);
    assert.equal((await findConversation(waId))?.profile.passportStatus, 'yes', text);
    assert.ok(!modelCalls.includes('interpret'), `"${text}" needed the model`);
  }
});

/* ------------------------------------------------------------------ */
/* 2. No rambling                                                      */
/* ------------------------------------------------------------------ */

console.log('\nno rambling');

await check('strict replies and no generated trade questions are on', () => {
  assert.equal(TUNABLES.strictReplies, true);
  assert.equal(TUNABLES.generatedTradeQuestions, false);
});

await check('thanks get no reply, and small talk the fixed re-ask: never a model-written one', async () => {
  script({
    interpret: { classification: 'unclear' },
    respond: { kind: 'answered', text: 'You are most welcome! We are always happy to help you.' },
  });
  const { waId } = await seed('full_name', {});

  const thanked = await say(waId, 'thank you so much bro');
  assert.deepEqual(thanked, [], `thanks were answered:\n${joined(thanked)}`);
  assert.equal(modelCalls.length, 0, 'the model was asked what "thank you" means');

  const sent = await say(waId, 'today is very hot here bro');
  assert.ok(!modelCalls.includes('respond'), `a reply was written: ${modelCalls.join(', ')}`);
  assert.ok(!joined(sent).includes('most welcome'), joined(sent));
  assert.ok(has(sent, copy.UNCLEAR), `expected the fixed re-ask:\n${joined(sent)}`);
});

await check('a question with no approved answer gets the fixed line, not an invented one', async () => {
  script({
    interpret: { classification: 'unrelated' },
    pick: { kind: 'no_answer' },
    respond: { kind: 'answered', text: 'Dubai is a great place with many opportunities for you.' },
  });
  const { waId } = await seed('full_name', {});

  const sent = await say(waId, 'how is the weather in dubai');

  assert.ok(modelCalls.includes('pick'), 'the approved list was not consulted');
  assert.ok(!modelCalls.includes('respond'), 'fell back to a model-written reply');
  assert.ok(!modelCalls.includes('answer'), 'the free-writing FAQ path ran in strict mode');
  assert.ok(has(sent, copy.OUT_OF_SCOPE), joined(sent));
});

await check('an approved question gets the approved answer, word for word', async () => {
  script({ interpret: { classification: 'unrelated' }, pick: { kind: 'answered', used: 'fees' } });
  const { waId } = await seed('full_name', {});

  const sent = await say(waId, 'is there any fee for registration?');

  const fees = FAQ.find((e) => e.id === 'fees')!;
  assert.ok(joined(sent).includes(fees.answer), `approved text not sent:\n${joined(sent)}`);
  assertNotRejected(sent);
});

await check('"I will send it tonight" gets one short reply, and a paragraph is never sent', async () => {
  script({
    interpret: { classification: 'related' },
    respond: { kind: 'answered', text: 'That is fine, please send it when you can.' },
  });
  const { waId } = await seed('passport_status', {});
  let sent = await say(waId, 'passport is with my agent, I will tell you tonight');
  assert.ok(joined(sent).includes('That is fine, please send it when you can.'), joined(sent));

  const paragraph =
    'Thank you for letting us know about your passport. It is completely fine if your agent has it right now. ' +
    'Many candidates are in the same situation. Once you get it back, you can continue the registration. ' +
    'We are always here to help you with your overseas job search.';
  script({ interpret: { classification: 'related' }, respond: { kind: 'answered', text: paragraph } });
  const second = await seed('passport_status', {});
  sent = await say(second.waId, 'passport is with my agent');
  assert.ok(!joined(sent).includes('Many candidates'), `the paragraph was sent:\n${joined(sent)}`);
});

await check('the length guard passes one sentence and stops a ramble', () => {
  assert.equal(tooLong('FCAW is flux-cored arc welding.'), undefined);
  assert.equal(tooLong('Please send it. The expiry date is on the first page.'), undefined);
  assert.equal(tooLong('FCAW பற்றி: இது ஃப்ளக்ஸ்-கோர்டு ஆர்க் வெல்டிங்.'), undefined);
  assert.ok(tooLong('One. Two. Three.'));
  assert.ok(tooLong('Sure!\n\nHere is more.'));
  assert.ok(tooLong('x'.repeat(400)));
});

await check('every approved FAQ answer passes the guardrail, so strict mode can send it', () => {
  for (const entry of FAQ) {
    assert.equal(violatesGuardrails(entry.answer), undefined, `[${entry.id}] would never be sent`);
  }
});

await check('no model-written trade questions', async () => {
  script({ questions: { questions: [{ id: 'q1', prompt: 'Invented?' }] } });
  const questions = await questionsForOccupation({ occupation: 'tailor', language: 'en' } as never);
  assert.deepEqual(questions, []);
  assert.ok(!modelCalls.includes('questions'), 'the model was asked to write questions');
});

/* ------------------------------------------------------------------ */

await closeDb();
await mongo.stop();

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
