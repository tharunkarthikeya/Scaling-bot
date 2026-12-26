/**
 * Turning an extracted CV into profile fields (§5).
 *
 * The point of this file is the rule in §1: never ask again for information the
 * CV already gave us. Everything mapped here is a question the candidate does
 * not have to answer, which is most of the difference between a registration
 * that takes seven questions and one that takes twenty.
 *
 * Everything written from here is marked `source: 'cv'` and unverified. §27 is
 * explicit that CV data is not verified identity information — it is good enough
 * to skip a question and to give staff something to work from, and not good
 * enough to act on.
 */

import type { CandidateProfile, OcrField } from '../db/models.js';
import { requirementFor } from './rules.js';

/** Field keys the resume extractor emits, as normalised in ocr/veris.ts. */
type ResumeFields = Record<string, string[]>;

function collect(fields: OcrField[]): ResumeFields {
  const out: ResumeFields = {};
  for (const field of fields) {
    const value = field.value?.trim();
    if (!value) continue;
    (out[field.key] ??= []).push(value);
  }
  return out;
}

const first = (fields: ResumeFields, key: string): string | undefined => fields[key]?.[0];

/* ─────────────────────────────────────────────────────────────────────────────
 * Normalisers
 * ───────────────────────────────────────────────────────────────────────────*/

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/**
 * Normalises the date formats a CV actually contains to YYYY-MM-DD.
 *
 * Indian CVs write DD/MM/YYYY. `15/08/1995` is 15 August, never 8 March. Where
 * both numbers could be a month the day-first reading is taken, because that is
 * what the candidates writing these CVs mean.
 */
export function normaliseDate(input: string | undefined): string | undefined {
  if (!input) return undefined;
  const text = input.trim();

  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text);
  if (iso) return `${iso[1]}-${pad(iso[2]!)}-${pad(iso[3]!)}`;

  const numeric = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/.exec(text);
  if (numeric) {
    const day = Number(numeric[1]);
    const month = Number(numeric[2]);
    const year = fullYear(Number(numeric[3]));
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${pad(month)}-${pad(day)}`;
    }
  }

  // "25 May 1976", "25-May-1976", and — because CVs are written by people —
  // "25th May 1976". The ordinal suffix is the commonest reason a date that is
  // plainly on the page fails to parse: the candidate is then asked for a date
  // of birth their CV printed at the top, which is the one thing §1 says not to
  // do. Dropped rather than captured, because nothing downstream wants it.
  const named = /^(\d{1,2})(?:st|nd|rd|th)?[\s\-,]+([a-z]{3,})[\s\-,]+(\d{2,4})$/i.exec(text);
  if (named) {
    const month = MONTHS[named[2]!.slice(0, 3).toLowerCase()];
    if (month) return `${fullYear(Number(named[3]))}-${pad(month)}-${pad(Number(named[1]))}`;
  }

  // The same date the other way round — "May 25, 1976", "Mar 3 1994" — which is
  // how a CV written to an American template prints it.
  const monthFirst = /^([a-z]{3,})[\s\-,]+(\d{1,2})(?:st|nd|rd|th)?[\s\-,]+(\d{2,4})$/i.exec(text);
  if (monthFirst) {
    const month = MONTHS[monthFirst[1]!.slice(0, 3).toLowerCase()];
    if (month) {
      return `${fullYear(Number(monthFirst[3]))}-${pad(month)}-${pad(Number(monthFirst[2]))}`;
    }
  }

  return undefined;
}

/** Between the parts of a typed date: "25/05 /1994", "25 . 05 . 1994", "25 05 1994". */
const GAP = String.raw`[\s\/\-.,:]`;
const MONTH = `(${Object.keys(MONTHS).join('|')})[a-z]*`;

/** The ways people type a date of birth. Each is tried anywhere in the message. */
const TYPED_DATES: Array<{ pattern: RegExp; order: Array<'d' | 'm' | 'y'> }> = [
  { pattern: new RegExp(`(?<!\\d)(\\d{1,2})${GAP}+(\\d{1,2})${GAP}+(\\d{4})(?!\\d)`), order: ['d', 'm', 'y'] },
  { pattern: new RegExp(`(?<!\\d)(\\d{4})${GAP}+(\\d{1,2})${GAP}+(\\d{1,2})(?!\\d)`), order: ['y', 'm', 'd'] },
  { pattern: /(?<!\d)(\d{2})(\d{2})(\d{4})(?!\d)/, order: ['d', 'm', 'y'] },
  {
    pattern: new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?${GAP}*${MONTH}${GAP}*(\\d{4})(?!\\d)`, 'i'),
    order: ['d', 'm', 'y'],
  },
  {
    pattern: new RegExp(`(?<![a-z])${MONTH}${GAP}*(\\d{1,2})(?:st|nd|rd|th)?${GAP}+(\\d{4})(?!\\d)`, 'i'),
    order: ['m', 'd', 'y'],
  },
  // Two digits for the year, and then only as the whole message.
  { pattern: new RegExp(`^\\D*(\\d{1,2})${GAP}+(\\d{1,2})${GAP}+(\\d{2})\\D*$`), order: ['d', 'm', 'y'] },
];

/** The date in ISO form, when the calendar has it and it lies in somebody's lifetime. */
function pastDate(year: number, month: number, day: number): string | undefined {
  const date = new Date(Date.UTC(year, month - 1, day));
  const real = date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  if (!real || year <= 1900 || date.getTime() >= Date.now()) return undefined;
  return `${year}-${pad(month)}-${pad(day)}`;
}

/**
 * A date of birth as it is typed in a chat.
 *
 * `normaliseDate` reads a date printed on a document and expects nothing around
 * it. In a reply the separators wander, or are missing, and the date comes with
 * words or a phone number: "25051994", "25/05 /1994", "DOB 25.05.1994".
 */
export function dateFromReply(input: string | undefined): string | undefined {
  const text = input?.normalize('NFKC').trim();
  if (!text) return undefined;

  const [y, m, d] = normaliseDate(text)?.split('-').map(Number) ?? [];
  const whole = y && m && d ? pastDate(y, m, d) : undefined;
  if (whole) return whole;

  for (const { pattern, order } of TYPED_DATES) {
    const found = pattern.exec(text);
    if (!found) continue;

    const part = (name: 'd' | 'm' | 'y'): string => found[order.indexOf(name) + 1]!;
    const month = Number(part('m')) || MONTHS[part('m').toLowerCase()] || 0;
    const date = pastDate(fullYear(Number(part('y'))), month, Number(part('d')));
    if (date) return date;
  }

  return undefined;
}

const pad = (n: number | string): string => String(n).padStart(2, '0');

function fullYear(year: number): number {
  if (year > 1900) return year;
  // A two-digit year in a date of birth is last century. Nobody applying for
  // overseas work was born in 2050.
  return year > 30 ? 1900 + year : 2000 + year;
}

/** MM/YYYY, the form §12 asks for. */
export function normaliseMonthYear(input: string | undefined): string | undefined {
  if (!input) return undefined;
  const iso = normaliseDate(input);
  if (iso) {
    const [year, month] = iso.split('-');
    return `${month}/${year}`;
  }
  const short = /^(\d{1,2})[\/\-.](\d{4})$/.exec(input.trim());
  return short ? `${pad(short[1]!)}/${short[2]}` : undefined;
}

/** "6 years 3 months", "6.5 yrs", "72 months" -> 6.25 */
export function parseYears(input: string | undefined): number | undefined {
  if (!input) return undefined;
  const text = input.toLowerCase();

  const years = /(\d+(?:\.\d+)?)\s*(?:\+)?\s*(?:years?|yrs?|y\b|ஆண்ட|साल|वर्ष)/.exec(text);
  const months = /(\d+)\s*(?:months?|mos?\b|மாத|महीन|माह)/.exec(text);

  if (!years && !months) {
    const bare = /^\s*(\d+(?:\.\d+)?)\s*$/.exec(text);
    return bare ? Number(bare[1]) : undefined;
  }

  const total = (years ? Number(years[1]) : 0) + (months ? Number(months[1]) / 12 : 0);
  return total > 0 && total < 60 ? Math.round(total * 100) / 100 : undefined;
}

/** The band §7 offers, derived from an exact figure so both are stored. */
export function experienceBand(years: number | undefined): string | undefined {
  if (years === undefined) return undefined;
  if (years < 0.5) return 'fresher';
  if (years < 2) return 'below_2';
  if (years < 5) return '2_5';
  if (years <= 10) return '5_10';
  return 'above_10';
}

/* ─────────────────────────────────────────────────────────────────────────────
 * How soon they can join (§11)
 *
 * The four options are buckets over a continuum, so any stated period lands in
 * exactly one of them. The interpreter usually picks it; when it hedges and
 * returns the words instead — "after 6 months" came back as a value, not as
 * `more_than_30` — this derives the bucket anyway.
 *
 * Without it the answer is dropped on the floor: the step records only an option
 * id, stays unsatisfied, and the candidate is told "I could not use that as an
 * answer" about a perfectly clear one.
 * ───────────────────────────────────────────────────────────────────────────*/

const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  couple: 2, few: 3,
};

/**
 * "Ready now" in the three languages, and the romanisations candidates type.
 *
 * `immediat\w*` rather than `immediat` — a trailing \b after a prefix never
 * matches, because the character after it is a word character. That silently
 * turned "immediately" into an unparsed answer.
 */
const IMMEDIATELY =
  /\b(?:immediat\w*|right now|just now|any ?time|as soon as|asap|today|tomorrow|ready|now|udane|turant)\b|உடனே|உடனடி|अभी|तुरंत/i;

/**
 * How many days away a joining answer is, or undefined when it names no period.
 *
 * "when my visa comes" has no number in it and must stay undefined — that is a
 * real non-answer and re-asking is the right response.
 */
export function parseDaysAway(input: string | undefined): number | undefined {
  if (!input) return undefined;
  const text = input.toLowerCase().trim();

  if (IMMEDIATELY.test(text)) return 0;
  if (/\bnext week\b/.test(text)) return 7;
  if (/\bnext month\b/.test(text)) return 30;

  const unit = /(\d+|[a-z]+)\s*(day|week|month|year|நாட|வார|மாத|ஆண்ட|दिन|हफ़?्?त|सप्ताह|महीन|माह|साल|वर्ष)/.exec(
    text,
  );
  if (!unit) return undefined;

  const raw = unit[1]!;
  const n = /^\d+$/.test(raw) ? Number(raw) : NUMBER_WORDS[raw];
  if (!n || n > 500) return undefined;

  const u = unit[2]!;
  if (/^(day|நாட|दिन)/.test(u)) return n;
  if (/^(week|வார|हफ|सप्ता)/.test(u)) return n * 7;
  if (/^(month|மாத|महीन|माह)/.test(u)) return n * 30;
  return n * 365;
}

/** The bucket §11 offers, derived from a stated period so a typed answer lands. */
export function availabilityBand(days: number | undefined): string | undefined {
  if (days === undefined) return undefined;
  if (days <= 1) return 'immediate';
  if (days <= 15) return 'within_15';
  if (days <= 30) return 'within_30';
  return 'more_than_30';
}

const EDUCATION_PATTERNS: Array<[RegExp, string]> = [
  [/\b(b\.?e\.?|b\.?tech|m\.?tech|b\.?sc|m\.?sc|b\.?com|m\.?com|b\.?a\b|m\.?a\b|mba|bca|mca|degree|graduat|bachelor|master)/i, 'graduate'],
  [/\bdiploma\b/i, 'diploma'],
  [/\b(iti|i\.t\.i)\b/i, 'iti'],
  [/\b(12th|xii|higher secondary|hsc|intermediate|\+2)\b/i, 'class_12'],
  [/\b(10th|x\b|sslc|matric|secondary)\b/i, 'class_10'],
];

export function normaliseEducation(input: string | undefined): string | undefined {
  if (!input) return undefined;
  for (const [pattern, id] of EDUCATION_PATTERNS) {
    if (pattern.test(input)) return id;
  }
  return undefined;
}

/** The level words a qualification line opens with, before naming the course. */
const QUALIFICATION_LEVEL =
  /^(?:i\.?t\.?i\.?|diploma|degree|graduation|graduate|post\s*graduate|pg|bachelors?|masters?|b\.?e\.?|b\.?tech|m\.?tech|b\.?sc|m\.?sc|b\.?com|m\.?com|b\.?a|m\.?a|mba|bca|mca)\b/i;

/**
 * Pulls the course out of a qualification line — "Diploma in Mechanical
 * Engineering" gives "Mechanical Engineering" (§6).
 *
 * The CV states the level and the course in one string, and the flow stores them
 * in two fields. Reading only the level and then asking "what course did you
 * complete?" asks for something already on the page, which is the one thing §1
 * says not to do. Returns undefined when the line is a bare level ("Diploma"),
 * because then there genuinely is nothing to record.
 */
export function courseFromQualification(input: string | undefined): string | undefined {
  if (!input) return undefined;

  const text = input.trim();
  const withoutLevel = text.replace(QUALIFICATION_LEVEL, '');
  // Nothing was stripped, so the line never named a level and this is not the
  // "level + course" shape being parsed.
  if (withoutLevel === text) return undefined;

  const course = withoutLevel
    .replace(/^[\s.,\-–:()]*(?:in|of)?[\s.,\-–:()]*/i, '')
    .replace(/[\s.,\-–:()]+$/, '')
    .trim();

  if (course.length < 3 || course.length > 60) return undefined;
  // "Graduate Degree" leaves "Degree" — still a level, still not a course.
  if (QUALIFICATION_LEVEL.test(course)) return undefined;
  return course;
}

/**
 * Maps a job title to one of the trades the flow offers (§7).
 *
 * Only direct term matches count: "Welder" is fabrication/welding by name, not
 * by inference, so recording it is reading the CV rather than guessing at it.
 * Anything this cannot place returns undefined and the candidate is asked —
 * §27 forbids inventing candidate information, and a plausible-looking trade is
 * worse than a question because it also selects the trade-specific follow-ups.
 * Whatever is matched here still reaches the candidate in the §18 summary.
 */
/**
 * Stems, not whole words — "fabricat" has to reach "Fabrication" and "housekeep"
 * has to reach "Housekeeping", so each group is followed by `\w*`. Short tokens
 * that would over-match under that rule (mig, civil, jcb) are matched exactly.
 * Order decides ties: housekeeping is cleaning work before it is hotel work.
 */
const TRADE_PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:weld|fabricat|sheet\s*metal|boiler\s*mak|structural\s*fitt)\w*|\b(?:mig|tig|ndt)\b/i, 'fabrication_welding'],
  [/\b(?:driver|chauffeur|forklift|excavator|crane\s*operat|heavy\s*vehicle|heavy\s*driv)\w*|\b(?:jcb|hgv|lmv|hmv)\b/i, 'driver_operator'],
  [/\b(?:electric|wireman|lineman|mechanic|technician|hvac|refrigerat|plumb|instrumentat)\w*/i, 'electrical_mechanical'],
  [/\b(?:mason|carpenter|painter|steel\s*fix|shutter|construction|scaffold|plaster|bar\s*bend)\w*|\bcivil\b/i, 'construction'],
  [/\b(?:house\s*keep|housekeep|clean|janitor)\w*/i, 'cleaning_housekeeping'],
  [/\b(?:chef|cook|waiter|steward|barista|kitchen|hotel|restaurant|hospitality)\w*|\bf\s*&\s*b\b/i, 'hospitality'],
  [/\b(?:sales|retail|cashier|salesman|shop\s*assistant|merchandis)\w*/i, 'sales_retail'],
  [/\b(?:factory|warehouse|pack|production|assembly|machine\s*operat|loader|store\s*keep|storekeep)\w*/i, 'factory_warehouse'],
];

export function normaliseTrade(input: string | undefined): string | undefined {
  if (!input) return undefined;
  for (const [pattern, id] of TRADE_PATTERNS) {
    if (pattern.test(input)) return id;
  }
  return undefined;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Which trade, from everything the CV says
 *
 * `normaliseTrade` above reads a job title. That is the right tool for a title
 * and the wrong one for a CV, and using it as though it were the second is what
 * put a pressure-vessel man in a CNC pack: "Planning & Production Manager"
 * matched the word `production` in the factory/warehouse pattern, the first
 * pattern to match won, and the SMAW/GTAW/GMAW/SAW line, the ASNT Level-II
 * certification, the pressure vessels and the PEB work — all of it already
 * extracted, all of it on the same page — were never consulted.
 *
 * So this weighs evidence instead of racing patterns. A term that only one
 * trade uses counts for three; a generic title word counts for one; the trade
 * with the most support wins, and a tie is not a decision — it returns nothing
 * and the candidate is asked, which is what §27 requires of a field this one
 * decides which follow-up questions get asked.
 * ───────────────────────────────────────────────────────────────────────────*/

export interface TradeEvidence {
  designation?: string;
  industry?: string;
  skills?: string[];
  certifications?: string[];
  machinery?: string[];
  previousTitles?: string[];
  employers?: string[];
}

/**
 * Terms that belong to one trade and to no other.
 *
 * A welding process, a machine tool, a code stamp, a certification body. Nobody
 * writes GTAW on a CV unless they weld, and nobody writes VMC unless they
 * machine — which is exactly what makes these worth more than a job title, where
 * "manager", "supervisor", "production" and "operations" appear across every
 * trade there is.
 *
 * Scored by how many *distinct* terms hit, so a CV naming four welding
 * processes outweighs one naming a single machine in passing.
 */
const STRONG_TERMS: Array<[string, RegExp]> = [
  [
    'fabrication_welding',
    /\b(?:smaw|gtaw|gmaw|fcaw|saw|tig|mig|arc\s*weld\w*|stick\s*weld\w*|weld\w*|fabricat\w*|pressure\s*vessels?|peb|pre\s*engineered\s*building\w*|boiler\s*mak\w*|structural\s*steel|structural\s*fitt\w*|pwht|wps|pqr|wpq|[1-6][fg]\b|asnt|ndt|radiograph\w*|ultrasonic|heat\s*exchanger\w*|storage\s*tanks?|pipe\s*fitt\w*)\b/gi,
  ],
  [
    'factory_warehouse',
    /\b(?:cnc|vmc|hmc|lathe|turret|machining\s*cent\w*|turning\s*cent\w*|fanuc|mazak|haas|siemens\s*840|g\s*-?\s*code|machinist|turner|miller|milling|warehouse|packing\s*line|assembly\s*line|store\s*keep\w*|storekeep\w*)\b/gi,
  ],
  [
    'driver_operator',
    /\b(?:jcb|hgv|lmv|hmv|excavator|backhoe|forklift|trailer|tipper|chauffeur|heavy\s*vehicle|crane\s*operat\w*|driving\s*licen[cs]e)\b/gi,
  ],
  [
    'electrical_mechanical',
    /\b(?:hvac|refrigerat\w*|wireman|lineman|instrumentat\w*|electrician|plumb\w*|switchgear|panel\s*wiring|motor\s*rewind\w*|ac\s*mechanic)\b/gi,
  ],
  [
    'construction',
    /\b(?:mason\w*|carpenter\w*|shutter\w*|scaffold\w*|bar\s*bend\w*|steel\s*fix\w*|plaster\w*|concret\w*|formwork)\b/gi,
  ],
  [
    'cleaning_housekeeping',
    /\b(?:house\s*keep\w*|housekeep\w*|janitor\w*|deep\s*clean\w*)\b/gi,
  ],
  [
    'hospitality',
    /\b(?:chef|commis|sous\s*chef|cook|waiter|steward\w*|barista|banquet\w*|f\s*&\s*b)\b/gi,
  ],
  [
    'sales_retail',
    /\b(?:cashier|merchandis\w*|salesman|shop\s*assistant|point\s*of\s*sale)\b/gi,
  ],
];

/** A term nobody else uses is worth three of a word every trade uses. */
const STRONG_WEIGHT = 3;

/** Distinct terms of this trade's vocabulary that appear in the evidence. */
function distinctHits(haystack: string, pattern: RegExp): number {
  const seen = new Set<string>();
  for (const match of haystack.matchAll(pattern)) {
    seen.add(match[0].toLowerCase().replace(/\s+/g, ' '));
  }
  return seen.size;
}

/**
 * The candidate's trade, or undefined when the CV does not settle it.
 *
 * Undefined is a real answer here and not a failure: the flow asks
 * `main_trade`, the candidate answers in one tap, and nothing has been guessed
 * into a field that decides which specialist questions they see. Wrong is far
 * more expensive than absent — §1 stops us asking a question the CV answered,
 * and nothing stops us asking one it did not.
 */
export function classifyTrade(evidence: TradeEvidence): string | undefined {
  const haystack = [
    evidence.designation,
    evidence.industry,
    ...(evidence.skills ?? []),
    ...(evidence.certifications ?? []),
    ...(evidence.machinery ?? []),
    ...(evidence.previousTitles ?? []),
    ...(evidence.employers ?? []),
  ]
    .filter(Boolean)
    .join(' \n ');

  const scores = new Map<string, number>();
  const add = (trade: string, points: number) =>
    scores.set(trade, (scores.get(trade) ?? 0) + points);

  if (haystack.trim()) {
    for (const [trade, pattern] of STRONG_TERMS) {
      const hits = distinctHits(haystack, pattern);
      if (hits) add(trade, hits * STRONG_WEIGHT);
    }
  }

  // The generic layer: the job title read as a job title, exactly as before.
  // Worth a point, which is enough to classify a CV that says nothing else and
  // never enough to outvote a trade's own vocabulary.
  const generic = normaliseTrade(evidence.designation) ?? normaliseTrade(evidence.industry);
  if (generic) add(generic, 1);

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return undefined;
  // Two trades with equal support is not a close call to be broken by list
  // order — it is the CV declining to answer. Ask.
  if (ranked.length > 1 && ranked[0]![1] === ranked[1]![1]) return undefined;

  return ranked[0]![0];
}

/**
 * Indian states and union territories, for splitting a CV address into the
 * fields matching filters on (§6). Matching on the state is what makes an
 * address useful; the rest of the line is kept as the city.
 */
const STATES = [
  'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh', 'Goa', 'Gujarat',
  'Haryana', 'Himachal Pradesh', 'Jharkhand', 'Karnataka', 'Kerala', 'Madhya Pradesh',
  'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Orissa', 'Punjab',
  'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Tamilnadu', 'Telangana', 'Tripura', 'Uttar Pradesh',
  'Uttarakhand', 'West Bengal', 'Delhi', 'New Delhi', 'Puducherry', 'Pondicherry',
  'Chandigarh', 'Jammu', 'Kashmir', 'Ladakh', 'Andaman', 'Lakshadweep', 'Dadra', 'Daman',
];

export function splitAddress(
  address: string | undefined,
): { city?: string; state?: string; country?: string } | undefined {
  if (!address) return undefined;

  // Door numbers, postcodes and the word "India" are not places anybody filters
  // on. Everything left is a candidate for the city.
  const parts = address
    .split(/[,\n]/)
    .map((part) => part.replace(/\b\d{6}\b/g, '').trim())
    .filter(Boolean)
    .filter((part) => !/^india$/i.test(part));

  const state = STATES.find((s) => new RegExp(`\\b${s}\\b`, 'i').test(address));

  if (state) {
    // Whatever sits immediately before the state is the city, in the address
    // formats CVs use.
    const stateIndex = parts.findIndex((part) => new RegExp(state, 'i').test(part));
    const city = stateIndex > 0 ? parts[stateIndex - 1] : undefined;

    return {
      city: city && city.length <= 40 ? city : undefined,
      state,
      country: 'India',
    };
  }

  // No state named, which is most CVs: people write "Madurai - 625001" and
  // stop. This used to return nothing at all, so the flow asked a candidate
  // which city they live in while it was printed on the CV they had just sent
  // (§1, §6). Addresses run smallest to largest, so the last line that reads
  // like a place name is the town.
  const city = [...parts].reverse().find(isPlaceName);

  return city ? { city, country: 'India' } : undefined;
}

/**
 * Whether an address line could be a town rather than a door number or a street.
 *
 * Deliberately strict. Filing "3rd Floor" as somebody's city is worse than
 * asking them for it, which is what happens when this finds nothing.
 */
function isPlaceName(part: string): boolean {
  const text = part.trim();
  if (text.length < 3 || text.length > 40) return false;

  // A door number, a plot, a flat, a floor, a street with a number in it.
  if (/\d/.test(text)) return false;
  if (/\b(?:street|road|nagar|colony|floor|flat|door|no|plot|near|opp|behind)\b/i.test(text)) {
    return false;
  }

  return /^[\p{L}\s.'-]+$/u.test(text);
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Mapping
 * ───────────────────────────────────────────────────────────────────────────*/

export interface CvExtraction {
  patch: Partial<CandidateProfile>;
  /** What the CV said about identity, for the §17 comparison. */
  identity: { name?: string; dateOfBirth?: string; fatherName?: string };
}

/**
 * Maps extracted CV fields onto the profile.
 *
 * Deliberately conservative. A field is mapped only where the CV states it
 * plainly; nothing here infers a trade from a job title or a country preference
 * from a work history. §27 forbids inventing candidate information, and a
 * plausible guess in a profile field is exactly that.
 */
export function extractFromCv(ocrFields: OcrField[], ownPhone?: string): CvExtraction {
  const f = collect(ocrFields);
  const patch: Partial<CandidateProfile> = {};

  const name = first(f, 'name');
  if (name) patch.fullName = name;

  const dob = normaliseDate(first(f, 'date_of_birth'));
  if (dob) patch.dateOfBirth = dob;

  const nationality = first(f, 'nationality');
  if (nationality) patch.nationality = nationality;

  const fatherName = first(f, 'father_name');
  if (fatherName) patch.fatherName = fatherName;

  const email = f.email?.find((e) => e.includes('@'));
  if (email) patch.email = email;

  // The number printed on the CV. Usually the one they are messaging from, and
  // recorded either way — a CV carrying a different number is worth a staff
  // member seeing rather than silently discarding.
  const phones = (f.phone ?? []).filter((p) => p.replace(/\D/g, '').length >= 10);
  const mobile = phones[0];
  if (mobile) patch.mobileNumber = mobile;

  // A second number, only when it is genuinely different from the one they are
  // messaging from and from the one recorded just above.
  const alternate = phones.find((phone) => {
    if (phone === mobile) return false;
    const digits = phone.replace(/\D/g, '');
    return !ownPhone || !ownPhone.endsWith(digits.slice(-10));
  });
  if (alternate) patch.alternateNumber = alternate;

  const qualification = first(f, 'highest_qualification');
  const education = normaliseEducation(qualification);
  if (education) patch.education = education;

  // The same line names the course. Recording it is what stops the flow asking
  // "what course did you complete?" about a course the CV already printed (§5).
  const course = courseFromQualification(qualification);
  if (course) patch.educationCourse = course;

  const designation = first(f, 'designation');
  // §9: this is what they currently do. It is never copied into what they want.
  if (designation) patch.currentOccupation = designation;

  // The trade, weighed across everything the CV gave us rather than read off
  // the job title alone — see `classifyTrade`. Where the evidence does not
  // settle it the field stays empty and the flow asks, which costs one tap and
  // is the only honest outcome for a field that decides which specialist
  // questions the candidate then sees (§8).
  const trade = classifyTrade({
    designation,
    industry: first(f, 'industry'),
    skills: f.skills,
    certifications: f.certification,
    machinery: f.machinery,
    previousTitles: f.previous_designation,
    employers: f.employer,
  });
  if (trade) patch.primaryTrade = trade;

  const totalYears =
    parseYears(first(f, 'total_experience_human')) ??
    parseYears(first(f, 'total_experience_years'));
  if (totalYears !== undefined) {
    patch.totalExperienceYears = totalYears;
    patch.totalExperienceBand = experienceBand(totalYears);
  }

  const indiaYears = parseYears(first(f, 'indian_experience_human'));
  if (indiaYears !== undefined) patch.indiaExperienceYears = indiaYears;

  const overseasYears = parseYears(first(f, 'overseas_experience_human'));
  if (overseasYears !== undefined && overseasYears > 0) {
    patch.overseasExperienceYears = overseasYears;
    // Unlocks the "which countries have you worked in?" question in §7, which is
    // asked only of candidates whose overseas experience is already on record.
    patch.hasOverseasExperience = true;
  }

  // Where the CV names them, that question is answered and never asked (§1).
  if (f.overseas_country?.length) {
    patch.overseasCountries = f.overseas_country.slice(0, 20);
    patch.hasOverseasExperience = true;
  }

  // The extractor's own city field wins where it has one; the address is parsed
  // only when it does not. Either way this answers the location question, and a
  // question the CV answered is a question the flow never asks (§1, §6).
  const namedCity = first(f, 'city') ?? first(f, 'current_city') ?? first(f, 'location');
  const address = splitAddress(first(f, 'address'));

  if (namedCity && namedCity.trim().length > 1) {
    patch.currentCity = namedCity.trim().slice(0, 40);
    patch.currentCountry = 'India';
  }
  if (address) {
    if (address.state) patch.currentState = address.state;
    if (address.city && !patch.currentCity) patch.currentCity = address.city;
    patch.currentCountry = address.country ?? patch.currentCountry;
  }

  const skills = first(f, 'skills');
  if (skills) {
    patch.skills = skills
      .split(/[,;|]/)
      .map((s) => s.trim())
      .filter((s) => s.length > 1)
      .slice(0, 40);
  }

  /* Employment history.
   *
   * §9 keeps three occupations apart and this is the third of them: the jobs
   * they held before. It is never merged into `currentOccupation` — which the
   * CV's `designation` line supplies — and never into `desiredOccupation`,
   * which only the candidate can answer. The current title is filtered out so
   * the same job does not appear as both. */
  const previousTitles = (f.previous_designation ?? []).filter((title) => title !== designation);
  if (previousTitles.length) patch.previousOccupations = previousTitles.slice(0, 20);

  if (f.employer?.length) patch.employers = f.employer.slice(0, 20);

  // Certifications and machinery also feed `tradeSignals`, so a CV naming TIG
  // or a VMC picks the right §8 question pack without the candidate being asked
  // which of two trades is theirs.
  if (f.certification?.length) patch.certifications = f.certification.slice(0, 20);
  if (f.machinery?.length) patch.machinery = f.machinery.slice(0, 30);

  // Recorded, but the candidate is still asked whether their passport is valid
  // (§12). A passport number on a CV written three years ago says nothing about
  // whether it is in date today.
  const passportNumber = first(f, 'passport_number');
  if (passportNumber) patch.passportNumber = passportNumber;

  const passportExpiry = normaliseMonthYear(first(f, 'passport_expiry'));
  if (passportExpiry) patch.passportExpiry = passportExpiry;

  return {
    patch,
    identity: { name, dateOfBirth: dob, fatherName },
  };
}

/**
 * Pulls identity fields out of a passport, Aadhaar or PAN extraction, for the
 * §17 comparison. Extraction keys vary by extractor, so several are tried.
 */
export function identityFromDocument(ocrFields: OcrField[]): {
  name?: string;
  dateOfBirth?: string;
  fatherName?: string;
  number?: string;
  nationality?: string;
} {
  const f = collect(ocrFields);
  const pick = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const hit = Object.keys(f).find((k) => k.toLowerCase().replace(/[\s_-]/g, '') === key);
      if (hit) return f[hit]![0];
    }
    return undefined;
  };

  return {
    // Passport MRZ extractors normally return `given_names` and `surname`
    // separately. Candidate-facing records use the given name; a missing
    // plural alias previously made this fall through to the surname.
    name: pick(
      'givennames',
      'givenname',
      'firstname',
      'forenames',
      'name',
      'fullname',
      'holdername',
    ),
    dateOfBirth: normaliseDate(pick('dateofbirth', 'dob', 'birthdate')),
    fatherName: pick('fathername', 'fathersname', 'guardianname'),
    number: pick('passportnumber', 'documentnumber', 'aadhaarnumber', 'aadharnumber', 'pannumber', 'number'),
    nationality: pick('nationality', 'country', 'countrycode', 'issuingcountry'),
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Identity documents → profile fields
 *
 * The passport and Aadhaar equivalents of `extractFromCv` above. They live here
 * rather than in `ocr/veris.ts` because they are the same job — an extraction
 * turned into the profile fields it fills — and because both the OCR worker and
 * the engine need them. The engine replays them when a candidate restarts, to
 * recover what their documents already answered.
 * ───────────────────────────────────────────────────────────────────────────*/

/**
 * The document a slot actually holds.
 *
 * Slots are places in the conversation, not kinds of card: the B2B branch asks
 * for the two sides of an Aadhaar separately, so `b2b_aadhaar_front` is an
 * Aadhaar and has to be judged as one. Without this the markers it is judged
 * against are looked up under a name they were never filed under, no opinion
 * comes back, and a perfectly good card is neither confirmed nor questioned.
 */
export function identityKind(docType: string): string {
  return requirementFor(docType)?.identityAs ?? docType;
}

/**
 * An MRZ date, in either form the extractor hands one back.
 *
 * The Jobs API returns every `MRZData` date as ISO `YYYY-MM-DD` (the OpenAPI
 * schema declares them `format: date`); a raw MRZ band carries the ICAO
 * `YYMMDD` form. Both are read here, because both reach this function.
 *
 * The result is always built in UTC: every caller reads it back through
 * `getUTCMonth()`/`getUTCFullYear()`, and a local-time date read through UTC
 * getters reports the previous month for a first-of-the-month date anywhere
 * east of Greenwich.
 */
export function parseMrzDate(value: string): Date | undefined {
  const trimmed = value.trim();

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (iso) return utcDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const mrz = /^(\d{2})(\d{2})(\d{2})$/.exec(trimmed);
  if (!mrz) return undefined;

  const year = Number(mrz[1]);
  // A two-digit year on an expiry date is always in the future or recent past.
  const fullYear = year > 70 ? 1900 + year : 2000 + year;
  return utcDate(fullYear, Number(mrz[2]), Number(mrz[3]));
}

/**
 * A UTC date that refuses what `Date` would otherwise roll over. Month 13 and
 * 30 February are misreads of the band, not January and 2 March, and a date
 * silently shifted into the wrong month is worse than no date at all.
 */
function utcDate(year: number, month: number, day: number): Date | undefined {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(date.getTime())) return undefined;
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date
    : undefined;
}

/**
 * The expiry date, as MM/YYYY, from whichever field carried it.
 *
 * The MRZ gives `expiry_date` as an ISO date (or YYMMDD off a raw band); the
 * printed page gives a written date under one of several names. §12 no longer asks the candidate for this — they
 * send the passport instead — so this is the only thing that fills it.
 */
export function expiryFromPassport(fields: OcrField[]): string | undefined {
  const named = fields.find((f) =>
    /^(expiry_date|date_of_expiry|dateofexpiry|expiry|valid_until)$/i.test(
      f.key.replace(/[\s-]/g, '_'),
    ),
  );
  if (!named?.value) return undefined;

  const mrz = parseMrzDate(named.value);
  if (mrz) {
    return `${String(mrz.getUTCMonth() + 1).padStart(2, '0')}/${mrz.getUTCFullYear()}`;
  }

  // A written date: take the month and year and leave the day, which is all
  // §12 records and all `passportExpiryFlag` reads.
  const written = /(\d{1,2})[\/.-](\d{4})/.exec(named.value);
  if (written) return `${written[1]!.padStart(2, '0')}/${written[2]}`;

  const parsed = new Date(named.value);
  return Number.isNaN(parsed.getTime())
    ? undefined
    : `${String(parsed.getMonth() + 1).padStart(2, '0')}/${parsed.getFullYear()}`;
}

/** Maps an identity document's extraction onto the profile fields it can fill. */
export function profileFromIdentityDocument(
  docType: string,
  fields: OcrField[],
): Partial<CandidateProfile> {
  const identity = identityFromDocument(fields);
  const patch: Partial<CandidateProfile> = {};

  if (identity.fatherName) patch.fatherName = identity.fatherName;
  if (identity.dateOfBirth) patch.dateOfBirth = identity.dateOfBirth;

  if (identityKind(docType) === 'passport') {
    const expiry = expiryFromPassport(fields);
    if (expiry) patch.passportExpiry = expiry;

    // The legal name, from the document that defines it.
    //
    // Only from a passport, and only ever into an empty field —
    // `buildProfileWrite` will not let a document overwrite what the candidate
    // told us themselves, and §17 raises a flag for staff when the two differ
    // rather than silently picking a winner. But when nothing has been typed
    // yet, this is the best source there is: `full_name` literally asks for the
    // name "as per passport", and on the Singapore / Malaysia route reading it
    // here is what means the question is never asked at all (§1, §5).
    if (identity.name) patch.fullName = identity.name;
    if (identity.nationality) patch.nationality = identity.nationality;
  }

  // Stored so staff can verify them, masked everywhere else, and never read back
  // to the candidate (§15, §16, §27).
  if (identity.number) {
    const kind = identityKind(docType);
    if (kind === 'passport') patch.passportNumber = identity.number;
    if (kind === 'aadhaar') patch.aadhaarNumber = identity.number;
  }

  return patch;
}
