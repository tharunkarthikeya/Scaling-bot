/**
 * What the CRM's inbox is told the bot sent before it got a copy of every send
 * (`crm/inbox-history.ts`, `GET /api/inbox-history`). Offline: an in-memory
 * Mongo, and nothing reaches Meta or the CRM.
 */
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongo = await MongoMemoryServer.create();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'inbox_history_test';
process.env.REDIS_URL = '';
process.env.RESUME_ATS_DB = '';
process.env.ROLE = 'all';
process.env.SHADOW_MODE = 'true';
process.env.MOCK_WHATSAPP_MEDIA = 'true';
process.env.CRM_API_URL = 'https://crm.example.com';
process.env.CRM_API_KEY = 'service-key';
process.env.ADMIN_API_KEY = 'the-crm-reads-with-this-key';
process.env.WHATSAPP_AGENT_PHONE_NUMBER_ID = '558448830676126';
process.env.WHATSAPP_AGENT_JOB_ORDER_TEMPLATE = 'agent_job_order_brief';
process.env.WHATSAPP_AGENT_JOB_ORDER_TEMPLATE_LANG = 'en';

/** Anything the bot tried to send anywhere. Reading the history must send nothing. */
const sent: string[] = [];
globalThis.fetch = (async (input: string | URL) => {
  sent.push(String(input));
  return new Response('{}', { status: 404 });
}) as typeof fetch;

const { connectDb, closeDb } = await import('./db/client.js');
const { ensureIndexes, messages } = await import('./db/models.js');
const { agentNotices } = await import('./agents/store.js');
const { buildServer } = await import('./server.js');

await connectDb();
await ensureIndexes();
const app = await buildServer();

const KEY = { 'x-api-key': 'the-crm-reads-with-this-key' };
const CANDIDATE = '919876543210';
const AGENT = '919811111111';
const at = (minute: number) => new Date(Date.UTC(2026, 11, 10, 9, minute));
const ms = (minute: number) => String(at(minute).getTime());

await messages().insertMany([
  {
    waId: CANDIDATE,
    startedAt: at(0),
    lastAt: at(5),
    endedAt: at(30),
    turnCount: 6,
    turns: [
      { waId: CANDIDATE, direction: 'inbound', wamid: 'wamid.IN1', type: 'text', text: 'Is the Dubai job open?', at: at(0) },
      { waId: CANDIDATE, direction: 'outbound', wamid: 'wamid.OUT1', type: 'text', text: 'Which country?', step: 'country', at: at(1) },
      // A voice note's words, kept as a turn of their own: no id.
      { waId: CANDIDATE, direction: 'inbound', type: 'text', text: '[voice note] UAE', at: at(2) },
      // Refused outside the 24-hour window: it never went.
      { waId: CANDIDATE, direction: 'outbound', type: 'text', text: 'Are you there?', error: 'outside_24h_window', at: at(3) },
      // Shadow mode: never sent either.
      { waId: CANDIDATE, direction: 'outbound', wamid: 'wamid.SHADOW', type: 'text', text: 'Shadowed', shadowed: true, at: at(4) },
      { waId: CANDIDATE, direction: 'inbound', wamid: 'wamid.IN2', type: 'image', at: at(5) },
    ],
  },
  {
    waId: CANDIDATE,
    startedAt: at(40),
    lastAt: at(41),
    turnCount: 1,
    turns: [{ waId: CANDIDATE, direction: 'outbound', wamid: 'wamid.OUT2', type: 'text', text: 'Thanks, we got your passport.', at: at(41) }],
  },
]);

const MESSAGE = { template: 'agent_job_order_brief', parameters: ['Imran', 'UAE', 'Electrician'], image: 'https://example.com/poster.jpg' };
await agentNotices().insertMany([
  // Sent, then repeated after Meta refused the first: the id and time are the repeat's.
  { waId: AGENT, jobOrderId: 'ORD-1', wamid: 'wamid.JOB1-AGAIN', lineId: '558448830676126', sentAt: at(10), lastSentAt: at(20), resends: 1, details: {} as never, message: MESSAGE },
  // From before 2026-11-28: the message itself was not kept.
  { waId: AGENT, jobOrderId: 'ORD-0', wamid: 'wamid.JOB0', lineId: '558448830676126', sentAt: at(5), details: {} as never },
  // Never reached WhatsApp.
  { waId: AGENT, jobOrderId: 'ORD-2', sentAt: at(30), details: {} as never, message: MESSAGE },
]);

let passed = 0;
async function check(name: string, run: () => Promise<void>) {
  await run();
  passed++;
  console.log(`  \x1b[32mok\x1b[0m  ${name}`);
}

console.log('\n\x1b[1mThe bot\'s earlier messages, for the CRM inbox\x1b[0m');

await check('only the CRM, with the key, may read it', async () => {
  for (const url of ['/api/inbox-history', `/api/inbox-history/${CANDIDATE}`]) {
    const res = await app.inject({ method: 'GET', url });
    assert.equal(res.statusCode, 401, url);
  }
});

await check('the numbers the bot sends from include the agent line', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/inbox-history', headers: KEY });
  assert.equal(res.statusCode, 200);
  assert.ok(res.json().lines.includes('558448830676126'), JSON.stringify(res.json()));
});

await check('a conversation gives what reached WhatsApp, in order, and none of what the person wrote', async () => {
  const res = await app.inject({ method: 'GET', url: `/api/inbox-history/${CANDIDATE}`, headers: KEY });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().messages, [
    { direction: 'in', id: 'wamid.IN1', timestamp: ms(0) },
    { direction: 'out', id: 'wamid.OUT1', to: CANDIDATE, timestamp: ms(1), type: 'text', text: { body: 'Which country?' } },
    { direction: 'in', id: 'wamid.IN2', timestamp: ms(5) },
    { direction: 'out', id: 'wamid.OUT2', to: CANDIDATE, timestamp: ms(41), type: 'text', text: { body: 'Thanks, we got your passport.' } },
  ]);
});

await check('a job order reads as it was sent, from the line it left, at its newest send', async () => {
  const res = await app.inject({ method: 'GET', url: `/api/inbox-history/${AGENT}`, headers: KEY });
  assert.deepEqual(res.json().messages, [
    {
      direction: 'out',
      id: 'wamid.JOB1-AGAIN',
      to: AGENT,
      timestamp: ms(20),
      line: '558448830676126',
      type: 'template',
      template: {
        name: 'agent_job_order_brief',
        language: { code: 'en' },
        components: [
          { type: 'header', parameters: [{ type: 'image', image: { link: 'https://example.com/poster.jpg' } }] },
          { type: 'body', parameters: [{ type: 'text', text: 'Imran' }, { type: 'text', text: 'UAE' }, { type: 'text', text: 'Electrician' }] },
        ],
      },
    },
  ]);
});

await check('someone the bot never spoke to has nothing, and a number must be digits', async () => {
  const none = await app.inject({ method: 'GET', url: '/api/inbox-history/919000000001', headers: KEY });
  assert.deepEqual(none.json().messages, []);
  const bad = await app.inject({ method: 'GET', url: '/api/inbox-history/not-a-number', headers: KEY });
  assert.equal(bad.statusCode, 400);
});

await check('reading it sends nothing to anyone', async () => {
  assert.deepEqual(sent, []);
});

console.log(`\n${passed} passed\n`);
await app.close();
await closeDb();
await mongo.stop();
process.exit(0);
