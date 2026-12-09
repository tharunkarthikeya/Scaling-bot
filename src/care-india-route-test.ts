/**
 * Care India Overseas webhooks at Adira's callback, against an in-memory MongoDB.
 *
 * Care India's WABA is subscribed to this bot's Meta app, so its deliveries
 * arrive here. Its changes must never reach Adira's flow; they are re-signed
 * and forwarded to its own backend, and a failed forward is a 503 before
 * Adira's part of the delivery is touched, so Meta's retry repeats nothing.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongo = await MongoMemoryServer.create();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'care_india_route_test';
process.env.REDIS_URL = '';
process.env.RESUME_ATS_DB = '';
process.env.ROLE = 'all';
process.env.SHADOW_MODE = 'true';
process.env.MOCK_WHATSAPP_MEDIA = 'true';
process.env.CRM_API_URL = '';
process.env.CRM_API_KEY = '';

const CARE_PHONE = '1444797648722784';
const CARE_WABA = '1131440442906018';
const ADIRA_PHONE = '1367245626464301';
const RECEIVER = 'https://care-india.example.com/webhook';
const SECRET = 'care-india-test-secret-0123456789abcdef';
process.env.CARE_INDIA_PHONE_NUMBER_IDS = CARE_PHONE;
process.env.CARE_INDIA_WABA_IDS = CARE_WABA;
process.env.CARE_INDIA_WEBHOOK_URL = RECEIVER;
process.env.CARE_INDIA_WEBHOOK_SECRET = SECRET;

const { config } = await import('./config.js');
const { connectDb, closeDb } = await import('./db/client.js');
const { ensureIndexes } = await import('./db/models.js');
const { queue } = await import('./queue/index.js');
const { buildServer } = await import('./server.js');
const { splitByBusiness, signForward, FORWARD_SIGNATURE_HEADER } = await import('./whatsapp/route.js');

/** What the Care India receiver was sent, as received. */
const forwards: Array<{ body: any; signature: string | null }> = [];
let receiver: 'ok' | 'error' | 'down' = 'ok';

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  if (String(input) === RECEIVER) {
    if (receiver === 'down') throw new TypeError('fetch failed');
    const raw = Buffer.from(init!.body as Uint8Array);
    const signature = new Headers(init!.headers).get(FORWARD_SIGNATURE_HEADER);
    forwards.push({ body: JSON.parse(raw.toString('utf8')), signature });
    assert.equal(signature, signForward(raw, SECRET), 'forward signature does not match its body');
    return receiver === 'ok' ? Response.json({ accepted: true }) : new Response('boom', { status: 500 });
  }
  return realFetch(input, init);
}) as typeof fetch;

await connectDb();
await ensureIndexes();

const inboundJobs: Array<{ wamid: string; phoneNumberId?: string }> = [];
queue.register('inbound_message', async (payload) => void inboundJobs.push(payload as never));
await queue.start();

const app = await buildServer();

function messageChange(line: string, wamid: string, from = '919000000001') {
  return {
    field: 'messages',
    value: {
      messaging_product: 'whatsapp',
      metadata: { display_phone_number: '910000000000', phone_number_id: line },
      contacts: [{ wa_id: from, profile: { name: 'Test' } }],
      messages: [{
        from,
        id: wamid,
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'text',
        text: { body: 'hello' },
      }],
    },
  };
}

async function deliver(entry: unknown[]): Promise<number> {
  const raw = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry }));
  const signature =
    'sha256=' + crypto.createHmac('sha256', config.WHATSAPP_APP_SECRET).update(raw).digest('hex');
  const res = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature },
    payload: raw,
  });
  return res.statusCode;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

let passed = 0;
async function check(name: string, run: () => Promise<void>) {
  forwards.length = 0;
  inboundJobs.length = 0;
  receiver = 'ok';
  await run();
  passed++;
  console.log(`  \x1b[32mok\x1b[0m  ${name}`);
}

console.log('\n\x1b[1mCare India routing at the webhook\x1b[0m');

await check('with no Care India ids configured, the body is passed through as the same object', async () => {
  const body = { object: 'whatsapp_business_account', entry: [{ id: CARE_WABA, changes: [messageChange(CARE_PHONE, 'w')] }] };
  const split = splitByBusiness(body, { phones: new Set(), wabas: new Set() });
  assert.equal(split.adira, body);
  assert.equal(split.careIndia, null);
});

await check('an Adira-only delivery is passed through as the same object', async () => {
  const body = { object: 'whatsapp_business_account', entry: [{ id: 'ADIRA-WABA', changes: [messageChange(ADIRA_PHONE, 'w')] }] };
  const split = splitByBusiness(body);
  assert.equal(split.adira, body);
  assert.equal(split.careIndia, null);
});

await check('a mixed delivery is cut cleanly; WABA-level updates with no phone follow the WABA', async () => {
  const templateUpdate = { field: 'message_template_status_update', value: { event: 'APPROVED' } };
  const body = {
    object: 'whatsapp_business_account',
    entry: [
      { id: 'ADIRA-WABA', changes: [messageChange(ADIRA_PHONE, 'wamid.ADIRA')] },
      { id: CARE_WABA, changes: [messageChange(CARE_PHONE, 'wamid.CARE'), templateUpdate] },
      // A Care India phone under an entry id that is not configured still goes to Care India.
      { id: 'OTHER', changes: [messageChange(CARE_PHONE, 'wamid.CARE2'), messageChange(ADIRA_PHONE, 'wamid.ADIRA2')] },
    ],
  };
  const { adira, careIndia } = splitByBusiness(body) as { adira: any; careIndia: any };
  const ids = (envelope: any) =>
    envelope.entry.flatMap((e: any) => e.changes.map((c: any) => c.value.messages?.[0]?.id ?? c.field));
  assert.deepEqual(ids(adira), ['wamid.ADIRA', 'wamid.ADIRA2']);
  assert.deepEqual(ids(careIndia), ['wamid.CARE', 'message_template_status_update', 'wamid.CARE2']);
  assert.equal(careIndia.object, 'whatsapp_business_account');
});

await check('a Care India message is forwarded, signed, and never enters the Adira flow', async () => {
  assert.equal(await deliver([{ id: CARE_WABA, changes: [messageChange(CARE_PHONE, 'wamid.CARE-1')] }]), 200);
  await settle();
  assert.equal(forwards.length, 1);
  assert.equal(forwards[0]!.body.entry[0].changes[0].value.messages[0].id, 'wamid.CARE-1');
  assert.equal(inboundJobs.length, 0, 'a Care India customer reached the Adira candidate flow');
});

await check('a failed forward answers 503 before Adira touches its own part; the retry processes it once', async () => {
  const entry = [
    { id: 'ADIRA-WABA', changes: [messageChange(ADIRA_PHONE, 'wamid.ADIRA-RETRY', '919000000002')] },
    { id: CARE_WABA, changes: [messageChange(CARE_PHONE, 'wamid.CARE-RETRY')] },
  ];

  receiver = 'error';
  assert.equal(await deliver(entry), 503);
  receiver = 'down';
  assert.equal(await deliver(entry), 503);
  await settle();
  assert.equal(inboundJobs.length, 0, 'Adira processed a delivery Meta is going to retry');

  receiver = 'ok';
  assert.equal(await deliver(entry), 200);
  assert.equal(await deliver(entry), 200); // Meta redelivers after a success too
  await settle();
  assert.deepEqual(inboundJobs.map((job) => job.wamid), ['wamid.ADIRA-RETRY']);
  // Forwarded on every accepted delivery: the receiver owns de-duplication by wamid.
  assert.equal(forwards.length, 3);
  for (const forward of forwards) {
    const lines = forward.body.entry.flatMap((e: any) => e.changes.map((c: any) => c.value.metadata.phone_number_id));
    assert.deepEqual(lines, [CARE_PHONE], 'an Adira change was forwarded to Care India');
  }
});

await check('with no receiver configured, Care India events are dropped and acknowledged', async () => {
  const url = config.CARE_INDIA_WEBHOOK_URL;
  config.CARE_INDIA_WEBHOOK_URL = undefined;
  try {
    assert.equal(await deliver([{ id: CARE_WABA, changes: [messageChange(CARE_PHONE, 'wamid.CARE-NOURL')] }]), 200);
    await settle();
    assert.equal(forwards.length, 0);
    assert.equal(inboundJobs.length, 0);
  } finally {
    config.CARE_INDIA_WEBHOOK_URL = url;
  }
});

await app.close();
await closeDb();
await mongo.stop();
console.log(`\n${passed} passed\n`);
process.exit(0);
