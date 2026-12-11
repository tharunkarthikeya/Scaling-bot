/**
 * The CRM inbox's copy of the webhooks for the numbers it reads, against an
 * in-memory MongoDB.
 *
 * The agent line is the bot's and the inbox's at once: Meta delivers it here,
 * the bot keeps working on it exactly as before, and the CRM is handed a copy
 * of what arrives on it. A copy that cannot be handed over is a 503 before
 * Adira's part is touched, for a while; after that the bot stops waiting on
 * the inbox. Nothing of a number the inbox does not read, and nothing of Care
 * India's, ever goes to the CRM this way.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongo = await MongoMemoryServer.create();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'inbox_relay_test';
process.env.REDIS_URL = '';
process.env.RESUME_ATS_DB = '';
process.env.ROLE = 'all';
process.env.SHADOW_MODE = 'true';
process.env.MOCK_WHATSAPP_MEDIA = 'true';
process.env.CRM_API_URL = 'https://crm.example.com';
process.env.CRM_API_KEY = 'the-key-the-bot-and-the-crm-share';
// Fixed here rather than read from `.env`, so no line below is the attendance
// or the hand-off line wherever this runs.
process.env.WHATSAPP_ATTENDANCE_PHONE_NUMBER_ID = '1344483985421841';
process.env.WHATSAPP_AGENT_HANDOFF_PHONE_NUMBER_ID = '1344483985421841';

/** The agent line: Rafi answers it on his phone, and the CRM's inbox reads it. */
const AGENT_LINE = '558448830676126';
const AGENT_WABA = '487030077834196';
/** A line of the bot's that the inbox does not read. */
const MAIN_LINE = '1019431231253336';
const CARE_PHONE = '1444797648722784';
const CARE_WABA = '1131440442906018';
const CARE_RECEIVER = 'https://care-india.example.com/webhook';
process.env.CARE_INDIA_PHONE_NUMBER_IDS = CARE_PHONE;
process.env.CARE_INDIA_WABA_IDS = CARE_WABA;
process.env.CARE_INDIA_WEBHOOK_URL = CARE_RECEIVER;
process.env.CARE_INDIA_WEBHOOK_SECRET = 'care-india-test-secret-0123456789abcdef';

const { config } = await import('./config.js');
const { connectDb, closeDb } = await import('./db/client.js');
const { ensureIndexes } = await import('./db/models.js');
const { queue } = await import('./queue/index.js');
const { buildServer } = await import('./server.js');
const { GIVE_UP_AFTER_MS, copyForInbox, refreshInboxLines, relayToInbox, resetInboxRelay } = await import(
  './crm/inbox-relay.js'
);

const AGENT = '919876543210';
const CANDIDATE = '919000000009';

/** The fake CRM: what its inbox reads, and how it is behaving. */
let inboxLines: { phone_number_ids: string[]; waba_ids: string[] } | 'older-crm' | 'down' = {
  phone_number_ids: [AGENT_LINE],
  waba_ids: [AGENT_WABA],
};
let inbox: 'ok' | 'error' | 'down' | 'older-crm' | 'wrong-key' = 'ok';
/** How many times the bot asked which numbers the inbox reads. */
let asked = 0;
/** What the CRM's inbox was handed, as received. */
const copies: Array<{ body: any; key: string | null }> = [];
const careIndiaForwards: any[] = [];
const unexpected: string[] = [];

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  if (url === 'https://crm.example.com/whatsapp/inbox-lines') {
    asked++;
    if (inboxLines === 'down') throw new TypeError('fetch failed');
    if (inboxLines === 'older-crm') return Response.json({ detail: 'Not Found' }, { status: 404 });
    return Response.json(inboxLines);
  }
  if (url === 'https://crm.example.com/whatsapp/inbox-events') {
    if (inbox === 'down') throw new TypeError('fetch failed');
    copies.push({
      body: JSON.parse(Buffer.from(init!.body as Uint8Array).toString('utf8')),
      key: new Headers(init!.headers).get('x-service-key'),
    });
    if (inbox === 'error') return new Response('boom', { status: 500 });
    if (inbox === 'older-crm') return Response.json({ detail: 'Not Found' }, { status: 404 });
    if (inbox === 'wrong-key') return Response.json({ detail: 'Invalid service key' }, { status: 401 });
    return Response.json({ received: true, kept: true });
  }
  if (url === 'https://crm.example.com/whatsapp/reply-policy') {
    const { phone } = JSON.parse(String(init?.body)) as { phone: string };
    if (phone === AGENT) {
      return Response.json({
        should_reply: false,
        action: 'ignore',
        reason: 'sourcing_contact_number',
        sourcing_type: 'agent',
      });
    }
    return Response.json({ should_reply: true, action: 'continue', reason: 'external_number' });
  }
  if (url === 'https://crm.example.com/bot-suppression-directory') return Response.json({ numbers: [] });
  if (url === CARE_RECEIVER) {
    careIndiaForwards.push(JSON.parse(Buffer.from(init!.body as Uint8Array).toString('utf8')));
    return Response.json({ accepted: true });
  }
  unexpected.push(url);
  return new Response('unexpected call in this test', { status: 500 });
}) as typeof fetch;

await connectDb();
await ensureIndexes();

const inboundJobs: Array<{ wamid: string; phoneNumberId?: string }> = [];
const agentJobs: Array<{ wamid: string }> = [];
queue.register('inbound_message', async (payload) => void inboundJobs.push(payload as never));
queue.register('agent_resume', async (payload) => void agentJobs.push(payload as never));
queue.register('agent_handoff', async () => undefined);
queue.register('line_redirect', async () => undefined);
await queue.start();

const app = await buildServer();

function messageChange(line: string, wamid: string, from = CANDIDATE, message: Record<string, unknown> = {}) {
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
        ...(message.type ? message : { type: 'text', text: { body: 'hello' } }),
      }],
    },
  };
}

/** What Rafi typed on his phone: Meta reports it, the bot itself never reads it. */
function echoChange(line: string, wamid: string) {
  return {
    field: 'smb_message_echoes',
    value: {
      messaging_product: 'whatsapp',
      metadata: { display_phone_number: '919884447455', phone_number_id: line },
      message_echoes: [{
        from: '919884447455',
        to: AGENT,
        id: wamid,
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'text',
        text: { body: 'Send me his passport copy' },
      }],
    },
  };
}

function statusChange(line: string, wamid: string) {
  return {
    field: 'messages',
    value: {
      messaging_product: 'whatsapp',
      metadata: { display_phone_number: '919884447455', phone_number_id: line },
      statuses: [{ id: wamid, status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: AGENT }],
    },
  };
}

function historyChange(line: string) {
  return {
    field: 'history',
    value: {
      messaging_product: 'whatsapp',
      metadata: { display_phone_number: '919884447455', phone_number_id: line },
      history: [{ metadata: { phase: 0, chunk_order: 1, progress: 55 }, threads: [] }],
    },
  };
}

const envelope = (entry: unknown[]) => ({ object: 'whatsapp_business_account', entry });

async function deliver(entry: unknown[]): Promise<number> {
  const raw = Buffer.from(JSON.stringify(envelope(entry)));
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
/** Every wamid and field name in a copy, in order: what the CRM was told about. */
const told = (copy: any): string[] =>
  copy.entry.flatMap((e: any) =>
    e.changes.map(
      (c: any) =>
        c.value?.messages?.[0]?.id ?? c.value?.message_echoes?.[0]?.id ?? c.value?.statuses?.[0]?.id ?? c.field,
    ),
  );

let passed = 0;
async function check(name: string, run: () => Promise<void>) {
  copies.length = 0;
  careIndiaForwards.length = 0;
  inboundJobs.length = 0;
  agentJobs.length = 0;
  asked = 0;
  inbox = 'ok';
  inboxLines = { phone_number_ids: [AGENT_LINE], waba_ids: [AGENT_WABA] };
  resetInboxRelay();
  await run();
  passed++;
  console.log(`  \x1b[32mok\x1b[0m  ${name}`);
}

const LINES = { supported: true, phones: new Set([AGENT_LINE]), wabas: new Set([AGENT_WABA]) };

console.log('\n\x1b[1mThe CRM inbox’s copy of its numbers’ webhooks\x1b[0m');

await check('only the changes for the inbox’s numbers are copied, and the delivery is left as it was', async () => {
  const body = envelope([
    { id: AGENT_WABA, changes: [messageChange(AGENT_LINE, 'wamid.OURS'), messageChange(MAIN_LINE, 'wamid.NOT-OURS')] },
    { id: 'MAIN-WABA', changes: [messageChange(MAIN_LINE, 'wamid.NOT-OURS-2')] },
  ]);
  const before = JSON.stringify(body);
  const copy = copyForInbox(body, LINES)!;
  assert.deepEqual(told(copy), ['wamid.OURS']);
  assert.equal(copy.object, 'whatsapp_business_account');
  assert.equal(JSON.stringify(body), before, 'the delivery Adira goes on to process was changed');

  assert.equal(copyForInbox(envelope([{ id: 'MAIN-WABA', changes: [messageChange(MAIN_LINE, 'w')] }]), LINES), null);
  assert.equal(copyForInbox({ object: 'page', entry: [] }, LINES), null);
  assert.equal(copyForInbox(null, LINES), null);
});

await check('what the owner typed on the phone, delivery reports and a disconnection are copied too', async () => {
  const disconnected = { field: 'account_update', value: { event: 'PARTNER_REMOVED', waba_info: { waba_id: AGENT_WABA } } };
  const someoneElses = { field: 'account_update', value: { event: 'PARTNER_REMOVED', waba_info: { waba_id: '999' } } };
  const template = { field: 'message_template_status_update', value: { event: 'APPROVED' } };
  const copy = copyForInbox(
    envelope([
      // Meta files an account update under the app owner's business, not the account it is about.
      { id: 'APP-OWNER-BUSINESS', changes: [disconnected, someoneElses] },
      { id: AGENT_WABA, changes: [echoChange(AGENT_LINE, 'wamid.ECHO'), statusChange(AGENT_LINE, 'wamid.SENT'), template] },
    ]),
    LINES,
  )!;
  assert.deepEqual(told(copy), ['account_update', 'wamid.ECHO', 'wamid.SENT']);
  assert.equal(copy.entry[0].changes[0].value.waba_info.waba_id, AGENT_WABA);
});

await check('a phone’s earlier chats are copied even before the bot has heard of the number', async () => {
  // The inbox asks a phone for them the moment it is connected there, and they
  // are sent once. A list that is seconds old must not cost the first of them.
  const fresh = '700000000000009';
  const copy = copyForInbox(
    envelope([{ id: 'NEW-WABA', changes: [historyChange(fresh), { field: 'smb_app_state_sync', value: { metadata: { phone_number_id: fresh } } }, messageChange(fresh, 'wamid.LIVE')] }]),
    LINES,
  )!;
  assert.deepEqual(told(copy), ['history', 'smb_app_state_sync'], 'a live message on a number the inbox does not read was copied');
  assert.equal(copyForInbox(envelope([{ id: 'NEW-WABA', changes: [historyChange(fresh)] }]), { ...LINES, supported: false }), null);
});

await check('the agent line stays the bot’s: an agent’s CV is still filed, and the inbox has its copy', async () => {
  const cv = { id: 'wamid.AGENT-CV', type: 'document', document: { id: 'MEDIA-1', mime_type: 'application/pdf', filename: 'ramesh.pdf' } };
  assert.equal(await deliver([{ id: AGENT_WABA, changes: [messageChange(AGENT_LINE, 'wamid.AGENT-CV', AGENT, cv)] }]), 200);
  assert.equal(await deliver([{ id: AGENT_WABA, changes: [messageChange(AGENT_LINE, 'wamid.CANDIDATE')] }]), 200);
  assert.equal(await deliver([{ id: AGENT_WABA, changes: [echoChange(AGENT_LINE, 'wamid.RAFI-REPLY')] }]), 200);
  await settle();

  assert.deepEqual(agentJobs.map((job) => job.wamid), ['wamid.AGENT-CV'], 'the agent résumé worker lost the agent line');
  assert.deepEqual(inboundJobs.map((job) => job.wamid), ['wamid.CANDIDATE'], 'the candidate conversation lost the agent line');
  assert.deepEqual(copies.map((copy) => told(copy.body)), [['wamid.AGENT-CV'], ['wamid.CANDIDATE'], ['wamid.RAFI-REPLY']]);
  assert.ok(copies.every((copy) => copy.key === 'the-key-the-bot-and-the-crm-share'), 'a copy went without the service key');
  assert.equal(copies[0]!.body.entry[0].changes[0].value.messages[0].document.filename, 'ramesh.pdf', 'the copy is not what Meta sent');
});

await check('nothing of a number the inbox does not read goes to the CRM', async () => {
  assert.equal(await deliver([{ id: 'MAIN-WABA', changes: [messageChange(MAIN_LINE, 'wamid.MAIN-ONLY')] }]), 200);
  assert.equal(
    await deliver([
      { id: 'MAIN-WABA', changes: [messageChange(MAIN_LINE, 'wamid.MAIN-MIXED', '919000000011')] },
      { id: AGENT_WABA, changes: [messageChange(AGENT_LINE, 'wamid.AGENT-MIXED', '919000000012')] },
    ]),
    200,
  );
  await settle();
  assert.deepEqual(copies.map((copy) => told(copy.body)), [['wamid.AGENT-MIXED']]);
  assert.ok(!JSON.stringify(copies).includes(MAIN_LINE), 'another line’s traffic left the bot');
  assert.deepEqual(inboundJobs.map((job) => job.wamid).sort(), ['wamid.AGENT-MIXED', 'wamid.MAIN-MIXED', 'wamid.MAIN-ONLY']);
});

await check('Care India’s part is never copied, even if the CRM were to list its number', async () => {
  inboxLines = { phone_number_ids: [AGENT_LINE, CARE_PHONE], waba_ids: [AGENT_WABA, CARE_WABA] };
  assert.equal(
    await deliver([
      { id: CARE_WABA, changes: [messageChange(CARE_PHONE, 'wamid.CARE'), historyChange(CARE_PHONE)] },
      { id: AGENT_WABA, changes: [messageChange(AGENT_LINE, 'wamid.ADIRA')] },
    ]),
    200,
  );
  await settle();
  assert.equal(careIndiaForwards.length, 1);
  assert.deepEqual(copies.map((copy) => told(copy.body)), [['wamid.ADIRA']]);
  assert.ok(!JSON.stringify(copies).includes(CARE_PHONE), 'Care India traffic reached the Adira CRM');
});

await check('a copy that cannot be handed over is a 503 before Adira touches the delivery; the retry files it once', async () => {
  const entry = [{ id: AGENT_WABA, changes: [messageChange(AGENT_LINE, 'wamid.RETRY', '919000000002')] }];

  inbox = 'error';
  assert.equal(await deliver(entry), 503);
  inbox = 'down';
  assert.equal(await deliver(entry), 503);
  await settle();
  assert.equal(inboundJobs.length, 0, 'Adira processed a delivery Meta is going to retry');

  inbox = 'ok';
  assert.equal(await deliver(entry), 200);
  assert.equal(await deliver(entry), 200); // Meta redelivers after a success too
  await settle();
  assert.deepEqual(inboundJobs.map((job) => job.wamid), ['wamid.RETRY']);
  // Handed over on every accepted delivery: the CRM files a message it has twice once.
  assert.equal(copies.filter((copy) => told(copy.body)[0] === 'wamid.RETRY').length, 3);

  // A delivery with nothing for the inbox never waits on it.
  inbox = 'down';
  assert.equal(await deliver([{ id: 'MAIN-WABA', changes: [messageChange(MAIN_LINE, 'wamid.UNAFFECTED', '919000000003')] }]), 200);
});

await check('the inbox never holds the bot hostage: after a while of failing, the delivery goes ahead', async () => {
  const body = envelope([{ id: AGENT_WABA, changes: [messageChange(AGENT_LINE, 'wamid.HOSTAGE')] }]);
  const start = 1_800_000_000_000;
  inbox = 'down';
  assert.equal(await relayToInbox(body, start), false);
  assert.equal(await relayToInbox(body, start + GIVE_UP_AFTER_MS - 1), false);
  assert.equal(await relayToInbox(body, start + GIVE_UP_AFTER_MS), true, 'the bot was still waiting on the inbox');

  // One success ends the run of failures: the next failure is waited on again.
  inbox = 'ok';
  assert.equal(await relayToInbox(body, start + GIVE_UP_AFTER_MS + 1), true);
  inbox = 'error';
  assert.equal(await relayToInbox(body, start + GIVE_UP_AFTER_MS + 2), false);
});

await check('one delivery the inbox keeps failing on is let through too, while the others still get through', async () => {
  // The run of failures above ends on every success. Without a limit of its
  // own, this delivery would be answered 503 for as long as Meta retries it,
  // and the agent's message in it would never reach the bot.
  const stuck = envelope([{ id: AGENT_WABA, changes: [messageChange(AGENT_LINE, 'wamid.STUCK')] }]);
  const fine = envelope([{ id: AGENT_WABA, changes: [messageChange(AGENT_LINE, 'wamid.FINE')] }]);
  const start = 1_800_000_000_000;
  const minute = 60_000;

  inbox = 'error';
  assert.equal(await relayToInbox(stuck, start), false);
  inbox = 'ok';
  assert.equal(await relayToInbox(fine, start + minute), true);
  inbox = 'error';
  assert.equal(await relayToInbox(stuck, start + 2 * minute), false);
  inbox = 'ok';
  assert.equal(await relayToInbox(fine, start + 4 * minute), true);
  inbox = 'error';
  assert.equal(await relayToInbox(stuck, start + GIVE_UP_AFTER_MS - 1), false);
  assert.equal(await relayToInbox(stuck, start + GIVE_UP_AFTER_MS), true, 'one delivery was held back for as long as Meta retries it');

  // Let through, it is forgotten: the same bytes failing later are waited on again.
  assert.equal(await relayToInbox(stuck, start + GIVE_UP_AFTER_MS + 1), false);
  // And a copy that got through in the end is not counted from its first failure.
  inbox = 'ok';
  assert.equal(await relayToInbox(stuck, start + GIVE_UP_AFTER_MS + 2), true);
  inbox = 'error';
  assert.equal(await relayToInbox(stuck, start + 3 * GIVE_UP_AFTER_MS), false);
});

await check('an answer that asking again will not change is not waited on at all', async () => {
  const entry = (wamid: string, from: string) => [{ id: AGENT_WABA, changes: [messageChange(AGENT_LINE, wamid, from)] }];
  inbox = 'older-crm';
  assert.equal(await deliver(entry('wamid.OLDER-CRM', '919000000004')), 200);
  inbox = 'wrong-key';
  assert.equal(await deliver(entry('wamid.WRONG-KEY', '919000000005')), 200);
  await settle();
  assert.deepEqual(inboundJobs.map((job) => job.wamid).sort(), ['wamid.OLDER-CRM', 'wamid.WRONG-KEY']);
});

await check('a CRM from before the inbox is asked, answers 404, and is sent nothing', async () => {
  inboxLines = 'older-crm';
  assert.equal(await deliver([{ id: AGENT_WABA, changes: [messageChange(AGENT_LINE, 'wamid.NO-INBOX', '919000000006'), historyChange(AGENT_LINE)] }]), 200);
  await settle();
  assert.equal(asked, 1);
  assert.equal(copies.length, 0);
  assert.deepEqual(inboundJobs.map((job) => job.wamid), ['wamid.NO-INBOX']);
});

await check('a CRM that cannot say which numbers it reads does not stop the bot, and is not asked per delivery', async () => {
  inboxLines = 'down';
  for (const [index, from] of ['919000000007', '919000000008', '919000000010'].entries()) {
    assert.equal(await deliver([{ id: AGENT_WABA, changes: [messageChange(AGENT_LINE, `wamid.LIST-DOWN-${index}`, from)] }]), 200);
  }
  await settle();
  assert.equal(asked, 1, 'a CRM that is down was asked on every delivery');
  assert.equal(inboundJobs.length, 3);

  // The list that loaded last is kept when a later ask fails.
  inboxLines = { phone_number_ids: [AGENT_LINE], waba_ids: [AGENT_WABA] };
  await refreshInboxLines();
  inboxLines = 'down';
  await assert.rejects(refreshInboxLines());
  assert.equal(await deliver([{ id: AGENT_WABA, changes: [messageChange(AGENT_LINE, 'wamid.STALE-LIST', '919000000013')] }]), 200);
  assert.deepEqual(copies.map((copy) => told(copy.body)), [['wamid.STALE-LIST']]);
});

await check('a number connected to the inbox a moment ago is picked up when the list is next asked for', async () => {
  const fresh = '700000000000009';
  const freshWaba = '700000000000100';
  await refreshInboxLines();
  assert.equal(await deliver([{ id: freshWaba, changes: [messageChange(fresh, 'wamid.BEFORE', '919000000014')] }]), 200);
  inboxLines = { phone_number_ids: [AGENT_LINE, fresh], waba_ids: [AGENT_WABA, freshWaba] };
  await refreshInboxLines();
  assert.equal(await deliver([{ id: freshWaba, changes: [messageChange(fresh, 'wamid.AFTER', '919000000015')] }]), 200);
  assert.deepEqual(copies.map((copy) => told(copy.body)), [['wamid.AFTER']]);
});

assert.deepEqual(unexpected, [], 'the bot called something this test did not expect');

await app.close();
await closeDb();
await mongo.stop();
console.log(`\n${passed} passed\n`);
process.exit(0);
