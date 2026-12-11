/**
 * Lines that only point people elsewhere (`whatsapp/redirect.ts`), against an
 * in-memory MongoDB and a stubbed WhatsApp API and CRM.
 *
 * Anyone writing to +91 99679 26889 or +91 89257 26036 gets "For more details,
 * please contact +91 98844 47455.", from that line, once per day (IST), and
 * nothing else: no candidate conversation, no read receipt. Suppressed
 * numbers, staff and Sourcing Hub contacts get nothing.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongo = await MongoMemoryServer.create();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'line_redirect_test';
process.env.REDIS_URL = '';
process.env.RESUME_ATS_DB = '';
process.env.ROLE = 'all';
process.env.SHADOW_MODE = 'false';
process.env.MOCK_WHATSAPP_MEDIA = 'true';
process.env.CRM_API_URL = 'https://crm.example.com';
process.env.CRM_API_KEY = 'service-key';
process.env.WHATSAPP_ATTENDANCE_PHONE_NUMBER_ID = '1344483985421841';
process.env.WHATSAPP_AGENT_HANDOFF_PHONE_NUMBER_ID = '1344483985421841';
// The defaults are what the user asked for; test those, not a local override.
delete process.env.WHATSAPP_REDIRECT_LINES;
delete process.env.WHATSAPP_REDIRECT_MESSAGE;

const { config } = await import('./config.js');
const { connectDb, closeDb } = await import('./db/client.js');
const { ensureIndexes } = await import('./db/models.js');
const { queue } = await import('./queue/index.js');
const { buildServer } = await import('./server.js');
const { refreshBotSuppressionNumbers } = await import('./crm/suppression.js');
const { isRedirectLine, istDay, processLineRedirect, redirectReplies } = await import('./whatsapp/redirect.js');

const MESSAGE = 'For more details, please contact +91 98844 47455.';
/** Meta ids are only known once the numbers are connected; the display number is what matches. */
const ATBA = { id: '700000000000001', shown: '919967926889' };
const RAMYA = { id: '700000000000002', shown: '918925726036' };
const MAIN = { id: '1019431231253336', shown: '916381748354' };

const CANDIDATE = '919000000009';
const STAFF = '919811100000';
const AGENT = '919876543210';
const CLIENT = '919555555555';
const SUPPRESSED = '919811122233';

let suppressed = ['9811122233'];
/** Every Graph call: sends and read receipts. */
const graph: Array<{ url: string; body: any }> = [];
let refuseNext = false;

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  if (url === 'https://crm.example.com/whatsapp/reply-policy') {
    const { phone } = JSON.parse(String(init?.body)) as { phone: string };
    if (phone === STAFF) return Response.json({ should_reply: false, action: 'ignore', reason: 'internal_user_number' });
    if (phone === AGENT || phone === CLIENT) {
      return Response.json({
        should_reply: false,
        action: 'ignore',
        reason: 'sourcing_contact_number',
        sourcing_type: phone === AGENT ? 'agent' : 'client',
      });
    }
    return Response.json({ should_reply: true, action: 'continue', reason: 'external_number' });
  }
  if (url === 'https://crm.example.com/bot-suppression-directory') return Response.json({ numbers: suppressed });
  // The CRM's inbox reads no number here; copying to it has its own test (`inbox-relay-test.ts`).
  if (url === 'https://crm.example.com/whatsapp/inbox-lines') return Response.json({ phone_number_ids: [], waba_ids: [] });
  if (url.startsWith('https://crm.example.com/')) return Response.json({});
  const body = JSON.parse(String(init?.body ?? '{}'));
  if (refuseNext) {
    refuseNext = false;
    return Response.json({ error: { message: 'refused', code: 131000 } }, { status: 400 });
  }
  graph.push({ url, body });
  return Response.json({ messages: [{ id: `wamid.OUT${graph.length}` }], success: true });
}) as typeof fetch;

const textsTo = (waId: string) =>
  graph.filter((g) => g.body.to === waId && g.body.type === 'text').map((g) => g.body.text.body as string);

await connectDb();
await ensureIndexes();

const redirectJobs: Array<Record<string, unknown>> = [];
const inboundJobs: unknown[] = [];
const otherJobs: unknown[] = [];
queue.register('line_redirect', async (payload) => void redirectJobs.push(payload));
queue.register('inbound_message', async (payload) => void inboundJobs.push(payload));
queue.register('agent_resume', async (payload) => void otherJobs.push(payload));
queue.register('agent_handoff', async (payload) => void otherJobs.push(payload));
await queue.start();
const app = await buildServer();

async function deliver(waId: string, message: Record<string, unknown>, line: { id: string; shown: string }) {
  const raw = Buffer.from(
    JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'WABA',
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: line.shown, phone_number_id: line.id },
            contacts: [{ wa_id: waId, profile: { name: 'Someone' } }],
            messages: [{ from: waId, timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
          },
        }],
      }],
    }),
  );
  const signature = 'sha256=' + crypto.createHmac('sha256', config.WHATSAPP_APP_SECRET).update(raw).digest('hex');
  const res = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature },
    payload: raw,
  });
  return res.statusCode;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
const text = (id: string, body = 'hi') => ({ id, type: 'text', text: { body } });

let passed = 0;
async function check(name: string, run: () => Promise<void> | void) {
  graph.length = 0;
  redirectJobs.length = 0;
  inboundJobs.length = 0;
  otherJobs.length = 0;
  await run();
  passed++;
  console.log(`  \x1b[32mok\x1b[0m  ${name}`);
}

console.log('\n\x1b[1mRedirect lines: +91 99679 26889 and +91 89257 26036\x1b[0m');

await check('both numbers are redirect lines by default, matched by the number people see', () => {
  assert.equal(config.WHATSAPP_REDIRECT_MESSAGE, MESSAGE);
  assert.equal(isRedirectLine({ phoneNumberId: ATBA.id, displayPhoneNumber: ATBA.shown }), true);
  assert.equal(isRedirectLine({ phoneNumberId: RAMYA.id, displayPhoneNumber: RAMYA.shown }), true);
  assert.equal(isRedirectLine({ displayPhoneNumber: '+91 99679 26889' }), true);
  assert.equal(isRedirectLine({ phoneNumberId: MAIN.id, displayPhoneNumber: MAIN.shown }), false);
  assert.equal(isRedirectLine({ phoneNumberId: '558448830676126', displayPhoneNumber: '919884447455' }), false);
  assert.equal(isRedirectLine({}), false);
});

await check('a line can also be named by its Meta id, and an empty setting turns it off', () => {
  const saved = config.WHATSAPP_REDIRECT_LINES;
  try {
    (config as { WHATSAPP_REDIRECT_LINES: string }).WHATSAPP_REDIRECT_LINES = ` ${ATBA.id} ,`;
    assert.equal(isRedirectLine({ phoneNumberId: ATBA.id }), true);
    assert.equal(isRedirectLine({ phoneNumberId: RAMYA.id, displayPhoneNumber: RAMYA.shown }), false);
    (config as { WHATSAPP_REDIRECT_LINES: string }).WHATSAPP_REDIRECT_LINES = '';
    assert.equal(isRedirectLine({ phoneNumberId: ATBA.id, displayPhoneNumber: ATBA.shown }), false);
  } finally {
    (config as { WHATSAPP_REDIRECT_LINES: string }).WHATSAPP_REDIRECT_LINES = saved;
  }
});

console.log('\n\x1b[1m  at the webhook\x1b[0m');

await check('a message to either line is queued for the redirect, once, and nothing else runs', async () => {
  assert.equal(await deliver(CANDIDATE, text('wamid.R1'), ATBA), 200);
  assert.equal(await deliver(CANDIDATE, text('wamid.R1'), ATBA), 200); // Meta redelivers
  assert.equal(await deliver(CANDIDATE, text('wamid.R2'), RAMYA), 200);
  await settle();
  assert.deepEqual(redirectJobs, [
    { waId: CANDIDATE, wamid: 'wamid.R1', phoneNumberId: ATBA.id },
    { waId: CANDIDATE, wamid: 'wamid.R2', phoneNumberId: RAMYA.id },
  ]);
  assert.equal(inboundJobs.length, 0, 'a redirect line started the candidate conversation');
  assert.deepEqual(graph, [], 'no read receipt and no other message from the webhook');
});

await check('a CV sent to a redirect line gets the redirect, not the candidate flow', async () => {
  await deliver(
    CANDIDATE,
    { id: 'wamid.R3', type: 'document', document: { id: 'MEDIA-1', mime_type: 'application/pdf', filename: 'cv.pdf' } },
    RAMYA,
  );
  await settle();
  assert.equal(redirectJobs.length, 1);
  assert.equal(inboundJobs.length, 0);
});

await check('staff, agents, Sourcing Hub clients and suppressed numbers get nothing there', async () => {
  await refreshBotSuppressionNumbers();
  await deliver(STAFF, text('wamid.S1'), ATBA);
  await deliver(AGENT, text('wamid.S2'), ATBA);
  await deliver(CLIENT, text('wamid.S3'), RAMYA);
  await deliver(SUPPRESSED, text('wamid.S4'), RAMYA);
  await settle();
  assert.equal(redirectJobs.length + inboundJobs.length + otherJobs.length, 0);
  assert.deepEqual(graph, []);
});

await check('the other lines are untouched: the same person on the main line reaches the bot', async () => {
  await deliver(CANDIDATE, text('wamid.M1'), MAIN);
  await settle();
  assert.equal(redirectJobs.length, 0);
  assert.equal(inboundJobs.length, 1);
});

console.log('\n\x1b[1m  the reply: once per sender, per line, per day\x1b[0m');

let n = 0;
const DEC6_NOON = new Date('2026-12-06T06:30:00Z'); // 12:00 IST
const reply = (waId: string, line = ATBA.id, now = DEC6_NOON) =>
  processLineRedirect({ waId, wamid: `wamid.IN${++n}`, phoneNumberId: line }, now);

await check('the first message gets the reply, from the line they wrote to; the rest of the day nothing', async () => {
  const who = '919100000001';
  await reply(who);
  await reply(who);
  await reply(who, ATBA.id, new Date('2026-12-06T18:29:00Z')); // 23:59 IST, still the same day
  assert.deepEqual(textsTo(who), [MESSAGE]);
  assert.ok(graph[0]!.url.endsWith(`/${ATBA.id}/messages`));
});

await check('the next day (in India) they get it again', async () => {
  const who = '919100000002';
  await reply(who, ATBA.id, new Date('2026-12-06T18:29:00Z')); // 6 Dec, 23:59 IST
  await reply(who, ATBA.id, new Date('2026-12-06T18:31:00Z')); // 7 Dec, 00:01 IST
  await reply(who, ATBA.id, new Date('2026-12-07T10:00:00Z')); // 7 Dec, afternoon
  assert.deepEqual(textsTo(who), [MESSAGE, MESSAGE]);
  assert.equal(istDay(new Date('2026-12-06T18:31:00Z')), '2026-12-07');
});

await check('each line answers on its own: writing to both numbers gets one reply from each', async () => {
  const who = '919100000003';
  await reply(who, ATBA.id);
  await reply(who, RAMYA.id);
  await reply(who, RAMYA.id);
  assert.deepEqual(textsTo(who), [MESSAGE, MESSAGE]);
  assert.deepEqual(graph.map((g) => g.url.split('/').at(-2)), [ATBA.id, RAMYA.id]);
});

await check('a burst of messages handled at the same moment sends it once', async () => {
  const who = '919100000004';
  await Promise.all(Array.from({ length: 10 }, () => reply(who)));
  assert.equal(textsTo(who).length, 1);
});

await check('the same job run twice (a queue retry) sends it once', async () => {
  const who = '919100000005';
  const job = { waId: who, wamid: 'wamid.RETRY', phoneNumberId: ATBA.id };
  await processLineRedirect(job, DEC6_NOON);
  await processLineRedirect(job, DEC6_NOON);
  assert.equal(textsTo(who).length, 1);
});

await check('WhatsApp refusing the send gives the day back: their next message tries again', async () => {
  const who = '919100000006';
  refuseNext = true;
  await reply(who);
  assert.equal(textsTo(who).length, 0);
  await reply(who);
  await reply(who);
  assert.deepEqual(textsTo(who), [MESSAGE]);
});

await check('a number suppressed while the job waited gets nothing and uses up nothing', async () => {
  const who = '919100000007';
  suppressed = ['9100000007'];
  await refreshBotSuppressionNumbers();
  try {
    await reply(who);
    assert.equal(textsTo(who).length, 0);
    assert.equal(await redirectReplies().countDocuments({ waId: who }), 0);
  } finally {
    suppressed = ['9811122233'];
    await refreshBotSuppressionNumbers();
  }
});

await check('shadow mode sends nothing and takes no lock', async () => {
  const who = '919100000008';
  (config as { SHADOW_MODE: boolean }).SHADOW_MODE = true;
  try {
    await reply(who);
  } finally {
    (config as { SHADOW_MODE: boolean }).SHADOW_MODE = false;
  }
  assert.equal(textsTo(who).length, 0);
  assert.equal(await redirectReplies().countDocuments({ waId: who }), 0);
  await reply(who);
  assert.equal(textsTo(who).length, 1);
});

await check('lock rows expire on their own two days later', async () => {
  const row = await redirectReplies().findOne({ waId: '919100000001' });
  assert.ok(row);
  assert.equal(row.expiresAt.getTime() - row.at.getTime(), 2 * 24 * 60 * 60 * 1000);
  const indexes = await redirectReplies().indexes();
  assert.ok(indexes.some((i) => i.name === 'expiresAt_ttl' && i.expireAfterSeconds === 0));
});

console.log(`\n${passed} passed\n`);
await app.close();
await closeDb();
await mongo.stop();
process.exit(0);
