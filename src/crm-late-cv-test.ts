/**
 * One person in the CRM, with their CV, whichever way round things arrive.
 *
 *   npm run test:crm-late-cv
 *
 * Mongo runs in-process and the CRM is a local stub that applies the one rule
 * these cases turn on: a finished registration without a CV is refused. Every
 * name and number is made up, and nothing here reaches a real service.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ObjectId } from 'mongodb';
import { createTestMongo } from './testing/mongo.js';

const mongo = await createTestMongo();
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'adira_late_cv';
process.env.RESUME_ATS_DB = 'adira_late_cv_ats';
process.env.REDIS_URL = '';
process.env.SHADOW_MODE = 'true';
process.env.STORAGE_PATH = path.join(os.tmpdir(), `adira-late-cv-${process.pid}`);
process.env.LOG_LEVEL = process.env.LATE_CV_TEST_LOG_LEVEL ?? 'fatal';

const crm = http.createServer((req, res) => {
  void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const rows = atsCollection(ATS_COLLECTIONS.candidates);
    const cv = /^\/candidates\/([^/]+)\/resume$/.exec(req.url ?? '');
    if (cv) {
      await rows.updateOne({ _id: cv[1] as never }, { $set: { resume: { storage_key: 'x' } } });
      return reply(200, { success: true });
    }
    if (req.url === '/bot-suppression-directory') return reply(200, { numbers: [] });
    if (req.url !== '/candidates') return reply(404, {});
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const known = await rows.findOne({ idempotency_key: body.idempotency_key });
    if (body.registration.complete && !body.resume && !known?.resume) {
      return reply(422, { code: 'CV_REQUIRED', detail: 'the CV policy requires a resume' });
    }
    const id = known ? String(known._id) : `crm-${body.idempotency_key.split('/').pop()}`;
    await rows.updateOne(
      { _id: id as never },
      {
        $set: {
          idempotency_key: body.idempotency_key,
          profile: body.profile,
          ...(body.resume ? { resume: { storage_key: 'x' } } : {}),
        },
      },
      { upsert: true },
    );
    return reply(201, { success: true, candidate_id: id, created: !known, cv_required: true });
  })();
});
await new Promise<void>((r) => crm.listen(0, '127.0.0.1', r));
process.env.CRM_API_URL = `http://127.0.0.1:${(crm.address() as { port: number }).port}`;
process.env.CRM_API_KEY = 'test-service-key';

const { connectDb, closeDb } = await import('./db/client.js');
const { addUpload, candidates } = await import('./db/models.js');
const { saveFile, ensureStorageRoot } = await import('./storage/index.js');
const { atsCollection, ATS_COLLECTIONS } = await import('./ats/client.js');
const { exportToAts, handoverPending } = await import('./ats/export.js');
const { syncCandidateToCrm } = await import('./crm/sync.js');
const { redeliverCvs } = await import('./crm/redeliver-cvs.js');
const { idempotencyKeyFor } = await import('./crm/mapping.js');
const { openToLaterSync } = await import('./conversation/engine.js');
const { queue } = await import('./queue/index.js');

await connectDb();
await ensureStorageRoot();
let exporting: Promise<void> = Promise.resolve();
queue.register('ats_export', (job) => (exporting = exportToAts(job)), 1);

const rows = () => atsCollection(ATS_COLLECTIONS.candidates);
const settle = async () => {
  await new Promise((r) => setTimeout(r, 50));
  await exporting;
};

let passed = 0;
const failures: string[] = [];
async function check(name: string, run: () => Promise<void>): Promise<void> {
  await settle();
  await Promise.all([rows().deleteMany({}), candidates().deleteMany({})]);
  try {
    await run();
    passed++;
    console.log(`  \x1b[32mok\x1b[0m  ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  \x1b[31mFAIL\x1b[0m ${name}`);
    console.log(`       ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function person(waId: string, extra: Record<string, unknown> = {}) {
  const _id = new ObjectId();
  await candidates().insertOne({
    _id, waId, phone: waId, candidateId: `ADR-${waId.slice(-4)}`,
    stage: 'REGISTRATION_COMPLETED', status: 'verified', enquiry: 'apply',
    consent: { given: true, at: new Date() },
    profile: { fullName: 'Asha Verma', currentCountry: 'India', jobCategory: 'general_worker' },
    documents: {}, history: [], fieldMeta: {}, createdAt: new Date(), updatedAt: new Date(),
    crmSync: { status: 'pending', attempts: 0 }, ...extra,
  } as never);
  return _id;
}

async function sendCv(waId: string, candidateId: ObjectId, onDisk = true) {
  const file = await saveFile({
    waId, docType: 'inbound', buffer: Buffer.from(`cv of ${waId}`),
    mimeType: 'application/pdf', originalFilename: 'cv.pdf',
  });
  const uploadId = await addUpload({
    waId, candidateId, docType: 'cv',
    upload: {
      mediaId: `m-${waId}`, storageKey: onDisk ? file.storageKey : 'gone/cv.pdf',
      mimeType: 'application/pdf', byteSize: file.byteSize, sha256: file.sha256,
      originalFilename: 'cv.pdf',
    },
  } as never);
  await candidates().updateOne(
    { _id: candidateId },
    { $set: { 'documents.cv': { status: 'needs_review', askedCount: 1, documentId: uploadId, updatedAt: new Date() } } },
  );
}

const get = (waId: string) => candidates().findOne({ waId });

console.log('\n\x1b[1mLate CVs and one record per person\x1b[0m');

await check('a CV sent after the CRM asked for it is delivered', async () => {
  const id = await person('919000000001');
  await syncCandidateToCrm({ waId: '919000000001' });
  assert.equal((await get('919000000001'))!.crmSync!.status, 'needs_cv');
  assert.equal(openToLaterSync((await get('919000000001'))!), false, 'nothing new to say yet');

  await sendCv('919000000001', id);
  assert.equal(openToLaterSync((await get('919000000001'))!), true, 'the CV is new');
  await syncCandidateToCrm({ waId: '919000000001', partial: true });
  assert.equal((await get('919000000001'))!.crmSync!.status, 'synced');
});

await check('somebody the CRM refused is still shown to staff, once', async () => {
  await person('919000000001');
  await exportToAts({ waId: '919000000001' });
  assert.equal(await rows().countDocuments(), 0, 'not while the handover is on its way');
  await syncCandidateToCrm({ waId: '919000000001' });
  await settle();
  assert.equal(await rows().countDocuments(), 1);
});

await check('the copy goes onto the CRM record even when two records share the number', async () => {
  const id = await person('919000000002');
  await sendCv('919000000002', id);
  await rows().insertOne({
    _id: 'other' as never, profile: { full_name: 'Asha Verma', phone_numbers: ['+919000000002'] },
  });
  await syncCandidateToCrm({ waId: '919000000002' });
  await settle();
  assert.equal(await rows().countDocuments(), 2);
  assert.equal((await rows().findOne({ _id: 'crm-919000000002' as never }))!.applicationId, 'ADR-0002');
});

await check('a second number is written onto the record it was joined to', async () => {
  await person('919000000003', { crmSync: { status: 'synced', attempts: 1, candidateId: 'joined-away' } });
  const key = idempotencyKeyFor((await get('919000000003'))!);
  await rows().insertOne({
    _id: 'first' as never, profile: { phone: '+919000000009' }, idempotency_aliases: [key],
    contacts: [{ value: '+919000000009', e164: '+919000000009', key: '9000000009', sources: ['whatsapp'] }],
  });
  await exportToAts({ waId: '919000000003' });
  assert.equal(await rows().countDocuments(), 1);
  const numbers = (await rows().findOne({}))!.contactNumbersNormalized as string[];
  assert.ok(numbers.includes('919000000009') && numbers.includes('919000000003'));
});

await check('somebody deleted in the CRM is not brought back', async () => {
  await person('919000000004', { crmSync: { status: 'synced', attempts: 1, candidateId: 'gone' } });
  await exportToAts({ waId: '919000000004' });
  assert.equal(await rows().countDocuments(), 0);
});

await check('only an unanswered handover holds the copy back', async () => {
  const pending = { status: 'pending', attempts: 0 } as const;
  assert.equal(handoverPending({ enquiry: 'apply', crmSync: pending }, true), true);
  assert.equal(handoverPending({ enquiry: 'staff', crmSync: pending }, true), false);
  assert.equal(handoverPending({ enquiry: 'apply', crmSync: { ...pending, candidateId: 'x' } }, true), false);
  assert.equal(handoverPending({ enquiry: 'apply', crmSync: pending }, false), false);
});

await check('the re-send tool lists first, then delivers what is on disk', async () => {
  const refused = { status: 'needs_cv', attempts: 1, lastAttemptAt: new Date(0) };
  await sendCv('919000000005', await person('919000000005', { crmSync: refused }));
  await sendCv('919000000006', await person('919000000006', { crmSync: refused }), false);
  await sendCv('919000000007', await person('919000000007', {
    crmSync: { status: 'synced', attempts: 1, candidateId: 'c7', resumeSha256: 'x', cv: { status: 'delivered', attempts: 1 } },
  }));
  await rows().insertOne({
    _id: 'c7' as never, profile: { full_name: 'A' },
    idempotency_key: idempotencyKeyFor((await get('919000000007'))!),
  });

  // Filed under an older line, or joined to another number's record: has a CV.
  await sendCv('919000000010', await person('919000000010', { crmSync: refused }));
  await sendCv('919000000011', await person('919000000011', { crmSync: refused }));
  await rows().insertMany([
    { _id: 'old' as never, idempotency_key: 'whatsapp/9/919000000010', resume: { storage_key: 'x' } },
    {
      _id: 'joined' as never, idempotency_key: 'whatsapp/9/919000000099',
      idempotency_aliases: ['whatsapp/9/919000000011'], resume: { storage_key: 'x' },
    },
  ]);
  // The CRM has a half-finished record of the first one, and the bot forgot its id.
  await rows().insertOne({
    _id: 'crm-919000000005' as never, profile: { full_name: 'Asha' },
    idempotency_key: idempotencyKeyFor((await get('919000000005'))!),
  });

  assert.deepEqual(await redeliverCvs(false), {
    'whole registration: would send': 1, 'whole registration: file not on disk': 1, 'cv only: would send': 1,
  });
  assert.equal(await rows().countDocuments(), 4, 'listing changes nothing');

  assert.deepEqual(await redeliverCvs(true), {
    'whole registration: sent': 1, 'whole registration: file not on disk': 1, 'cv only: sent': 1,
  });
  await settle();
  assert.ok((await rows().findOne({ _id: 'c7' as never }))!.resume);
  assert.deepEqual(await redeliverCvs(false), { 'whole registration: file not on disk': 1 });
});

await check('a CV we can no longer open does not make us ask for it again', async () => {
  await sendCv('919000000008', await person('919000000008'), false);
  await syncCandidateToCrm({ waId: '919000000008' });
  const after = (await get('919000000008'))!;
  assert.equal(after.crmSync!.status, 'needs_cv');
  assert.equal(after.currentStep, undefined, 'the CV question was not reopened');
});

console.log(failures.length ? `\n\x1b[31m${failures.length} failed\x1b[0m, ${passed} passed\n` : `\n\x1b[32mall ${passed} checks passed\x1b[0m\n`);
await closeDb();
crm.close();
await mongo.stop();
process.exit(failures.length ? 1 : 0);
