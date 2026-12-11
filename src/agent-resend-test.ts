/**
 * Job orders Meta refused to deliver to an agent (error 131049), repeated 24
 * hours later: against an in-memory MongoDB and a stubbed WhatsApp API.
 * The points: only 131049, only the refused agent, never twice at once, at
 * most two repeats, office hours only.
 */
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongo = await MongoMemoryServer.create();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'agent_resend_test';
process.env.REDIS_URL = '';
process.env.SHADOW_MODE = 'false';
process.env.WHATSAPP_AGENT_PHONE_NUMBER_ID = 'AGENT-LINE';
process.env.WHATSAPP_AGENT_JOB_ORDER_TEMPLATE = 'agent_job_order_brief';
process.env.WHATSAPP_AGENT_JOB_ORDER_TEMPLATE_LANG = 'en';
process.env.WHATSAPP_AGENT_JOB_ORDER_DEFAULT_IMAGE = 'https://example.com/default.jpg';
process.env.STAFF_PHONE_DEFAULT_COUNTRY_CODE = '91';
// Set explicitly: otherwise dotenv fills in the real CRM from .env.
process.env.CRM_API_URL = 'https://crm.example.com';
process.env.CRM_API_KEY = 'service-key';

const { config } = await import('./config.js');
const { connectDb, closeDb } = await import('./db/client.js');
const { ensureIndexes } = await import('./db/models.js');
const { agentNotices } = await import('./agents/store.js');
const { notifyAgentOfJobOrder } = await import('./agents/notify.js');
const { parseWebhook } = await import('./whatsapp/parse.js');
const { refreshBotSuppressionNumbers } = await import('./crm/suppression.js');
const {
  AGENT_RESEND_MAX,
  PER_USER_MARKETING_LIMIT,
  nextResendTime,
  recordAgentDeliveryFailure,
  resendRefusedAgentNotices,
} = await import('./agents/resend.js');

await connectDb();
await ensureIndexes();

let suppressed: string[] = [];
const sent: Array<{ url: string; body: any }> = [];
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  if (String(url) === 'https://crm.example.com/bot-suppression-directory') {
    return Response.json({ numbers: suppressed });
  }
  // After a send the bot asks which numbers the CRM's inbox reads. None here:
  // what it hands the inbox has its own test (`inbox-relay-test.ts`).
  if (String(url) === 'https://crm.example.com/whatsapp/inbox-lines') {
    return Response.json({ phone_number_ids: [], waba_ids: [] });
  }
  sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
  return Response.json({ messages: [{ id: `wamid.OUT${sent.length}` }] });
}) as typeof fetch;

let passed = 0;
async function check(name: string, run: () => Promise<void> | void) {
  sent.length = 0;
  suppressed = [];
  await refreshBotSuppressionNumbers();
  await agentNotices().deleteMany({});
  await run();
  passed++;
  console.log(`  \x1b[32mok\x1b[0m  ${name}`);
}

const ORDER = {
  job_order_id: 'ORD-567-9052',
  agent_id: 'AGT-361-0640',
  agent_name: 'Imran',
  phone: '90739 51615',
  title: 'Welder',
  destination_country: 'Saudi Arabia',
  headcount: 10,
  salary: 'SAR 2500',
  min_experience: '3 years',
  poster_url: 'https://crm.example.com/public/job-posters/abc.jpg',
  staff_name: 'Rafi',
  staff_phone: '+91 98844 47455',
};
const WAID = '919073951615';

/** The CRM's broadcast: one agent, one order. Returns the wamid Meta gave. */
async function broadcast(order = ORDER): Promise<string> {
  const outcome = await notifyAgentOfJobOrder(order);
  assert.equal(outcome.sent, true);
  assert.ok(outcome.sent && outcome.wamid);
  return (outcome as { wamid: string }).wamid;
}

const refuse = (wamid: string, code: number, at: Date) =>
  recordAgentDeliveryFailure({ wamid, errorCode: code, errorTitle: `error ${code}`, timestamp: at });

const notice = () => agentNotices().findOne({ waId: WAID, jobOrderId: ORDER.job_order_id });
const HOUR = 60 * 60 * 1000;

console.log('\n\x1b[1mJob orders Meta refused to an agent: repeated after 24 h\x1b[0m');

await check("the status webhook's error code is read (Meta sends a number)", () => {
  const parsed = parseWebhook({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { statuses: [{
      id: 'wamid.X', recipient_id: WAID, status: 'failed', timestamp: '1795697645',
      errors: [{ code: 131049, title: 'This message was not delivered to maintain healthy ecosystem engagement.' }],
    }] } }] }],
  });
  assert.equal(parsed.statuses[0]?.errorCode, 131049);
  assert.equal(parsed.statuses[0]?.errorTitle?.startsWith('This message was not delivered'), true);
});

await check('repeats wait 24 h and land in office hours (10:00-18:00 IST)', () => {
  // 26 Nov 18:24 IST -> 27 Nov 18:24 is after closing -> 28 Nov 10:00 IST.
  assert.equal(nextResendTime(new Date('2026-11-26T12:54:05Z')).toISOString(), '2026-11-28T04:30:00.000Z');
  // 10:30 IST -> exactly 24 h later, inside office hours.
  assert.equal(nextResendTime(new Date('2026-11-26T05:00:00Z')).toISOString(), '2026-11-27T05:00:00.000Z');
  // 03:30 IST -> 24 h later is still before opening -> 10:00 IST that day.
  assert.equal(nextResendTime(new Date('2026-11-25T22:00:00Z')).toISOString(), '2026-11-27T04:30:00.000Z');
});

await check('the broadcast keeps the exact message it sent', async () => {
  await broadcast();
  const row = await notice();
  assert.equal(row?.message?.template, 'agent_job_order_brief');
  assert.deepEqual(row?.message?.parameters, sent[0]!.body.template.components[1].parameters.map((p: any) => p.text));
  assert.equal(row?.message?.image, 'https://crm.example.com/public/job-posters/abc.jpg');
});

await check('a 131049 refusal is recorded and a repeat planned; nothing is sent yet', async () => {
  const wamid = await broadcast();
  sent.length = 0;
  const refusedAt = new Date();
  await refuse(wamid, PER_USER_MARKETING_LIMIT, refusedAt);
  const row = await notice();
  assert.equal(row?.delivery?.code, 131049);
  assert.equal(row?.resendAt?.toISOString(), nextResendTime(refusedAt).toISOString());
  assert.equal(await resendRefusedAgentNotices(new Date(refusedAt.getTime() + HOUR)), 0);
  assert.equal(sent.length, 0, 'nothing may go before 24 h');
});

await check('other refusals are recorded but never repeated', async () => {
  for (const code of [131026, 130472, 131042]) {
    await agentNotices().deleteMany({});
    const wamid = await broadcast();
    await refuse(wamid, code, new Date());
    const row = await notice();
    assert.equal(row?.delivery?.code, code);
    assert.equal(row?.resendAt, undefined, `code ${code} must not be repeated`);
  }
});

await check('a status for some other message touches nothing', async () => {
  await broadcast();
  await refuse('wamid.SOMEONE-ELSE', PER_USER_MARKETING_LIMIT, new Date());
  const row = await notice();
  assert.equal(row?.delivery, undefined);
  assert.equal(row?.resendAt, undefined);
});

await check('when due, the same message goes once to the same number', async () => {
  const wamid = await broadcast();
  const original = sent[0]!.body;
  sent.length = 0;
  await refuse(wamid, PER_USER_MARKETING_LIMIT, new Date());
  const due = (await notice())!.resendAt!;
  assert.equal(await resendRefusedAgentNotices(due), 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url.includes('AGENT-LINE/messages'), true, 'sent from the agent line');
  assert.deepEqual(sent[0]!.body, original, 'word for word, image and all');
  const row = await notice();
  assert.equal(row?.resends, 1);
  assert.equal(row?.wamid, 'wamid.OUT1');
  assert.equal(row?.delivery, undefined);
  assert.equal(row?.resendAt, undefined);
  assert.equal(await resendRefusedAgentNotices(new Date(due.getTime() + 48 * HOUR)), 0, 'no second copy');
  assert.equal(sent.length, 1);
});

await check('a late status for the replaced message does not plan another repeat', async () => {
  const first = await broadcast();
  await refuse(first, PER_USER_MARKETING_LIMIT, new Date());
  await resendRefusedAgentNotices((await notice())!.resendAt!);
  await refuse(first, PER_USER_MARKETING_LIMIT, new Date()); // Meta repeating the old status
  assert.equal((await notice())?.resendAt, undefined);
});

await check(`at most ${AGENT_RESEND_MAX} repeats, then the agent is left alone`, async () => {
  let wamid = await broadcast();
  for (let i = 0; i < AGENT_RESEND_MAX; i++) {
    await refuse(wamid, PER_USER_MARKETING_LIMIT, new Date());
    assert.equal(await resendRefusedAgentNotices((await notice())!.resendAt!), 1);
    wamid = (await notice())!.wamid!;
  }
  await refuse(wamid, PER_USER_MARKETING_LIMIT, new Date());
  const row = await notice();
  assert.equal(row?.resends, AGENT_RESEND_MAX);
  assert.equal(row?.resendAt, undefined);
  assert.equal(sent.length, 1 + AGENT_RESEND_MAX);
});

await check('two sweeps at once still send only one repeat', async () => {
  const wamid = await broadcast();
  sent.length = 0;
  await refuse(wamid, PER_USER_MARKETING_LIMIT, new Date());
  const due = (await notice())!.resendAt!;
  const results = await Promise.all([resendRefusedAgentNotices(due), resendRefusedAgentNotices(due)]);
  assert.equal(results[0]! + results[1]!, 1);
  assert.equal(sent.length, 1);
});

await check('an order that went out more than 4 days ago is not repeated', async () => {
  const wamid = await broadcast();
  await agentNotices().updateOne({ wamid }, { $set: { sentAt: new Date(Date.now() - 4 * 24 * HOUR) } });
  await refuse(wamid, PER_USER_MARKETING_LIMIT, new Date());
  assert.equal((await notice())?.resendAt, undefined);
});

await check('notices from before this change (no stored message) are not repeated', async () => {
  const wamid = await broadcast();
  await agentNotices().updateOne({ wamid }, { $unset: { message: '' } });
  await refuse(wamid, PER_USER_MARKETING_LIMIT, new Date());
  assert.equal((await notice())?.resendAt, undefined);
});

await check('a number suppressed in the CRM since is not repeated', async () => {
  const wamid = await broadcast();
  sent.length = 0;
  await refuse(wamid, PER_USER_MARKETING_LIMIT, new Date());
  suppressed = [WAID];
  await refreshBotSuppressionNumbers();
  assert.equal(await resendRefusedAgentNotices((await notice())!.resendAt!), 0);
  assert.equal(sent.length, 0);
});

await check('a repeat built for a template the line no longer uses is dropped', async () => {
  const wamid = await broadcast();
  sent.length = 0;
  await refuse(wamid, PER_USER_MARKETING_LIMIT, new Date());
  await agentNotices().updateOne({ wamid }, { $set: { 'message.template': 'agent_job_order_details' } });
  assert.equal(await resendRefusedAgentNotices((await notice())!.resendAt!), 0);
  assert.equal(sent.length, 0);
  assert.equal(config.WHATSAPP_AGENT_JOB_ORDER_TEMPLATE, 'agent_job_order_brief');
});

console.log(`\n${passed} passed\n`);
await closeDb();
await mongo.stop();
