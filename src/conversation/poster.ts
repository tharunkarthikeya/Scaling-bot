/**
 * Whether a picture is a job poster, by looking at it.
 *
 * Candidates forward the posters they saw to ask for that job. Sent where the
 * bot was asking for a passport, a poster was read as one and they were told it
 * was not clear enough. `ocr/veris.ts` first tries the text the reader got back,
 * and asks here only when that decides nothing.
 *
 * `filetype.ts` looks at every file first and catches most posters. This is for
 * one it could not look at: only a photo that has already failed as an ID, and
 * shows none of an ID's marks, is sent from here. The model sorts it and writes nothing: the reply is fixed
 * text (`copy.JOB_POSTER_*`). Any failure, or any doubt, is "not a poster", which
 * leaves the candidate exactly where they would have been without this file.
 */
import { logger } from '../logger.js';
import { readFile } from '../storage/index.js';
import { callTool, type ModelTool } from './model.js';

/** Bigger than this is not a photo from a phone, and is not sent. */
const LARGEST_PICTURE_BYTES = 5 * 1024 * 1024;

const SYSTEM = [
  'You sort photos that people send to an overseas recruitment agency on WhatsApp.',
  'job_poster: an advert or poster for a job vacancy. It usually names jobs or trades, a country, ' +
    'a salary, benefits such as food or accommodation, and a phone number to contact.',
  'identity_document: a passport, an Aadhaar card, a PAN card, a driving licence, or any ID card, ' +
    'even when blurred, cropped or only part of it shows.',
  'other: anything else, such as a selfie, a certificate, a letter, a CV or a screenshot of a chat.',
  'When you are not sure, answer identity_document.',
].join('\n');

const SORT_PHOTO: ModelTool = {
  name: 'sort_photo',
  description: 'Say what the photo is.',
  parameters: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['job_poster', 'identity_document', 'other'] },
    },
    required: ['kind'],
    additionalProperties: false,
  },
};

export async function looksLikeJobPoster(storageKey: string, mimeType: string): Promise<boolean> {
  try {
    const bytes = await readFile(storageKey);
    if (!bytes.length || bytes.length > LARGEST_PICTURE_BYTES) return false;

    const sorted = await callTool('poster_check', {
      system: [SYSTEM],
      user: [
        { type: 'text', text: 'What is this photo?' },
        {
          type: 'image_url',
          image_url: { url: `data:${mimeType};base64,${bytes.toString('base64')}`, detail: 'low' },
        },
      ],
      tool: SORT_PHOTO,
      maxTokens: 40,
    });
    return sorted?.kind === 'job_poster';
  } catch (err) {
    logger.warn({ err, storageKey }, 'could not check whether a photo is a job poster');
    return false;
  }
}
