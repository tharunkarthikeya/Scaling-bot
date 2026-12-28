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
 *
 * Meta's webhooks are one half of a chat the bot holds: they never say what
 * the bot itself sent. The second half of this file is that other half, handed
 * over by the bot after each send, beside its work and never in its way.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTestMongo } from './testing/mongo.js';

const mongo = await createTestMongo();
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
const { staffAreAnswering } = await import('./conversation/staff-pause.js');
const {
  BOT_ECHOES_FIELD,
  GIVE_UP_AFTER_MS,
  MAX_SENT_PER_COPY,
  MAX_SENT_WAITING,
  copyForInbox,
  copySentForInbox,
  flushSentForInbox,
  refreshInboxLines,
  relayToInbox,
  resetInboxRelay,
} = await import('./crm/inbox-relay.js');
const { markAsRead, send, sendAgentJobOrderTemplate, sendLocationRequest, sendText } = await import(
  './whatsapp/client.js'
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
/** While set, the CRM's inbox does not answer a hand-off until this resolves. */
let inboxBusy: Promise<void> | undefined;
/** What Meta was asked to do: messages and read receipts. */
const metaCalls: Array<{ url: string; body: any }> = [];
let metaRefuses = false;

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
    if (inboxBusy) await inboxBusy;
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
  if (url.startsWith('https://graph.facebook.com/')) {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (metaRefuses) return Response.json({ error: { message: 'refused', code: 131000 } }, { status: 400 });
    metaCalls.push({ url, body });
    if (body.status === 'read') return Response.json({ success: true });
    return Response.json({
      messaging_product: 'whatsapp',
      // The WhatsApp id the number resolved to, which is not always what was dialled.
      contacts: [{ input: body.to, wa_id: String(body.to).replace(/\D/g, '') }],
      messages: [{ id: `wamid.SENT-${metaCalls.length}` }],
    });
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

/** What Rafi typed on his phone. The bot reads only that he did, and stays out of the chat. */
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
  inboxBusy = undefined;
  inboxLines = { phone_number_ids: [AGENT_LINE], waba_ids: [AGENT_WABA] };
  metaCalls.length = 0;
  metaRefuses = false;
  (config as { SHADOW_MODE: boolean }).SHADOW_MODE = true;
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
  assert.ok(await staffAreAnswering(AGENT, AGENT_LINE), 'a reply typed on the phone did not pause the bot');
  assert.ok(!(await staffAreAnswering(AGENT, MAIN_LINE)));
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

console.log('\n\x1b[1mWhat the bot itself says on those numbers\x1b[0m');

/** With real sends. Everything above runs in shadow mode, where the bot sends nothing. */
async function sending<T>(run: () => Promise<T>): Promise<T> {
  (config as { SHADOW_MODE: boolean }).SHADOW_MODE = false;
  try {
    return await run();
  } finally {
    (config as { SHADOW_MODE: boolean }).SHADOW_MODE = true;
  }
}

/** What the CRM was told the bot sent, in the order it was told, each with the number it left from. */
const echoed = (from: Array<{ body: any }> = copies): any[] =>
  from.flatMap((copy) =>
    copy.body.entry.flatMap((entry: any) =>
      entry.changes
        .filter((change: any) => change.field === BOT_ECHOES_FIELD)
        .flatMap((change: any) =>
          change.value.message_echoes.map((message: any) => ({ line: change.value.metadata.phone_number_id, ...message })),
        ),
    ),
  );

/** A message as `copySentForInbox` is given it: what Meta was asked, and what it answered. */
const said = (body: string, to = AGENT) => ({ messaging_product: 'whatsapp', to, type: 'text', text: { body } });
const accepted = (wamid: string) => ({ messages: [{ id: wamid }] });

await check('what the bot says on a number the inbox reads is handed to the CRM as Meta was asked to send it', async () => {
  const before = Math.floor(Date.now() / 1000);
  const template = { name: config.WHATSAPP_AGENT_JOB_ORDER_TEMPLATE, line: config.WHATSAPP_AGENT_PHONE_NUMBER_ID };
  Object.assign(config, { WHATSAPP_AGENT_JOB_ORDER_TEMPLATE: 'agent_job_order', WHATSAPP_AGENT_PHONE_NUMBER_ID: AGENT_LINE });
  try {
    await sending(async () => {
      // Dialled with its spaces: the inbox files it under the id Meta resolved it to.
      await sendText('+91 98765 43210', 'Thanks. Which country are you applying for?', AGENT_LINE);
      await send(AGENT, { kind: 'buttons', body: 'Do you have a passport?', buttons: [{ id: 'yes', title: 'Yes' }, { id: 'no', title: 'No' }] }, AGENT_LINE);
      await send(AGENT, { kind: 'list', body: 'Which country?', buttonText: 'Choose', rows: [{ id: 'ae', title: 'UAE' }, { id: 'sa', title: 'Saudi Arabia', description: 'Riyadh' }] }, AGENT_LINE);
      await sendLocationRequest(AGENT, 'Share your location to check in.', AGENT_LINE);
      await sendAgentJobOrderTemplate(AGENT, ['Ramesh', 'UAE', 'Electrician'], 'https://files.example.com/poster.png');
      // Neither of these is the inbox's to hear of.
      await markAsRead('wamid.SOMETHING-READ', AGENT_LINE);
      await sendText(CANDIDATE, 'On a line the inbox does not read', MAIN_LINE);
    });
  } finally {
    Object.assign(config, { WHATSAPP_AGENT_JOB_ORDER_TEMPLATE: template.name, WHATSAPP_AGENT_PHONE_NUMBER_ID: template.line });
  }
  assert.equal(await flushSentForInbox(), true);

  const asked = metaCalls.filter((call) => call.body.type && call.url.endsWith(`/${AGENT_LINE}/messages`)).map((call) => call.body);
  const told = echoed();
  assert.deepEqual(told.map((m) => m.type), ['text', 'interactive', 'interactive', 'interactive', 'template']);
  assert.deepEqual(told.map((m) => m[m.type]), asked.map((body) => body[body.type]), 'the copy is not what Meta was asked to send');
  assert.deepEqual(told.map((m) => m.id), ['wamid.SENT-1', 'wamid.SENT-2', 'wamid.SENT-3', 'wamid.SENT-4', 'wamid.SENT-5']);
  assert.ok(told.every((m) => m.line === AGENT_LINE && m.to === AGENT), 'filed under another number or another person');
  assert.ok(told.every((m) => Number(m.timestamp) >= before && Number(m.timestamp) <= before + 60), 'not timed by when it was sent');
  assert.equal(told[4].template.components[0].parameters[0].image.link, 'https://files.example.com/poster.png');
  assert.ok(copies.every((copy) => copy.key === 'the-key-the-bot-and-the-crm-share'), 'a copy went without the service key');
  assert.ok(copies.every((copy) => copy.body.object === 'whatsapp_business_account'));
  assert.ok(!JSON.stringify(copies).includes(MAIN_LINE), 'another line’s messages left the bot');
  assert.ok(!JSON.stringify(copies).includes('wamid.SOMETHING-READ'), 'a read receipt was passed off as a message');
});

await check('in shadow mode, and when Meta refuses a message, there is nothing to hand over', async () => {
  assert.deepEqual(await sendText(AGENT, 'Never sent', AGENT_LINE), [{ shadowed: true }]);
  assert.equal(metaCalls.length, 0);

  metaRefuses = true;
  await assert.rejects(sending(() => sendText(AGENT, 'Refused', AGENT_LINE)));
  assert.equal(await flushSentForInbox(), true);
  assert.equal(copies.length, 0);
});

await check('a broadcast goes over a few messages at a time, each of them once and in the order sent', async () => {
  const count = 2 * MAX_SENT_PER_COPY + 10;
  for (let n = 0; n < count; n++) copySentForInbox(AGENT_LINE, said(`Job order ${n}`, `9198000${String(n).padStart(5, '0')}`), accepted(`wamid.JOB-${n}`));
  assert.equal(await flushSentForInbox(), true);
  assert.deepEqual(copies.map((copy) => echoed([copy]).length), [MAX_SENT_PER_COPY, MAX_SENT_PER_COPY, 10]);
  assert.deepEqual(echoed().map((m) => m.id), Array.from({ length: count }, (_, n) => `wamid.JOB-${n}`));
});

await check('a message sent while a hand-off is under way is not left waiting for the next one', async () => {
  let done!: () => void;
  inboxBusy = new Promise<void>((resolve) => (done = resolve));
  copySentForInbox(AGENT_LINE, said('first'), accepted('wamid.FIRST'));
  await settle();
  assert.deepEqual(echoed().map((m) => m.id), ['wamid.FIRST']);
  copySentForInbox(AGENT_LINE, said('second'), accepted('wamid.SECOND'));
  inboxBusy = undefined;
  done();
  // Nothing asks for it: no further send, and no explicit hand-off.
  await settle();
  assert.deepEqual(echoed().map((m) => m.id), ['wamid.FIRST', 'wamid.SECOND']);
});

await check('a CRM that is away costs the bot nothing: the message is sent, and handed over when the CRM is back', async () => {
  inbox = 'down';
  const started = Date.now();
  const [result] = await sending(() => sendText(AGENT, 'Sent while the CRM was away', AGENT_LINE));
  assert.equal(result!.wamid, 'wamid.SENT-1', 'the send itself failed because of the inbox');
  assert.ok(Date.now() - started < 1_000, 'the send waited on the inbox');

  assert.equal(await flushSentForInbox(), false);
  inbox = 'error';
  assert.equal(await flushSentForInbox(), false);
  copies.length = 0;
  inbox = 'ok';
  assert.equal(await flushSentForInbox(), true);
  assert.deepEqual(echoed().map((m) => m.id), ['wamid.SENT-1']);
  // Handed over, it is done with.
  assert.equal(await flushSentForInbox(), true);
  assert.equal(copies.length, 1);
});

await check('what the CRM never took is let go after a while, and what was sent since still goes', async () => {
  const start = Date.now();
  inbox = 'error';
  copySentForInbox(AGENT_LINE, said('old'), accepted('wamid.OLD'), start);
  assert.equal(await flushSentForInbox(start), false);
  copySentForInbox(AGENT_LINE, said('new'), accepted('wamid.NEW'), start + GIVE_UP_AFTER_MS - 1_000);

  copies.length = 0;
  assert.equal(await flushSentForInbox(start + GIVE_UP_AFTER_MS - 1), false);
  assert.deepEqual(echoed().map((m) => m.id), ['wamid.OLD', 'wamid.NEW'], 'given up on before its time');
  assert.equal(await flushSentForInbox(start + GIVE_UP_AFTER_MS), false);

  copies.length = 0;
  inbox = 'ok';
  assert.equal(await flushSentForInbox(start + GIVE_UP_AFTER_MS + 1), true);
  assert.deepEqual(echoed().map((m) => m.id), ['wamid.NEW']);
});

await check('while the CRM takes nothing, what waits for it is bounded', async () => {
  inbox = 'down';
  for (let n = 0; n < MAX_SENT_WAITING + 5; n++) copySentForInbox(AGENT_LINE, said(`message ${n}`), accepted(`wamid.MANY-${n}`));
  assert.equal(await flushSentForInbox(), false);
  inbox = 'ok';
  assert.equal(await flushSentForInbox(), true);
  const ids = echoed().map((m) => m.id);
  assert.equal(ids.length, MAX_SENT_WAITING);
  assert.equal(ids[0], 'wamid.MANY-5', 'the newest were let go rather than the oldest');
  assert.equal(ids.at(-1), `wamid.MANY-${MAX_SENT_WAITING + 4}`);
});

await check('an answer that asking again will not change is not asked for twice', async () => {
  for (const answer of ['older-crm', 'wrong-key'] as const) {
    copies.length = 0;
    inbox = answer;
    copySentForInbox(AGENT_LINE, said('refused'), accepted(`wamid.REFUSED-${answer}`));
    assert.equal(await flushSentForInbox(), true);
    assert.equal(await flushSentForInbox(), true);
    assert.equal(copies.length, 1, `handed over again after the CRM answered ${answer}`);
  }
});

await check('a bot that came up while the CRM was away keeps what it sent until the CRM says what its inbox reads', async () => {
  inboxLines = 'down';
  copySentForInbox(AGENT_LINE, said('early'), accepted('wamid.EARLY'));
  assert.equal(await flushSentForInbox(), false);
  assert.equal(copies.length, 0);

  inboxLines = { phone_number_ids: [AGENT_LINE], waba_ids: [AGENT_WABA] };
  await refreshInboxLines();
  assert.equal(await flushSentForInbox(), true);
  assert.deepEqual(echoed().map((m) => m.id), ['wamid.EARLY']);
});

await check('a CRM from before the inbox is asked once and handed nothing', async () => {
  inboxLines = 'older-crm';
  copySentForInbox(AGENT_LINE, said('nobody to tell'), accepted('wamid.NO-INBOX-SENT'));
  copySentForInbox(AGENT_LINE, said('nobody to tell'), accepted('wamid.NO-INBOX-SENT-2'));
  assert.equal(await flushSentForInbox(), true);
  assert.equal(asked, 1);
  assert.equal(copies.length, 0);
});

await check('what is sent from a Care India number is never handed to the Adira CRM, even if it lists the number', async () => {
  inboxLines = { phone_number_ids: [AGENT_LINE, CARE_PHONE], waba_ids: [AGENT_WABA, CARE_WABA] };
  copySentForInbox(CARE_PHONE, said('Care India’s'), accepted('wamid.CARE-SENT'));
  copySentForInbox(AGENT_LINE, said('Adira’s'), accepted('wamid.ADIRA-SENT'));
  copySentForInbox(MAIN_LINE, said('Not the inbox’s'), accepted('wamid.MAIN-SENT'));
  assert.equal(await flushSentForInbox(), true);
  assert.deepEqual(echoed().map((m) => m.id), ['wamid.ADIRA-SENT']);
  assert.ok(!JSON.stringify(copies).includes(CARE_PHONE), 'Care India traffic reached the Adira CRM');
});

await check('only a message Meta accepted is noted, and noting one never throws', async () => {
  // No id from Meta, a read receipt, nobody it went to, and things that are not requests at all.
  copySentForInbox(AGENT_LINE, said('no id'), {});
  copySentForInbox(AGENT_LINE, { messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.X' }, { success: true });
  copySentForInbox(AGENT_LINE, { messaging_product: 'whatsapp', type: 'text', text: { body: 'to nobody' } }, accepted('wamid.NOBODY'));
  copySentForInbox(AGENT_LINE, null, null);
  copySentForInbox(AGENT_LINE, 'not a request', 7);
  assert.equal(await flushSentForInbox(), true);
  assert.equal(copies.length, 0);

  // A reply to a message keeps what it replied to.
  copySentForInbox(AGENT_LINE, { ...said('quoted'), context: { message_id: 'wamid.QUOTED' } }, accepted('wamid.REPLY'));
  assert.equal(await flushSentForInbox(), true);
  assert.deepEqual(echoed()[0].context, { message_id: 'wamid.QUOTED' });
});

assert.deepEqual(unexpected, [], 'the bot called something this test did not expect');

await app.close();
await closeDb();
await mongo.stop();
console.log(`\n${passed} passed\n`);
process.exit(0);
