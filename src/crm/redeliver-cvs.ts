/**
 * Sends the CRM the CVs it should have had already.
 *
 *   node dist/crm/redeliver-cvs.js            says what it would send, changes nothing
 *   node dist/crm/redeliver-cvs.js --apply    sends them, one at a time
 *
 * Who it covers: anybody whose CV this bot holds and whose CRM record has none,
 * or who never became a CRM record because the CV was missing. Nobody is
 * messaged. A CV whose file is no longer on disk is counted and left alone.
 */
import { atsCollection, ATS_COLLECTIONS } from '../ats/client.js';
import { closeDb, connectDb } from '../db/client.js';
import { candidates, type CandidateDoc } from '../db/models.js';
import { externalCandidateDeliveryBlocked } from '../conversation/eligibility.js';
import { crmConfigured } from './client.js';
import { idempotencyKeyFor } from './mapping.js';
import { readCv, syncCandidateToCrm } from './sync.js';

export type Plan = 'cv only' | 'whole registration' | undefined;

/** What this person is owed, given the CRM's record of them, if it has one. */
export function planFor(
  candidate: Pick<CandidateDoc, 'stage' | 'enquiry' | 'crmSync' | 'documents'>,
  record: { _id: unknown; profile?: unknown; resume?: unknown } | undefined,
): Plan {
  if (!candidate.documents?.cv?.documentId || candidate.enquiry === 'b2b') return undefined;
  if (record?.resume) return undefined;
  const refused = candidate.crmSync?.status === 'failed' || candidate.crmSync?.status === 'needs_cv';
  if (candidate.stage === 'REGISTRATION_COMPLETED' && refused) return 'whole registration';
  return record && candidate.crmSync?.candidateId === String(record._id) ? 'cv only' : undefined;
}

export async function redeliverCvs(apply: boolean): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const count = (what: string) => (counts[what] = (counts[what] ?? 0) + 1);
  const ats = atsCollection(ATS_COLLECTIONS.candidates);
  const people = await candidates()
    .find({ 'documents.cv.documentId': { $exists: true, $ne: null }, crmSync: { $exists: true } })
    .toArray();
  // By the person's number alone: the line in the key has changed over time, and
  // somebody filed under an older one already has their CV.
  const whose = (key: string) => key.split('/').pop()!;
  const records = await ats
    .find(
      { $or: [{ idempotency_key: /^whatsapp\// }, { idempotency_aliases: /^whatsapp\// }] },
      {
        projection: {
          idempotency_key: 1,
          idempotency_aliases: 1,
          'profile.full_name': 1,
          'resume.storage_key': 1,
        },
      },
    )
    .toArray();
  const byPerson = new Map<string, (typeof records)[number]>();
  for (const row of records) {
    for (const key of [row.idempotency_key, ...(row.idempotency_aliases ?? [])]) {
      if (typeof key !== 'string') continue;
      if (row.resume || !byPerson.has(whose(key))) byPerson.set(whose(key), row);
    }
  }

  for (const candidate of people) {
    const plan = planFor(candidate, byPerson.get(whose(idempotencyKeyFor(candidate))) as never);
    if (!plan) continue;
    if (externalCandidateDeliveryBlocked(candidate)) {
      count('left: nationality not cleared');
      continue;
    }
    if (!(await readCv(candidate))) {
      count(`${plan}: file not on disk`);
      continue;
    }
    count(`${plan}: ${apply ? 'sent' : 'would send'}`);
    if (!apply) continue;
    if (plan === 'cv only') {
      // A CV refused as somebody else's was written down as delivered.
      await candidates().updateOne(
        { _id: candidate._id },
        { $unset: { 'crmSync.cv': '', 'crmSync.resumeSha256': '' } },
      );
    }
    await syncCandidateToCrm({ waId: candidate.waId, cvOnly: plan === 'cv only' });
    const after = await candidates().findOne({ _id: candidate._id });
    const landed =
      plan === 'cv only'
        ? after?.crmSync?.cv?.status === 'delivered'
        : after?.crmSync?.status === 'synced';
    if (!landed) {
      count(`not accepted: ${after?.crmSync?.cv?.lastError ?? after?.crmSync?.lastError ?? '?'}`);
    }
  }
  return counts;
}

// Only when run by name: the tests import this file.
if (/redeliver-cvs\.(js|ts)$/.test(process.argv[1] ?? '')) {
  if (!crmConfigured()) throw new Error('the CRM is not configured');
  await connectDb();
  console.log(JSON.stringify(await redeliverCvs(process.argv.includes('--apply')), null, 2));
  await closeDb();
  process.exit(0);
}
